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

export interface DbConfig {
  server: string;
  port: number;
  database: string;
  user: string;
  password: string;
  encrypt: boolean;
  trustServerCertificate: boolean;
  connectionTimeoutMs: number;
  requestTimeoutMs: number;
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
  db: DbConfig;
  desktopToken?: string;
  sqliteBindingPath?: string;
}

function parseNonEmptyDbString(raw: string | undefined, fallback: string, key: string): string {
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (!trimmed) throw new Error(`${key} must be a non-empty string`);
  return trimmed;
}

function parseDbPort(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed))
    throw new Error("CADENCE_DB_PORT must be an integer between 1 and 65535");
  const port = Number(trimmed);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535)
    throw new Error("CADENCE_DB_PORT must be an integer between 1 and 65535");
  return port;
}

function parseDbBoolean(raw: string | undefined, fallback: boolean, key: string): boolean {
  if (raw === undefined) return fallback;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true") return true;
  if (normalized === "false") return false;
  throw new Error(`${key} must be "true" or "false"`);
}

function parseDbPositiveInt(raw: string | undefined, fallback: number, key: string): number {
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed))
    throw new Error(`${key} must be a positive integer`);
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new Error(`${key} must be a positive integer`);
  return value;
}

function parseDbConfig(env: NodeJS.ProcessEnv): DbConfig {
  return {
    server: parseNonEmptyDbString(env.CADENCE_DB_SERVER, "127.0.0.1", "CADENCE_DB_SERVER"),
    port: parseDbPort(env.CADENCE_DB_PORT, 1433),
    database: parseNonEmptyDbString(env.CADENCE_DB_DATABASE, "cadence", "CADENCE_DB_DATABASE"),
    user: parseNonEmptyDbString(env.CADENCE_DB_USER, "cadence", "CADENCE_DB_USER"),
    password: env.CADENCE_DB_PASSWORD ?? "",
    encrypt: parseDbBoolean(env.CADENCE_DB_ENCRYPT, true, "CADENCE_DB_ENCRYPT"),
    trustServerCertificate: parseDbBoolean(
      env.CADENCE_DB_TRUST_SERVER_CERTIFICATE,
      false,
      "CADENCE_DB_TRUST_SERVER_CERTIFICATE",
    ),
    connectionTimeoutMs: parseDbPositiveInt(
      env.CADENCE_DB_CONNECTION_TIMEOUT_MS,
      15000,
      "CADENCE_DB_CONNECTION_TIMEOUT_MS",
    ),
    requestTimeoutMs: parseDbPositiveInt(
      env.CADENCE_DB_REQUEST_TIMEOUT_MS,
      30000,
      "CADENCE_DB_REQUEST_TIMEOUT_MS",
    ),
  };
}

export function validateDbConfig(db: DbConfig): void {
  if (!db || typeof db !== "object") throw new Error("db config must be an object");
  if (typeof db.server !== "string" || !db.server.trim())
    throw new Error("db.server must be a non-empty string");
  if (typeof db.database !== "string" || !db.database.trim())
    throw new Error("db.database must be a non-empty string");
  if (typeof db.user !== "string" || !db.user.trim())
    throw new Error("db.user must be a non-empty string");
  if (typeof db.password !== "string")
    throw new Error("db.password must be a string");
  if (typeof db.port !== "number" || !Number.isSafeInteger(db.port) || db.port < 1 || db.port > 65535)
    throw new Error("db.port must be an integer between 1 and 65535");
  if (typeof db.encrypt !== "boolean")
    throw new Error("db.encrypt must be a boolean");
  if (typeof db.trustServerCertificate !== "boolean")
    throw new Error("db.trustServerCertificate must be a boolean");
  if (
    typeof db.connectionTimeoutMs !== "number" ||
    !Number.isSafeInteger(db.connectionTimeoutMs) ||
    db.connectionTimeoutMs <= 0
  )
    throw new Error("db.connectionTimeoutMs must be a positive integer");
  if (
    typeof db.requestTimeoutMs !== "number" ||
    !Number.isSafeInteger(db.requestTimeoutMs) ||
    db.requestTimeoutMs <= 0
  )
    throw new Error("db.requestTimeoutMs must be a positive integer");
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
    db: parseDbConfig(env),
    ...overrides,
  };
  validateSqliteBindingPath(cfg.sqliteBindingPath);
  validateDbConfig(cfg.db);
  for (const path of [cfg.dataDir, cfg.python, cfg.analyzer, cfg.clientDir])
    if (!isAbsolute(path) || path.includes("~"))
      throw new Error("Runtime paths must be absolute with no ~");
  return cfg;
}
