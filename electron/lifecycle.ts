import { randomBytes } from "node:crypto";
import type { EventEmitter } from "node:events";
import { buildApp, type BuildOptions } from "../server/app.js";
import { config } from "../server/config.js";
import type { BackendBinding } from "./security.js";

export type LifecycleState = "idle" | "starting" | "running" | "error" | "lock_lost" | "shutting_down" | "stopped";
export interface LifecycleStatus {
  state: LifecycleState;
  generation: number;
  error?: string;
}
export interface Backend {
  port: number;
  /** Must resolve only after HTTP, workers, SQL Server pool and the runtime lock are closed. */
  close(): Promise<void>;
}
export interface StartOptions {
  token: string;
  onLockLost(): void;
}

/** Desktop boot deliberately has no CLI signal handlers or process.exit calls. */
export async function startServer(options: StartOptions, buildOptions: BuildOptions = {}): Promise<Backend> {
  const cfg = config(buildOptions.env, {
    ...buildOptions.cfg, host: "127.0.0.1", port: 0, allowedHosts: [], desktopToken: options.token,
  });
  const { app } = await buildApp({ ...buildOptions, cfg, desktopToken: options.token, onLockLost: options.onLockLost });
  try {
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    if (!address || typeof address === "string") throw new Error("Backend did not bind a TCP port");
    return { port: address.port, close: () => app.close() };
  } catch (error) {
    await app.close();
    throw error;
  }
}

type Events = Pick<EventEmitter, "on" | "removeListener">;
export interface LifecycleOptions {
  security: { setActiveBackend(binding: BackendBinding): void; clearActiveBackend(): void };
  loadApp(url: string): Promise<unknown>;
  loadRecovery(status: Readonly<LifecycleStatus>): Promise<unknown>;
  startServer?: (options: StartOptions) => Promise<Backend>;
  buildOptions?: BuildOptions;
  maxPortAttempts?: number;
  app?: Events & { quit(): void };
  window?: Events;
  signals?: Events;
}

/** All resource mutations share one queue. Invalidation is synchronous, even while boot awaits. */
export function createDesktopLifecycle(options: LifecycleOptions) {
  const maxAttempts = options.maxPortAttempts ?? 16;
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) throw new Error("Invalid maxPortAttempts");
  const boot = options.startServer ?? ((input) => startServer(input, options.buildOptions));
  const activatedPorts = new Set<number>();
  const subscribers = new Set<(status: Readonly<LifecycleStatus>) => void>();
  const detach: (() => void)[] = [];
  let generation = 0;
  let state: LifecycleState = "idle";
  let failure: string | undefined;
  let backend: Backend | undefined;
  let tail: Promise<void> = Promise.resolve();
  let stopping = false;
  let shutdownPromise: Promise<void> | undefined;
  let quitPromise: Promise<void> | undefined;
  let allowQuit = false;

  const status = (): Readonly<LifecycleStatus> => Object.freeze({ state, generation, ...(failure ? { error: failure } : {}) });
  function transition(next: LifecycleState, error?: unknown) {
    state = next;
    failure = error === undefined ? undefined : error instanceof Error ? error.message : String(error);
    for (const subscriber of subscribers) {
      // A status consumer must not interrupt cleanup or backend ownership changes.
      try { subscriber(status()); } catch { /* Consumer owns its errors. */ }
    }
  }
  function enqueue(work: () => Promise<void>): Promise<void> {
    const result = tail.then(work);
    tail = result.catch(() => {});
    return result;
  }
  async function stopBackend() {
    options.security.clearActiveBackend();
    if (!backend) return;
    await backend.close();
    // Retain the backend on close failure, so Retry cannot skip its cleanup.
    backend = undefined;
  }
  function lockLost(g: number) {
    if (stopping || g !== generation) return;
    const lossGeneration = ++generation;
    options.security.clearActiveBackend();
    void enqueue(async () => {
      if (stopping || lossGeneration !== generation) return;
      try {
        await stopBackend();
        if (stopping || lossGeneration !== generation) return;
        transition("lock_lost");
      } catch (error) {
        if (stopping || lossGeneration !== generation) return;
        transition("lock_lost", error);
      }
      if (stopping || lossGeneration !== generation) return;
      await options.loadRecovery(status());
    }).catch(() => {});
  }
  async function startup() {
    if (stopping) return;
    const g = ++generation;
    const stale = () => stopping || g !== generation;
    let needsCleanup = false;
    try {
      await stopBackend();
      if (stale()) return;
      transition("starting");
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        if (stale()) return;
        const token = randomBytes(32).toString("hex");
        let attemptActive = true;
        backend = await boot({ token, onLockLost: () => { if (attemptActive) lockLost(g); } });
        needsCleanup = true;
        if (stale()) { attemptActive = false; needsCleanup = false; await stopBackend(); return; }
        if (!Number.isInteger(backend.port) || backend.port < 1 || backend.port > 65535)
          throw new Error("Invalid backend port");
        if (activatedPorts.has(backend.port)) {
          attemptActive = false;
          needsCleanup = false;
          await stopBackend();
          if (stale()) return;
          transition("starting");
          continue;
        }
        const port = backend.port;
        // Reserve before calling consumers: a failed load must never permit port reuse.
        activatedPorts.add(port);
        options.security.setActiveBackend({ port, token });
        if (stale()) { attemptActive = false; needsCleanup = false; await stopBackend(); return; }
        await options.loadApp(`http://127.0.0.1:${port}/`);
        if (stale()) { attemptActive = false; needsCleanup = false; await stopBackend(); return; }
        transition("running");
        return;
      }
      throw new Error("Unable to allocate a previously unused backend port");
    } catch (error) {
      let cause = error;
      if (needsCleanup) {
        try { await stopBackend(); } catch (cleanupError) { cause = new AggregateError([error, cleanupError], "Backend cleanup failed"); }
      }
      if (stale()) return;
      transition("error", cause);
      await options.loadRecovery(status());
    }
  }
  function shutdown(): Promise<void> {
    if (shutdownPromise) return shutdownPromise;
    stopping = true;
    ++generation;
    options.security.clearActiveBackend();
    shutdownPromise = enqueue(async () => {
      transition("shutting_down");
      await stopBackend();
      transition("stopped");
      for (const remove of detach.splice(0)) remove();
      subscribers.clear();
    });
    return shutdownPromise;
  }
  function requestQuit() {
    if (quitPromise) return;
    quitPromise = shutdown().then(() => {
      allowQuit = true;
      options.app?.quit();
    });
    // Failed cleanup blocks quit; callers can also observe shutdown()'s rejection.
    void quitPromise.catch(() => {});
  }
  function listen(emitter: Events, event: string, listener: (...args: any[]) => void) {
    emitter.on(event, listener);
    detach.push(() => { emitter.removeListener(event, listener); });
  }
  const preventQuit = (event: { preventDefault(): void }) => {
    if (allowQuit) return;
    event.preventDefault();
    requestQuit();
  };
  if (options.app) listen(options.app, "before-quit", preventQuit);
  if (options.window) listen(options.window, "close", preventQuit);
  const signals = options.signals ?? process;
  listen(signals, "SIGINT", requestQuit);
  listen(signals, "SIGTERM", requestQuit);

  return {
    getStatus: status,
    start: () => enqueue(async () => { if (state === "idle") await startup(); }),
    retry: () => enqueue(startup),
    shutdown,
    dispose: shutdown,
    subscribe(listener: (status: Readonly<LifecycleStatus>) => void) {
      if (!stopping) subscribers.add(listener);
      return () => { subscribers.delete(listener); };
    },
  };
}
