import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  config as loadAppConfig,
  loadDesktopRuntimeEnv,
  validateDbConfig,
  type DbConfig,
} from "../config.js";
import { assertSignalOwned } from "../runtime-lock.js";
import {
  acquireCoordinatorOwnership,
  assertSymlinkFreeAncestry,
  insertTableRows,
  RestoreInvariantError,
  TABLE_COLUMNS,
  validateSafeMediaRelativePath,
  validateSnapshotData,
  type AppTableName,
  type DatabaseSnapshot,
} from "./backup.js";
import { openMssqlDb, type Db } from "./client.js";
import { APP_TABLES, runMigrations, TAKE_COLUMNS } from "./schema.js";

export interface ImportSqliteOptions {
  dataDir: string;
  dbConfig: DbConfig;
  sqlitePath?: string;
  hooks?: {
    afterValidation?: () => void | Promise<void>;
    insideTxBeforeCommit?: () => void | Promise<void>;
  };
}

export interface ImportSqliteResult {
  dataDir: string;
  sqlitePath: string;
  sqliteSchemaVersion: number;
  importedCounts: Record<AppTableName, number>;
}

const LEGACY_SQLITE_TABLES = [
  "tasks",
  "task_events",
  "week_baselines",
  "weekly_reports",
  "media_assets",
  "pieces",
  "piece_preview_jobs",
  "piece_preview_pages",
  "piece_score_measures",
  "takes",
  "improvement_points",
  "teacher_requests",
] as const;

function lstatSafe(targetPath: string) {
  return lstatSync(targetPath, { throwIfNoEntry: false });
}

function normalizeRowValue(val: unknown): unknown {
  if (typeof val === "bigint") {
    if (val < BigInt(Number.MIN_SAFE_INTEGER) || val > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new RestoreInvariantError(`SQLite integer value exceeds safe JS integer range: ${val}`);
    }
    return Number(val);
  }
  return val;
}

