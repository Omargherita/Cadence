import { resolve, isAbsolute } from "node:path";
import { homedir } from "node:os";
export function validateSqliteBindingPath(path: string | undefined): void {
  if (path !== undefined &&
      (typeof path !== "string" || !path.trim() || !isAbsolute(path) || path.includes("~")))
    throw new Error("sqliteBindingPath must be an absolute non-empty path with no ~");
}

export function config(
  env: NodeJS.ProcessEnv = process.env,
  overrides: { sqliteBindingPath?: string } = {},
) {
  validateSqliteBindingPath(overrides.sqliteBindingPath);
  const dataDir =
    env.CADENCE_DATA_DIR ?? resolve(homedir(), ".local/share/cadence/v2");
  const python =
    env.CADENCE_PYTHON_BIN ?? resolve(dataDir, "analyzer-venv/bin/python");
  if (
    !isAbsolute(dataDir) ||
    !isAbsolute(python) ||
    dataDir.includes("~") ||
    python.includes("~")
  )
    throw new Error("Runtime paths must be absolute");
  return {
    ...overrides,
    dataDir,
    python,
    tz: env.CADENCE_TZ ?? "Asia/Amman",
    port: Number(env.CADENCE_PORT ?? 5006),
    host: env.CADENCE_HOST ?? "127.0.0.1",
    allowedHosts: (env.CADENCE_ALLOWED_HOSTS ??
      (env.NODE_ENV === "development"
        ? "localhost:5173,127.0.0.1:5173,[::1]:5173"
        : ""))
      .split(",")
      .map((host) => host.trim())
      .filter(Boolean),
    analyzer: resolve("analyzer/analyze.py"),
    clientDir: resolve("client/dist"),
  };
}
export type Config = ReturnType<typeof config>;
