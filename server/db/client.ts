import { EventEmitter } from "node:events";
import sql from "mssql";
import * as tedious from "tedious";
import { validateDbConfig, type DbConfig } from "../config.js";
import { assertSignalOwned, RuntimeLockError } from "../runtime-lock.js";
import { runMigrations } from "./schema.js";

export { assertSignalOwned, RuntimeLockError };

export type DbSignalFence = AbortSignal | { signal?: AbortSignal };

export interface DbExecutor {
  query<T = Record<string, unknown>>(
    sqlText: string,
    params?: readonly unknown[],
    signal?: DbSignalFence,
  ): Promise<T[]>;
  queryOne<T = Record<string, unknown>>(
    sqlText: string,
    params?: readonly unknown[],
    signal?: DbSignalFence,
  ): Promise<T | undefined>;
  execute(
    sqlText: string,
    params?: readonly unknown[],
    signal?: DbSignalFence,
  ): Promise<{ rowsAffected: number }>;
}

export interface DbTransactionOptions {
  signal?: AbortSignal;
  beforeCommit?: () => Promise<void>;
}

export interface Db extends DbExecutor {
  readonly open: boolean;
  readonly target: {
    server: string;
    port: number;
    database: string;
  };
  transaction<T>(
    fn: (tx: DbExecutor) => Promise<T>,
    opts?: DbTransactionOptions,
  ): Promise<T>;
  close(): Promise<void>;
}

export interface OpenMssqlDbOptions {
  skipMigrations?: boolean;
  onPoolError?: (error: Error) => void;
}

export interface DbRuntimeLock {
  readonly signal: AbortSignal;
  readonly resource: string;
  readonly server: string;
  readonly port: number;
  readonly database: string;
  readonly held: boolean;
  release(): Promise<void>;
}

export interface DbRuntimeLockOptions {
  resource?: string;
  onLost?: () => void;
  heartbeatMs?: number;
}

const MIN_SQL_INT = -2147483648;
const MAX_SQL_INT = 2147483647;
const MIN_SQL_BIGINT = -9223372036854775808n;
const MAX_SQL_BIGINT = 9223372036854775807n;
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

export const now = (): string => new Date().toISOString();