function readSqliteSnapshot(sqlitePath: string): {
  sqliteSchemaVersion: number;
  snapshot: DatabaseSnapshot;
  readyRelativePaths: string[];
} {
  const sqlite = new DatabaseSync(sqlitePath, { readOnly: true });
  try {
    const integrityRow = sqlite.prepare("PRAGMA integrity_check").get() as
      | Record<string, unknown>
      | undefined;
    const integrityVal = integrityRow ? Object.values(integrityRow)[0] : undefined;
    if (integrityVal !== "ok") {
      throw new RestoreInvariantError(
        `SQLite integrity_check failed: ${String(integrityVal)}`,
      );
    }

    const fkRows = sqlite.prepare("PRAGMA foreign_key_check").all();
    if (fkRows.length > 0) {
      throw new RestoreInvariantError(
        `SQLite foreign_key_check failed with ${fkRows.length} violation(s)`,
      );
    }

    const existingTableRows = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: string }>;
    const existingTables = new Set(existingTableRows.map((r) => r.name));
    for (const required of ["schema_migrations", ...LEGACY_SQLITE_TABLES]) {
      if (!existingTables.has(required)) {
        throw new RestoreInvariantError(
          `SQLite database missing required table '${required}'`,
        );
      }
    }

    const migRows = sqlite
      .prepare("SELECT version FROM schema_migrations ORDER BY version")
      .all() as Array<{ version: unknown }>;
    const versions = migRows.map((r) => Number(normalizeRowValue(r.version)));
    if (versions.length === 0 || !versions.includes(1)) {
      throw new RestoreInvariantError(
        "SQLite database schema_migrations must contain at least version 1",
      );
    }
    const maxVersion = Math.max(...versions);
    if (!Number.isInteger(maxVersion) || maxVersion < 1 || maxVersion > 2) {
      throw new RestoreInvariantError(
        `Unsupported SQLite schema version ${String(maxVersion)} (expected 1 or 2)`,
      );
    }

    const tasksInfo = sqlite.prepare("PRAGMA table_info(tasks)").all() as Array<{ name: string }>;
    const taskCols = new Set(tasksInfo.map((c) => c.name));
    const piecesInfo = sqlite.prepare("PRAGMA table_info(pieces)").all() as Array<{ name: string }>;
    const pieceCols = new Set(piecesInfo.map((c) => c.name));

    const hasV2TaskCols = taskCols.has("planned_date") && taskCols.has("board_status");
    const hasV2PieceCols = pieceCols.has("composer") && pieceCols.has("genre");
    if (maxVersion === 2 && (!hasV2TaskCols || !hasV2PieceCols)) {
      throw new RestoreInvariantError(
        "SQLite schema_migrations reports v2, but v2 columns are missing from tasks/pieces",
      );
    }

    const tables = {} as Record<AppTableName, Array<Record<string, unknown>>>;

    // Read tasks (handling v1 -> v2 upgrade in-memory if needed).
    const rawTasks = sqlite
      .prepare(
        hasV2TaskCols
          ? `SELECT ${TABLE_COLUMNS.tasks.join(", ")} FROM tasks ORDER BY id`
          : "SELECT id, title, finished, completed_at, canceled_at, created_at, updated_at FROM tasks ORDER BY id",
      )
      .all() as Array<Record<string, unknown>>;
    tables.tasks = rawTasks.map((r) => {
      const finished = Number(normalizeRowValue(r.finished));
      return {
        id: r.id,
        title: r.title,
        finished,
        completed_at: r.completed_at ?? null,
        canceled_at: r.canceled_at ?? null,
        created_at: r.created_at,
        updated_at: r.updated_at,
        planned_date: hasV2TaskCols ? (r.planned_date ?? null) : null,
        board_status: hasV2TaskCols
          ? r.board_status
          : finished === 1
            ? "finished"
            : "todo",
      };
    });

    // Read pieces (handling v1 -> v2 upgrade in-memory if needed).
    const rawPieces = sqlite
      .prepare(
        hasV2PieceCols
          ? `SELECT ${TABLE_COLUMNS.pieces.join(", ")} FROM pieces ORDER BY id`
          : "SELECT id, title, file_type, sheet_asset_id, page_count, total_measures, preview_status, next_take_number, last_applied_take_number, created_at FROM pieces ORDER BY id",
      )
      .all() as Array<Record<string, unknown>>;
    tables.pieces = rawPieces.map((r) => ({
      id: r.id,
      title: r.title,
      file_type: r.file_type,
      sheet_asset_id: r.sheet_asset_id ?? null,
      page_count: Number(normalizeRowValue(r.page_count)),
      total_measures: Number(normalizeRowValue(r.total_measures)),
      preview_status: r.preview_status,
      next_take_number: Number(normalizeRowValue(r.next_take_number)),
      last_applied_take_number: Number(normalizeRowValue(r.last_applied_take_number)),
      created_at: r.created_at,
      composer: hasV2PieceCols ? r.composer : "",
      genre: hasV2PieceCols ? r.genre : "",
    }));

    const simpleTables: Array<{ name: AppTableName; orderBy: string }> = [
      { name: "task_events", orderBy: "id" },
      { name: "week_baselines", orderBy: "id" },
      { name: "weekly_reports", orderBy: "id" },
      { name: "media_assets", orderBy: "id" },
      { name: "piece_preview_jobs", orderBy: "id" },
      { name: "piece_preview_pages", orderBy: "piece_id, page_number" },
      { name: "piece_score_measures", orderBy: "piece_id, measure_number" },
      { name: "takes", orderBy: "id" },
      { name: "improvement_points", orderBy: "id" },
      { name: "teacher_requests", orderBy: "id" },
    ];

    for (const { name, orderBy } of simpleTables) {
      const cols = name === "takes" ? TAKE_COLUMNS : TABLE_COLUMNS[name];
      const rows = sqlite
        .prepare(`SELECT ${cols.join(", ")} FROM ${name} ORDER BY ${orderBy}`)
        .all() as Array<Record<string, unknown>>;
      tables[name] = rows.map((row) => {
        const plain: Record<string, unknown> = {};
        for (const col of cols) {
          plain[col] = normalizeRowValue(row[col]);
        }
        return plain;
      });
    }

    tables.practice_days = [];
    tables.piece_progress = [];
    tables.practice_sessions = [];
    tables.point_coaching_state = [];

    const validated = validateSnapshotData({
      format: "cadence-mssql-snapshot-v1",
      schemaVersion: 4,
      exportedAt: new Date().toISOString(),
      tables,
    });

    return {
      sqliteSchemaVersion: maxVersion,
      snapshot: validated.snapshot,
      readyRelativePaths: validated.readyRelativePaths,
    };
  } finally {
    sqlite.close();
  }
}

