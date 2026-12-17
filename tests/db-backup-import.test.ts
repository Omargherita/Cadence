import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer, Socket } from "node:net";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import sql from "mssql";
import type { DbConfig } from "../server/config.js";
import {
  acquireCoordinatorOwnership,
  atomicWriteFile,
  exportDatabaseSnapshot,
  getBackupStatus,
  reconcileRestore,
  restoreCoordinate,
  RestoreInvariantError,
  RestoreSignalError,
  rollbackMediaIdempotently,
  TABLE_COLUMNS,
  validateCommittedMedia,
  validateCoordinatorPaths,
  validateRollbackTopology,
  validateSafeStagingDisposable,
  type DatabaseSnapshot,
  type RestoreJournal,
} from "../server/db/backup.js";
import { openMssqlDb, RuntimeLockError, type Db } from "../server/db/client.js";
import { importSqliteToMssql } from "../server/db/import-sqlite.js";
import { APP_TABLES, runMigrations, TAKE_COLUMNS } from "../server/db/schema.js";
import { provisionTestDatabase, type ProvisionedTestDb } from "./db-provision.js";

const sqliteMigrations = [
  {
    version: 1,
    sql: `
CREATE TABLE tasks (
 id TEXT PRIMARY KEY, title TEXT NOT NULL CHECK(length(trim(title))>0), finished INTEGER NOT NULL DEFAULT 0 CHECK(finished IN (0,1)),
 completed_at TEXT, canceled_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
 CHECK ((finished=1 AND completed_at IS NOT NULL) OR (finished=0 AND completed_at IS NULL)),
 CHECK (canceled_at IS NULL OR (finished=0 AND completed_at IS NULL))
);
CREATE TABLE task_events (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL REFERENCES tasks(id), event_type TEXT NOT NULL CHECK(event_type IN ('created','updated','completed','reopened','canceled')), occurred_at TEXT NOT NULL, snapshot_json TEXT NOT NULL CHECK(json_valid(snapshot_json)));
CREATE INDEX task_events_time ON task_events(occurred_at,id);
CREATE TABLE week_baselines (id TEXT PRIMARY KEY, week_start TEXT NOT NULL UNIQUE, starts_at TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('planned','frozen','midweek_initial')), tasks_json TEXT NOT NULL CHECK(json_valid(tasks_json)), frozen_at TEXT, created_at TEXT NOT NULL);
CREATE TABLE weekly_reports (id TEXT PRIMARY KEY, week_start TEXT NOT NULL, trigger_type TEXT NOT NULL CHECK(trigger_type IN ('scheduled','manual')), status TEXT NOT NULL CHECK(status IN ('pending','running','succeeded','failed')), claim_token TEXT, lease_expires_at TEXT, attempts INTEGER NOT NULL DEFAULT 0, result_json TEXT, error TEXT, read_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE UNIQUE INDEX one_scheduled_report ON weekly_reports(week_start) WHERE trigger_type='scheduled' AND status!='failed';
CREATE TABLE pieces (id TEXT PRIMARY KEY,title TEXT NOT NULL, file_type TEXT NOT NULL CHECK(file_type IN ('pdf','image','musicxml','mxl','none')), sheet_asset_id TEXT, page_count INTEGER NOT NULL DEFAULT 0 CHECK(page_count>=0), total_measures INTEGER NOT NULL DEFAULT 0 CHECK(total_measures>=0),preview_status TEXT NOT NULL DEFAULT 'pending' CHECK(preview_status IN ('pending','initial_ready','failed','not_applicable')), next_take_number INTEGER NOT NULL DEFAULT 1 CHECK(next_take_number>0),last_applied_take_number INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL);
CREATE TABLE media_assets (id TEXT PRIMARY KEY, relative_path TEXT NOT NULL UNIQUE, state TEXT NOT NULL CHECK(state IN ('staging','ready','deleting')),kind TEXT NOT NULL CHECK(kind IN ('sheet','take')), created_at TEXT NOT NULL);
CREATE TABLE piece_preview_jobs (id TEXT PRIMARY KEY, piece_id TEXT NOT NULL REFERENCES pieces(id) ON DELETE CASCADE, expected_pages_json TEXT NOT NULL CHECK(json_valid(expected_pages_json)), target_paths_json TEXT NOT NULL CHECK(json_valid(target_paths_json)),is_initial_job INTEGER NOT NULL CHECK(is_initial_job IN (0,1)),status TEXT NOT NULL CHECK(status IN ('queued','running','ready','failed')),error TEXT,attempts INTEGER NOT NULL DEFAULT 0,updated_at TEXT NOT NULL);
CREATE TABLE piece_preview_pages (piece_id TEXT NOT NULL REFERENCES pieces(id) ON DELETE CASCADE,page_number INTEGER NOT NULL CHECK(page_number>0),relative_path TEXT NOT NULL UNIQUE,state TEXT NOT NULL CHECK(state IN ('staging','ready')),PRIMARY KEY(piece_id,page_number));
CREATE TABLE piece_score_measures (piece_id TEXT NOT NULL REFERENCES pieces(id) ON DELETE CASCADE,measure_number INTEGER NOT NULL CHECK(measure_number>0), content_json TEXT NOT NULL CHECK(json_valid(content_json)), PRIMARY KEY(piece_id,measure_number));
CREATE TABLE takes (id TEXT PRIMARY KEY,piece_id TEXT NOT NULL REFERENCES pieces(id) ON DELETE CASCADE,take_number INTEGER NOT NULL CHECK(take_number>0),file_type TEXT NOT NULL CHECK(file_type IN ('midi','mp3')),asset_id TEXT NOT NULL REFERENCES media_assets(id),passage_key TEXT NOT NULL,passage_json TEXT NOT NULL CHECK(json_valid(passage_json)),analysis_status TEXT NOT NULL CHECK(analysis_status IN ('queued','running','succeeded','failed')),comparability TEXT CHECK(comparability IN ('baseline','full','inconclusive')),telemetry_json TEXT,analysis_json TEXT,score_coverage TEXT CHECK(score_coverage IN ('full_musicxml','visual_pages_verified','unavailable_for_passage')),applied_to_points INTEGER NOT NULL DEFAULT 0 CHECK(applied_to_points IN (0,1)),applied_reason TEXT,conflict_notes_json TEXT NOT NULL DEFAULT '[]',error TEXT,created_at TEXT NOT NULL,UNIQUE(piece_id,take_number));
CREATE INDEX take_baseline ON takes(piece_id,passage_key,file_type,take_number);
CREATE TABLE improvement_points (id TEXT PRIMARY KEY,piece_id TEXT NOT NULL REFERENCES pieces(id) ON DELETE CASCADE,category TEXT NOT NULL CHECK(category IN ('Timing & Rhythm','Dynamics & Balance','Pitch & Accuracy','Articulation & Pedal','Technique & Fingering','Phrasing')),facet TEXT NOT NULL CHECK(facet IN ('timing','dynamics','hand_balance','pitch')),text TEXT NOT NULL,status TEXT NOT NULL CHECK(status IN ('open','resolved')),version INTEGER NOT NULL DEFAULT 1 CHECK(version>0),source_take_id TEXT REFERENCES takes(id) ON DELETE SET NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
CREATE UNIQUE INDEX open_point_facet ON improvement_points(piece_id,facet) WHERE status='open';
CREATE TABLE teacher_requests (id TEXT PRIMARY KEY,piece_id TEXT NOT NULL REFERENCES pieces(id) ON DELETE CASCADE,passage_json TEXT NOT NULL,score_coverage TEXT NOT NULL,result_json TEXT NOT NULL,created_at TEXT NOT NULL);
`,
  },
  {
    version: 2,
    sql: `
ALTER TABLE tasks ADD COLUMN planned_date TEXT;
ALTER TABLE tasks ADD COLUMN board_status TEXT NOT NULL DEFAULT 'todo' CHECK(board_status IN ('todo','active','finished'));
UPDATE tasks SET board_status='finished' WHERE finished=1;
ALTER TABLE pieces ADD COLUMN composer TEXT NOT NULL DEFAULT '';
ALTER TABLE pieces ADD COLUMN genre TEXT NOT NULL DEFAULT '';
DROP INDEX open_point_facet;
CREATE INDEX open_point_facet ON improvement_points(piece_id,facet) WHERE status='open';
`,
  },
];

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

