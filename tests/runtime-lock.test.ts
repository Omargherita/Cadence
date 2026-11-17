import { afterEach, expect, it, vi } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConnection, createServer, Socket } from "node:net";
import * as runtimeLocks from "../server/runtime-lock.js";
import * as dbClient from "../server/db/client.js";
import { TakeWorker } from "../server/features/takes/worker.js";
import { acquireRuntimeLock, RuntimeLockError, type RuntimeLock } from "../server/runtime-lock.js";
import { buildApp } from "../server/app.js";
import { config } from "../server/config.js";
import { acquireDbRuntimeLock, openDb } from "../server/db/index.js";
import { MediaStore } from "../server/features/piano/media-store.js";
import { PreviewService } from "../server/features/piano/previews.js";
import { runProcess } from "../server/providers/process.js";
import * as processModule from "../server/providers/process.js";
import { provisionTestDatabase } from "./db-provision.js";
import { fixture, midi, passage, pdf, analysis } from "./helpers.js";

const clean: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const fn of clean.splice(0).reverse()) await fn();
});
async function directory() {
  const dir = await mkdtemp(join(tmpdir(), "cadence-lock-"));
  clean.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
async function provisionDb() {
  const provisioned = await provisionTestDatabase();
  clean.push(() => provisioned.cleanup());
  return provisioned;
}
const moduleUrl = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);

