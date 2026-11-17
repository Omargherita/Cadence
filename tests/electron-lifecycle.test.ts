import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserWindow, IpcMainInvokeEvent } from "electron";
import { createDesktopLifecycle, startServer, type Backend, type LifecycleState, type StartOptions } from "../electron/lifecycle.js";
import { createDesktopSecurity } from "../electron/security.js";
import { config } from "../server/config.js";
import { acquireRuntimeLock } from "../server/runtime-lock.js";
import { PreviewService } from "../server/features/piano/previews.js";
import { MediaStore } from "../server/features/piano/media-store.js";
import { xml } from "./helpers.js";
import { provisionTestDatabase } from "./db-provision.js";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((yes) => { resolve = yes; });
  return { promise, resolve };
}
function candidate(port: number) { return { port, close: vi.fn(async () => {}) }; }
function fixture(boot = vi.fn<(input: StartOptions) => Promise<Backend>>(async () => candidate(41001)), maxPortAttempts?: number) {
  const signals = new EventEmitter();
  const app = Object.assign(new EventEmitter(), { quit: vi.fn() });
  const window = new EventEmitter();
  const frame = { url: "" };
  const contents = { mainFrame: frame };
  const security = createDesktopSecurity({
    mainWindow: { webContents: contents } as unknown as BrowserWindow,
    recoveryDocumentUrl: "data:text/html,recovery", app: { getPath: () => tmpdir() },
    shell: { openExternal: async () => {} },
  });
  const set = vi.spyOn(security, "setActiveBackend");
  const loadApp = vi.fn(async (url: string) => { frame.url = url; });
  const loadRecovery = vi.fn(async () => { frame.url = "data:text/html,recovery"; });
  const controller = createDesktopLifecycle({ security, startServer: boot, signals, app, window, loadApp, loadRecovery, maxPortAttempts });
  cleanups.push(() => controller.shutdown().catch(() => {}));
  const headers = (port: number) => security.headersForUrl(`http://127.0.0.1:${port}/api/v2/health`, { "X-Cadence-Desktop-Token": "forged" });
  const event = { sender: contents, senderFrame: frame } as unknown as IpcMainInvokeEvent;
  return { controller, boot, signals, app, window, security, set, loadApp, loadRecovery, headers, frame, event };
}

