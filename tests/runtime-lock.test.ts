import { afterEach, expect, it, vi } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { acquireRuntimeLock, RuntimeLockError } from "../server/runtime-lock.js";
import { buildApp } from "../server/app.js";
import { config } from "../server/config.js";
import { openDb } from "../server/db/index.js";
import { MediaStore } from "../server/features/piano/media-store.js";
import { fixture, midi, passage } from "./helpers.js";

const clean: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const fn of clean.splice(0).reverse()) await fn();
});
async function directory() {
  const dir = await mkdtemp(join(tmpdir(), "cadence-lock-"));
  clean.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
const moduleUrl = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);

// Real Node processes, with IPC for ordering instead of startup sleeps. The app
// deliberately has no workers/probes so only startup recovery can mutate data.
function launch(dir: string, mode = "app", port = 0) {
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", `
    import { acquireRuntimeLock } from ${moduleUrl("../server/runtime-lock.ts")};
    import { buildApp } from ${moduleUrl("../server/app.ts")};
    import { config } from ${moduleUrl("../server/config.ts")};
    const [dir, mode, port] = process.argv.slice(1);
    try {
      if (mode === 'lock') {
        const lock = await acquireRuntimeLock(dir);
        process.send({ kind: 'ready' });
        process.once('message', async () => { await lock.release(); process.disconnect(); });
      } else {
        const { app } = await buildApp({ cfg: config({ CADENCE_DATA_DIR: dir }), workers: false, probeProviders: false });
        if (mode === 'bind') {
          process.send({ kind: 'ready' });
          await new Promise(resolve => process.once('message', resolve));
        }
        try { await app.listen({ host: '127.0.0.1', port: Number(port) }); }
        catch (error) { await app.close(); throw error; }
        process.send({ kind: 'ready', port: app.server.address().port });
        process.once('message', async () => { await app.close(); process.disconnect(); });
      }
    } catch (error) {
      process.send({ kind: 'error', name: error.name, code: error.code, message: error.message });
      process.exitCode = 1;
      process.disconnect();
    }
  `, dir, mode, String(port)], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
  let diagnostics = "";
  child.stdout!.on("data", (chunk) => { diagnostics += chunk; });
  child.stderr!.on("data", (chunk) => { diagnostics += chunk; });
  const messages: any[] = [];
  const waiters: ((value: any) => void)[] = [];
  child.on("message", (message) => {
    const waiter = waiters.shift();
    if (waiter) waiter(message);
    else messages.push(message);
  });
  const exited = once(child, "close");
  clean.push(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  });
  return {
    child,
    exited,
    async message() {
      return messages.length ? messages.shift() : new Promise<any>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Child timed out: ${diagnostics}`)), 10000);
        waiters.push((value) => { clearTimeout(timer); resolve(value); });
      });
    },
  };
}
async function release(child: ChildProcess, exited: Promise<unknown>) {
  child.send("close");
  await exited;
  expect(child.exitCode).toBe(0);
}

it("rejects concurrent canonical path aliases and makes release idempotent", async () => {
  const dir = await directory();
  const data = join(dir, "data");
  await mkdir(data);
  await symlink(data, join(dir, "alias"));
  const lock = await acquireRuntimeLock(data);
  clean.push(() => lock.release());
  const attempts = await Promise.allSettled([
    acquireRuntimeLock(join(dir, "alias")),
    acquireRuntimeLock(`${data}/../data`),
    acquireRuntimeLock(data),
  ]);
  expect(attempts.every((r) => r.status === "rejected" && r.reason instanceof RuntimeLockError)).toBe(true);
  await Promise.all([lock.release(), lock.release()]);
  const next = await acquireRuntimeLock(join(dir, "alias"));
  await next.release();
  expect(await readFile(join(data, ".runtime.lock"))).toHaveLength(0);
});

async function seedInFlight(f: Awaited<ReturnType<typeof fixture>>) {
  const piece = await f.piece();
  const take = await f.takes.upload(piece.id, "midi", midi, passage);
  f.db.prepare("UPDATE takes SET analysis_status='running' WHERE id=?").run(take.id);
  const staged = join(f.dir, "media/takes/.staging-owned-upload");
  await writeFile(staged, "unfinished owner upload");
  const snapshot = async () => ({
    db: await readFile(join(f.dir, "db/app.db")),
    wal: await readFile(join(f.dir, "db/app.db-wal")),
    takes: f.db.prepare("SELECT * FROM takes").all(),
    media: f.db.prepare("SELECT * FROM media_assets").all(),
    staged: await readFile(staged),
  });
  return { snapshot, before: await snapshot() };
}