// Real Node processes, with IPC for ordering instead of startup sleeps. The app
// deliberately has no workers/probes so only startup recovery can mutate data.
function launch(dir: string, mode = "app", port = 0, database?: string) {
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", `
    import { acquireRuntimeLock } from ${moduleUrl("../server/runtime-lock.ts")};
    import { buildApp } from ${moduleUrl("../server/app.ts")};
    import { config } from ${moduleUrl("../server/config.ts")};
    const [dir, mode, port] = process.argv.slice(1);
    const cfg = config(process.env, { dataDir: dir });
    try {
      if (mode === 'fatal') {
        const { app } = await buildApp({
          cfg, workers: false, probeProviders: false,
          onLockLost() {
            process.exitCode = 1;
            void app.close().then(() => { process.disconnect(); });
          },
        });
        await app.listen({ host: '127.0.0.1', port: 0 });
        process.send({ kind: 'ready', port: app.server.address().port });
      } else if (mode === 'lock') {
        const lock = await acquireRuntimeLock(dir);
        process.send({ kind: 'ready' });
        process.once('message', async () => { await lock.release(); process.disconnect(); });
      } else {
        const { app } = await buildApp({ cfg, workers: false, probeProviders: false });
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
  `, dir, mode, String(port)], {
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    env: {
      ...process.env,
      ...(database ? { CADENCE_DB_DATABASE: database } : {}),
    },
  });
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
        const timer = setTimeout(() => reject(new Error(`Child timed out: ${diagnostics}`)), 12000);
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
  await f.db.execute("UPDATE dbo.takes SET analysis_status = 'running' WHERE id = @p0;", [take.id]);
  const staged = join(f.dir, "media/takes/.staging-owned-upload");
  await writeFile(staged, "unfinished owner upload");
  const snapshot = async () => ({
    pieces: await f.db.query("SELECT * FROM dbo.pieces ORDER BY id;"),
    takes: await f.db.query("SELECT * FROM dbo.takes ORDER BY id;"),
    media: await f.db.query("SELECT * FROM dbo.media_assets ORDER BY id;"),
    staged: await readFile(staged),
  });
  return { snapshot, before: await snapshot() };
}

it("rejects a second launch on a different port before DB, staged media, or take recovery changes", async () => {
  const f = await fixture();
  clean.push(f.close);
  const owner = launch(f.dir, "app", 0, f.database);
  const ready = await owner.message();
  expect(ready.kind).toBe("ready");
  const state = await seedInFlight(f);
  const contender = launch(f.dir, "app", ready.port + 1, f.database);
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
  const owner = launch(f.dir, "bind", port, f.database);
  expect(await owner.message()).toMatchObject({ kind: "ready" });
  // Seed after initialization: neither a rejected contender nor failed listen
  // may recover the owner's still-running take or sweep its staged upload.
  const state = await seedInFlight(f);
  const contender = launch(f.dir, "app", port + 1, f.database);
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
  const provisioned = await provisionDb();
  const db = await openDb(provisioned.dbConfig);
  clean.push(async () => { if (db.open) await db.close(); });
  const options = {
    cfg: config(process.env, { dataDir: dir, db: provisioned.dbConfig }),
    db,
    workers: false,
    probeProviders: false,
  };
  const first = await buildApp(options);
  clean.push(() => first.app.close());
  await expect(buildApp(options)).rejects.toBeInstanceOf(RuntimeLockError);
  const optedOut = await buildApp({ ...options, runtimeLock: false });
  clean.push(() => optedOut.app.close());
  await optedOut.app.close();
  await expect(acquireRuntimeLock(dir)).rejects.toBeInstanceOf(RuntimeLockError);
  await expect(acquireDbRuntimeLock(provisioned.dbConfig)).rejects.toBeInstanceOf(RuntimeLockError);
  await first.app.close();
  expect(db.open).toBe(true);
  const next = await acquireRuntimeLock(dir);
  await next.release();
  const nextDb = await acquireDbRuntimeLock(provisioned.dbConfig);
  await nextDb.release();
  const unlocked = await buildApp({ ...options, runtimeLock: false });
  clean.push(() => unlocked.app.close());
  const alongside = await acquireRuntimeLock(dir);
  await alongside.release();
  await unlocked.app.close();
});

it("rejects two separate data directories sharing the same SQL Server database", async () => {
  const dir1 = await directory();
  const dir2 = await directory();
  const provisioned = await provisionDb();
  const cfg1 = config(process.env, { dataDir: dir1, db: provisioned.dbConfig });
  const cfg2 = config(process.env, { dataDir: dir2, db: provisioned.dbConfig });

  const first = await buildApp({ cfg: cfg1, workers: false, probeProviders: false });
  clean.push(() => first.app.close());

  await expect(
    buildApp({ cfg: cfg2, workers: false, probeProviders: false }),
  ).rejects.toBeInstanceOf(RuntimeLockError);

  // dir2's file lock must be cleanly released on failure, while first keeps DB ownership.
  const dir2Lock = await acquireRuntimeLock(dir2);
  await dir2Lock.release();
  expect((await first.app.inject({ method: "GET", url: "/api/v2/health" })).statusCode).toBe(200);
});

it("releases ownership and internally opened DBs if initialization throws", async () => {
  const dir = await directory();
  const provisioned = await provisionDb();
  const cfg = config(process.env, { dataDir: dir, db: provisioned.dbConfig });
  const closed = vi.spyOn(MediaStore.prototype, "init").mockRejectedValueOnce(new Error("media init failed"));
  await expect(buildApp({ cfg, probeProviders: false, workers: false })).rejects.toThrow("media init failed");
  closed.mockRestore();
  const next = await acquireRuntimeLock(dir);
  await next.release();
  const nextDb = await acquireDbRuntimeLock(provisioned.dbConfig);
  await nextDb.release();
  const system = await buildApp({ cfg, probeProviders: false, workers: false });
  clean.push(() => system.app.close());
  await system.app.close();
  expect(system.db.open).toBe(false);
});

// Capture the real holder without replacing kernel locking with a mock.
function captureLock() {
  const acquire = runtimeLocks.acquireRuntimeLock;
  let lock: RuntimeLock;
  vi.spyOn(runtimeLocks, "acquireRuntimeLock").mockImplementation(async (...args) => {
    lock = await acquire(...args);
    return lock;
  });
  return () => lock;
}
function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

it.each(["SIGTERM", "SIGINT", "SIGHUP"] as const)(
  "keeps ownership through %s while app.close drains a worker",
  async (signal) => {
    const dir = await directory();
    const provisioned = await provisionDb();
    const holder = captureLock();
    const started = gate(), drain = gate();
    vi.spyOn(TakeWorker.prototype, "tick").mockImplementation(async () => {
      started.resolve();
      await drain.promise;
    });
    const system = await buildApp({
      cfg: config(process.env, { dataDir: dir, db: provisioned.dbConfig }),
      probeProviders: false,
    });
    clean.push(async () => { drain.resolve(); await system.app.close(); });
    await system.app.ready();
    await started.promise;
    let closed = false;
    const closing = system.app.close().then(() => { closed = true; });
    process.kill(holder().pid!, signal);
    // A different process checks the kernel lock, bypassing the local registry.
    const contender = launch(dir, "lock");
    expect(await contender.message()).toMatchObject({ name: "RuntimeLockError" });
    await contender.exited;
    expect(closed).toBe(false);
    expect(holder().held).toBe(true);
    expect(system.db.open).toBe(true);
    drain.resolve();
    await closing;
    expect(system.db.open).toBe(false);
    expect(holder().held).toBe(false);
    const next = await acquireRuntimeLock(dir);
    await next.release();
    const nextDb = await acquireDbRuntimeLock(provisioned.dbConfig);
    await nextDb.release();
  },
);

it("reports unexpected holder death once and keeps explicit release quiet", async () => {
  const dir = await directory();
  const lost = vi.fn();
  const lock = await acquireRuntimeLock(dir, { onLost: lost });
  clean.push(() => lock.release());
  expect(lock.held).toBe(true);
  expect(lock.pid).toEqual(expect.any(Number));
  process.kill(lock.pid!, "SIGKILL");
  await vi.waitFor(() => expect(lost).toHaveBeenCalledTimes(1));
  expect(lock.held).toBe(false);
  expect(lock.signal.aborted).toBe(true);
  expect(lock.signal.reason).toBeInstanceOf(RuntimeLockError);
  await Promise.all([lock.release(), lock.release()]);
  expect(lost).toHaveBeenCalledTimes(1);
  const next = await acquireRuntimeLock(dir, { onLost: lost });
  await next.release();
  expect(next.held).toBe(false);
  expect(next.signal.aborted).toBe(false);
  expect(lost).toHaveBeenCalledTimes(1);
});

it("fences HTTP, closes the owned DB, and stops worker mutations immediately on lock loss", async () => {
  const dir = await directory();
  const provisioned = await provisionDb();
  const holder = captureLock();
  const started = gate(), resume = gate(), lost = gate(), allowClose = gate();
  const tick = vi.spyOn(TakeWorker.prototype, "tick").mockImplementation(async () => {
    started.resolve();
    await resume.promise;
    await system.db.execute("INSERT INTO dbo.lock_loss_probe (value) VALUES (1);");
  });
  const system = await buildApp({
    cfg: config(process.env, { dataDir: dir, db: provisioned.dbConfig }),
    probeProviders: false,
    onLockLost: lost.resolve,
  });
  await system.db.execute("CREATE TABLE dbo.lock_loss_probe (value INT NOT NULL);");
  await system.app.ready();
  const close = system.app.close.bind(system.app);
  // Delay transport shutdown to exercise the request fence independently of
  // Fastify's own refusal of requests once close() begins.
  const closing = vi.spyOn(system.app as { close: () => Promise<void> }, "close").mockImplementation(() => allowClose.promise.then(() => close()));
  clean.push(async () => { resume.resolve(); allowClose.resolve(); await close(); });
  await started.promise;
  process.kill(holder().pid!, "SIGKILL");
  await lost.promise;
  expect(system.db.open).toBe(false);
  await expect(system.db.query("SELECT 1 AS n;")).rejects.toThrow();
  expect(closing).toHaveBeenCalledTimes(1);
  const response = await system.app.inject({ method: "GET", url: "/api/v2/tasks" });
  expect(response.statusCode).toBe(503);
  expect(response.json()).toEqual({ error: "Runtime lock lost" });
  resume.resolve();
  await new Promise((resolve) => setTimeout(resolve, 1100));
  expect(tick).toHaveBeenCalledTimes(1);
  const observer = await openDb(provisioned.dbConfig, { skipMigrations: true });
  try {
    expect(await observer.query("SELECT * FROM dbo.lock_loss_probe;")).toEqual([]);
  } finally { await observer.close(); }
  allowClose.resolve();
  await close();
});

it("fences HTTP, closes owned DB, fires onLost, and stops mutations on SQL Server runtime lock loss", async () => {
  const dir = await directory();
  const provisioned = await provisionDb();

  const clientSockets: Socket[] = [];
  const upstreamSockets: Socket[] = [];
  const proxyServer = createServer((clientSocket) => {
    clientSockets.push(clientSocket);
    const upstream = new Socket();
    upstreamSockets.push(upstream);
    upstream.connect(provisioned.dbConfig.port, provisioned.dbConfig.server);
    clientSocket.pipe(upstream);
    upstream.pipe(clientSocket);
    clientSocket.on("error", () => upstream.destroy());
    upstream.on("error", () => clientSocket.destroy());
  });
  await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", resolve));
  clean.push(() => new Promise<void>((resolve) => {
    for (const s of [...clientSockets, ...upstreamSockets]) s.destroy();
    proxyServer.close(() => resolve());
  }));
  const proxyPort = (proxyServer.address() as { port: number }).port;

  const originalAcquireDbLock = dbClient.acquireDbRuntimeLock;
  vi.spyOn(dbClient, "acquireDbRuntimeLock").mockImplementation((cfg, opts) =>
    originalAcquireDbLock({ ...cfg, server: "127.0.0.1", port: proxyPort }, opts),
  );

  const started = gate(), resume = gate(), lost = gate(), allowClose = gate();
  const tick = vi.spyOn(TakeWorker.prototype, "tick").mockImplementation(async () => {
    started.resolve();
    await resume.promise;
    await system.db.execute("INSERT INTO dbo.db_lock_loss_probe (value) VALUES (1);");
  });

  const system = await buildApp({
    cfg: config(process.env, { dataDir: dir, db: provisioned.dbConfig }),
    probeProviders: false,
    onLockLost: lost.resolve,
  });
  await system.db.execute("CREATE TABLE dbo.db_lock_loss_probe (value INT NOT NULL);");
  await system.app.ready();

  const close = system.app.close.bind(system.app);
  const closing = vi.spyOn(system.app as { close: () => Promise<void> }, "close")
    .mockImplementation(() => allowClose.promise.then(() => close()));
  clean.push(async () => { resume.resolve(); allowClose.resolve(); await close(); });

  await started.promise;

  // Drop ONLY the pinned sp_getapplock TCP connection, simulating DB runtime lock loss.
  expect(clientSockets.length).toBeGreaterThanOrEqual(1);
  for (const s of [...clientSockets, ...upstreamSockets]) s.destroy();

  await lost.promise;
  expect(system.db.open).toBe(false);
  await expect(system.db.query("SELECT 1 AS n;")).rejects.toThrow();
  expect(closing).toHaveBeenCalledTimes(1);

  const response = await system.app.inject({ method: "GET", url: "/api/v2/tasks" });
  expect(response.statusCode).toBe(503);
  expect(response.json()).toEqual({ error: "Runtime lock lost" });

  resume.resolve();
  await new Promise((resolve) => setTimeout(resolve, 1100));
  expect(tick).toHaveBeenCalledTimes(1);

  const observer = await openDb(provisioned.dbConfig, { skipMigrations: true });
  try {
    expect(await observer.query("SELECT * FROM dbo.db_lock_loss_probe;")).toEqual([]);
  } finally {
    await observer.close();
  }
  allowClose.resolve();
  await close();
});

it("aborts suspended buildApp preview and media work on SQL Server runtime lock loss without post-loss FS or DB mutations", async () => {
  const dir = await directory();
  const provisioned = await provisionDb();

  const clientSockets: Socket[] = [];
  const upstreamSockets: Socket[] = [];
  const proxyServer = createServer((clientSocket) => {
    clientSockets.push(clientSocket);
    const upstream = new Socket();
    upstreamSockets.push(upstream);
    upstream.connect(provisioned.dbConfig.port, provisioned.dbConfig.server);
    clientSocket.pipe(upstream);
    upstream.pipe(clientSocket);
    clientSocket.on("error", () => upstream.destroy());
    upstream.on("error", () => clientSocket.destroy());
  });
  await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", resolve));
  clean.push(() => new Promise<void>((resolve) => {
    for (const s of [...clientSockets, ...upstreamSockets]) s.destroy();
    proxyServer.close(() => resolve());
  }));
  const proxyPort = (proxyServer.address() as { port: number }).port;

  const originalAcquireDbLock = dbClient.acquireDbRuntimeLock;
  vi.spyOn(dbClient, "acquireDbRuntimeLock").mockImplementation((cfg, opts) =>
    originalAcquireDbLock({ ...cfg, server: "127.0.0.1", port: proxyPort }, opts),
  );

  const lost = gate();
  const system = await buildApp({
    cfg: config(process.env, { dataDir: dir, db: provisioned.dbConfig }),
    workers: false,
    probeProviders: false,
    onLockLost: lost.resolve,
  });
  const mediaPutResume = gate();
  clean.push(async () => {
    mediaPutResume.resolve();
    await system.app.close();
  });
  await system.app.ready();

  // Create a PDF piece so a preview job is queued.
  const piece = await system.piano.create("Integrated DB lock loss PDF", {
    filename: "score.pdf",
    data: pdf(1),
  });
  const sheetsBefore = await readdir(join(dir, "media/sheets"));
  const takesBefore = await readdir(join(dir, "media/takes"));

  // Spy on processModule.runProcess (pdftoppm) so system.previews.runNext() suspends waiting for abort.
  const renderStarted = gate();
  let observedSignal: AbortSignal | undefined;
  vi.spyOn(processModule, "runProcess").mockImplementationOnce(
    (_cmd, _args, opts) =>
      new Promise((_resolve, reject) => {
        observedSignal = opts?.signal;
        renderStarted.resolve();
        if (opts?.signal?.aborted) {
          reject(opts.signal.reason ?? new Error("aborted"));
          return;
        }
        opts?.signal?.addEventListener(
          "abort",
          () => reject(opts.signal?.reason ?? new Error("aborted")),
          { once: true },
        );
      }),
  );

  // Also suspend system.media.put wired through buildApp's ownershipSignal before writing/publishing.
  const mediaPutSuspended = gate();
  const realMediaPath = MediaStore.prototype.path;
  vi.spyOn(MediaStore.prototype, "path").mockImplementation(async function (this: MediaStore, rel: string) {
    const full = await realMediaPath.call(this, rel);
    if (rel.startsWith("takes/.staging-")) {
      mediaPutSuspended.resolve();
      await mediaPutResume.promise;
    }
    return full;
  });

  const rendering = system.previews.runNext();
  const renderingRejected = expect(rendering).rejects.toBeInstanceOf(RuntimeLockError);
  await renderStarted.promise;

  const mediaPut = system.media.put("take", "mid", midi, async () => "never-committed");
  const mediaPutRejected = expect(mediaPut).rejects.toBeInstanceOf(RuntimeLockError);
  await mediaPutSuspended.promise;

  const piecePreviewDir = join(dir, "media/sheet-previews", piece.id);
  const previewDirBefore = await readdir(piecePreviewDir);
  expect(previewDirBefore.some((name) => name.endsWith(".png"))).toBe(false);
  expect(previewDirBefore).toHaveLength(1);
  expect(previewDirBefore[0]).toMatch(/^\.staging-/);

  // Drop the pinned sp_getapplock TCP connection to simulate real SQL Server runtime lock loss.
  expect(clientSockets.length).toBeGreaterThanOrEqual(1);
  for (const s of [...clientSockets, ...upstreamSockets]) s.destroy();

  await lost.promise;
  expect(system.db.open).toBe(false);
  expect(observedSignal?.aborted).toBe(true);
  await renderingRejected;

  mediaPutResume.resolve();
  await mediaPutRejected;

  // Subsequent attempts on buildApp's services after lock loss reject immediately without FS writes.
  await expect(system.previews.runNext()).rejects.toBeInstanceOf(RuntimeLockError);
  await expect(
    system.media.put("sheet", "png", Buffer.from("post-loss"), async () => "never"),
  ).rejects.toBeInstanceOf(RuntimeLockError);

  const previewDirAfter = await readdir(piecePreviewDir);
  expect(previewDirAfter).toEqual(previewDirBefore);
  expect(previewDirAfter.some((name) => name.endsWith(".png"))).toBe(false);
  expect(await readdir(join(piecePreviewDir, previewDirBefore[0]!))).toEqual([]);
  expect(await readdir(join(dir, "media/sheets"))).toEqual(sheetsBefore);
  expect(await readdir(join(dir, "media/takes"))).toEqual(takesBefore);

  const observer = await openDb(provisioned.dbConfig, { skipMigrations: true });
  try {
    expect(
      await observer.queryOne<{ status: string }>(
        "SELECT status FROM dbo.piece_preview_jobs WHERE piece_id = @p0;",
        [piece.id],
      ),
    ).toEqual({ status: "running" });
  } finally {
    await observer.close();
  }
});

it("rejects startup if ownership disappears while initialization is awaiting", async () => {
  const dir = await directory();
  const provisioned = await provisionDb();
  const holder = captureLock();
  const initializing = gate(), resume = gate(), lost = gate();
  const init = MediaStore.prototype.init;
  vi.spyOn(MediaStore.prototype, "init").mockImplementation(async function (this: MediaStore) {
    await init.call(this);
    initializing.resolve();
    await resume.promise;
  });
  const building = buildApp({
    cfg: config(process.env, { dataDir: dir, db: provisioned.dbConfig }),
    workers: false,
    probeProviders: false,
    onLockLost: lost.resolve,
  });
  // Attach the rejection handler before killing the child.
  const rejected = expect(building).rejects.toBeInstanceOf(RuntimeLockError);
  clean.push(async () => { resume.resolve(); await rejected; });
  await initializing.promise;
  process.kill(holder().pid!, "SIGKILL");
  await lost.promise;
  resume.resolve();
  await rejected;
});

it("exits a live server non-zero cleanly when its holder is killed", async () => {
  const dir = await directory();
  const provisioned = await provisionDb();
  const owner = launch(dir, "fatal", 0, provisioned.database);
  const ready = await owner.message();
  expect(ready.kind).toBe("ready");
  expect((await fetch(`http://127.0.0.1:${ready.port}/api/v2/health`)).status).toBe(200);
  const children = (await readFile(`/proc/${owner.child.pid}/task/${owner.child.pid}/children`, "utf8"))
    .trim().split(/\s+/).map(Number);
  // The runtime holder is the only child in this worker-free server.
  expect(children).toHaveLength(1);
  process.kill(children[0]!, "SIGKILL");
  await owner.exited;
  expect(owner.child.exitCode).toBe(1);
  expect(owner.child.signalCode).toBeNull();
  const next = await acquireRuntimeLock(dir);
  await next.release();
  const nextDb = await acquireDbRuntimeLock(provisioned.dbConfig);
  await nextDb.release();
});


it("fences a paused startup sweep after a new owner publishes ready media", async () => {
  const f = await fixture();
  clean.push(f.close);
  await f.piece(); // A matching durable DB permits startup recovery.
  const rel = "sheets/ownership-transfer.pdf";
  await writeFile(join(f.dir, "media", rel), "old unreferenced media");
  const holder = captureLock();
  const paused = gate(), resume = gate(), lost = gate();
  const sweep = MediaStore.prototype.sweep;
  const path = MediaStore.prototype.path;
  let sweeping = false;
  vi.spyOn(MediaStore.prototype, "sweep").mockImplementation(async function (this: MediaStore) {
    sweeping = true;
    await sweep.call(this);
  });
  vi.spyOn(MediaStore.prototype, "path").mockImplementation(async function (this: MediaStore, value: string) {
    const result = await path.call(this, value);
    if (sweeping && value === rel) {
      paused.resolve();
      await resume.promise;
    }
    return result;
  });
  const building = buildApp({
    cfg: config(process.env, { dataDir: f.dir, db: f.dbConfig }),
    workers: false,
    probeProviders: false,
    onLockLost: lost.resolve,
  });
  const rejected = expect(building).rejects.toBeInstanceOf(RuntimeLockError);
  clean.push(async () => { resume.resolve(); await rejected; });
  await paused.promise;
  process.kill(holder().pid!, "SIGKILL");
  await lost.promise;
  await holder().release(); // Local registry remains reserved until close.
  const next = await acquireRuntimeLock(f.dir);
  clean.push(() => next.release());
  await f.db.execute(
    "INSERT INTO dbo.media_assets (id, relative_path, state, kind, created_at) VALUES (@p0, @p1, 'ready', 'sheet', @p2);",
    ["new-owner-live", rel, new Date().toISOString()],
  );
  await writeFile(join(f.dir, "media", rel), "new owner live media");
  const before = await f.db.query("SELECT * FROM dbo.media_assets ORDER BY id;");
  resume.resolve();
  await rejected;
  expect(await readFile(join(f.dir, "media", rel), "utf8")).toBe("new owner live media");
  expect(await f.db.query("SELECT * FROM dbo.media_assets ORDER BY id;")).toEqual(before);
  const quarantined = await readdir(join(f.dir, "media/.orphans"), { recursive: true });
  expect(quarantined.some((entry) => entry.endsWith("ownership-transfer.pdf"))).toBe(false);
});

it.each([false, true])("aborts a live preview subprocess without catch/finally mutations (piece deleted: %s)", async (deleted) => {
  const f = await fixture();
  clean.push(f.close);
  const piece = await f.piano.create("PDF", { filename: "score.pdf", data: pdf(1) });
  const lock = await acquireRuntimeLock(f.dir);
  clean.push(() => lock.release());
  const bin = join(f.dir, "bin");
  await mkdir(bin);
  // Ignore TERM so this exercises forced process-group termination on ownership
  // loss. The marker also proves the real subprocess is running.
  await writeFile(join(bin, "pdftoppm"), `#!${process.execPath}
const fs = require('node:fs');
process.on('SIGTERM', () => {});
fs.writeFileSync(process.argv.at(-1) + '.pid', String(process.pid));
setInterval(() => {}, 1000);
`, { mode: 0o755 });
  vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
  const media = new MediaStore(f.db, f.dir, lock.signal);
  const previews = new PreviewService(f.db, media, lock.signal);
  const job = (await f.db.queryOne<{ id: string }>(
    "SELECT id FROM dbo.piece_preview_jobs WHERE piece_id = @p0;",
    [piece.id],
  ))!;
  const staging = join(f.dir, `media/sheet-previews/${piece.id}/.staging-${job.id}`);
  const rendering = previews.runNext();
  const rejected = expect(rendering).rejects.toBeInstanceOf(RuntimeLockError);
  let pid = 0;
  await vi.waitFor(async () => {
    pid = Number(await readFile(join(staging, "page-1.pid"), "utf8"));
    expect(pid).toBeGreaterThan(0);
  });
  process.kill(lock.pid!, "SIGKILL");
  await vi.waitFor(() => expect(lock.signal.aborted).toBe(true));
  await lock.release();
  const next = await acquireRuntimeLock(f.dir);
  clean.push(() => next.release());
  // A new owner can remove the piece while retaining its own files; the old
  // renderer must neither update its job nor delete the whole piece directory.
  if (deleted) await f.db.execute("DELETE FROM dbo.pieces WHERE id = @p0;", [piece.id]);
  await writeFile(join(staging, "new-owner"), "live");
  const snapshot = async () => ({
    pieces: await f.db.query("SELECT * FROM dbo.pieces ORDER BY id;"),
    jobs: await f.db.query("SELECT * FROM dbo.piece_preview_jobs ORDER BY id;"),
    pages: await f.db.query("SELECT * FROM dbo.piece_preview_pages ORDER BY piece_id, page_number;"),
    media: await f.db.query("SELECT * FROM dbo.media_assets ORDER BY id;"),
  });
  const before = await snapshot();
  await rejected;
  expect(() => process.kill(pid, 0)).toThrow();
  expect(await readFile(join(staging, "new-owner"), "utf8")).toBe("live");
  expect(await snapshot()).toEqual(before);
});

it("rejects an already aborted process signal before spawning", async () => {
  const controller = new AbortController();
  const reason = new RuntimeLockError("lost before spawn");
  controller.abort(reason);
  await expect(runProcess("/nonexistent/cadence-must-not-spawn", [], { signal: controller.signal })).rejects.toBe(reason);
});

it.each([false, true])(
  "kills a TERM-ignoring media writer on ownership abort before its delayed write (timeout grace already started: %s)",
  async (timeoutFirst) => {
    const dir = await directory();
    const staging = join(dir, "media/.staging-aborted-process");
    await mkdir(staging, { recursive: true });
    const ready = join(staging, "ready");
    const termed = join(staging, "termed");
    const delayed = join(staging, "delayed-write");
    const lost = gate();
    const lock = await acquireRuntimeLock(dir, { onLost: lost.resolve });
    clean.push(() => lock.release());
    const running = runProcess(process.execPath, ["--eval", `
      const fs = require('node:fs');
      const [ready, termed, delayed, timeoutFirst] = process.argv.slice(1);
      const writeLater = () => setTimeout(() => fs.writeFileSync(delayed, 'stale owner'), 250);
      process.on('SIGTERM', () => {
        if (timeoutFirst === 'true') writeLater();
        fs.writeFileSync(termed, 'SIGTERM received');
      });
      if (timeoutFirst !== 'true') writeLater();
      fs.writeFileSync(ready, String(process.pid));
      setInterval(() => {}, 1000);
    `, ready, termed, delayed, String(timeoutFirst)], {
      signal: lock.signal,
      timeoutMs: timeoutFirst ? 1000 : 5000,
    });
    // Capture rejection immediately, including the old timeout error, so failures
    // are reported by assertions rather than unhandled promise rejections.
    const outcome = running.then(() => undefined, (error: unknown) => error);
    clean.push(async () => {
      if (!lock.signal.aborted) process.kill(lock.pid!, "SIGKILL");
      await outcome;
    });
    let pid = 0;
    await vi.waitFor(async () => {
      pid = Number(await readFile(ready, "utf8"));
      expect(pid).toBeGreaterThan(0);
    }, { interval: 5 });
    if (timeoutFirst) {
      // The real child acknowledges SIGTERM before ownership is revoked. Its
      // write is now armed inside the ordinary 1,000 ms escalation window.
      await vi.waitFor(async () => {
        expect(await readFile(termed, "utf8")).toBe("SIGTERM received");
      }, { interval: 5, timeout: 3000 });
    }
    process.kill(lock.pid!, "SIGKILL");
    await lost.promise;
    await lock.release();
    const next = await acquireRuntimeLock(dir);
    clean.push(() => next.release());
    await writeFile(join(staging, "new-owner"), "live");
    // Observe beyond the attempted write, but well before the old grace timer.
    await new Promise((resolve) => setTimeout(resolve, 350));
    await expect(readFile(delayed)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await outcome).toBeInstanceOf(RuntimeLockError);
    expect(() => process.kill(pid, 0)).toThrow();
    expect(await readFile(join(staging, "new-owner"), "utf8")).toBe("live");
    if (!timeoutFirst) {
      await expect(readFile(termed)).rejects.toMatchObject({ code: "ENOENT" });
    }
  },
);


it.each([
  ['valid JSON', JSON.stringify({ title: "Must stay fenced" })],
  ['malformed JSON', '{"title":'],
])("rejects an admitted HTTP request with %s completed after lock loss on an injected DB", async (_label, body) => {
  const dir = await directory();
  const provisioned = await provisionDb();
  const db = await openDb(provisioned.dbConfig);
  clean.push(async () => { if (db.open) await db.close(); });
  const holder = captureLock();
  const admitted = gate(), lost = gate(), allowClose = gate();
  const system = await buildApp({
    cfg: config(process.env, { dataDir: dir, db: provisioned.dbConfig }),
    db,
    workers: false,
    probeProviders: false,
    onLockLost: lost.resolve,
  });
  // preParsing follows onRequest: admission is proven before killing the holder.
  system.app.addHook("preParsing", async (_request, _reply, payload) => {
    admitted.resolve();
    return payload;
  });
  const close = system.app.close.bind(system.app);
  vi.spyOn(system.app as { close: () => Promise<void> }, "close")
    .mockImplementation(() => allowClose.promise.then(() => close()));
  clean.push(async () => { allowClose.resolve(); await close(); });
  await system.app.listen({ host: "127.0.0.1", port: 0 });
  const port = (system.app.server.address() as { port: number }).port;
  const socket = createConnection({ host: "127.0.0.1", port });
  clean.push(async () => { socket.destroy(); });
  socket.setTimeout(5000, () => socket.destroy(new Error("HTTP response timed out")));
  let response = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk) => { response += chunk; });
  const finished = once(socket, "end");
  await once(socket, "connect");
  socket.write([
    "POST /api/v2/tasks HTTP/1.1",
    `Host: 127.0.0.1:${port}`,
    "Content-Type: application/json",
    "X-Cadence-Client-Version: 2",
    `Content-Length: ${Buffer.byteLength(body)}`,
    "Connection: close", "", "",
  ].join("\r\n") + body.slice(0, 1));
  await admitted.promise;
  process.kill(holder().pid!, "SIGKILL");
  await lost.promise;
  expect(db.open).toBe(true);
  socket.write(body.slice(1));
  await finished;
  expect(response).toMatch(/^HTTP\/1\.1 503 /);
  expect(JSON.parse(response.split("\r\n\r\n")[1]!)).toEqual({ error: "Runtime lock lost" });
  expect(await db.query("SELECT * FROM dbo.tasks;")).toEqual([]);
  expect(await db.query("SELECT * FROM dbo.task_events;")).toEqual([]);
});