describe("desktop lifecycle", () => {
  it("serializes startup, duplicate start, and concurrent retries through awaited closes", async () => {
    const ready = deferred<Backend>(), closing = deferred();
    const first = candidate(41001), second = candidate(41002), third = candidate(41003);
    first.close.mockImplementation(() => closing.promise);
    const boot = vi.fn<(input: StartOptions) => Promise<Backend>>()
      .mockReturnValueOnce(ready.promise).mockResolvedValueOnce(second).mockResolvedValueOnce(third);
    const f = fixture(boot);
    const started = f.controller.start(), duplicate = f.controller.start();
    const retry1 = f.controller.retry(), retry2 = f.controller.retry();
    await vi.waitFor(() => expect(boot).toHaveBeenCalledTimes(1));
    ready.resolve(first);
    await started;
    await duplicate;
    await vi.waitFor(() => expect(first.close).toHaveBeenCalledTimes(1));
    expect(boot).toHaveBeenCalledTimes(1);
    expect(f.headers(41001)).toEqual({});
    closing.resolve();
    await Promise.all([retry1, retry2]);
    expect(boot).toHaveBeenCalledTimes(3);
    expect(second.close).toHaveBeenCalledTimes(1);
    expect(f.controller.getStatus()).toMatchObject({ state: "running", generation: 3 });
    expect(f.set.mock.calls.map(([binding]) => binding.port)).toEqual([41001, 41002, 41003]);
    expect(new Set(boot.mock.calls.map(([input]) => input.token)).size).toBe(3);
  });

  it("closes a deterministically reused port before activating a fresh port", async () => {
    const first = candidate(41001), reused = candidate(41001), fresh = candidate(41002);
    const closed = deferred();
    reused.close.mockImplementation(() => closed.promise);
    const boot = vi.fn<(input: StartOptions) => Promise<Backend>>()
      .mockResolvedValueOnce(first).mockResolvedValueOnce(reused).mockResolvedValueOnce(fresh);
    const f = fixture(boot);
    await f.controller.start();
    const retry = f.controller.retry();
    await vi.waitFor(() => expect(reused.close).toHaveBeenCalledTimes(1));
    expect(boot).toHaveBeenCalledTimes(2);
    expect(f.set).toHaveBeenCalledTimes(1);
    expect(f.loadApp).toHaveBeenCalledTimes(1);
    expect(f.headers(41001)).toEqual({});
    closed.resolve();
    await retry;
    expect(f.set.mock.calls.map(([binding]) => binding.port)).toEqual([41001, 41002]);
    expect(f.headers(41001)).toEqual({});
    expect(f.headers(41002)).toEqual({ "X-Cadence-Desktop-Token": boot.mock.calls[2]![0].token });
    f.frame.url = "http://127.0.0.1:41001/";
    expect(() => f.security.assertAuthorizedIpcCaller(f.event, "cadence:get-status", [])).toThrow("Unauthorized IPC document");
  });

  it("bounds reused-port attempts without refreshing credentials", async () => {
    const first = candidate(41001), reused = candidate(41001);
    const f = fixture(vi.fn<(input: StartOptions) => Promise<Backend>>()
      .mockResolvedValueOnce(first).mockImplementation(async () => reused), 2);
    await f.controller.start();
    await f.controller.retry();
    expect(f.boot).toHaveBeenCalledTimes(3);
    expect(reused.close).toHaveBeenCalledTimes(2);
    expect(f.set).toHaveBeenCalledTimes(1);
    expect(f.controller.getStatus()).toMatchObject({ state: "error", error: expect.stringContaining("unused backend port") });
    expect(f.loadRecovery).toHaveBeenCalledTimes(1);
  });

  it("invalidates lock loss during startup and closes late completion before recovery and retry", async () => {
    const ready = deferred<Backend>(), closed = deferred();
    const orphan = candidate(41001), fresh = candidate(41002);
    orphan.close.mockImplementation(() => closed.promise);
    const f = fixture(vi.fn<(input: StartOptions) => Promise<Backend>>()
      .mockReturnValueOnce(ready.promise).mockResolvedValueOnce(fresh));
    const start = f.controller.start();
    await vi.waitFor(() => expect(f.boot).toHaveBeenCalledTimes(1));
    const g = f.controller.getStatus().generation;
    f.boot.mock.calls[0]![0].onLockLost();
    expect(f.controller.getStatus().generation).toBeGreaterThan(g);
    const retry = f.controller.retry();
    ready.resolve(orphan);
    await vi.waitFor(() => expect(orphan.close).toHaveBeenCalledTimes(1));
    expect(f.set).not.toHaveBeenCalled();
    expect(f.loadApp).not.toHaveBeenCalled();
    expect(f.loadRecovery).not.toHaveBeenCalled();
    closed.resolve();
    await start;
    await retry;
    expect(f.loadRecovery).toHaveBeenCalledTimes(1);
    expect(f.set.mock.calls.map(([binding]) => binding.port)).toEqual([41002]);
    f.boot.mock.calls[0]![0].onLockLost();
    expect(f.headers(41002)).toHaveProperty("X-Cadence-Desktop-Token");
  });

  it("ignores queued lock loss after an already queued retry starts a newer generation", async () => {
    const ready = deferred<Backend>();
    const orphan = candidate(41001), fresh = candidate(41002);
    const f = fixture(vi.fn<(input: StartOptions) => Promise<Backend>>()
      .mockReturnValueOnce(ready.promise).mockResolvedValueOnce(fresh));
    const states: LifecycleState[] = [];
    f.controller.subscribe(({ state }) => states.push(state));
    const start = f.controller.start();
    await vi.waitFor(() => expect(f.boot).toHaveBeenCalledTimes(1));
    const retry = f.controller.retry();
    f.boot.mock.calls[0]![0].onLockLost();
    ready.resolve(orphan);
    await start;
    await retry;
    // Let the lock-loss task queued after retry finish as well.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(f.controller.getStatus()).toMatchObject({ state: "running", generation: 3 });
    expect(orphan.close).toHaveBeenCalledTimes(1);
    expect(fresh.close).not.toHaveBeenCalled();
    expect(f.headers(41002)).toHaveProperty("X-Cadence-Desktop-Token");
    expect(f.loadRecovery).not.toHaveBeenCalled();
    expect(states).toEqual(["starting", "starting", "running"]);
  });

  it("ignores a discarded port candidate's lock loss during close and the next boot", async () => {
    const closing = deferred(), ready = deferred<Backend>();
    const first = candidate(41001), reused = candidate(41001), fresh = candidate(41002);
    reused.close.mockImplementation(() => closing.promise);
    const f = fixture(vi.fn<(input: StartOptions) => Promise<Backend>>()
      .mockResolvedValueOnce(first).mockResolvedValueOnce(reused).mockReturnValueOnce(ready.promise));
    await f.controller.start();
    const retry = f.controller.retry();
    await vi.waitFor(() => expect(reused.close).toHaveBeenCalledTimes(1));
    const generation = f.controller.getStatus().generation;
    f.boot.mock.calls[1]![0].onLockLost();
    expect(f.controller.getStatus().generation).toBe(generation);
    closing.resolve();
    await vi.waitFor(() => expect(f.boot).toHaveBeenCalledTimes(3));
    f.boot.mock.calls[1]![0].onLockLost();
    ready.resolve(fresh);
    await retry;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(f.controller.getStatus()).toMatchObject({ state: "running", generation });
    expect(fresh.close).not.toHaveBeenCalled();
    expect(f.loadRecovery).not.toHaveBeenCalled();
    // The winning attempt must still report its own loss.
    f.boot.mock.calls[2]![0].onLockLost();
    await vi.waitFor(() => expect(f.controller.getStatus().state).toBe("lock_lost"));
    expect(fresh.close).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("does not retry a rejected close in one retry invocation (reused candidate: %s)", async (reusedCandidate) => {
    const first = candidate(41001), reused = candidate(41001), fresh = candidate(41002);
    const rejected = reusedCandidate ? reused : first;
    rejected.close.mockRejectedValueOnce(new Error("cleanup failed once"));
    const boot = vi.fn<(input: StartOptions) => Promise<Backend>>().mockResolvedValueOnce(first);
    if (reusedCandidate) boot.mockResolvedValueOnce(reused);
    boot.mockResolvedValueOnce(fresh);
    const f = fixture(boot);
    await f.controller.start();
    await f.controller.retry();
    expect(rejected.close).toHaveBeenCalledTimes(1);
    expect(f.controller.getStatus()).toMatchObject({ state: "error", error: "cleanup failed once" });
    expect(f.loadRecovery).toHaveBeenCalledTimes(1);
    expect(f.boot).toHaveBeenCalledTimes(reusedCandidate ? 2 : 1);
    await f.controller.retry();
    expect(rejected.close).toHaveBeenCalledTimes(2);
    expect(f.controller.getStatus().state).toBe("running");
  });

  it.each([false, true])("suppresses lock-loss recovery when shutdown begins during close (rejection: %s)", async (rejectClose) => {
    const closing = deferred();
    const backend = candidate(41001);
    backend.close.mockImplementationOnce(async () => {
      await closing.promise;
      if (rejectClose) throw new Error("close failed");
    });
    const f = fixture(vi.fn(async () => backend));
    const states: LifecycleState[] = [];
    f.controller.subscribe(({ state }) => states.push(state));
    await f.controller.start();
    f.boot.mock.calls[0]![0].onLockLost();
    await vi.waitFor(() => expect(backend.close).toHaveBeenCalledTimes(1));
    const shutdown = f.controller.shutdown();
    closing.resolve();
    await shutdown;
    expect(f.loadRecovery).not.toHaveBeenCalled();
    expect(states).toEqual(["starting", "running", "shutting_down", "stopped"]);
  });

  it.each(["running", "error", "lock_lost"] as const)("emits only lifecycle transitions through %s and idempotent shutdown", async (outcome) => {
    const f = fixture();
    const states: LifecycleState[] = [f.controller.getStatus().state];
    f.controller.subscribe(({ state }) => states.push(state));
    if (outcome === "error") f.loadApp.mockRejectedValueOnce(new Error("navigation failed"));
    await f.controller.start();
    if (outcome === "lock_lost") {
      f.boot.mock.calls[0]![0].onLockLost();
      await vi.waitFor(() => expect(f.loadRecovery).toHaveBeenCalledTimes(1));
    }
    const shutdown = f.controller.shutdown();
    expect(f.controller.shutdown()).toBe(shutdown);
    await shutdown;
    await f.controller.dispose();
    await f.controller.retry();
    expect(states).toEqual([
      "idle", "starting", ...(outcome === "lock_lost" ? ["running", "lock_lost"] : [outcome]),
      "shutting_down", "stopped",
    ]);
  });

  it("clears lost credentials immediately and awaits lost teardown before Retry", async () => {
    const closed = deferred();
    const first = candidate(41001), fresh = candidate(41002);
    first.close.mockImplementation(() => closed.promise);
    const f = fixture(vi.fn<(input: StartOptions) => Promise<Backend>>()
      .mockResolvedValueOnce(first).mockResolvedValueOnce(fresh));
    await f.controller.start();
    f.boot.mock.calls[0]![0].onLockLost();
    expect(f.headers(41001)).toEqual({});
    const retry = f.controller.retry();
    await vi.waitFor(() => expect(first.close).toHaveBeenCalledTimes(1));
    expect(f.boot).toHaveBeenCalledTimes(1);
    expect(f.loadRecovery).not.toHaveBeenCalled();
    closed.resolve();
    await retry;
    expect(f.loadRecovery).toHaveBeenCalledTimes(1);
    expect(f.headers(41001)).toEqual({});
    expect(f.headers(41002)).toHaveProperty("X-Cadence-Desktop-Token");
  });

  it("awaits failed startup cleanup before retry and rejects the stale origin", async () => {
    const closed = deferred();
    const first = candidate(41001), fresh = candidate(41002);
    first.close.mockImplementation(() => closed.promise);
    const f = fixture(vi.fn<(input: StartOptions) => Promise<Backend>>()
      .mockResolvedValueOnce(first).mockResolvedValueOnce(fresh));
    f.loadApp.mockRejectedValueOnce(new Error("navigation failed"));
    const start = f.controller.start();
    await vi.waitFor(() => expect(first.close).toHaveBeenCalledTimes(1));
    const retry = f.controller.retry();
    expect(f.boot).toHaveBeenCalledTimes(1);
    closed.resolve();
    await start;
    await retry;
    expect(f.loadRecovery).toHaveBeenCalledTimes(1);
    expect(f.headers(41001)).toEqual({});
    expect(f.controller.getStatus().state).toBe("running");
  });

  it("retains a failed close and requires successful cleanup before retry", async () => {
    const first = candidate(41001), fresh = candidate(41002);
    first.close.mockRejectedValueOnce(new Error("cleanup failed"));
    const f = fixture(vi.fn<(input: StartOptions) => Promise<Backend>>()
      .mockResolvedValueOnce(first).mockResolvedValueOnce(fresh));
    await f.controller.start();
    f.boot.mock.calls[0]![0].onLockLost();
    await vi.waitFor(() => expect(f.controller.getStatus().state).toBe("lock_lost"));
    await f.controller.retry();
    expect(first.close).toHaveBeenCalledTimes(2);
    expect(f.controller.getStatus().state).toBe("running");
  });

  it("handles close during startup and prevents queued retry", async () => {
    const ready = deferred<Backend>(), closed = deferred();
    const orphan = candidate(41001);
    orphan.close.mockImplementation(() => closed.promise);
    const f = fixture(vi.fn<(input: StartOptions) => Promise<Backend>>().mockReturnValue(ready.promise));
    const start = f.controller.start();
    await vi.waitFor(() => expect(f.boot).toHaveBeenCalledTimes(1));
    const event = { preventDefault: vi.fn() };
    f.window.emit("close", event);
    const shutdown = f.controller.shutdown();
    expect(f.controller.shutdown()).toBe(shutdown);
    const retry = f.controller.retry();
    ready.resolve(orphan);
    await vi.waitFor(() => expect(orphan.close).toHaveBeenCalledTimes(1));
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(f.set).not.toHaveBeenCalled();
    expect(f.app.quit).not.toHaveBeenCalled();
    closed.resolve();
    await Promise.all([start, shutdown, retry]);
    expect(f.app.quit).toHaveBeenCalledOnce();
    expect(f.boot).toHaveBeenCalledTimes(1);
    expect(f.controller.getStatus().state).toBe("stopped");
  });

  it.each(["before-quit", "SIGINT", "SIGTERM"])("awaits active work before quit on %s and disposes listeners", async (trigger) => {
    const work = deferred();
    const backend = candidate(41001);
    backend.close.mockImplementation(() => work.promise);
    const f = fixture(vi.fn(async () => backend));
    const subscriber = vi.fn();
    f.controller.subscribe(subscriber);
    const removed = vi.fn();
    f.controller.subscribe(removed)();
    await f.controller.start();
    if (trigger === "before-quit") f.app.emit(trigger, { preventDefault: vi.fn() });
    else f.signals.emit(trigger);
    f.signals.emit("SIGTERM");
    await vi.waitFor(() => expect(backend.close).toHaveBeenCalledTimes(1));
    expect(f.app.quit).not.toHaveBeenCalled();
    expect(f.headers(41001)).toEqual({});
    work.resolve();
    await f.controller.shutdown();
    expect(f.app.quit).toHaveBeenCalledOnce();
    expect(f.signals.listenerCount("SIGINT")).toBe(0);
    expect(f.signals.listenerCount("SIGTERM")).toBe(0);
    expect(f.app.listenerCount("before-quit")).toBe(0);
    expect(f.window.listenerCount("close")).toBe(0);
    expect(removed).not.toHaveBeenCalled();
    expect(subscriber.mock.calls.map(([status]) => status.state)).toEqual(["starting", "running", "shutting_down", "stopped"]);
    const calls = subscriber.mock.calls.length;
    await f.controller.dispose();
    await f.controller.retry();
    expect(subscriber).toHaveBeenCalledTimes(calls);
    expect(f.boot).toHaveBeenCalledTimes(1);
  });

  it("blocks quit if cleanup rejects", async () => {
    const backend = candidate(41001);
    backend.close.mockRejectedValue(new Error("still busy"));
    const f = fixture(vi.fn(async () => backend));
    await f.controller.start();
    f.app.emit("before-quit", { preventDefault: vi.fn() });
    await expect(f.controller.shutdown()).rejects.toThrow("still busy");
    expect(f.app.quit).not.toHaveBeenCalled();
    expect(f.headers(41001)).toEqual({});
  });

  it("boots the real adapter with token auth and releases the runtime lock on close", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cadence-lifecycle-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const provisioned = await provisionTestDatabase();
    cleanups.push(() => provisioned.cleanup());
    const backend = await startServer({ token: "desktop-token", onLockLost: vi.fn() }, {
      cfg: config(process.env, { dataDir: dir, host: "0.0.0.0", port: 5006, allowedHosts: ["evil.example"], db: provisioned.dbConfig }),
      workers: false, probeProviders: false,
    });
    cleanups.push(() => backend.close());
    expect(backend.port).toBeGreaterThan(0);
    expect((await fetch(`http://127.0.0.1:${backend.port}/api/v2/health`)).status).toBe(401);
    const response = await fetch(`http://127.0.0.1:${backend.port}/api/v2/health`, {
      headers: { "X-Cadence-Desktop-Token": "desktop-token" },
    });
    expect(await response.json()).toEqual({ ok: true, version: 2 });
    await backend.close();
    const lock = await acquireRuntimeLock(dir);
    await lock.release();
    const replacement = await startServer({ token: "replacement", onLockLost: vi.fn() }, {
      cfg: config(process.env, { dataDir: dir, db: provisioned.dbConfig }), workers: false, probeProviders: false,
    });
    await replacement.close();
  });
  it("waits for real in-flight worker cleanup before quit and releases database ownership", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cadence-lifecycle-work-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const provisioned = await provisionTestDatabase();
    cleanups.push(() => provisioned.cleanup());
    const entered = deferred(), work = deferred();
    const worker = vi.spyOn(PreviewService.prototype, "runNext").mockImplementation(async () => {
      entered.resolve();
      await work.promise;
      return false;
    });
    cleanups.push(async () => { work.resolve(); worker.mockRestore(); });
    const signals = new EventEmitter();
    const app = Object.assign(new EventEmitter(), { quit: vi.fn() });
    const lifecycle = createDesktopLifecycle({
      security: { setActiveBackend() {}, clearActiveBackend() {} },
      loadApp: async () => {}, loadRecovery: async () => {}, app, signals,
      buildOptions: { cfg: config(process.env, { dataDir: dir, db: provisioned.dbConfig }), probeProviders: false },
    });
    cleanups.push(async () => { work.resolve(); await lifecycle.shutdown(); });
    await lifecycle.start();
    expect(lifecycle.getStatus().state).toBe("running");
    await entered.promise;
    app.emit("before-quit", { preventDefault: vi.fn() });
    // A kernel ownership probe proves close is still waiting on the real worker.
    await expect(acquireRuntimeLock(dir)).rejects.toThrow();
    expect(app.quit).not.toHaveBeenCalled();
    work.resolve();
    await lifecycle.shutdown();
    expect(app.quit).toHaveBeenCalledOnce();
    const lock = await acquireRuntimeLock(dir);
    await lock.release();
    worker.mockRestore();
  });

  it("closes promptly even when an idle or preconnect TCP socket stays open", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cadence-lifecycle-socket-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const provisioned = await provisionTestDatabase();
    cleanups.push(() => provisioned.cleanup());
    const { createConnection } = await import("node:net");
    const backend = await startServer({ token: "desktop-token", onLockLost: vi.fn() }, {
      cfg: config(process.env, { dataDir: dir, db: provisioned.dbConfig }), workers: false, probeProviders: false,
    });
    cleanups.push(() => backend.close().catch(() => {}));
    const socket = createConnection({ host: "127.0.0.1", port: backend.port });
    cleanups.push(async () => { socket.destroy(); });
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", () => resolve());
      socket.once("error", reject);
    });
    const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    const startedAt = Date.now();
    await backend.close();
    await closed;
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    const lock = await acquireRuntimeLock(dir);
    await lock.release();
  });

  it("retains runtime ownership and database until an in-flight HTTP media deletion finishes past the 1s socket reaper", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cadence-lifecycle-http-drain-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const provisioned = await provisionTestDatabase();
    cleanups.push(() => provisioned.cleanup());
    const backend = await startServer({ token: "desktop-token", onLockLost: vi.fn() }, {
      cfg: config(process.env, { dataDir: dir, db: provisioned.dbConfig }), workers: false, probeProviders: false,
    });
    cleanups.push(() => backend.close().catch(() => {}));
    const headers = {
      "x-cadence-desktop-token": "desktop-token",
      "x-cadence-client-version": "2",
    };
    const form = new FormData();
    form.append("title", "In-flight delete piece");
    form.append("file", new Blob([xml], { type: "application/xml" }), "score.musicxml");
    const created = await fetch(`http://127.0.0.1:${backend.port}/api/v2/pieces`, {
      method: "POST",
      headers,
      body: form,
    });
    expect(created.status).toBe(201);
    const piece = await created.json() as { id: string };

    const entered = deferred();
    const gate = deferred();
    const originalRemove = MediaStore.prototype.remove;
    const removeSpy = vi.spyOn(MediaStore.prototype, "remove").mockImplementation(async function (this: MediaStore, id: string) {
      entered.resolve();
      await gate.promise;
      return await originalRemove.call(this, id);
    });
    cleanups.push(async () => { gate.resolve(); removeSpy.mockRestore(); });

    const deletion = fetch(`http://127.0.0.1:${backend.port}/api/v2/pieces/${piece.id}`, {
      method: "DELETE",
      headers,
    });
    await entered.promise;

    let closed = false;
    const closing = backend.close().then(() => { closed = true; });
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    expect(closed).toBe(false);
    await expect(acquireRuntimeLock(dir)).rejects.toThrow();

    gate.resolve();
    const deleteResponse = await deletion;
    expect(deleteResponse.ok).toBe(true);
    await closing;
    removeSpy.mockRestore();
    const lock = await acquireRuntimeLock(dir);
    await lock.release();
  });

});
