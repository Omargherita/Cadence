import { spawn } from "node:child_process";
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
    cwd?: string;
    timeoutMs?: number;
    maxBytes?: number;
    input?: string;
    env?: NodeJS.ProcessEnv;
  } = {},
) {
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
      const timer = setTimeout(
        () => stop(new ProcessError("Process timed out", true)),
        options.timeoutMs ?? 120000,
      );
      child.stdout.on("data", (data: Buffer) => {
        stdout += data.toString();
        if (
          Buffer.byteLength(stdout) + Buffer.byteLength(stderr) >
          (options.maxBytes ?? 4_000_000)
        )
          stop(new ProcessError("Process output limit exceeded"));
      });
      child.stderr.on("data", (data: Buffer) => {
        stderr += data.toString();
        if (
          Buffer.byteLength(stdout) + Buffer.byteLength(stderr) >
          (options.maxBytes ?? 4_000_000)
        )
          stop(new ProcessError("Process output limit exceeded"));
      });
      const finish = (error?: Error) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (killer) {
          clearTimeout(killer);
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
      child.stdin.on("error", () => {});
      child.stdin.end(options.input ?? "");
    },
  );
}
