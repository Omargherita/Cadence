import { spawn } from "node:child_process";
import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";

const active = new Set<string>();
const readyMarker = "CADENCE_RUNTIME_LOCK_READY\n";

export class RuntimeLockError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "RuntimeLockError";
  }
}

export interface RuntimeLock {
  readonly dataDir: string;
  readonly held: boolean;
  readonly pid: number | undefined;
  release(): Promise<void>;
}

/** Linux kernel ownership; never unlink the lock file (including on release). */
export async function acquireRuntimeLock(
  dataDir: string,
  options?: { onLost?: () => void },
): Promise<RuntimeLock> {
  mkdirSync(dataDir, { recursive: true });
  const canonical = realpathSync(dataDir);
  if (active.has(canonical))
    throw new RuntimeLockError(`Runtime lock already held for ${canonical}`);
  active.add(canonical);
  let started = false;
  try {
    // --no-fork makes the holder itself own flock's fd. exec avoids leaving a
    // shell behind; EOF on stdin also releases ownership after parent SIGKILL.
    const holder = spawn("/usr/bin/flock", [
      "-n", "--no-fork", join(canonical, ".runtime.lock"),
      "/bin/sh", "-c", `trap '' TERM INT HUP; printf '${readyMarker}'; exec /bin/cat >/dev/null`,
    ], { stdio: ["pipe", "pipe", "pipe"] });
    started = true;
    let failure: Error | undefined;
    let acquired = false;
    let held = false;
    let releasing: Promise<void> | undefined;
    const exited = new Promise<void>((resolve) => {
      holder.once("error", (error) => { failure = error; });
      holder.once("close", () => {
        held = false;
        active.delete(canonical);
        resolve();
        if (acquired && !releasing) options?.onLost?.();
      });
    });
    // The pipe can close between release() and end() if the holder died.
    holder.stdin.on("error", () => {});
    let output = "";
    let diagnostics = "";
    holder.stderr.on("data", (chunk: Buffer) => { diagnostics += chunk.toString(); });
    await new Promise<void>((resolve, reject) => {
      holder.stdout.on("data", (chunk: Buffer) => {
        output += chunk.toString();
        if (output.includes(readyMarker)) resolve();
      });
      void exited.then(() => reject(new RuntimeLockError(
        `Could not acquire runtime lock for ${canonical}${diagnostics ? `: ${diagnostics.trim()}` : " (already held or holder exited)"}`,
        failure ? { cause: failure } : undefined,
      )));
    });
    acquired = true;
    held = true;
    return {
      dataDir: canonical,
      get held() { return held; },
      get pid() { return holder.pid; },
      release() {
        return releasing ??= (async () => {
          holder.stdin.end();
          await exited;
        })();
      },
    };
  } catch (error) {
    if (!started) active.delete(canonical);
    throw error;
  }
}