it("fences direct service DB mutations after lock loss with an injected DB", async () => {
  const f = await fixture();
  clean.push(f.close);
  const holder = captureLock(), lost = gate();
  const system = await buildApp({
    cfg: config(process.env, { dataDir: f.dir, db: f.dbConfig }),
    db: f.db,
    workers: false,
    probeProviders: false,
    onLockLost: lost.resolve,
  });
  clean.push(() => system.app.close());
  const piece = await system.piano.create("Study", { filename: "score.pdf", data: pdf(1) });
  const take = await system.takes.upload(piece.id, "midi", midi, passage);
  const report = (await system.reports.enqueue("2026-01-03", "manual"))!;
  await f.db.execute("UPDATE dbo.weekly_reports SET status = 'succeeded' WHERE id = @p0;", [report]);
  const snapshot = async () => Object.fromEntries(
    await Promise.all([
      "pieces", "takes", "media_assets", "improvement_points", "weekly_reports",
      "piece_preview_jobs", "week_baselines",
    ].map(async (table) => [table, await f.db.query(`SELECT * FROM dbo.${table} ORDER BY 1;`)] as const)),
  );
  const before = await snapshot();
  process.kill(holder().pid!, "SIGKILL");
  await lost.promise;
  expect(f.db.open).toBe(true);
  const calls: Array<() => Promise<unknown>> = [
    () => system.takes.upload(piece.id, "midi", midi, passage),
    () => system.takes.commit(take.id, analysis, "unavailable_for_passage", []),
    () => system.takes.delete(take.id),
    () => system.reports.schedule(),
    () => system.reports.enqueue("2026-01-10", "manual"),
    () => system.reports.claim(),
    () => system.reports.read(report),
    () => system.previews.enqueue(piece, [1]),
  ];
  for (const call of calls) {
    await expect(Promise.resolve().then(call)).rejects.toBeInstanceOf(RuntimeLockError);
    expect(await snapshot()).toEqual(before);
  }
});