function assertMediaDirectoryValidForImport(
  mediaRoot: string,
  readyRelativePaths: string[],
): void {
  const mediaStat = lstatSafe(mediaRoot);
  if (!mediaStat) {
    if (readyRelativePaths.length > 0) {
      throw new RestoreInvariantError(
        `Missing media directory ${mediaRoot} while SQLite references ${readyRelativePaths.length} ready file(s)`,
      );
    }
    return;
  }
  if (mediaStat.isSymbolicLink() || !mediaStat.isDirectory()) {
    throw new RestoreInvariantError(`Unsafe media directory (must be non-symlink dir): ${mediaRoot}`);
  }
  for (const rel of readyRelativePaths) {
    validateSafeMediaRelativePath(rel);
    const parts = rel.split("/");
    let cur = mediaRoot;
    for (let i = 0; i < parts.length; i++) {
      cur = join(cur, parts[i]!);
      const st = lstatSafe(cur);
      if (!st) {
        throw new RestoreInvariantError(`Missing ready media file referenced by SQLite: ${rel}`);
      }
      if (st.isSymbolicLink()) {
        throw new RestoreInvariantError(`Symlink forbidden in media path: ${rel}`);
      }
      if (i < parts.length - 1) {
        if (!st.isDirectory()) {
          throw new RestoreInvariantError(`Non-directory parent in media path: ${rel}`);
        }
      } else if (!st.isFile()) {
        throw new RestoreInvariantError(`Media path is not a regular file: ${rel}`);
      }
    }
  }
}