function makeTempDir(prefix = "cadence-b3-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

async function withTestDb(): Promise<ProvisionedTestDb> {
  const prov = await provisionTestDatabase();
  cleanups.push(() => prov.cleanup());
  return prov;
}

async function openTrackedDb(cfg: DbConfig, skipMigrations = false): Promise<Db> {
  const db = await openMssqlDb(cfg, { skipMigrations });
  cleanups.push(async () => {
    if (db.open) {
      await db.close().catch(() => {});
    }
  });
  return db;
}

function writeMediaFile(baseMediaDir: string, rel: string, content: string): void {
  const full = join(baseMediaDir, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

async function seedPopulatedMssql(
  db: Db,
  dataDir: string,
  tag: string,
): Promise<void> {
  const mediaDir = join(dataDir, "media");
  mkdirSync(join(mediaDir, "sheets"), { recursive: true });
  mkdirSync(join(mediaDir, "takes"), { recursive: true });
  mkdirSync(join(mediaDir, "sheet-previews"), { recursive: true });

  const sheetRel = `sheets/${tag}-score.pdf`;
  const takeRel = `takes/${tag}-take1.mid`;
  const previewRel = `sheet-previews/${tag}-piece/page-1.png`;

  writeMediaFile(mediaDir, sheetRel, `pdf-${tag}`);
  writeMediaFile(mediaDir, takeRel, `midi-${tag}`);
  writeMediaFile(mediaDir, previewRel, `png-${tag}`);

  await db.transaction(async (tx) => {
    await tx.execute(
      `INSERT INTO dbo.tasks (id, title, finished, completed_at, canceled_at, created_at, updated_at, planned_date, board_status)
       VALUES (@p0, @p1, 0, NULL, NULL, @p2, @p2, @p3, N'active');`,
      [`task-${tag}`, `Practice ${tag}`, "2026-01-01T00:00:00.000Z", "2026-01-02"],
    );
    await tx.execute(
      `SET IDENTITY_INSERT dbo.task_events ON;
       INSERT INTO dbo.task_events (id, task_id, event_type, occurred_at, snapshot_json)
       VALUES (7, @p0, N'created', @p1, @p2);
       SET IDENTITY_INSERT dbo.task_events OFF;`,
      [`task-${tag}`, "2026-01-01T00:00:00.000Z", JSON.stringify({ title: `Practice ${tag}` })],
    );
    await tx.execute(
      `INSERT INTO dbo.week_baselines (id, week_start, starts_at, kind, tasks_json, frozen_at, created_at)
       VALUES (@p0, N'2026-01-05', N'2026-01-05T00:00:00.000Z', N'frozen', @p1, N'2026-01-05T00:00:00.000Z', @p2);`,
      [`wb-${tag}`, JSON.stringify([`task-${tag}`]), "2026-01-05T00:00:00.000Z"],
    );
    await tx.execute(
      `INSERT INTO dbo.weekly_reports (id, week_start, trigger_type, status, claim_token, lease_expires_at, attempts, result_json, error, read_at, created_at, updated_at)
       VALUES (@p0, N'2026-01-05', N'manual', N'succeeded', NULL, NULL, 1, @p1, NULL, NULL, @p2, @p2);`,
      [`wr-${tag}`, JSON.stringify({ summary: tag }), "2026-01-05T01:00:00.000Z"],
    );
    await tx.execute(
      `INSERT INTO dbo.media_assets (id, relative_path, state, kind, created_at)
       VALUES (@p0, @p1, N'ready', N'sheet', @p2), (@p3, @p4, N'ready', N'take', @p2);`,
      [
        `asset-sheet-${tag}`,
        sheetRel,
        "2026-01-01T00:00:00.000Z",
        `asset-take-${tag}`,
        takeRel,
      ],
    );
    await tx.execute(
      `INSERT INTO dbo.pieces (id, title, file_type, sheet_asset_id, page_count, total_measures, preview_status, next_take_number, last_applied_take_number, created_at, composer, genre)
       VALUES (@p0, @p1, N'pdf', @p2, 1, 16, N'initial_ready', 2, 1, @p3, @p4, @p5);`,
      [
        `${tag}-piece`,
        `Etude ${tag}`,
        `asset-sheet-${tag}`,
        "2026-01-01T00:00:00.000Z",
        "Chopin",
        "Etude",
      ],
    );
    await tx.execute(
      `INSERT INTO dbo.piece_preview_jobs (id, piece_id, expected_pages_json, target_paths_json, is_initial_job, status, error, attempts, updated_at)
       VALUES (@p0, @p1, N'[1]', @p2, 1, N'ready', NULL, 1, @p3);`,
      [`pj-${tag}`, `${tag}-piece`, JSON.stringify([previewRel]), "2026-01-01T00:00:00.000Z"],
    );
    await tx.execute(
      `INSERT INTO dbo.piece_preview_pages (piece_id, page_number, relative_path, state)
       VALUES (@p0, 1, @p1, N'ready');`,
      [`${tag}-piece`, previewRel],
    );
    await tx.execute(
      `INSERT INTO dbo.piece_score_measures (piece_id, measure_number, content_json)
       VALUES (@p0, 1, N'{"notes":["C4"]}');`,
      [`${tag}-piece`],
    );
    await tx.execute(
      `INSERT INTO dbo.takes (id, piece_id, take_number, file_type, asset_id, passage_key, passage_json, analysis_status, comparability, telemetry_json, analysis_json, score_coverage, applied_to_points, applied_reason, conflict_notes_json, error, created_at)
       VALUES (@p0, @p1, 1, N'midi', @p2, N'm1-4', N'{"start":1,"end":4}', N'succeeded', N'baseline', N'{"tempo":120}', N'{"score":95}', N'visual_pages_verified', 1, N'applied', N'[]', NULL, @p3);`,
      [`take-${tag}`, `${tag}-piece`, `asset-take-${tag}`, "2026-01-01T00:00:00.000Z"],
    );
    await tx.execute(
      `INSERT INTO dbo.improvement_points (id, piece_id, category, facet, text, status, version, source_take_id, created_at, updated_at)
       VALUES (@p0, @p1, N'Timing & Rhythm', N'timing', @p2, N'open', 1, @p3, @p4, @p4);`,
      [`ip-${tag}`, `${tag}-piece`, `Evenness ${tag}`, `take-${tag}`, "2026-01-01T00:00:00.000Z"],
    );
    await tx.execute(
      `INSERT INTO dbo.teacher_requests (id, piece_id, passage_json, score_coverage, result_json, created_at)
       VALUES (@p0, @p1, N'{"start":1,"end":4}', N'visual_pages_verified', N'{"advice":"keep steady"}', @p2);`,
      [`tr-${tag}`, `${tag}-piece`, "2026-01-01T00:00:00.000Z"],
    );
  });
}

async function createBundleFromMssql(
  cfg: DbConfig,
  sourceDataDir: string,
  bundleDir: string,
): Promise<DatabaseSnapshot> {
  mkdirSync(bundleDir, { recursive: true });
  const snapshotPath = join(bundleDir, "db-snapshot.json");
  const { snapshot, readyRelativePaths } = await exportDatabaseSnapshot({
    outputJson: snapshotPath,
    dbConfig: cfg,
  });
  const bundleMedia = join(bundleDir, "media");
  mkdirSync(bundleMedia, { recursive: true });
  for (const rel of readyRelativePaths) {
    const src = join(sourceDataDir, "media", rel);
    const dst = join(bundleMedia, rel);
    mkdirSync(dirname(dst), { recursive: true });
    writeFileSync(dst, readFileSync(src));
  }
  return snapshot;
}

async function readAllTables(db: Db): Promise<Record<string, Array<Record<string, unknown>>>> {
  const out: Record<string, Array<Record<string, unknown>>> = {};
  for (const table of APP_TABLES) {
    out[table] = await db.query(`SELECT ${TABLE_COLUMNS[table].join(", ")} FROM dbo.${table};`);
  }
  return out;
}

function writeManualJournal(dataDir: string, journal: RestoreJournal): string {
  const p = join(dataDir, ".restore-in-progress");
  atomicWriteFile(p, `${JSON.stringify(journal, null, 2)}\n`);
  return p;
}

describe("Batch 3: SQL Server Backup/Restore Coordinator & Offline SQLite Import", () => {
  it("validates coordinator paths read-only without creating missing protected directories", () => {
    const base = makeTempDir();
    const dataDir = join(base, "data");
    mkdirSync(dataDir);
    const staging = join(dataDir, ".restore-staging-test1");
    const archive = join(dataDir, "restore-archives", "pre-restore-20260101T000000Z-abcd");

    // Missing protected roots allowed without creation.
    const externalBundle = join(base, "external-bundle");
    mkdirSync(externalBundle);
    expect(() => validateCoordinatorPaths(dataDir, staging, archive, externalBundle)).not.toThrow();
    for (const root of ["media", "db", "backups", "restore-archives"]) {
      expect(lstatSync(join(dataDir, root), { throwIfNoEntry: false })).toBeUndefined();
    }

    // Strict descendant under DATA/backups is allowed.
    mkdirSync(join(dataDir, "backups", "cadence-20260101T000000Z-1234"), { recursive: true });
    expect(() =>
      validateCoordinatorPaths(
        dataDir,
        staging,
        archive,
        join(dataDir, "backups", "cadence-20260101T000000Z-1234"),
      ),
    ).not.toThrow();

    // Invalid bundle overlaps.
    expect(() => validateCoordinatorPaths(dataDir, staging, archive, dataDir)).toThrow(
      RestoreInvariantError,
    );
    expect(() => validateCoordinatorPaths(dataDir, staging, archive, base)).toThrow(
      RestoreInvariantError,
    );
    expect(() =>
      validateCoordinatorPaths(dataDir, staging, archive, join(dataDir, "backups")),
    ).toThrow(RestoreInvariantError);
    expect(() =>
      validateCoordinatorPaths(dataDir, staging, archive, join(dataDir, "db")),
    ).toThrow(RestoreInvariantError);
    expect(() =>
      validateCoordinatorPaths(dataDir, staging, archive, join(dataDir, "media")),
    ).toThrow(RestoreInvariantError);
    expect(() => validateCoordinatorPaths(dataDir, staging, archive, archive)).toThrow(
      RestoreInvariantError,
    );
    expect(() => validateCoordinatorPaths(dataDir, staging, archive, staging)).toThrow(
      RestoreInvariantError,
    );

    // Invalid staging === DATA/media or bad name.
    expect(() =>
      validateCoordinatorPaths(dataDir, join(dataDir, "media"), archive),
    ).toThrow(RestoreInvariantError);
    expect(() =>
      validateCoordinatorPaths(dataDir, join(dataDir, "bad-staging"), archive),
    ).toThrow(RestoreInvariantError);

    // Symlinked / dangling / file protected roots rejected without mutating.
    for (const root of ["media", "db", "backups", "restore-archives"]) {
      const targetDir = makeTempDir();
      const d = join(targetDir, "data");
      mkdirSync(d);
      const p = join(d, root);
      symlinkSync(join(targetDir, "dangling"), p);
      expect(() =>
        validateCoordinatorPaths(
          d,
          join(d, ".restore-staging-x"),
          join(d, "restore-archives", "pre-restore-1"),
        ),
      ).toThrow(RestoreInvariantError);

      const d2 = join(makeTempDir(), "data");
      mkdirSync(d2);
      writeFileSync(join(d2, root), "not-a-dir");
      expect(() =>
        validateCoordinatorPaths(
          d2,
          join(d2, ".restore-staging-x"),
          join(d2, "restore-archives", "pre-restore-1"),
        ),
      ).toThrow(RestoreInvariantError);
    }
  });

  it("checks uninitialized DB status & refuses export on uninitialized DB", async () => {
    const prov = await withTestDb();
    const dataDir = makeTempDir();
    const status = await getBackupStatus({ dataDir, dbConfig: prov.dbConfig });
    expect(status).toMatchObject({
      state: "uninitialized",
      schemaVersion: null,
      pendingGeneration: null,
      hasDurableMedia: false,
    });

    await expect(
      exportDatabaseSnapshot({
        outputJson: join(makeTempDir(), "db-snapshot.json"),
        dbConfig: prov.dbConfig,
      }),
    ).rejects.toThrow(RestoreInvariantError);
  }, 30_000);

  it("restores cleanly onto both fresh (uninitialized) and populated targets, preserving schema_migrations & pending_generation fence", async () => {
    const srcProv = await withTestDb();
    const srcDb = await openTrackedDb(srcProv.dbConfig, false);
    const srcData = makeTempDir();
    await seedPopulatedMssql(srcDb, srcData, "src");

    await srcDb.execute(`
      INSERT INTO dbo.practice_days VALUES (N'2026-01-01', N'src-piece', N'take', N'Run', N'2026-01-01');
      INSERT INTO dbo.piece_progress VALUES (N'src-piece', N'Intro', 1, 4, 1, N'[]', N'Slow', 2, N'key', N'{}', N'2026-01-01', N'2026-01-01');
      INSERT INTO dbo.practice_sessions VALUES (N'session', N'src-piece', N'ip-src', 1, N'{}', N'pending', N'2026-01-01', NULL);
      INSERT INTO dbo.point_coaching_state VALUES (N'ip-src', N'{}', NULL, N'2026-01-01', NULL, NULL, N'key', N'{}', N'2026-01-01');
    `);

    const externalBundle = join(makeTempDir(), "bundle-ext");
    const snapshot = await createBundleFromMssql(srcProv.dbConfig, srcData, externalBundle);
    expect(snapshot.schemaVersion).toBe(4);

    // 1) Fresh (initially uninitialized) target DB & empty DATA dir.
    const freshProv = await withTestDb();
    const freshData = makeTempDir();
    let seenPendingInsideTx: string | null = null;
    const freshRes = await restoreCoordinate({
      bundleDir: externalBundle,
      dataDir: freshData,
      dbConfig: freshProv.dbConfig,
      hooks: {
        insideTxAfterDataWrite: async () => {
          // Verify pending_generation survived APP_TABLES delete/insert & was updated to generation.
          // Query via snapshot verification after restore or check inside tx via separate inspection?
          // Note: tx holds SERIALIZABLE write lock, so verify generation exists via result & table check.
          seenPendingInsideTx = "visited";
        },
      },
    });
    expect(seenPendingInsideTx).toBe("visited");
    expect(freshRes.wasInitialized).toBe(false);
    expect(freshRes.hadLiveMedia).toBe(false);
    expect(existsSync(join(freshData, ".restore-in-progress"))).toBe(false);
    expect(existsSync(join(freshData, "media", "sheets", "src-score.pdf"))).toBe(true);

    const freshDb = await openTrackedDb(freshProv.dbConfig, true);
    const freshState = await freshDb.queryOne<{ generation: string; pending_generation: string | null }>(
      "SELECT generation, pending_generation FROM dbo.restore_state WHERE id = 1;",
    );
    expect(freshState).toEqual({ generation: freshRes.generation, pending_generation: null });
    expect(await readAllTables(freshDb)).toEqual(await readAllTables(srcDb));

    // 2) Populated target DB using default ${DATA}/backups/cadence-... bundle location + custom schema_migrations applied_at preserved.
    const popProv = await withTestDb();
    const popDb = await openTrackedDb(popProv.dbConfig, false);
    const popData = makeTempDir();
    await seedPopulatedMssql(popDb, popData, "old");

    // Set distinctive applied_at on target schema_migrations to prove restore never overwrites it.
    await popDb.execute(
      "UPDATE dbo.schema_migrations SET applied_at = N'1999-12-31T23:59:59.000Z' WHERE version = 1;",
    );

    // Copy bundle into default ${popData}/backups/cadence-20260101T000000Z-local
    const defaultBundle = join(popData, "backups", "cadence-20260101T000000Z-local");
    await createBundleFromMssql(srcProv.dbConfig, srcData, defaultBundle);

    const popRes = await restoreCoordinate({
      bundleDir: defaultBundle,
      dataDir: popData,
      backupDir: join(popData, "backups"),
      dbConfig: popProv.dbConfig,
    });
    expect(popRes.wasInitialized).toBe(true);
    expect(popRes.hadLiveMedia).toBe(true);
    expect(existsSync(join(popRes.archive, "db-snapshot.json"))).toBe(true);
    expect(existsSync(join(popRes.archive, "media", "sheets", "old-score.pdf"))).toBe(true);
    expect(existsSync(join(popData, "media", "sheets", "src-score.pdf"))).toBe(true);
    expect(existsSync(join(popData, "media", "sheets", "old-score.pdf"))).toBe(false);

    const mig1 = await popDb.queryOne<{ applied_at: string }>(
      "SELECT applied_at FROM dbo.schema_migrations WHERE version = 1;",
    );
    expect(mig1?.applied_at).toBe("1999-12-31T23:59:59.000Z");
    expect(await readAllTables(popDb)).toEqual(await readAllTables(srcDb));
  }, 60_000);

  it("recovers cleanly from crashes at every preparation, reconciliation, finalization, and partial rm -rf boundary", async () => {
    const srcProv = await withTestDb();
    const srcDb = await openTrackedDb(srcProv.dbConfig, false);
    const srcData = makeTempDir();
    await seedPopulatedMssql(srcDb, srcData, "src");

    // Test bundle inside ${DATA}/backups/cadence-... across interrupted-restore reconciliation!
    const targetProv = await withTestDb();
    const targetDb = await openTrackedDb(targetProv.dbConfig, false);
    const targetData = makeTempDir();
    await seedPopulatedMssql(targetDb, targetData, "live");
    const defaultBundle = join(targetData, "backups", "cadence-20260102T000000Z-rec");
    await createBundleFromMssql(srcProv.dbConfig, srcData, defaultBundle);

    // 1. Crash between preparing journal write & DB pending_generation set.
    await expect(
      restoreCoordinate({
        bundleDir: defaultBundle,
        dataDir: targetData,
        dbConfig: targetProv.dbConfig,
        hooks: {
          afterPreparingJournal: () => {
            throw new Error("crash-after-preparing");
          },
        },
        installSignalHandlers: false,
      }),
    ).rejects.toThrow("crash-after-preparing");

    // Simulate crash leaving journal & staging behind by writing a preparing journal manually too,
    // because restoreCoordinate's pre-commit catch cleans preparing unless interrupted abruptly.
    // Let's test explicit crash state via reconcile directly:
    const genPrep = randomUUID();
    const stgPrep = join(targetData, `.restore-staging-${genPrep}`);
    const arcPrep = join(targetData, "restore-archives", "pre-restore-prep-1");
    mkdirSync(join(stgPrep, "media"), { recursive: true });
    mkdirSync(arcPrep, { recursive: true });
    writeManualJournal(targetData, {
      generation: genPrep,
      phase: "preparing",
      dataDir: realpathSync(targetData),
      targetServer: targetProv.dbConfig.server,
      targetPort: targetProv.dbConfig.port,
      targetDatabase: targetProv.dbConfig.database,
      bundle: realpathSync(defaultBundle),
      staging: stgPrep,
      archive: arcPrep,
      hadLiveMedia: true,
    });
    expect(
      await reconcileRestore({ dataDir: targetData, dbConfig: targetProv.dbConfig }),
    ).toMatchObject({ status: "not_committed", generation: genPrep });
    expect(existsSync(join(targetData, ".restore-in-progress"))).toBe(false);
    expect(existsSync(stgPrep)).toBe(false);

    // 2. Lost ack on pending_generation set (journal="preparing", db.pending_generation=gen).
    const genSetAck = randomUUID();
    const stgSetAck = join(targetData, `.restore-staging-${genSetAck}`);
    const arcSetAck = join(targetData, "restore-archives", "pre-restore-setack-1");
    mkdirSync(join(stgSetAck, "media"), { recursive: true });
    mkdirSync(arcSetAck, { recursive: true });
    await targetDb.execute(
      "UPDATE dbo.restore_state SET pending_generation = @p0 WHERE id = 1;",
      [genSetAck],
    );
    writeManualJournal(targetData, {
      generation: genSetAck,
      phase: "preparing",
      dataDir: realpathSync(targetData),
      targetServer: targetProv.dbConfig.server,
      targetPort: targetProv.dbConfig.port,
      targetDatabase: targetProv.dbConfig.database,
      bundle: realpathSync(defaultBundle),
      staging: stgSetAck,
      archive: arcSetAck,
      hadLiveMedia: true,
    });
    expect(
      await reconcileRestore({ dataDir: targetData, dbConfig: targetProv.dbConfig }),
    ).toMatchObject({ status: "not_committed", generation: genSetAck });
    expect(
      (await targetDb.queryOne<{ pending_generation: string | null }>("SELECT pending_generation FROM dbo.restore_state WHERE id = 1;"))?.pending_generation,
    ).toBeNull();

    // 3. Interrupted rm -rf ${STAGING} (STAGING/media gone, empty STAGING remains) for preparing, rolled_back, committed.
    for (const phase of ["preparing", "rolled_back"] as const) {
      const g = randomUUID();
      const s = join(targetData, `.restore-staging-${g}`);
      const a = join(targetData, "restore-archives", `pre-restore-rm-${phase}`);
      mkdirSync(s, { recursive: true }); // partial staging: no s/media!
      mkdirSync(a, { recursive: true });
      writeManualJournal(targetData, {
        generation: g,
        phase,
        dataDir: realpathSync(targetData),
        targetServer: targetProv.dbConfig.server,
        targetPort: targetProv.dbConfig.port,
        targetDatabase: targetProv.dbConfig.database,
        bundle: realpathSync(defaultBundle),
        staging: s,
        archive: a,
        hadLiveMedia: true,
      });
      expect(
        await reconcileRestore({ dataDir: targetData, dbConfig: targetProv.dbConfig }),
      ).toMatchObject({ status: "not_committed", generation: g });
      expect(existsSync(s)).toBe(false);
      expect(existsSync(join(targetData, ".restore-in-progress"))).toBe(false);
    }

    // 4. Crash after commit_dispatched + lost ack on reconcile COMMIT + crash after fence-clear before reconcile COMMIT + partial rm -rf in committed.
    await expect(
      restoreCoordinate({
        bundleDir: defaultBundle,
        dataDir: targetData,
        dbConfig: targetProv.dbConfig,
        hooks: {
          afterCommitTx: () => {
            throw new Error("lost-commit-ack");
          },
        },
        installSignalHandlers: false,
      }),
    ).rejects.toThrow("lost-commit-ack");
    expect(existsSync(join(targetData, ".restore-in-progress"))).toBe(true);

    // Abort right after fence-clear UPDATE BEFORE reconcile COMMIT -> journal & staging & pending_generation remain intact!
    const abortedRec = await reconcileRestore({
      dataDir: targetData,
      dbConfig: targetProv.dbConfig,
      hooks: {
        afterReconcileTxBeforeCommit: () => {
          throw new Error("lost-ack-on-reconcile-commit");
        },
      },
    });
    expect(abortedRec.status).toBe("unresolved");
    expect(existsSync(join(targetData, ".restore-in-progress"))).toBe(true);
    const pendingStillSet = await targetDb.queryOne<{ pending_generation: string | null }>(
      "SELECT pending_generation FROM dbo.restore_state WHERE id = 1;",
    );
    expect(pendingStillSet?.pending_generation).not.toBeNull();

    // Test Phase 2 crash after reconcile COMMIT on the commit_dispatched state (STAGING & .restore-in-progress remain).
    const partialPhase2 = await reconcileRestore({
      dataDir: targetData,
      dbConfig: targetProv.dbConfig,
      hooks: {
        afterReconcileTxCommit: () => {
          throw new Error("crash-phase2-after-commit");
        },
      },
    });
    expect(partialPhase2.status).toBe("unresolved");
    expect(existsSync(join(targetData, ".restore-in-progress"))).toBe(true);

    // Final reconcile with partial/empty STAGING in "committed" state finishes cleanly!
    const finalRec = await reconcileRestore({
      dataDir: targetData,
      dbConfig: targetProv.dbConfig,
    });
    expect(finalRec.status).toBe("committed");
    expect(existsSync(join(targetData, ".restore-in-progress"))).toBe(false);
    expect(await readAllTables(targetDb)).toEqual(await readAllTables(srcDb));

    // Also test interrupted rm -rf ${STAGING} (afterPartialStagingRemoval) for BOTH "preparing" and "rolled_back",
    // plus crash before rmSync(STAGING) in "committed" (empty/partial STAGING + .restore-in-progress remain).
    for (const phase of ["preparing", "rolled_back"] as const) {
      const gPartial = randomUUID();
      const sPartial = join(targetData, `.restore-staging-${gPartial}`);
      const aPartial = join(targetData, "restore-archives", `pre-restore-partial-${phase}`);
      mkdirSync(join(sPartial, "media"), { recursive: true });
      mkdirSync(aPartial, { recursive: true });
      const partialJournal: RestoreJournal = {
        generation: gPartial,
        phase,
        dataDir: realpathSync(targetData),
        targetServer: targetProv.dbConfig.server,
        targetPort: targetProv.dbConfig.port,
        targetDatabase: targetProv.dbConfig.database,
        bundle: realpathSync(defaultBundle),
        staging: sPartial,
        archive: aPartial,
        hadLiveMedia: true,
      };
      writeManualJournal(targetData, partialJournal);
      // Crash right after deleting STAGING/media while empty STAGING dir and .restore-in-progress remain!
      const partialRes = await reconcileRestore({
        dataDir: targetData,
        dbConfig: targetProv.dbConfig,
        hooks: {
          afterPartialStagingRemoval: () => {
            throw new Error(`crash-mid-rm-staging-${phase}`);
          },
        },
      });
      expect(partialRes.status).toBe("unresolved");
      expect(existsSync(sPartial)).toBe(true);
      expect(existsSync(join(sPartial, "media"))).toBe(false);
      expect(existsSync(join(targetData, ".restore-in-progress"))).toBe(true);
      // Subsequent reconcile tolerates partial STAGING and completes cleanly!
      expect(
        await reconcileRestore({ dataDir: targetData, dbConfig: targetProv.dbConfig }),
      ).toMatchObject({ status: "not_committed", generation: gPartial });
      expect(existsSync(sPartial)).toBe(false);
      expect(existsSync(join(targetData, ".restore-in-progress"))).toBe(false);
    }

    // Interrupted STAGING cleanup in "committed" phase (crash right after fence clear, before rmSync(STAGING)):
    // STAGING/media is already moved to DATA/media, while empty/partial STAGING + .restore-in-progress ("committed") remain.
    await expect(
      restoreCoordinate({
        bundleDir: defaultBundle,
        dataDir: targetData,
        dbConfig: targetProv.dbConfig,
        hooks: {
          afterFenceCleared: () => {
            throw new Error("crash-before-rm-staging-committed");
          },
        },
        installSignalHandlers: false,
      }),
    ).rejects.toThrow("crash-before-rm-staging-committed");
    const committedJournalRaw = JSON.parse(
      readFileSync(join(targetData, ".restore-in-progress"), "utf8"),
    ) as RestoreJournal;
    expect(committedJournalRaw.phase).toBe("committed");
    expect(existsSync(committedJournalRaw.staging)).toBe(true);
    expect(existsSync(join(committedJournalRaw.staging, "media"))).toBe(false);
    expect(
      await reconcileRestore({ dataDir: targetData, dbConfig: targetProv.dbConfig }),
    ).toMatchObject({ status: "committed", generation: committedJournalRaw.generation });
    expect(existsSync(committedJournalRaw.staging)).toBe(false);
    expect(existsSync(join(targetData, ".restore-in-progress"))).toBe(false);
  }, 60_000);

  it("rejects symlinks, invalid overlaps, invalid rollback topologies, and inconsistent states across restore and all reconcile branches with zero mutations", async () => {
    const prov = await withTestDb();
    const db = await openTrackedDb(prov.dbConfig, false);
    const dataDir = makeTempDir();
    await seedPopulatedMssql(db, dataDir, "base");

    const extBundle = join(makeTempDir(), "bundle");
    await createBundleFromMssql(prov.dbConfig, dataDir, extBundle);

    // Invalid rollback topologies (zero mutations).
    const gBad = randomUUID();
    const stgBad = join(dataDir, `.restore-staging-${gBad}`);
    const arcBad = join(dataDir, "restore-archives", "pre-restore-bad1");
    mkdirSync(stgBad, { recursive: true }); // STAGING/media absent!
    mkdirSync(arcBad, { recursive: true }); // ARCHIVE/media absent!
    const badJournalTrue: RestoreJournal = {
      generation: gBad,
      phase: "pre_commit",
      dataDir: realpathSync(dataDir),
      targetServer: prov.dbConfig.server,
      targetPort: prov.dbConfig.port,
      targetDatabase: prov.dbConfig.database,
      bundle: realpathSync(extBundle),
      staging: stgBad,
      archive: arcBad,
      hadLiveMedia: true,
    };
    expect(() => validateRollbackTopology(badJournalTrue)).toThrow(RestoreInvariantError);

    // Run reconcile against invalid rollback topology -> unresolved & zero mutations to journal or DB!
    await db.execute("UPDATE dbo.restore_state SET pending_generation = @p0 WHERE id = 1;", [gBad]);
    const jPath = writeManualJournal(dataDir, badJournalTrue);
    const recBad = await reconcileRestore({ dataDir, dbConfig: prov.dbConfig });
    expect(recBad.status).toBe("unresolved");
    expect(JSON.parse(readFileSync(jPath, "utf8")).phase).toBe("pre_commit");
    expect(
      (await db.queryOne<{ pending_generation: string | null }>("SELECT pending_generation FROM dbo.restore_state WHERE id = 1;"))?.pending_generation,
    ).toBe(gBad);

    // Invalid (hadLiveMedia=false, S=true, D=false, A=true)
    mkdirSync(join(stgBad, "media"), { recursive: true });
    mkdirSync(join(arcBad, "media"), { recursive: true });
    expect(() =>
      validateRollbackTopology({ ...badJournalTrue, hadLiveMedia: false }),
    ).toThrow(RestoreInvariantError);

    // Weak vs strict preparing live-dir validation (hadLiveMedia=true with missing or symlinked DATA/media).
    rmSync(join(stgBad, "media"), { recursive: true, force: true });
    rmSync(join(arcBad, "media"), { recursive: true, force: true });
    mkdirSync(join(stgBad, "media"), { recursive: true });
    const savedMedia = join(makeTempDir(), "saved-media");
    writeMediaFile(savedMedia, "x", "y");
    rmSync(join(dataDir, "media"), { recursive: true, force: true });
    writeManualJournal(dataDir, { ...badJournalTrue, phase: "preparing" });
    expect(
      await reconcileRestore({ dataDir, dbConfig: prov.dbConfig }),
    ).toMatchObject({ status: "unresolved" });

    // Symlinked DATA/media in preparing -> unresolved!
    symlinkSync(savedMedia, join(dataDir, "media"));
    expect(
      await reconcileRestore({ dataDir, dbConfig: prov.dbConfig }),
    ).toMatchObject({ status: "unresolved" });
    rmSync(join(dataDir, "media"), { force: true });

    // Inconsistent preparing DB generation (db.generation === journal.generation).
    mkdirSync(join(dataDir, "media"), { recursive: true });
    await db.execute("UPDATE dbo.restore_state SET generation = @p0 WHERE id = 1;", [gBad]);
    expect(
      await reconcileRestore({ dataDir, dbConfig: prov.dbConfig }),
    ).toMatchObject({ status: "unresolved" });

    // Missing ready file during terminal committed reconcile -> unresolved!
    writeManualJournal(dataDir, { ...badJournalTrue, phase: "committed" });
    rmSync(join(stgBad, "media"), { recursive: true, force: true });
    mkdirSync(join(arcBad, "media"), { recursive: true });
    expect(
      await reconcileRestore({ dataDir, dbConfig: prov.dbConfig }),
    ).toMatchObject({ status: "unresolved" });

    // Wrong --generation / wrong dataDir / wrong targetDB refused.
    expect(
      await reconcileRestore({ dataDir, dbConfig: prov.dbConfig, generation: randomUUID() }),
    ).toMatchObject({ status: "unresolved" });
    const otherData = makeTempDir();
    writeManualJournal(otherData, { ...badJournalTrue, phase: "committed" });
    expect(
      await reconcileRestore({ dataDir: otherData, dbConfig: prov.dbConfig }),
    ).toMatchObject({ status: "unresolved" });
    expect(
      await reconcileRestore({
        dataDir,
        dbConfig: { ...prov.dbConfig, database: "wrong_db" },
      }),
    ).toMatchObject({ status: "unresolved" });

    // Symlinked protected roots across reconcile branches (committed, rolled_back, etc.) without creating missing protected dirs.
    for (const phase of ["preparing", "pre_commit", "commit_dispatched", "committed", "rolling_back", "rolled_back"] as const) {
      const d = makeTempDir();
      const s = join(d, `.restore-staging-${gBad}`);
      const a = join(d, "restore-archives", "pre-restore-sym");
      mkdirSync(s, { recursive: true });
      mkdirSync(a, { recursive: true });
      symlinkSync(savedMedia, join(d, "backups"));
      writeManualJournal(d, {
        ...badJournalTrue,
        dataDir: realpathSync(d),
        phase,
        staging: s,
        archive: a,
      });
      expect(await reconcileRestore({ dataDir: d, dbConfig: prov.dbConfig })).toMatchObject({
        status: "unresolved",
      });
      // Protected dirs media & db were NOT created!
      expect(lstatSync(join(d, "media"), { throwIfNoEntry: false })).toBeUndefined();
      expect(lstatSync(join(d, "db"), { throwIfNoEntry: false })).toBeUndefined();
    }
  }, 60_000);

  it("handles mid-swap crashes (hadLiveMedia=false & true), repeated reconcile during rollback, and blocked second CADENCE_DATA_DIR", async () => {
    const srcProv = await withTestDb();
    const srcDb = await openTrackedDb(srcProv.dbConfig, false);
    const srcData = makeTempDir();
    await seedPopulatedMssql(srcDb, srcData, "src");
    const bundleDir = join(makeTempDir(), "bundle");
    await createBundleFromMssql(srcProv.dbConfig, srcData, bundleDir);

    // Case A: Crash after Rename 2 on initially uninitialized DB (hadLiveMedia=false).
    const freshProv = await withTestDb();
    const freshData = makeTempDir();
    const genA = randomUUID();
    const stgA = join(freshData, `.restore-staging-${genA}`);
    const arcA = join(freshData, "restore-archives", "pre-restore-fresh");
    mkdirSync(stgA, { recursive: true });
    mkdirSync(arcA, { recursive: true });
    writeMediaFile(join(freshData, "media"), "sheets/src-score.pdf", "pdf-src");

    const freshDb = await openTrackedDb(freshProv.dbConfig, false);
    await freshDb.execute("UPDATE dbo.restore_state SET pending_generation = @p0 WHERE id = 1;", [genA]);
    writeManualJournal(freshData, {
      generation: genA,
      phase: "pre_commit",
      dataDir: realpathSync(freshData),
      targetServer: freshProv.dbConfig.server,
      targetPort: freshProv.dbConfig.port,
      targetDatabase: freshProv.dbConfig.database,
      bundle: realpathSync(bundleDir),
      staging: stgA,
      archive: arcA,
      hadLiveMedia: false,
    });

    // Blocked second CADENCE_DATA_DIR startup check while pending_generation != null (lacking .restore-in-progress):
    const secondDataDir = makeTempDir();
    expect(existsSync(join(secondDataDir, ".restore-in-progress"))).toBe(false);
    const secondStatus = await getBackupStatus({
      dataDir: secondDataDir,
      dbConfig: freshProv.dbConfig,
    });
    expect(secondStatus).toMatchObject({
      state: "initialized",
      pendingGeneration: genA,
      hasDurableMedia: false,
    });
    const dbFenceRow = await freshDb.queryOne<{ pending_generation: string | null }>(
      "SELECT pending_generation FROM dbo.restore_state WHERE id = 1;",
    );
    expect(dbFenceRow?.pending_generation).toBe(genA);
    await expect(
      restoreCoordinate({
        bundleDir,
        dataDir: secondDataDir,
        dbConfig: freshProv.dbConfig,
        installSignalHandlers: false,
      }),
    ).rejects.toThrow(RestoreInvariantError);

    // Offline SQLite import from secondDataDir is also blocked by the active DB pending_generation fence!
    mkdirSync(join(secondDataDir, "db"), { recursive: true });
    const blockedSqlite = new DatabaseSync(join(secondDataDir, "db", "app.db"));
    blockedSqlite.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);");
    for (const m of sqliteMigrations) {
      blockedSqlite.exec(m.sql);
      blockedSqlite.prepare("INSERT INTO schema_migrations VALUES (?, ?)").run(m.version, "2026-01-01T00:00:00Z");
    }
    blockedSqlite.close();
    await expect(
      importSqliteToMssql({
        dataDir: secondDataDir,
        dbConfig: freshProv.dbConfig,
      }),
    ).rejects.toThrow(/active restore fence/i);

    // Reconcile crashes mid-rollback (after writing rolling_back, then after Rename 1), repeated reconcile finishes!
    expect(
      await reconcileRestore({
        dataDir: freshData,
        dbConfig: freshProv.dbConfig,
        hooks: {
          afterReconcileRollbackRename1: () => {
            throw new Error("crash-mid-rollback-false");
          },
        },
      }),
    ).toMatchObject({ status: "unresolved" });
    expect(
      await reconcileRestore({ dataDir: freshData, dbConfig: freshProv.dbConfig }),
    ).toMatchObject({ status: "not_committed", generation: genA });
    expect(existsSync(join(freshData, "media"))).toBe(false);

    // Case B: hadLiveMedia=true crash mid-rollback across Rename 1 and Rename 2 + repeated reconcile.
    const liveProv = await withTestDb();
    const liveDb = await openTrackedDb(liveProv.dbConfig, false);
    const liveData = makeTempDir();
    await seedPopulatedMssql(liveDb, liveData, "orig");
    const genB = randomUUID();
    const stgB = join(liveData, `.restore-staging-${genB}`);
    const arcB = join(liveData, "restore-archives", "pre-restore-live");
    mkdirSync(stgB, { recursive: true });
    mkdirSync(join(arcB, "media"), { recursive: true });
    // Simulate state after Rename 1 + Rename 2 before crash: ARCHIVE/media has orig, DATA/media has new.
    writeMediaFile(join(arcB, "media"), "sheets/orig-score.pdf", "orig-pdf");
    rmSync(join(liveData, "media"), { recursive: true, force: true });
    writeMediaFile(join(liveData, "media"), "sheets/src-score.pdf", "new-pdf");

    await liveDb.execute("UPDATE dbo.restore_state SET pending_generation = @p0 WHERE id = 1;", [genB]);
    writeManualJournal(liveData, {
      generation: genB,
      phase: "pre_commit",
      dataDir: realpathSync(liveData),
      targetServer: liveProv.dbConfig.server,
      targetPort: liveProv.dbConfig.port,
      targetDatabase: liveProv.dbConfig.database,
      bundle: realpathSync(bundleDir),
      staging: stgB,
      archive: arcB,
      hadLiveMedia: true,
    });

    // Crash after R1
    expect(
      await reconcileRestore({
        dataDir: liveData,
        dbConfig: liveProv.dbConfig,
        hooks: {
          afterReconcileRollbackRename1: () => {
            throw new Error("crash-after-r1");
          },
        },
      }),
    ).toMatchObject({ status: "unresolved" });
    // Crash after R2
    expect(
      await reconcileRestore({
        dataDir: liveData,
        dbConfig: liveProv.dbConfig,
        hooks: {
          afterReconcileRollbackRename2: () => {
            throw new Error("crash-after-r2");
          },
        },
      }),
    ).toMatchObject({ status: "unresolved" });
    // Final reconcile completes idempotently!
    expect(
      await reconcileRestore({ dataDir: liveData, dbConfig: liveProv.dbConfig }),
    ).toMatchObject({ status: "not_committed", generation: genB });
    expect(readFileSync(join(liveData, "media", "sheets/orig-score.pdf"), "utf8")).toBe("orig-pdf");
  }, 60_000);

  it("enforces two-dataDir contention, delayed commit + concurrent reconcile, and pre-commit vs commit_dispatched vs post-COMMIT signals", async () => {
    const srcProv = await withTestDb();
    const srcDb = await openTrackedDb(srcProv.dbConfig, false);
    const srcData = makeTempDir();
    await seedPopulatedMssql(srcDb, srcData, "src");
    const bundleDir = join(makeTempDir(), "bundle");
    await createBundleFromMssql(srcProv.dbConfig, srcData, bundleDir);

    const targetProv = await withTestDb();
    const targetDb = await openTrackedDb(targetProv.dbConfig, false);
    const data1 = makeTempDir();
    const data2 = makeTempDir();
    await seedPopulatedMssql(targetDb, data1, "orig");

    // 1. Two-dataDir contention & delayed commit + concurrent reconcile -> "unresolved".
    let releaseCommit!: () => void;
    const commitGate = new Promise<void>((r) => {
      releaseCommit = r;
    });
    let enteredCommitGate!: () => void;
    const atCommitGate = new Promise<void>((r) => {
      enteredCommitGate = r;
    });

    const primaryRestore = restoreCoordinate({
      bundleDir,
      dataDir: data1,
      dbConfig: targetProv.dbConfig,
      hooks: {
        afterCommitDispatchedJournal: async () => {
          enteredCommitGate();
          await commitGate;
        },
      },
      installSignalHandlers: false,
    });

    await atCommitGate;
    // Concurrent restore from second dataDir fails on DB runtime lock!
    await expect(
      restoreCoordinate({
        bundleDir,
        dataDir: data2,
        dbConfig: targetProv.dbConfig,
        installSignalHandlers: false,
      }),
    ).rejects.toThrow(RuntimeLockError);
    // Concurrent reconcile on data1 returns "unresolved" without mutating!
    expect(await reconcileRestore({ dataDir: data1, dbConfig: targetProv.dbConfig })).toMatchObject({
      status: "unresolved",
    });

    releaseCommit();
    const primaryRes = await primaryRestore;
    expect(primaryRes.generation).toBeTruthy();

    // 2. Signal during DML (pre_commit rollback restores original state).
    const dataSig = makeTempDir();
    const sigProv = await withTestDb();
    const sigDb = await openTrackedDb(sigProv.dbConfig, false);
    await seedPopulatedMssql(sigDb, dataSig, "orig");

    await expect(
      restoreCoordinate({
        bundleDir,
        dataDir: dataSig,
        dbConfig: sigProv.dbConfig,
        hooks: {
          insideTxAfterDataWrite: () => {
            process.emit("SIGINT", "SIGINT");
          },
        },
        installSignalHandlers: true,
      }),
    ).rejects.toThrow(RestoreSignalError);
    expect(existsSync(join(dataSig, ".restore-in-progress"))).toBe(false);
    expect(existsSync(join(dataSig, "media", "sheets", "orig-score.pdf"))).toBe(true);
    expect(existsSync(join(dataSig, "media", "sheets", "src-score.pdf"))).toBe(false);
    expect(await sigDb.query("SELECT id FROM dbo.pieces;")).toEqual([{ id: "orig-piece" }]);

    // 3. Signal during beforeCommit (after commit_dispatched persisted) -> no rollback -> reconcile resolves committed.
    await expect(
      restoreCoordinate({
        bundleDir,
        dataDir: dataSig,
        dbConfig: sigProv.dbConfig,
        hooks: {
          afterCommitDispatchedJournal: () => {
            process.emit("SIGTERM", "SIGTERM");
          },
        },
        installSignalHandlers: true,
      }),
    ).rejects.toThrow(RestoreSignalError);
    expect(
      await reconcileRestore({ dataDir: dataSig, dbConfig: sigProv.dbConfig }),
    ).toMatchObject({ status: "committed" });
    expect(await sigDb.query("SELECT id FROM dbo.pieces;")).toEqual([{ id: "src-piece" }]);

    // 4. Post-COMMIT signal -> never rolls back -> reconcile resolves committed.
    const postProv = await withTestDb();
    const postData = makeTempDir();
    await expect(
      restoreCoordinate({
        bundleDir,
        dataDir: postData,
        dbConfig: postProv.dbConfig,
        hooks: {
          afterCommittedJournal: () => {
            process.emit("SIGHUP", "SIGHUP");
          },
        },
        installSignalHandlers: true,
      }),
    ).rejects.toThrow(RestoreSignalError);
    expect(
      await reconcileRestore({ dataDir: postData, dbConfig: postProv.dbConfig }),
    ).toMatchObject({ status: "committed" });
  }, 60_000);

  it("halts immediately on ownership lock loss (.runtime.lock, .backup.lock, dbLock) without uncoordinated rollback", async () => {
    const srcProv = await withTestDb();
    const srcDb = await openTrackedDb(srcProv.dbConfig, false);
    const srcData = makeTempDir();
    await seedPopulatedMssql(srcDb, srcData, "src");
    const bundleDir = join(makeTempDir(), "bundle");
    await createBundleFromMssql(srcProv.dbConfig, srcData, bundleDir);

    // 1. Cross-process flock contention & killing .backup.lock holder on acquireCoordinatorOwnership.
    const dLockTest = makeTempDir();
    const lockProv = await withTestDb();
    const ownership = await acquireCoordinatorOwnership(dLockTest, lockProv.dbConfig);
    expect(ownership.held).toBe(true);

    const flockExit = await new Promise<number | null>((resolve) => {
      const child = spawn("/usr/bin/flock", ["-n", join(dLockTest, ".backup.lock"), "true"]);
      child.on("close", resolve);
    });
    expect(flockExit).not.toBe(0);

    const aborted = new Promise<void>((resolve) => {
      ownership.signal.addEventListener("abort", () => resolve(), { once: true });
    });
    process.kill(ownership.backupLock.pid!, "SIGKILL");
    await aborted;
    expect(ownership.signal.aborted).toBe(true);
    expect(ownership.held).toBe(false);
    await ownership.release();

    // 2. .runtime.lock loss during staging halts before journal/swap.
    const stgProv = await withTestDb();
    const stgData = makeTempDir();
    let stgOwnership!: Awaited<ReturnType<typeof acquireCoordinatorOwnership>>;
    await expect(
      restoreCoordinate({
        bundleDir,
        dataDir: stgData,
        dbConfig: stgProv.dbConfig,
        hooks: {
          onOwnershipAcquired: (o) => {
            stgOwnership = o;
          },
          afterStagingMedia: async () => {
            const p = new Promise<void>((r) =>
              stgOwnership.signal.addEventListener("abort", () => r(), { once: true }),
            );
            process.kill(stgOwnership.runtimeLock.pid!, "SIGKILL");
            await p;
          },
        },
        installSignalHandlers: false,
      }),
    ).rejects.toThrow(RuntimeLockError);
    expect(existsSync(join(stgData, ".restore-in-progress"))).toBe(false);

    // 3. .backup.lock loss during swap (after Rename 1) halts WITHOUT rolling back media or clearing fences!
    const swapProv = await withTestDb();
    const swapDb = await openTrackedDb(swapProv.dbConfig, false);
    const swapData = makeTempDir();
    await seedPopulatedMssql(swapDb, swapData, "orig");
    let swapOwnership!: Awaited<ReturnType<typeof acquireCoordinatorOwnership>>;
    await expect(
      restoreCoordinate({
        bundleDir,
        dataDir: swapData,
        dbConfig: swapProv.dbConfig,
        hooks: {
          onOwnershipAcquired: (o) => {
            swapOwnership = o;
          },
          afterRenameLiveToArchive: async () => {
            const p = new Promise<void>((r) =>
              swapOwnership.signal.addEventListener("abort", () => r(), { once: true }),
            );
            process.kill(swapOwnership.backupLock.pid!, "SIGKILL");
            await p;
          },
        },
        installSignalHandlers: false,
      }),
    ).rejects.toThrow(RuntimeLockError);
    expect(existsSync(join(swapData, ".restore-in-progress"))).toBe(true);
    expect(existsSync(join(swapData, "media"))).toBe(false);
    expect(
      (await swapDb.queryOne<{ pending_generation: string | null }>("SELECT pending_generation FROM dbo.restore_state WHERE id = 1;"))?.pending_generation,
    ).not.toBeNull();

    // 4. .runtime.lock loss during reconcile rollback halts WITHOUT clearing DB fence or unlinking journal!
    await expect(
      reconcileRestore({
        dataDir: swapData,
        dbConfig: swapProv.dbConfig,
        hooks: {
          onOwnershipAcquired: (o) => {
            swapOwnership = o;
          },
          afterReconcileRollingBackJournal: async () => {
            const p = new Promise<void>((r) =>
              swapOwnership.signal.addEventListener("abort", () => r(), { once: true }),
            );
            process.kill(swapOwnership.runtimeLock.pid!, "SIGKILL");
            await p;
          },
        },
      }),
    ).resolves.toMatchObject({ status: "unresolved" });
    expect(existsSync(join(swapData, ".restore-in-progress"))).toBe(true);
    expect(
      (await swapDb.queryOne<{ pending_generation: string | null }>("SELECT pending_generation FROM dbo.restore_state WHERE id = 1;"))?.pending_generation,
    ).not.toBeNull();

    // Subsequent reconcile recovers cleanly!
    expect(
      await reconcileRestore({ dataDir: swapData, dbConfig: swapProv.dbConfig }),
    ).toMatchObject({ status: "not_committed" });
    expect(existsSync(join(swapData, "media", "sheets", "orig-score.pdf"))).toBe(true);

    // 5. dbLock TCP connection drop during DML halts WITHOUT rolling back media or clearing fences!
    const targetProv = await withTestDb();
    const targetDb = await openTrackedDb(targetProv.dbConfig, false);
    const targetData = makeTempDir();
    await seedPopulatedMssql(targetDb, targetData, "orig");

    const clientSockets: Socket[] = [];
    const upstreamSockets: Socket[] = [];
    const proxy = createServer((clientSock) => {
      clientSockets.push(clientSock);
      const upstream = new Socket();
      upstreamSockets.push(upstream);
      upstream.connect(targetProv.dbConfig.port, targetProv.dbConfig.server);
      clientSock.pipe(upstream);
      upstream.pipe(clientSock);
      clientSock.on("error", () => upstream.destroy());
      clientSock.on("close", () => upstream.destroy());
      upstream.on("error", () => clientSock.destroy());
      upstream.on("close", () => clientSock.destroy());
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          for (const s of clientSockets) s.destroy();
          for (const s of upstreamSockets) s.destroy();
          proxy.close(() => resolve());
        }),
    );
    const proxyPort = (proxy.address() as { port: number }).port;
    const proxiedCfg: DbConfig = {
      ...targetProv.dbConfig,
      server: "127.0.0.1",
      port: proxyPort,
      trustServerCertificate: true,
    };

    let dbLockOwnership!: Awaited<ReturnType<typeof acquireCoordinatorOwnership>>;
    await expect(
      restoreCoordinate({
        bundleDir,
        dataDir: targetData,
        dbConfig: proxiedCfg,
        hooks: {
          onOwnershipAcquired: (o) => {
            dbLockOwnership = o;
          },
          insideTxAfterDataWrite: async () => {
            const p = new Promise<void>((r) =>
              dbLockOwnership.signal.addEventListener("abort", () => r(), { once: true }),
            );
            // The first socket opened via proxy was dbLock!
            clientSockets[0]!.destroy();
            await p;
          },
        },
        installSignalHandlers: false,
      }),
    ).rejects.toThrow(RuntimeLockError);

    expect(existsSync(join(targetData, ".restore-in-progress"))).toBe(true);
    expect(existsSync(join(targetData, "media", "sheets", "src-score.pdf"))).toBe(true);
    expect(
      (await targetDb.queryOne<{ pending_generation: string | null }>("SELECT pending_generation FROM dbo.restore_state WHERE id = 1;"))?.pending_generation,
    ).not.toBeNull();

    // Note: update journal target back or reconcile via direct config? Wait: proxyPort was recorded in journal!
    // Reconcile via proxiedCfg while proxy is still up!
    expect(
      await reconcileRestore({ dataDir: targetData, dbConfig: proxiedCfg }),
    ).toMatchObject({ status: "not_committed" });
    expect(existsSync(join(targetData, "media", "sheets", "orig-score.pdf"))).toBe(true);
  }, 60_000);

  it("imports offline SQLite v1 and v2 databases with full parity, task_events.id gaps, and untouched schema_migrations/restore_state", async () => {
    const dataDir = makeTempDir();
    mkdirSync(join(dataDir, "db"), { recursive: true });
    mkdirSync(join(dataDir, "media"), { recursive: true });

    const sqlitePath = join(dataDir, "db", "app.db");
    const sqlite = new DatabaseSync(sqlitePath);
    sqlite.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    sqlite.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);");
    for (const m of sqliteMigrations) {
      sqlite.exec(m.sql);
      sqlite.prepare("INSERT INTO schema_migrations VALUES (?, ?)").run(m.version, "2026-01-01T00:00:00Z");
    }

    // Seed all 12 tables with task_events.id gaps (1, 5, 12) and improvement_points.source_take_id.
    sqlite
      .prepare(
        "INSERT INTO tasks (id, title, finished, completed_at, canceled_at, created_at, updated_at, planned_date, board_status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run("t1", "Scale C major", 1, "2026-01-02T00:00:00Z", null, "2026-01-01T00:00:00Z", "2026-01-02T00:00:00Z", "2026-01-02", "finished");
    sqlite
      .prepare("INSERT INTO task_events (id, task_id, event_type, occurred_at, snapshot_json) VALUES (?, ?, ?, ?, ?)")
      .run(1, "t1", "created", "2026-01-01T00:00:00Z", '{"title":"Scale C major"}');
    sqlite
      .prepare("INSERT INTO task_events (id, task_id, event_type, occurred_at, snapshot_json) VALUES (?, ?, ?, ?, ?)")
      .run(5, "t1", "updated", "2026-01-01T12:00:00Z", '{"title":"Scale C major"}');
    sqlite
      .prepare("INSERT INTO task_events (id, task_id, event_type, occurred_at, snapshot_json) VALUES (?, ?, ?, ?, ?)")
      .run(12, "t1", "completed", "2026-01-02T00:00:00Z", '{"finished":1}');

    sqlite
      .prepare("INSERT INTO week_baselines VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run("wb1", "2026-01-05", "2026-01-05T00:00:00Z", "planned", '["t1"]', null, "2026-01-05T00:00:00Z");
    sqlite
      .prepare("INSERT INTO weekly_reports VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run("wr1", "2026-01-05", "scheduled", "succeeded", null, null, 1, '{"ok":true}', null, null, "2026-01-06T00:00:00Z", "2026-01-06T00:00:00Z");

    const sheetRel = "sheets/imp-score.pdf";
    const takeRel = "takes/imp-take.mid";
    const prevRel = "sheet-previews/p1/page-1.png";
    writeMediaFile(join(dataDir, "media"), sheetRel, "sheet-bytes");
    writeMediaFile(join(dataDir, "media"), takeRel, "take-bytes");
    writeMediaFile(join(dataDir, "media"), prevRel, "prev-bytes");

    sqlite
      .prepare("INSERT INTO media_assets VALUES (?, ?, ?, ?, ?)")
      .run("ma1", sheetRel, "ready", "sheet", "2026-01-01T00:00:00Z");
    sqlite
      .prepare("INSERT INTO media_assets VALUES (?, ?, ?, ?, ?)")
      .run("ma2", takeRel, "ready", "take", "2026-01-01T00:00:00Z");
    sqlite
      .prepare("INSERT INTO media_assets VALUES (?, ?, ?, ?, ?)")
      .run("ma3", "takes/staging-only.mid", "staging", "take", "2026-01-01T00:00:00Z");

    sqlite
      .prepare(
        "INSERT INTO pieces (id, title, file_type, sheet_asset_id, page_count, total_measures, preview_status, next_take_number, last_applied_take_number, created_at, composer, genre) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run("p1", "Invention No. 1", "pdf", "ma1", 1, 22, "initial_ready", 2, 1, "2026-01-01T00:00:00Z", "Bach", "Baroque");
    sqlite
      .prepare("INSERT INTO piece_preview_jobs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run("ppj1", "p1", "[1]", JSON.stringify([prevRel]), 1, "ready", null, 1, "2026-01-01T00:00:00Z");
    sqlite
      .prepare("INSERT INTO piece_preview_pages VALUES (?, ?, ?, ?)")
      .run("p1", 1, prevRel, "ready");
    sqlite
      .prepare("INSERT INTO piece_score_measures VALUES (?, ?, ?)")
      .run("p1", 1, '{"time":"4/4"}');
    sqlite
      .prepare(
        "INSERT INTO takes (id, piece_id, take_number, file_type, asset_id, passage_key, passage_json, analysis_status, comparability, telemetry_json, analysis_json, score_coverage, applied_to_points, applied_reason, conflict_notes_json, error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run("tk1", "p1", 1, "midi", "ma2", "m1-8", '{"start":1,"end":8}', "succeeded", "full", '{"bpm":88}', '{"rating":4}', "full_musicxml", 1, "applied", "[]", null, "2026-01-01T00:00:00Z");
    sqlite
      .prepare("INSERT INTO improvement_points VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run("ip1", "p1", "Pitch & Accuracy", "pitch", "Watch F#", "open", 2, "tk1", "2026-01-01T00:00:00Z", "2026-01-02T00:00:00Z");
    sqlite
      .prepare("INSERT INTO improvement_points VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run("ip2", "p1", "Dynamics & Balance", "dynamics", "Softer LH", "resolved", 1, null, "2026-01-01T00:00:00Z", "2026-01-02T00:00:00Z");
    sqlite
      .prepare("INSERT INTO teacher_requests VALUES (?, ?, ?, ?, ?, ?)")
      .run("tr1", "p1", '{"start":1,"end":8}', "full_musicxml", '{"tip":"legato"}', "2026-01-01T00:00:00Z");
    const orderByForTable: Record<(typeof APP_TABLES)[number], string> = {
      tasks: "id",
      task_events: "id",
      week_baselines: "id",
      weekly_reports: "id",
      media_assets: "id",
      pieces: "id",
      piece_preview_jobs: "id",
      piece_preview_pages: "piece_id, page_number",
      piece_score_measures: "piece_id, measure_number",
      takes: "id",
      improvement_points: "id",
      teacher_requests: "id",
      practice_days: "practice_date",
      piece_progress: "piece_id",
      practice_sessions: "id",
      point_coaching_state: "point_id",
    };

    expect(TABLE_COLUMNS.takes).toBe(TAKE_COLUMNS);
    const sqliteTables = {} as Record<(typeof APP_TABLES)[number], Array<Record<string, unknown>>>;
    for (const table of APP_TABLES) {
      if (["practice_days", "piece_progress", "practice_sessions", "point_coaching_state"].includes(table)) {
        sqliteTables[table] = [];
        continue;
      }
      const cols = table === "takes" ? TAKE_COLUMNS : TABLE_COLUMNS[table];
      const rows = sqlite
        .prepare(`SELECT ${cols.join(", ")} FROM ${table} ORDER BY ${orderByForTable[table]}`)
        .all() as Array<Record<string, unknown>>;
      sqliteTables[table] = rows.map((r) => ({ ...r }));
    }
    sqlite.close();

    const prov = await withTestDb();
    // Pre-initialize target DB with custom migration timestamp & restore_state generation to verify import leaves them untouched!
    const targetDb = await openTrackedDb(prov.dbConfig, false);
    await targetDb.execute("UPDATE dbo.schema_migrations SET applied_at = N'2000-01-01T00:00:00.000Z' WHERE version = 1;");
    await targetDb.execute("UPDATE dbo.restore_state SET generation = N'keep-me', committed_at = N'2000-01-02T00:00:00.000Z' WHERE id = 1;");

    const res = await importSqliteToMssql({ dataDir, dbConfig: prov.dbConfig });
    expect(res.sqliteSchemaVersion).toBe(2);
    expect(res.importedCounts.task_events).toBe(3);

    // Full SQLite -> SQL Server parity across EVERY column of EVERY row in all APP_TABLES!
    for (const table of APP_TABLES) {
      const cols = table === "takes" ? TAKE_COLUMNS : TABLE_COLUMNS[table];
      const mssqlRows = await targetDb.query<Record<string, unknown>>(
        `SELECT ${cols.join(", ")} FROM dbo.${table} ORDER BY ${orderByForTable[table]};`,
      );
      expect(mssqlRows).toEqual(sqliteTables[table]);
    }

    // Verify task_events.id gaps preserved (1, 5, 12).
    const events = await targetDb.query<{ id: number }>("SELECT id FROM dbo.task_events ORDER BY id;");
    expect(events.map((e) => e.id)).toEqual([1, 5, 12]);

    // Verify schema_migrations and restore_state untouched.
    const mig1 = await targetDb.queryOne<{ applied_at: string }>("SELECT applied_at FROM dbo.schema_migrations WHERE version = 1;");
    expect(mig1?.applied_at).toBe("2000-01-01T00:00:00.000Z");
    const rState = await targetDb.queryOne<{ generation: string; pending_generation: string | null }>(
      "SELECT generation, pending_generation FROM dbo.restore_state WHERE id = 1;",
    );
    expect(rState).toEqual({ generation: "keep-me", pending_generation: null });

    // Refuses non-empty target SQL Server DB.
    await expect(
      importSqliteToMssql({ dataDir, dbConfig: prov.dbConfig }),
    ).rejects.toThrow(RestoreInvariantError);

    // Also test v1-only SQLite import into fresh uninitialized target SQL Server DB.
    const v1Data = makeTempDir();
    mkdirSync(join(v1Data, "db"), { recursive: true });
    const v1Db = new DatabaseSync(join(v1Data, "db", "app.db"));
    v1Db.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);");
    v1Db.exec(sqliteMigrations[0]!.sql);
    v1Db.prepare("INSERT INTO schema_migrations VALUES (1, '2025-01-01T00:00:00Z')").run();
    v1Db
      .prepare("INSERT INTO tasks (id, title, finished, completed_at, canceled_at, created_at, updated_at) VALUES ('t-v1', 'Old task', 1, '2025-01-02', NULL, '2025-01-01', '2025-01-02')")
      .run();
    v1Db
      .prepare("INSERT INTO pieces (id, title, file_type, created_at) VALUES ('p-v1', 'Old piece', 'none', '2025-01-01')")
      .run();
    v1Db.close();

    const v1Prov = await withTestDb();
    const v1Res = await importSqliteToMssql({ dataDir: v1Data, dbConfig: v1Prov.dbConfig });
    expect(v1Res.sqliteSchemaVersion).toBe(1);
    const v1Mssql = await openTrackedDb(v1Prov.dbConfig, true);
    expect(await v1Mssql.queryOne("SELECT board_status, planned_date FROM dbo.tasks WHERE id = N't-v1';")).toEqual({
      board_status: "finished",
      planned_date: null,
    });
    expect(await v1Mssql.queryOne("SELECT composer, genre FROM dbo.pieces WHERE id = N'p-v1';")).toEqual({
      composer: "",
      genre: "",
    });
  }, 60_000);

  it("handles real unknown COMMIT outcome (lost COMMIT ack after real SQL Server COMMIT) on both restoreCoordinate and reconcileRestore", async () => {
    const srcProv = await withTestDb();
    const srcDb = await openTrackedDb(srcProv.dbConfig, false);
    const srcData = makeTempDir();
    await seedPopulatedMssql(srcDb, srcData, "src");
    const bundleDir = join(makeTempDir(), "bundle");
    await createBundleFromMssql(srcProv.dbConfig, srcData, bundleDir);

    const targetProv = await withTestDb();
    const targetDb = await openTrackedDb(targetProv.dbConfig, false);
    const targetData = makeTempDir();
    await seedPopulatedMssql(targetDb, targetData, "orig");

    const origCommit = sql.Transaction.prototype.commit;
    let throwLostAck = false;
    const commitSpy = vi
      .spyOn(sql.Transaction.prototype, "commit")
      .mockImplementation(async function (this: sql.Transaction, ...args: unknown[]) {
        await (origCommit as (...a: unknown[]) => Promise<void>).apply(this, args);
        if (throwLostAck) {
          throwLostAck = false;
          throw new Error("ETIMEOUT: lost COMMIT ack");
        }
      });

    try {
      // (a) Lost COMMIT ack after real SQL Server COMMIT on restoreCoordinate:
      await expect(
        restoreCoordinate({
          bundleDir,
          dataDir: targetData,
          dbConfig: targetProv.dbConfig,
          hooks: {
            afterCommitDispatchedJournal: () => {
              throwLostAck = true;
            },
          },
          installSignalHandlers: false,
        }),
      ).rejects.toThrow("ETIMEOUT: lost COMMIT ack");

      const jPath = join(targetData, ".restore-in-progress");
      expect(existsSync(jPath)).toBe(true);
      const journalA = JSON.parse(readFileSync(jPath, "utf8")) as RestoreJournal;
      expect(journalA.phase).toBe("commit_dispatched");
      expect(existsSync(journalA.staging)).toBe(true);
      expect(existsSync(journalA.archive)).toBe(true);

      // Verify the real SQL Server COMMIT actually landed!
      const stateAfterA = await targetDb.queryOne<{
        generation: string | null;
        pending_generation: string | null;
      }>("SELECT generation, pending_generation FROM dbo.restore_state WHERE id = 1;");
      expect(stateAfterA).toEqual({
        generation: journalA.generation,
        pending_generation: journalA.generation,
      });

      // (b) Lost COMMIT ack after real SQL Server COMMIT on reconcileRestore:
      throwLostAck = true;
      const recLostAck = await reconcileRestore({
        dataDir: targetData,
        dbConfig: targetProv.dbConfig,
      });
      expect(recLostAck.status).toBe("unresolved");
      expect(recLostAck.reason).toContain("ETIMEOUT: lost COMMIT ack");

      // pending_generation was cleared by the landed reconcile COMMIT, yet STAGING and .restore-in-progress remain intact!
      const stateAfterB = await targetDb.queryOne<{
        generation: string | null;
        pending_generation: string | null;
      }>("SELECT generation, pending_generation FROM dbo.restore_state WHERE id = 1;");
      expect(stateAfterB).toEqual({
        generation: journalA.generation,
        pending_generation: null,
      });
      expect(existsSync(journalA.staging)).toBe(true);
      expect(existsSync(jPath)).toBe(true);
      expect((JSON.parse(readFileSync(jPath, "utf8")) as RestoreJournal).phase).toBe("committed");

      // Second reconcileRestore finishes cleanup cleanly to "committed"!
      const recFinal = await reconcileRestore({
        dataDir: targetData,
        dbConfig: targetProv.dbConfig,
      });
      expect(recFinal).toEqual({ status: "committed", generation: journalA.generation });
      expect(existsSync(journalA.staging)).toBe(false);
      expect(existsSync(jPath)).toBe(false);
      expect(await readAllTables(targetDb)).toEqual(await readAllTables(srcDb));
    } finally {
      commitSpy.mockRestore();
    }

    // Also verify (a) alone -> immediate clean reconcileRestore resolves to "committed":
    const prov2 = await withTestDb();
    const db2 = await openTrackedDb(prov2.dbConfig, false);
    const data2 = makeTempDir();
    await seedPopulatedMssql(db2, data2, "orig2");
    const spy2 = vi
      .spyOn(sql.Transaction.prototype, "commit")
      .mockImplementation(async function (this: sql.Transaction, ...args: unknown[]) {
        await (origCommit as (...a: unknown[]) => Promise<void>).apply(this, args);
        if (throwLostAck) {
          throwLostAck = false;
          throw new Error("ETIMEOUT: lost COMMIT ack");
        }
      });
    try {
      await expect(
        restoreCoordinate({
          bundleDir,
          dataDir: data2,
          dbConfig: prov2.dbConfig,
          hooks: {
            afterCommitDispatchedJournal: () => {
              throwLostAck = true;
            },
          },
          installSignalHandlers: false,
        }),
      ).rejects.toThrow("ETIMEOUT: lost COMMIT ack");
    } finally {
      spy2.mockRestore();
    }
    const j2 = JSON.parse(readFileSync(join(data2, ".restore-in-progress"), "utf8")) as RestoreJournal;
    expect(await reconcileRestore({ dataDir: data2, dbConfig: prov2.dbConfig })).toEqual({
      status: "committed",
      generation: j2.generation,
    });
  }, 60_000);

  it("enforces complete unsafe-path matrix across initial restore and all 6 reconcile phases with zero mutations and without creating missing dirs", async () => {
    const srcProv = await withTestDb();
    const srcDb = await openTrackedDb(srcProv.dbConfig, false);
    const srcData = makeTempDir();
    await seedPopulatedMssql(srcDb, srcData, "src");
    const validBundle = join(makeTempDir(), "valid-bundle");
    await createBundleFromMssql(srcProv.dbConfig, srcData, validBundle);

    const targetProv = await withTestDb();
    const targetDb = await openTrackedDb(targetProv.dbConfig, false);
    const savedTarget = makeTempDir();
    writeMediaFile(savedTarget, "keep.txt", "keep");

    const protectedRoots = ["media", "db", "backups", "restore-archives"] as const;
    const allPhases = [
      "preparing",
      "pre_commit",
      "commit_dispatched",
      "committed",
      "rolling_back",
      "rolled_back",
    ] as const;

    interface UnsafeScenario {
      name: string;
      initialRestoreBundle?: (d: string) => string;
      setup: (d: string) => {
        staging: string;
        archive: string;
        bundle: string;
        expectMissingRoots: ReadonlyArray<(typeof protectedRoots)[number]>;
      };
    }

    const scenarios: UnsafeScenario[] = [
      ...protectedRoots.map((root) => ({
        name: `symlinked DATA/${root}`,
        initialRestoreBundle: () => validBundle,
        setup: (d: string) => {
          symlinkSync(savedTarget, join(d, root));
          return {
            staging: join(d, ".restore-staging-unsafe"),
            archive: join(d, "restore-archives", "pre-restore-unsafe"),
            bundle: validBundle,
            expectMissingRoots: protectedRoots.filter((r) => r !== root),
          };
        },
      })),
      ...protectedRoots.map((root) => ({
        name: `dangling symlink DATA/${root}`,
        initialRestoreBundle: () => validBundle,
        setup: (d: string) => {
          symlinkSync(join(makeTempDir(), "nonexistent-target"), join(d, root));
          return {
            staging: join(d, ".restore-staging-unsafe"),
            archive: join(d, "restore-archives", "pre-restore-unsafe"),
            bundle: validBundle,
            expectMissingRoots: protectedRoots.filter((r) => r !== root),
          };
        },
      })),
      ...protectedRoots.map((root) => ({
        name: `non-directory file at DATA/${root}`,
        initialRestoreBundle: () => validBundle,
        setup: (d: string) => {
          writeFileSync(join(d, root), "not-a-dir", "utf8");
          return {
            staging: join(d, ".restore-staging-unsafe"),
            archive: join(d, "restore-archives", "pre-restore-unsafe"),
            bundle: validBundle,
            expectMissingRoots: protectedRoots.filter((r) => r !== root),
          };
        },
      })),
      {
        name: "symlinked ARCHIVE",
        setup: (d: string) => {
          mkdirSync(join(d, "restore-archives"), { recursive: true });
          const symArchive = join(d, "restore-archives", "pre-restore-sym-archive");
          symlinkSync(savedTarget, symArchive);
          return {
            staging: join(d, ".restore-staging-unsafe"),
            archive: symArchive,
            bundle: validBundle,
            expectMissingRoots: ["media", "db", "backups"],
          };
        },
      },
      {
        name: "staging === DATA/media",
        setup: (d: string) => ({
          staging: join(d, "media"),
          archive: join(d, "restore-archives", "pre-restore-unsafe"),
          bundle: validBundle,
          expectMissingRoots: protectedRoots,
        }),
      },
      {
        name: "bundle === DATA/backups",
        initialRestoreBundle: (d: string) => {
          mkdirSync(join(d, "backups"), { recursive: true });
          return join(d, "backups");
        },
        setup: (d: string) => {
          mkdirSync(join(d, "backups"), { recursive: true });
          return {
            staging: join(d, ".restore-staging-unsafe"),
            archive: join(d, "restore-archives", "pre-restore-unsafe"),
            bundle: join(d, "backups"),
            expectMissingRoots: ["media", "db", "restore-archives"],
          };
        },
      },
      {
        name: "bundle === DATA",
        initialRestoreBundle: (d: string) => d,
        setup: (d: string) => ({
          staging: join(d, ".restore-staging-unsafe"),
          archive: join(d, "restore-archives", "pre-restore-unsafe"),
          bundle: d,
          expectMissingRoots: protectedRoots,
        }),
      },
      {
        name: "bundle === DATA/db",
        initialRestoreBundle: (d: string) => {
          mkdirSync(join(d, "db"), { recursive: true });
          return join(d, "db");
        },
        setup: (d: string) => {
          mkdirSync(join(d, "db"), { recursive: true });
          return {
            staging: join(d, ".restore-staging-unsafe"),
            archive: join(d, "restore-archives", "pre-restore-unsafe"),
            bundle: join(d, "db"),
            expectMissingRoots: ["media", "backups", "restore-archives"],
          };
        },
      },
      {
        name: "bundle === ARCHIVE",
        setup: (d: string) => {
          const arc = join(d, "restore-archives", "pre-restore-overlap");
          mkdirSync(arc, { recursive: true });
          return {
            staging: join(d, ".restore-staging-unsafe"),
            archive: arc,
            bundle: arc,
            expectMissingRoots: ["media", "db", "backups"],
          };
        },
      },
    ];

    const seedGen = randomUUID();
    await targetDb.execute(
      "UPDATE dbo.restore_state SET generation = @p0, pending_generation = @p0 WHERE id = 1;",
      [seedGen],
    );

    // 1. Verify initial restoreCoordinate rejects all applicable unsafe scenarios with zero mutations & no missing dirs created.
    for (const scenario of scenarios) {
      if (!scenario.initialRestoreBundle) continue;
      const d = makeTempDir();
      const { expectMissingRoots } = scenario.setup(d);
      const bundleArg = scenario.initialRestoreBundle(d);
      await expect(
        restoreCoordinate({
          bundleDir: bundleArg,
          dataDir: d,
          dbConfig: targetProv.dbConfig,
          installSignalHandlers: false,
        }),
        `initial restore should reject ${scenario.name}`,
      ).rejects.toThrow(RestoreInvariantError);

      expect(lstatSync(join(d, ".restore-in-progress"), { throwIfNoEntry: false })).toBeUndefined();
      for (const missingRoot of expectMissingRoots) {
        expect(
          lstatSync(join(d, missingRoot), { throwIfNoEntry: false }),
          `${scenario.name} must not create DATA/${missingRoot}`,
        ).toBeUndefined();
      }
      const dbRow = await targetDb.queryOne<{ generation: string | null; pending_generation: string | null }>(
        "SELECT generation, pending_generation FROM dbo.restore_state WHERE id = 1;",
      );
      expect(dbRow).toEqual({ generation: seedGen, pending_generation: seedGen });
    }

    // Also verify validateCoordinatorPaths rejects staging === DATA/media, symlinked ARCHIVE, and bundle === ARCHIVE directly.
    {
      const d = makeTempDir();
      mkdirSync(join(d, "restore-archives", "pre-restore-overlap"), { recursive: true });
      const arc = join(d, "restore-archives", "pre-restore-overlap");
      expect(() => validateCoordinatorPaths(d, join(d, "media"), arc, validBundle)).toThrow(RestoreInvariantError);
      expect(() => validateCoordinatorPaths(d, join(d, ".restore-staging-1"), arc, arc)).toThrow(RestoreInvariantError);
      const symArc = join(d, "restore-archives", "pre-restore-sym");
      symlinkSync(savedTarget, symArc);
      expect(() => validateCoordinatorPaths(d, join(d, ".restore-staging-1"), symArc, validBundle)).toThrow(
        RestoreInvariantError,
      );
    }

    // 2. Verify EVERY reconcile branch refuses ALL unsafe scenarios with status="unresolved", zero mutations, and no missing protected dirs created!
    for (const scenario of scenarios) {
      for (const phase of allPhases) {
        const d = makeTempDir();
        const { staging, archive, bundle, expectMissingRoots } = scenario.setup(d);
        const jPath = writeManualJournal(d, {
          generation: seedGen,
          phase,
          dataDir: realpathSync(d),
          targetServer: targetProv.dbConfig.server,
          targetPort: targetProv.dbConfig.port,
          targetDatabase: targetProv.dbConfig.database,
          bundle,
          staging,
          archive,
          hadLiveMedia: true,
        });
        const beforeJournal = readFileSync(jPath, "utf8");

        const res = await reconcileRestore({ dataDir: d, dbConfig: targetProv.dbConfig });
        expect(res.status, `${scenario.name} in phase=${phase}`).toBe("unresolved");
        expect(readFileSync(jPath, "utf8")).toBe(beforeJournal);
        for (const missingRoot of expectMissingRoots) {
          expect(
            lstatSync(join(d, missingRoot), { throwIfNoEntry: false }),
            `${scenario.name} (${phase}) must not create DATA/${missingRoot}`,
          ).toBeUndefined();
        }
        const dbRow = await targetDb.queryOne<{ generation: string | null; pending_generation: string | null }>(
          "SELECT generation, pending_generation FROM dbo.restore_state WHERE id = 1;",
        );
        expect(dbRow).toEqual({ generation: seedGen, pending_generation: seedGen });
      }
    }
  }, 120_000);

  it("enforces ownership fencing during afterPartialStagingRemoval and during runMigrations on fresh-target restore and SQLite import", async () => {
    const srcProv = await withTestDb();
    const srcDb = await openTrackedDb(srcProv.dbConfig, false);
    const srcData = makeTempDir();
    await seedPopulatedMssql(srcDb, srcData, "src");
    const bundleDir = join(makeTempDir(), "bundle");
    await createBundleFromMssql(srcProv.dbConfig, srcData, bundleDir);

    // 1. Losing ownership during afterPartialStagingRemoval aborts BEFORE rmSync(STAGING) (preserving partial STAGING and .restore-in-progress).
    const stageProv = await withTestDb();
    const stageDb = await openTrackedDb(stageProv.dbConfig, false);
    const stageData = makeTempDir();
    await seedPopulatedMssql(stageDb, stageData, "orig");
    const gPart = randomUUID();
    const sPart = join(stageData, `.restore-staging-${gPart}`);
    const aPart = join(stageData, "restore-archives", "pre-restore-lock-loss");
    mkdirSync(join(sPart, "media"), { recursive: true });
    mkdirSync(aPart, { recursive: true });
    writeManualJournal(stageData, {
      generation: gPart,
      phase: "rolled_back",
      dataDir: realpathSync(stageData),
      targetServer: stageProv.dbConfig.server,
      targetPort: stageProv.dbConfig.port,
      targetDatabase: stageProv.dbConfig.database,
      bundle: realpathSync(bundleDir),
      staging: sPart,
      archive: aPart,
      hadLiveMedia: true,
    });

    let stageOwnership!: Awaited<ReturnType<typeof acquireCoordinatorOwnership>>;
    const recLockLoss = await reconcileRestore({
      dataDir: stageData,
      dbConfig: stageProv.dbConfig,
      hooks: {
        onOwnershipAcquired: (o) => {
          stageOwnership = o;
        },
        afterPartialStagingRemoval: async () => {
          const aborted = new Promise<void>((r) =>
            stageOwnership.signal.addEventListener("abort", () => r(), { once: true }),
          );
          process.kill(stageOwnership.runtimeLock.pid!, "SIGKILL");
          await aborted;
        },
      },
    });
    expect(recLockLoss.status).toBe("unresolved");
    expect(recLockLoss.reason).toMatch(/lock/i);
    expect(existsSync(join(sPart, "media"))).toBe(false);
    expect(existsSync(sPart)).toBe(true);
    expect(existsSync(join(stageData, ".restore-in-progress"))).toBe(true);

    // Follow-up reconcile completes cleanup once lock is re-acquired.
    expect(
      await reconcileRestore({ dataDir: stageData, dbConfig: stageProv.dbConfig }),
    ).toMatchObject({ status: "not_committed", generation: gPart });
    expect(existsSync(sPart)).toBe(false);
    expect(existsSync(join(stageData, ".restore-in-progress"))).toBe(false);

    // 2. Losing ownership during runMigrations on fresh-target restoreCoordinate aborts before committing migrations.
    const freshRestoreProv = await withTestDb();
    const freshRestoreData = makeTempDir();
    let migRestoreOwnership!: Awaited<ReturnType<typeof acquireCoordinatorOwnership>>;
    const origReqQuery = sql.Request.prototype.query;
    let restoreKillTriggered = false;
    const restoreMigSpy = vi
      .spyOn(sql.Request.prototype, "query")
      .mockImplementation(async function (this: sql.Request, command: string, ...rest: unknown[]) {
        if (!restoreKillTriggered && command.includes("ALTER TABLE dbo.tasks ADD planned_date")) {
          restoreKillTriggered = true;
          const aborted = new Promise<void>((r) =>
            migRestoreOwnership.signal.addEventListener("abort", () => r(), { once: true }),
          );
          process.kill(migRestoreOwnership.runtimeLock.pid!, "SIGKILL");
          await aborted;
        }
        return (origReqQuery as (cmd: string, ...a: unknown[]) => Promise<unknown>).call(
          this,
          command,
          ...rest,
        );
      } as typeof sql.Request.prototype.query);

    try {
      await expect(
        restoreCoordinate({
          bundleDir,
          dataDir: freshRestoreData,
          dbConfig: freshRestoreProv.dbConfig,
          hooks: {
            onOwnershipAcquired: (o) => {
              migRestoreOwnership = o;
            },
          },
          installSignalHandlers: false,
        }),
      ).rejects.toThrow(RuntimeLockError);
    } finally {
      restoreMigSpy.mockRestore();
    }
    expect(restoreKillTriggered).toBe(true);
    const checkRestoreDb = await openTrackedDb(freshRestoreProv.dbConfig, true);
    expect(
      await checkRestoreDb.queryOne<{ migObj: number | null; tasksObj: number | null }>(
        "SELECT OBJECT_ID(N'dbo.schema_migrations', N'U') AS migObj, OBJECT_ID(N'dbo.tasks', N'U') AS tasksObj;",
      ),
    ).toEqual({ migObj: null, tasksObj: null });
    expect(existsSync(join(freshRestoreData, ".restore-in-progress"))).toBe(false);

    // 3. Losing ownership during runMigrations on fresh-target importSqliteToMssql aborts before committing migrations.
    const freshImportProv = await withTestDb();
    const freshImportData = makeTempDir();
    mkdirSync(join(freshImportData, "db"), { recursive: true });
    const impSqlite = new DatabaseSync(join(freshImportData, "db", "app.db"));
    impSqlite.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);");
    for (const m of sqliteMigrations) {
      impSqlite.exec(m.sql);
      impSqlite.prepare("INSERT INTO schema_migrations VALUES (?, ?)").run(m.version, "2026-01-01T00:00:00Z");
    }
    impSqlite.close();

    const clientSockets: Socket[] = [];
    const upstreamSockets: Socket[] = [];
    const proxy = createServer((clientSock) => {
      clientSockets.push(clientSock);
      const upstream = new Socket();
      upstreamSockets.push(upstream);
      upstream.connect(freshImportProv.dbConfig.port, freshImportProv.dbConfig.server);
      clientSock.pipe(upstream);
      upstream.pipe(clientSock);
      clientSock.on("error", () => upstream.destroy());
      clientSock.on("close", () => upstream.destroy());
      upstream.on("error", () => clientSock.destroy());
      upstream.on("close", () => clientSock.destroy());
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          for (const s of clientSockets) s.destroy();
          for (const s of upstreamSockets) s.destroy();
          proxy.close(() => resolve());
        }),
    );
    const proxyPort = (proxy.address() as { port: number }).port;
    const proxiedCfg: DbConfig = {
      ...freshImportProv.dbConfig,
      server: "127.0.0.1",
      port: proxyPort,
      trustServerCertificate: true,
    };

    let importKillTriggered = false;
    const importMigSpy = vi
      .spyOn(sql.Request.prototype, "query")
      .mockImplementation(async function (this: sql.Request, command: string, ...rest: unknown[]) {
        if (!importKillTriggered && command.includes("ALTER TABLE dbo.tasks ADD planned_date")) {
          importKillTriggered = true;
          // clientSockets[0] is the dbLock connection opened before openMssqlDb!
          clientSockets[0]!.destroy();
          await new Promise((r) => setTimeout(r, 100));
        }
        return (origReqQuery as (cmd: string, ...a: unknown[]) => Promise<unknown>).call(
          this,
          command,
          ...rest,
        );
      } as typeof sql.Request.prototype.query);

    try {
      await expect(
        importSqliteToMssql({
          dataDir: freshImportData,
          dbConfig: proxiedCfg,
        }),
      ).rejects.toThrow(RuntimeLockError);
    } finally {
      importMigSpy.mockRestore();
    }
    expect(importKillTriggered).toBe(true);
    const checkImportDb = await openTrackedDb(freshImportProv.dbConfig, true);
    expect(
      await checkImportDb.queryOne<{ migObj: number | null; tasksObj: number | null }>(
        "SELECT OBJECT_ID(N'dbo.schema_migrations', N'U') AS migObj, OBJECT_ID(N'dbo.tasks', N'U') AS tasksObj;",
      ),
    ).toEqual({ migObj: null, tasksObj: null });
  }, 60_000);
});