function requireCredentials(cfg: DbConfig): void {
  validateDbConfig(cfg);
  if (!cfg.password.trim()) {
    throw new Error("db.password must be a non-empty string");
  }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const PASSWORD_ASSIGNMENT_RE = /\b(password|pwd)\s*=\s*(?:['"][^'"]*['"]|[^;\r\n\s]+)/gi;
const PASSWORD_ASSIGNMENT_TEST_RE = /\b(password|pwd)\s*=\s*(?:['"][^'"]*['"]|[^;\r\n\s]+)/i;

function getPasswordVariants(cfg: DbConfig): string[] {
  if (cfg.password.length === 0) return [];
  const variants = [cfg.password];
  const encoded = encodeURIComponent(cfg.password);
  if (encoded !== cfg.password && encoded.length > 0) {
    variants.push(encoded);
  }
  variants.sort((a, b) => b.length - a.length);
  return variants;
}

function scrubCredentials(text: string, cfg: DbConfig): string {
  let out = text;
  for (const secret of getPasswordVariants(cfg)) {
    out = out.replace(new RegExp(escapeRegExp(secret), "g"), "[REDACTED]");
  }
  out = out.replace(PASSWORD_ASSIGNMENT_RE, "$1=[REDACTED]");
  return out;
}

function containsCredentials(text: string | undefined, cfg: DbConfig): boolean {
  if (!text) return false;
  for (const secret of getPasswordVariants(cfg)) {
    if (text.includes(secret)) return true;
  }
  if (PASSWORD_ASSIGNMENT_TEST_RE.test(text)) return true;
  return false;
}

const MAX_SANITIZE_DEPTH = 16;

const KNOWN_OBJECT_ERROR_KEYS = [
  "message",
  "stack",
  "cause",
  "originalError",
  "errors",
  "precedingErrors",
] as const;

const EXTRA_ERROR_KEYS = [
  "originalError",
  "errors",
  "precedingErrors",
  "code",
  "number",
  "state",
  "class",
  "lineNumber",
  "procName",
] as const;

const HANDLED_ERROR_CORE_KEYS = new Set<string>(["message", "stack", "cause", "name"]);

function safeReadProp(obj: object, key: string): { present: boolean; value: unknown } {
  try {
    const own = Object.prototype.hasOwnProperty.call(obj, key);
    const value = (obj as Record<string, unknown>)[key];
    if (own || value !== undefined) {
      return { present: true, value };
    }
    return { present: false, value: undefined };
  } catch {
    return { present: false, value: undefined };
  }
}

function isOpaqueObject(val: object): boolean {
  return (
    Buffer.isBuffer(val) ||
    ArrayBuffer.isView(val) ||
    val instanceof Date ||
    val instanceof RegExp
  );
}

function containsCredentialsInGraph(
  val: unknown,
  cfg: DbConfig,
  seen: WeakSet<object> = new WeakSet<object>(),
  depth = 0,
): boolean {
  if (val === undefined || val === null) return false;
  if (typeof val === "string") return containsCredentials(val, cfg);
  if (typeof val !== "object") return false;
  if (isOpaqueObject(val)) return false;
  if (val instanceof URL) return containsCredentials(val.href, cfg);
  if (seen.has(val)) return false;
  if (depth >= MAX_SANITIZE_DEPTH) return true;

  seen.add(val);

  if (val instanceof Error) {
    if (
      containsCredentials(val.message, cfg) ||
      containsCredentials(val.name, cfg) ||
      containsCredentials(val.stack, cfg)
    ) {
      return true;
    }
    if (containsCredentialsInGraph(val.cause, cfg, seen, depth + 1)) {
      return true;
    }
    const keys = new Set<string>(Object.keys(val));
    for (const key of EXTRA_ERROR_KEYS) {
      keys.add(key);
    }
    for (const key of keys) {
      if (HANDLED_ERROR_CORE_KEYS.has(key)) continue;
      const prop = safeReadProp(val, key);
      if (prop.present && containsCredentialsInGraph(prop.value, cfg, seen, depth + 1)) {
        return true;
      }
    }
    return false;
  }

  if (Array.isArray(val)) {
    for (let i = 0; i < val.length; i++) {
      if (containsCredentialsInGraph(val[i], cfg, seen, depth + 1)) {
        return true;
      }
    }
    return false;
  }

  const keys = new Set<string>(Object.keys(val));
  for (const key of KNOWN_OBJECT_ERROR_KEYS) {
    keys.add(key);
  }
  for (const key of keys) {
    const prop = safeReadProp(val, key);
    if (prop.present && containsCredentialsInGraph(prop.value, cfg, seen, depth + 1)) {
      return true;
    }
  }
  return false;
}

function sanitizeErrorValue(
  val: unknown,
  cfg: DbConfig,
  visiting: WeakSet<object>,
  depth = 0,
): { value: unknown; changed: boolean } {
  if (val === undefined || val === null) {
    return { value: val, changed: false };
  }
  if (typeof val === "string") {
    if (containsCredentials(val, cfg)) {
      return { value: scrubCredentials(val, cfg), changed: true };
    }
    return { value: val, changed: false };
  }
  if (typeof val !== "object") {
    return { value: val, changed: false };
  }
  if (isOpaqueObject(val)) {
    return { value: val, changed: false };
  }
  if (val instanceof URL) {
    if (containsCredentials(val.href, cfg)) {
      return { value: scrubCredentials(val.href, cfg), changed: true };
    }
    return { value: val, changed: false };
  }
  if (visiting.has(val)) {
    return { value: "[Circular]", changed: containsCredentialsInGraph(val, cfg) };
  }
  if (depth >= MAX_SANITIZE_DEPTH) {
    return { value: "[MaxDepth]", changed: true };
  }
  if (val instanceof Error) {
    const next = sanitizeDbError(val, cfg, visiting, depth);
    return { value: next, changed: next !== val };
  }

  visiting.add(val);
  try {
    if (Array.isArray(val)) {
      let anyChanged = false;
      const sanitizedItems: unknown[] = new Array(val.length);
      for (let i = 0; i < val.length; i++) {
        const res = sanitizeErrorValue(val[i], cfg, visiting, depth + 1);
        sanitizedItems[i] = res.value;
        if (res.changed) anyChanged = true;
      }
      return anyChanged ? { value: sanitizedItems, changed: true } : { value: val, changed: false };
    }

    const keys = new Set<string>(Object.keys(val));
    for (const key of KNOWN_OBJECT_ERROR_KEYS) {
      const prop = safeReadProp(val, key);
      if (prop.present) {
        keys.add(key);
      }
    }

    let anyChanged = false;
    const entries: Array<[string, unknown]> = [];
    for (const key of keys) {
      const prop = safeReadProp(val, key);
      if (!prop.present) continue;
      const res = sanitizeErrorValue(prop.value, cfg, visiting, depth + 1);
      entries.push([key, res.value]);
      if (res.changed) anyChanged = true;
    }

    if (!anyChanged) {
      return { value: val, changed: false };
    }

    const clone: Record<string, unknown> = {};
    for (const [key, sanitizedProp] of entries) {
      Object.defineProperty(clone, key, {
        value: sanitizedProp,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return { value: clone, changed: true };
  } finally {
    visiting.delete(val);
  }
}

export function sanitizeDbError(
  err: unknown,
  cfg: DbConfig,
  visiting: WeakSet<object> = new WeakSet<object>(),
  depth = 0,
): Error {
  if (err instanceof Error) {
    if (visiting.has(err)) {
      const cyclic = new Error(scrubCredentials(err.message, cfg));
      cyclic.name = scrubCredentials(err.name, cfg);
      return cyclic;
    }
    if (depth >= MAX_SANITIZE_DEPTH) {
      const truncated = new Error(scrubCredentials(err.message, cfg));
      truncated.name = scrubCredentials(err.name, cfg);
      return truncated;
    }

    visiting.add(err);
    try {
      const msgDirty = containsCredentials(err.message, cfg);
      const nameDirty = containsCredentials(err.name, cfg);
      const stackDirty = containsCredentials(err.stack, cfg);

      const causeResult = sanitizeErrorValue(err.cause, cfg, visiting, depth + 1);

      const extraKeys = new Set<string>(EXTRA_ERROR_KEYS);
      for (const key of Object.keys(err)) {
        extraKeys.add(key);
      }

      let extraChanged = false;
      const sanitizedProps: Array<[string, unknown]> = [];
      for (const key of extraKeys) {
        if (HANDLED_ERROR_CORE_KEYS.has(key)) continue;
        const prop = safeReadProp(err, key);
        if (!prop.present) continue;
        const res = sanitizeErrorValue(prop.value, cfg, visiting, depth + 1);
        sanitizedProps.push([key, res.value]);
        if (res.changed) extraChanged = true;
      }

      if (!msgDirty && !nameDirty && !stackDirty && !causeResult.changed && !extraChanged) {
        return err;
      }

      const sanitized = new Error(
        scrubCredentials(err.message, cfg),
        causeResult.value !== undefined ? { cause: causeResult.value } : undefined,
      );
      sanitized.name = scrubCredentials(err.name, cfg);
      for (const [key, value] of sanitizedProps) {
        if (value !== undefined) {
          Object.defineProperty(sanitized, key, {
            value,
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
      }
      if (err.stack) {
        sanitized.stack = scrubCredentials(err.stack, cfg);
      }
      return sanitized;
    } finally {
      visiting.delete(err);
    }
  }
  return new Error(scrubCredentials(String(err), cfg));
}

function unwrapSignal(fence?: DbSignalFence): AbortSignal | undefined {
  if (!fence) return undefined;
  if ("aborted" in fence && typeof fence.aborted === "boolean") {
    return fence as AbortSignal;
  }
  return (fence as { signal?: AbortSignal }).signal;
}

function bindParam(req: sql.Request, name: string, value: unknown): void {
  if (value === undefined) {
    throw new TypeError(`Unsupported undefined parameter '@${name}'`);
  }
  if (value === null) {
    req.input(name, sql.NVarChar(sql.MAX), null);
    return;
  }
  switch (typeof value) {
    case "string":
      req.input(name, sql.NVarChar(sql.MAX), value);
      return;
    case "boolean":
      req.input(name, sql.Bit, value);
      return;
    case "number":
      if (!Number.isFinite(value)) {
        throw new RangeError(`Unsupported non-finite number parameter '@${name}': ${value}`);
      }
      if (Number.isInteger(value)) {
        if (value >= MIN_SQL_INT && value <= MAX_SQL_INT) {
          req.input(name, sql.Int, value);
        } else if (Number.isSafeInteger(value)) {
          req.input(name, sql.BigInt, value);
        } else {
          req.input(name, sql.Float, value);
        }
      } else {
        req.input(name, sql.Float, value);
      }
      return;
    case "bigint":
      if (value < MIN_SQL_BIGINT || value > MAX_SQL_BIGINT) {
        throw new RangeError(`BigInt parameter '@${name}' exceeds SQL Server BIGINT range`);
      }
      req.input(name, sql.BigInt, value);
      return;
    case "object":
      if (Buffer.isBuffer(value)) {
        req.input(name, sql.VarBinary(sql.MAX), value);
        return;
      }
      throw new TypeError(`Unsupported object parameter '@${name}'`);
    default:
      throw new TypeError(`Unsupported parameter type '${typeof value}' for '@${name}'`);
  }
}

function normalizeBigIntString(value: string, columnName: string): number {
  const parsed = BigInt(value);
  if (parsed < MIN_SAFE_BIGINT || parsed > MAX_SAFE_BIGINT) {
    throw new RangeError(
      `BIGINT column '${columnName}' value ${value} exceeds JavaScript safe integer range`,
    );
  }
  return Number(parsed);
}

function normalizeRecordset<T>(recordset: sql.IRecordSet<T> | undefined): T[] {
  if (!recordset || recordset.length === 0) return [];
  const columns = recordset.columns;
  if (!columns) return Array.from(recordset);

  const bigIntColumns: string[] = [];
  for (const [colName, meta] of Object.entries(columns)) {
    if (meta && meta.type === sql.BigInt) {
      bigIntColumns.push(colName);
    }
  }
  if (bigIntColumns.length === 0) {
    return Array.from(recordset);
  }

  return recordset.map((row) => {
    const copy = { ...(row as Record<string, unknown>) };
    for (const col of bigIntColumns) {
      const val = copy[col];
      if (typeof val === "string") {
        copy[col] = normalizeBigIntString(val, col);
      } else if (Array.isArray(val)) {
        copy[col] = val.map((item) =>
          typeof item === "string" ? normalizeBigIntString(item, col) : item,
        );
      }
    }
    return copy as T;
  });
}

async function runQuery<T>(
  requestFactory: () => sql.Request,
  cfg: DbConfig,
  sqlText: string,
  params?: readonly unknown[],
  signals: Array<AbortSignal | undefined> = [],
): Promise<{ rows: T[]; rowsAffected: number }> {
  for (const sig of signals) assertSignalOwned(sig);

  if (params !== undefined && !Array.isArray(params)) {
    throw new TypeError("Query params must be an array");
  }

  const req = requestFactory();
  if (params) {
    for (let i = 0; i < params.length; i++) {
      bindParam(req, `p${i}`, params[i]);
    }
  }

  const cleanups: Array<() => void> = [];
  for (const sig of signals) {
    if (!sig) continue;
    const onAbort = () => {
      try {
        req.cancel();
      } catch {
        // Ignore cancel errors if request is already finishing.
      }
    };
    sig.addEventListener("abort", onAbort, { once: true });
    cleanups.push(() => sig.removeEventListener("abort", onAbort));
  }

  try {
    const result = await req.query<T>(sqlText);
    for (const sig of signals) assertSignalOwned(sig);
    const rowsAffected = Array.isArray(result.rowsAffected)
      ? result.rowsAffected.reduce((sum, n) => sum + n, 0)
      : 0;
    const rows = normalizeRecordset(result.recordset);
    return { rows, rowsAffected };
  } catch (err) {
    for (const sig of signals) assertSignalOwned(sig);
    throw sanitizeDbError(err, cfg);
  } finally {
    for (const cleanup of cleanups) cleanup();
  }
}

export async function openMssqlDb(
  cfg: DbConfig,
  options?: OpenMssqlDbOptions,
): Promise<Db> {
  requireCredentials(cfg);

  const poolConfig: sql.config = {
    server: cfg.server,
    port: cfg.port,
    database: cfg.database,
    user: cfg.user,
    password: cfg.password,
    connectionTimeout: cfg.connectionTimeoutMs,
    requestTimeout: cfg.requestTimeoutMs,
    options: {
      encrypt: cfg.encrypt,
      trustServerCertificate: cfg.trustServerCertificate,
      appName: "cadence-app",
    },
  };

  const pool = new sql.ConnectionPool(poolConfig);
  pool.on("error", (err) => {
    const sanitized = sanitizeDbError(err, cfg);
    if (options?.onPoolError) {
      options.onPoolError(sanitized);
    } else {
      console.error("[cadence-db] SQL Server pool error:", sanitized.message);
    }
  });

  let closed = false;
  let closePromise: Promise<void> | undefined;

  const assertOpen = () => {
    if (closed) {
      throw new Error("Database connection is closed");
    }
  };

  const db: Db = {
    get open() {
      return !closed && pool.connected;
    },
    target: {
      server: cfg.server,
      port: cfg.port,
      database: cfg.database,
    },
    async query<T = Record<string, unknown>>(
      sqlText: string,
      params?: readonly unknown[],
      fence?: DbSignalFence,
    ): Promise<T[]> {
      assertOpen();
      const { rows } = await runQuery<T>(() => pool.request(), cfg, sqlText, params, [
        unwrapSignal(fence),
      ]);
      return rows;
    },
    async queryOne<T = Record<string, unknown>>(
      sqlText: string,
      params?: readonly unknown[],
      fence?: DbSignalFence,
    ): Promise<T | undefined> {
      assertOpen();
      const { rows } = await runQuery<T>(() => pool.request(), cfg, sqlText, params, [
        unwrapSignal(fence),
      ]);
      return rows[0];
    },
    async execute(
      sqlText: string,
      params?: readonly unknown[],
      fence?: DbSignalFence,
    ): Promise<{ rowsAffected: number }> {
      assertOpen();
      const { rowsAffected } = await runQuery(() => pool.request(), cfg, sqlText, params, [
        unwrapSignal(fence),
      ]);
      return { rowsAffected };
    },
    async transaction<T>(
      fn: (tx: DbExecutor) => Promise<T>,
      opts?: DbTransactionOptions,
    ): Promise<T> {
      assertOpen();
      const txSignal = opts?.signal;
      assertSignalOwned(txSignal);

      const tx = new sql.Transaction(pool);
      let serverRolledBack = false;
      const onServerRollback = () => {
        serverRolledBack = true;
      };
      tx.on("rollback", onServerRollback);

      try {
        await tx.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);
      } catch (err) {
        tx.removeListener("rollback", onServerRollback);
        throw sanitizeDbError(err, cfg);
      }

      let settled = false;
      let committed = false;
      let queue: Promise<void> = Promise.resolve();

      const enqueue = <R>(op: () => Promise<R>): Promise<R> => {
        const next = queue.then(op);
        queue = next.then(
          () => undefined,
          () => undefined,
        );
        return next;
      };

      const txExecutor: DbExecutor = {
        query<R = Record<string, unknown>>(
          sqlText: string,
          params?: readonly unknown[],
          fence?: DbSignalFence,
        ): Promise<R[]> {
          return enqueue(async () => {
            assertOpen();
            if (settled) throw new Error("Transaction has already completed");
            const { rows } = await runQuery<R>(() => tx.request(), cfg, sqlText, params, [
              txSignal,
              unwrapSignal(fence),
            ]);
            return rows;
          });
        },
        queryOne<R = Record<string, unknown>>(
          sqlText: string,
          params?: readonly unknown[],
          fence?: DbSignalFence,
        ): Promise<R | undefined> {
          return enqueue(async () => {
            assertOpen();
            if (settled) throw new Error("Transaction has already completed");
            const { rows } = await runQuery<R>(() => tx.request(), cfg, sqlText, params, [
              txSignal,
              unwrapSignal(fence),
            ]);
            return rows[0];
          });
        },
        execute(
          sqlText: string,
          params?: readonly unknown[],
          fence?: DbSignalFence,
        ): Promise<{ rowsAffected: number }> {
          return enqueue(async () => {
            assertOpen();
            if (settled) throw new Error("Transaction has already completed");
            const { rowsAffected } = await runQuery(() => tx.request(), cfg, sqlText, params, [
              txSignal,
              unwrapSignal(fence),
            ]);
            return { rowsAffected };
          });
        },
      };

      try {
        const result = await fn(txExecutor);
        await queue;
        assertOpen();
        assertSignalOwned(txSignal);
        if (opts?.beforeCommit) {
          await opts.beforeCommit();
        }
        assertOpen();
        assertSignalOwned(txSignal);
        settled = true;
        await tx.commit();
        committed = true;
        return result;
      } catch (err) {
        settled = true;
        await queue;
        if (!committed && !serverRolledBack) {
          try {
            await tx.rollback();
          } catch {
            // Preserve the original failure reason.
          }
        }
        throw sanitizeDbError(err, cfg);
      } finally {
        tx.removeListener("rollback", onServerRollback);
      }
    },
    close(): Promise<void> {
      closed = true;
      return (closePromise ??= pool
        .close()
        .then(() => undefined)
        .catch((err) => {
          throw sanitizeDbError(err, cfg);
        }));
    },
  };

  try {
    await pool.connect();
    if (!options?.skipMigrations) {
      await runMigrations(db);
    }
    return db;
  } catch (err) {
    closed = true;
    await pool.close().catch(() => {});
    throw sanitizeDbError(err, cfg);
  }
}

interface PinnedParam {
  name: string;
  type: Parameters<tedious.Request["addParameter"]>[1];
  value: unknown;
}

function execPinnedSql(
  conn: tedious.Connection,
  sqlText: string,
  params: PinnedParam[] = [],
): Promise<Array<Record<string, unknown>>> {
  return new Promise((resolve, reject) => {
    const rows: Array<Record<string, unknown>> = [];
    const req = new tedious.Request(sqlText, (err) => {
      if (err) {
        reject(err);
      } else {
        resolve(rows);
      }
    });
    for (const param of params) {
      req.addParameter(param.name, param.type, param.value);
    }
    req.on("row", (columns: Array<{ metadata: { colName: string }; value: unknown }>) => {
      const row: Record<string, unknown> = {};
      for (const col of columns) {
        row[col.metadata.colName] = col.value;
      }
      rows.push(row);
    });
    conn.execSql(req);
  });
}

export async function acquireDbRuntimeLock(
  cfg: DbConfig,
  options?: DbRuntimeLockOptions,
): Promise<DbRuntimeLock> {
  requireCredentials(cfg);

  const resource = options?.resource ?? "cadence_runtime_owner";
  if (typeof resource !== "string" || !resource.trim()) {
    throw new Error("resource must be a non-empty string");
  }
  const heartbeatMs = options?.heartbeatMs ?? 5000;
  if (typeof heartbeatMs !== "number" || !Number.isFinite(heartbeatMs) || heartbeatMs <= 0) {
    throw new Error("heartbeatMs must be a positive finite number");
  }

  const conn = new tedious.Connection({
    server: cfg.server,
    authentication: {
      type: "default",
      options: {
        userName: cfg.user,
        password: cfg.password,
      },
    },
    options: {
      port: cfg.port,
      database: cfg.database,
      encrypt: cfg.encrypt,
      trustServerCertificate: cfg.trustServerCertificate,
      connectTimeout: cfg.connectionTimeoutMs,
      requestTimeout: cfg.requestTimeoutMs,
      maxRetriesOnTransientErrors: 0,
      appName: "cadence-runtime-lock",
    },
  });

  const controller = new AbortController();
  let acquired = false;
  let held = false;
  let releasing = false;
  let ended = false;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let releasePromise: Promise<void> | undefined;
  let resolveEnd!: () => void;
  const endPromise = new Promise<void>((resolve) => {
    resolveEnd = resolve;
  });

  const loseLock = (message: string, cause?: Error) => {
    held = false;
    if (heartbeatTimer !== undefined) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = undefined;
    }
    if (acquired && !releasing && !controller.signal.aborted) {
      controller.abort(new RuntimeLockError(message, cause ? { cause } : undefined));
      options?.onLost?.();
      try {
        conn.close();
      } catch {
        // Ignore close errors during lock-loss teardown.
      }
    }
  };

  let rejectConnect: ((err: Error) => void) | undefined;

  conn.on("error", (err) => {
    const sanitized = sanitizeDbError(err, cfg);
    if (!acquired) {
      rejectConnect?.(sanitized);
      return;
    }
    loseLock(`SQL Server runtime lock '${resource}' connection error: ${sanitized.message}`, sanitized);
  });

  const onEnded = () => {
    ended = true;
    resolveEnd();
    if (!acquired) {
      rejectConnect?.(new RuntimeLockError(`SQL Server runtime lock '${resource}' connection ended before acquisition`));
      return;
    }
    loseLock(`SQL Server runtime lock '${resource}' connection closed`);
  };

  conn.on("end", onEnded);
  (conn as EventEmitter).on("close", onEnded);

  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      rejectConnect = (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      };
      conn.connect((err) => {
        if (settled) return;
        settled = true;
        if (err) {
          reject(sanitizeDbError(err, cfg));
        } else {
          resolve();
        }
      });
    });

    const lockRows = await execPinnedSql(
      conn,
      `
DECLARE @rc INT;
EXEC @rc = sp_getapplock
  @Resource = @resource,
  @LockMode = N'Exclusive',
  @LockOwner = N'Session',
  @LockTimeout = 0;
SELECT @rc AS rc;
`,
      [{ name: "resource", type: tedious.TYPES.NVarChar, value: resource }],
    );

    const rc = lockRows[0]?.rc;
    if (typeof rc !== "number" || rc < 0) {
      throw new RuntimeLockError(
        `Could not acquire SQL Server runtime lock '${resource}' (sp_getapplock rc=${String(rc)})`,
      );
    }

    acquired = true;
    held = true;

    let heartbeatInFlight = false;
    heartbeatTimer = setInterval(() => {
      if (releasing || !held || heartbeatInFlight || controller.signal.aborted) return;
      heartbeatInFlight = true;
      void execPinnedSql(
        conn,
        "SELECT APPLOCK_MODE(N'public', @resource, N'Session') AS mode;",
        [{ name: "resource", type: tedious.TYPES.NVarChar, value: resource }],
      ).then(
        (rows) => {
          heartbeatInFlight = false;
          if (releasing || !held) return;
          const mode = rows[0]?.mode;
          if (typeof mode !== "string" || mode.toLowerCase() !== "exclusive") {
            loseLock(`SQL Server runtime lock '${resource}' lost (APPLOCK_MODE=${String(mode)})`);
          }
        },
        (err) => {
          heartbeatInFlight = false;
          if (releasing || !held) return;
          const sanitized = sanitizeDbError(err, cfg);
          loseLock(
            `SQL Server runtime lock '${resource}' heartbeat failed: ${sanitized.message}`,
            sanitized,
          );
        },
      );
    }, heartbeatMs);

    return {
      signal: controller.signal,
      resource,
      server: cfg.server,
      port: cfg.port,
      database: cfg.database,
      get held() {
        return held;
      },
      release(): Promise<void> {
        return (releasePromise ??= (async () => {
          releasing = true;
          held = false;
          if (heartbeatTimer !== undefined) {
            clearInterval(heartbeatTimer);
            heartbeatTimer = undefined;
          }
          if (!ended) {
            try {
              conn.close();
            } catch {
              // Ignore close errors if socket already tore down.
            }
            await endPromise;
          }
        })());
      },
    };
  } catch (err) {
    releasing = true;
    held = false;
    if (heartbeatTimer !== undefined) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = undefined;
    }
    if (!ended) {
      try {
        conn.close();
      } catch {
        // Ignore close errors on failed startup.
      }
      await endPromise.catch(() => {});
    }
    if (err instanceof RuntimeLockError) {
      throw err;
    }
    const sanitized = sanitizeDbError(err, cfg);
    throw new RuntimeLockError(
      `Could not acquire SQL Server runtime lock '${resource}': ${sanitized.message}`,
      { cause: sanitized },
    );
  }
}
