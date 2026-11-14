import { assertSignalOwned, RuntimeLockError } from "../runtime-lock.js";
import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
export class ProcessError extends Error {
  constructor(
    message: string,
    public transient = false,
  ) {
    super(message);
  }
}
export async function runProcess(
  command: string,
  args: string[],
  options: {
    signal?: AbortSignal;
    cwd?: string;
    timeoutMs?: number;
    maxBytes?: number;
    input?: string;
    env?: NodeJS.ProcessEnv;
  } = {},
) {
  assertSignalOwned(options.signal);
  return await new Promise<{ stdout: string; stderr: string }>(
    (resolve, reject) => {
      const child = spawn(command, args, {
        cwd: options.cwd,
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
        env: options.env ?? { ...process.env },
      });
      let stdout = "",
        stderr = "",
        done = false,
        termination: Error | undefined;
      let killer: NodeJS.Timeout | undefined;
      const stdoutDecoder = new StringDecoder("utf8");
      const stderrDecoder = new StringDecoder("utf8");
      let stdoutBytes = 0, stderrBytes = 0;
      const group = (signal: NodeJS.Signals) => {
        if (child.pid)
          try {
            process.kill(-child.pid, signal);
          } catch {}
      };
      const stop = (err: Error) => {
        if (termination) return;
        termination = err;
        group("SIGTERM");
        killer = setTimeout(() => group("SIGKILL"), 1000);
      };
      const abort = () => {
        // Ownership loss must override an ordinary termination already in its
        // grace period: the process can still mutate shared files until killed.
        termination = options.signal?.reason instanceof Error
          ? options.signal.reason : new RuntimeLockError("Runtime lock lost");
        clearTimeout(killer);
        killer = undefined;
        group("SIGKILL");
      };
      options.signal?.addEventListener("abort", abort, { once: true });
      if (options.signal?.aborted) abort();
      const timer = setTimeout(
        () => stop(new ProcessError("Process timed out", true)),
        options.timeoutMs ?? 120000,
      );
      child.stdout.on("data", (data: Buffer) => {
        stdoutBytes += data.length;
        stdout += stdoutDecoder.write(data);
        if (
          stdoutBytes + stderrBytes >
          (options.maxBytes ?? 4_000_000)
        )
          stop(new ProcessError("Process output limit exceeded"));
      });
      child.stderr.on("data", (data: Buffer) => {
        stderrBytes += data.length;
        stderr += stderrDecoder.write(data);
        if (
          stdoutBytes + stderrBytes >
          (options.maxBytes ?? 4_000_000)
        )
          stop(new ProcessError("Process output limit exceeded"));
      });
      const finish = (error?: Error) => {
        if (done) return;
        done = true;
        options.signal?.removeEventListener("abort", abort);
        stdout += stdoutDecoder.end();
        stderr += stderrDecoder.end();
        clearTimeout(timer);
        if (killer) {
          clearTimeout(killer);
          killer = undefined;
          group("SIGKILL");
        }
        if (error) reject(error);
        else resolve({ stdout, stderr });
      };
      child.on("error", (e) => finish(e));
      child.on("close", (code) =>
        finish(
          termination ??
            (code === 0
              ? undefined
              : new ProcessError(
                  `${command} exited ${code}: ${stderr.slice(-1500)}`,
                  /429|rate.limit|503|temporar|overload|timeout/i.test(stderr),
                )),
        ),
      );
      // A CLI may exit or close stdin before consuming a large prompt. Keep
      // stream errors (including EPIPE) handled and let its exit/timeout decide
      // the result, so process-group cleanup still runs normally.
      child.stdin.on("error", () => {});
      child.stdin.end(options.input ?? "");
    },
  );
}