export async function importSqliteToMssql(
  opts: ImportSqliteOptions,
): Promise<ImportSqliteResult> {
  validateDbConfig(opts.dbConfig);
  assertSymlinkFreeAncestry(opts.dataDir, "dataDir", { expectedType: "dir" });

  const ownership = await acquireCoordinatorOwnership(opts.dataDir, opts.dbConfig);
  const DATA = ownership.dataDir;
  const sqlitePath = opts.sqlitePath ?? join(DATA, "db", "app.db");
  let db: Db | undefined;

  try {
    assertSignalOwned(ownership.signal);
    const journalPath = join(DATA, ".restore-in-progress");
    if (lstatSafe(journalPath)) {
      throw new RestoreInvariantError(
        `Cannot import SQLite while ${journalPath} exists; run reconcile first`,
      );
    }

    const cleanSqlitePath = assertSymlinkFreeAncestry(sqlitePath, "sqlitePath", {
      mustExist: true,
      expectedType: "file",
    });

    const mediaRoot = join(DATA, "media");
    assertSymlinkFreeAncestry(mediaRoot, "DATA/media", { expectedType: "dir" });

    const { sqliteSchemaVersion, snapshot, readyRelativePaths } =
      readSqliteSnapshot(cleanSqlitePath);
    assertSignalOwned(ownership.signal);
    assertMediaDirectoryValidForImport(mediaRoot, readyRelativePaths);
    await opts.hooks?.afterValidation?.();

    assertSignalOwned(ownership.signal);
    db = await openMssqlDb(opts.dbConfig, { skipMigrations: true });

    const objCheck = await db.queryOne<{ migObj: number | null; restoreObj: number | null }>(
      "SELECT OBJECT_ID(N'dbo.schema_migrations', N'U') AS migObj, OBJECT_ID(N'dbo.restore_state', N'U') AS restoreObj;",
      [],
      ownership.signal,
    );
    if (objCheck?.migObj != null) {
      if (objCheck.restoreObj == null) {
        throw new RestoreInvariantError("Target SQL Server database missing dbo.restore_state");
      }
      const state = await db.queryOne<{ pending_generation: string | null }>(
        "SELECT pending_generation FROM dbo.restore_state WHERE id = 1;",
        [],
        ownership.signal,
      );
      if (!state || state.pending_generation !== null) {
        throw new RestoreInvariantError("Target SQL Server database missing restore_state row or has active restore fence");
      }
    }
    assertSignalOwned(ownership.signal);
    await runMigrations(db, { signal: ownership.signal });

    const importedCounts = {} as Record<AppTableName, number>;

    await db.transaction(
      async (tx) => {
        const verRow = await tx.queryOne<{ maxVersion: number | null }>(
          "SELECT MAX(version) AS maxVersion FROM dbo.schema_migrations;",
          [],
          ownership.signal,
        );
        if (typeof verRow?.maxVersion !== "number" || verRow.maxVersion < 4) {
          throw new RestoreInvariantError(
            `Target SQL Server database schemaVersion must be >= 4 (got ${String(verRow?.maxVersion)})`,
          );
        }

        const stateRow = await tx.queryOne<{ pending_generation: string | null }>(
          "SELECT pending_generation FROM dbo.restore_state WITH (UPDLOCK, HOLDLOCK) WHERE id = 1;",
          [],
          ownership.signal,
        );
        if (!stateRow) {
          throw new RestoreInvariantError("Target SQL Server database missing dbo.restore_state row id=1");
        }
        if (stateRow.pending_generation !== null) {
          throw new RestoreInvariantError(
            `Target SQL Server database has active restore fence (pending_generation=${stateRow.pending_generation})`,
          );
        }

        for (const table of APP_TABLES) {
          assertSignalOwned(ownership.signal);
          const existing = await tx.queryOne<{ present: number }>(
            `SELECT TOP 1 1 AS present FROM dbo.${table};`,
            [],
            ownership.signal,
          );
          if (existing) {
            throw new RestoreInvariantError(
              `Target SQL Server database is not empty (table dbo.${table} already has rows)`,
            );
          }
        }

        for (const table of APP_TABLES) {
          assertSignalOwned(ownership.signal);
          const rows = snapshot.tables[table];
          await insertTableRows(tx, table, rows, ownership.signal);
          importedCounts[table] = rows.length;
        }

        await opts.hooks?.insideTxBeforeCommit?.();
      },
      { signal: ownership.signal },
    );

    return {
      dataDir: DATA,
      sqlitePath: cleanSqlitePath,
      sqliteSchemaVersion,
      importedCounts,
    };
  } finally {
    if (db) {
      await db.close().catch(() => {});
    }
    await ownership.release();
  }
}

function parseCliArgs(argv: string[]): {
  flags: Record<string, string>;
} {
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith("--")) {
          throw new Error(`Missing value for flag ${arg}`);
        }
        flags[arg.slice(2)] = next;
        i++;
      }
    } else {
      throw new Error(`Unexpected positional argument: ${arg}`);
    }
  }
  return { flags };
}

async function runCli(argv: string[]): Promise<void> {
  const env = loadDesktopRuntimeEnv(process.env);
  const { flags } = parseCliArgs(argv);
  const appCfg = loadAppConfig(env, flags["data-dir"] ? { dataDir: flags["data-dir"] } : {});
  const result = await importSqliteToMssql({
    dataDir: flags["data-dir"] ?? appCfg.dataDir,
    dbConfig: appCfg.db,
    sqlitePath: flags["sqlite-path"],
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

function isDirectEntrypoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectEntrypoint()) {
  runCli(process.argv.slice(2)).catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`SQLite import error: ${message}\n`);
    process.exitCode = 1;
  });
}
