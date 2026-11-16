import { resolve, isAbsolute, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
export { loadDesktopRuntimeEnv } from "./desktop-env.js";
import { loadDesktopRuntimeEnv } from "./desktop-env.js";

export function validateSqliteBindingPath(path: string | undefined): void {
  if (path !== undefined &&
      (typeof path !== "string" || !path.trim() || !isAbsolute(path) || path.includes("~")))
    throw new Error("sqliteBindingPath must be an absolute non-empty path with no ~");
}

export function resolvePackageRoot(moduleUrl = import.meta.url): string {
  const parent = dirname(dirname(fileURLToPath(moduleUrl)));
  return ["dist", "dist-electron"].includes(basename(parent)) ? dirname(parent) : parent;
}

export interface Config {
  dataDir: string;
  python: string;
  tz: string;
  port: number;
  host: string;
  allowedHosts: string[];
  analyzer: string;
  clientDir: string;
  desktopToken?: string;
  sqliteBindingPath?: string;
}

export function config(
  env: NodeJS.ProcessEnv = process.env,
  overrides: Partial<Config> = {},
): Config {
  env = loadDesktopRuntimeEnv(env);
  const root = resolvePackageRoot();
  const dataDir = overrides.dataDir ?? env.CADENCE_DATA_DIR!;
  const cfg: Config = {
    dataDir,
    python: env.CADENCE_PYTHON_BIN!,
    tz: env.CADENCE_TZ!,
    port: Number(env.CADENCE_PORT ?? 5006),
    host: env.CADENCE_HOST ?? "127.0.0.1",
    allowedHosts: (env.CADENCE_ALLOWED_HOSTS ??
      (env.NODE_ENV === "development"
        ? "localhost:5173,127.0.0.1:5173,[::1]:5173"
        : ""))
      .split(",").map((host) => host.trim()).filter(Boolean),
    analyzer: resolve(root, "analyzer/analyze.py"),
    clientDir: resolve(root, "client/dist"),
    ...overrides,
  };
  validateSqliteBindingPath(cfg.sqliteBindingPath);
  for (const path of [cfg.dataDir, cfg.python, cfg.analyzer, cfg.clientDir])
    if (!isAbsolute(path) || path.includes("~"))
      throw new Error("Runtime paths must be absolute with no ~");
  return cfg;
}