it("rejects a second launch on a different port before DB, staged media, or take recovery changes", async () => {
  const f = await fixture();
  clean.push(f.close);
  const owner = launch(f.dir);
  const ready = await owner.message();
  expect(ready.kind).toBe("ready");
  const state = await seedInFlight(f);
  const contender = launch(f.dir, "app", ready.port + 1);
  expect(await contender.message()).toMatchObject({ kind: "error", name: "RuntimeLockError" });
  await contender.exited;
  expect(contender.child.exitCode).toBe(1);
  expect(await state.snapshot()).toEqual(state.before);
  await release(owner.child, owner.exited);
});

it("enforces path aliases across processes too", async () => {
  const dir = await directory();
  const data = join(dir, "data");
  const owner = launch(data, "lock");
  expect(await owner.message()).toMatchObject({ kind: "ready" });
  await symlink(data, join(dir, "alias"));
  for (const alias of [join(dir, "alias"), `${data}/../data`]) {
    const contender = launch(alias, "lock");
    expect(await contender.message()).toMatchObject({ name: "RuntimeLockError" });
    await contender.exited;
  }
  await release(owner.child, owner.exited);
});

it("closes after EADDRINUSE and lets another process immediately acquire without contender mutations", async () => {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  clean.push(() => new Promise<void>((resolve, reject) => server.close((e) => e ? reject(e) : resolve())));
  const port = (server.address() as { port: number }).port;
  const f = await fixture();
  clean.push(f.close);
  const owner = launch(f.dir, "bind", port);
  expect(await owner.message()).toMatchObject({ kind: "ready" });
  // Seed after initialization: neither a rejected contender nor failed listen
  // may recover the owner's still-running take or sweep its staged upload.
  const state = await seedInFlight(f);
  const contender = launch(f.dir, "app", port + 1);
  expect(await contender.message()).toMatchObject({ name: "RuntimeLockError" });
  await contender.exited;
  expect(await state.snapshot()).toEqual(state.before);
  owner.child.send("listen");
  expect(await owner.message()).toMatchObject({ code: "EADDRINUSE" });
  await owner.exited;
  const next = launch(f.dir, "lock");
  expect(await next.message()).toMatchObject({ kind: "ready" });
  expect(await state.snapshot()).toEqual(state.before);
  await release(next.child, next.exited);
});

it("releases the kernel lock after SIGKILL of its parent", async () => {
  const dir = await directory();
  const owner = launch(dir, "lock");
  expect(await owner.message()).toMatchObject({ kind: "ready" });
  owner.child.kill("SIGKILL");
  await owner.exited;
  const next = launch(dir, "lock");
  expect(await next.message()).toMatchObject({ kind: "ready" });
  await release(next.child, next.exited);
});

it("owns the lock for injected DBs, releases on close, and permits explicit opt-out", async () => {
  const dir = await directory();
  const db = openDb(join(dir, "db/app.db"));
  clean.push(async () => { if (db.open) db.close(); });
  const options = { cfg: config({ CADENCE_DATA_DIR: dir }), db, workers: false, probeProviders: false };
  const first = await buildApp(options);
  clean.push(() => first.app.close());
  await expect(buildApp(options)).rejects.toBeInstanceOf(RuntimeLockError);
  const optedOut = await buildApp({ ...options, runtimeLock: false });
  clean.push(() => optedOut.app.close());
  await optedOut.app.close();
  await expect(acquireRuntimeLock(dir)).rejects.toBeInstanceOf(RuntimeLockError);
  await first.app.close();
  expect(db.open).toBe(true);
  const next = await acquireRuntimeLock(dir);
  await next.release();
  const unlocked = await buildApp({ ...options, runtimeLock: false });
  clean.push(() => unlocked.app.close());
  const alongside = await acquireRuntimeLock(dir);
  await alongside.release();
  await unlocked.app.close();
});

it("releases ownership and internally opened DBs if initialization throws", async () => {
  const dir = await directory();
  const closed = vi.spyOn(MediaStore.prototype, "init").mockRejectedValueOnce(new Error("media init failed"));
  await expect(buildApp({ cfg: config({ CADENCE_DATA_DIR: dir }), probeProviders: false, workers: false })).rejects.toThrow("media init failed");
  closed.mockRestore();
  const next = await acquireRuntimeLock(dir);
  await next.release();
  const system = await buildApp({ cfg: config({ CADENCE_DATA_DIR: dir }), probeProviders: false, workers: false });
  clean.push(() => system.app.close());
  await system.app.close();
  expect(system.db.open).toBe(false);
});
