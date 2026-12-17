import { assertSignalOwned } from "../runtime-lock.js";
import type { Db } from "./client.js";

export interface MssqlMigration {
  readonly version: number;
  readonly batches: readonly string[];
}

export const TAKE_COLUMNS = [
  "id",
  "piece_id",
  "take_number",
  "file_type",
  "asset_id",
  "passage_key",
  "passage_json",
  "analysis_status",
  "comparability",
  "telemetry_json",
  "analysis_json",
  "score_coverage",
  "applied_to_points",
  "applied_reason",
  "conflict_notes_json",
  "error",
  "created_at",
] as const;

export const APP_TABLES = [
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
  "practice_days",
  "piece_progress",
  "practice_sessions",
  "point_coaching_state",
] as const;

export const migrations: readonly MssqlMigration[] = [
  {
    version: 1,
    batches: [
      `
CREATE TABLE dbo.tasks (
  id NVARCHAR(128) NOT NULL PRIMARY KEY,
  title NVARCHAR(MAX) NOT NULL CHECK (LEN(LTRIM(RTRIM(title))) > 0),
  finished TINYINT NOT NULL CONSTRAINT DF_tasks_finished DEFAULT 0 CHECK (finished IN (0, 1)),
  completed_at NVARCHAR(64) NULL,
  canceled_at NVARCHAR(64) NULL,
  created_at NVARCHAR(64) NOT NULL,
  updated_at NVARCHAR(64) NOT NULL,
  CHECK ((finished = 1 AND completed_at IS NOT NULL) OR (finished = 0 AND completed_at IS NULL)),
  CHECK (canceled_at IS NULL OR (finished = 0 AND completed_at IS NULL))
);

CREATE TABLE dbo.task_events (
  id BIGINT IDENTITY(1,1) NOT NULL PRIMARY KEY,
  task_id NVARCHAR(128) NOT NULL REFERENCES dbo.tasks(id),
  event_type NVARCHAR(32) NOT NULL CHECK (event_type IN (N'created', N'updated', N'completed', N'reopened', N'canceled')),
  occurred_at NVARCHAR(64) NOT NULL,
  snapshot_json NVARCHAR(MAX) NOT NULL CHECK (ISJSON(snapshot_json) = 1)
);
CREATE INDEX task_events_time ON dbo.task_events(occurred_at, id);

CREATE TABLE dbo.week_baselines (
  id NVARCHAR(128) NOT NULL PRIMARY KEY,
  week_start NVARCHAR(32) NOT NULL UNIQUE,
  starts_at NVARCHAR(64) NOT NULL,
  kind NVARCHAR(32) NOT NULL CHECK (kind IN (N'planned', N'frozen', N'midweek_initial')),
  tasks_json NVARCHAR(MAX) NOT NULL CHECK (ISJSON(tasks_json) = 1),
  frozen_at NVARCHAR(64) NULL,
  created_at NVARCHAR(64) NOT NULL
);

CREATE TABLE dbo.weekly_reports (
  id NVARCHAR(128) NOT NULL PRIMARY KEY,
  week_start NVARCHAR(32) NOT NULL,
  trigger_type NVARCHAR(32) NOT NULL CHECK (trigger_type IN (N'scheduled', N'manual')),
  status NVARCHAR(32) NOT NULL CHECK (status IN (N'pending', N'running', N'succeeded', N'failed')),
  claim_token NVARCHAR(128) NULL,
  lease_expires_at NVARCHAR(64) NULL,
  attempts INT NOT NULL CONSTRAINT DF_weekly_reports_attempts DEFAULT 0,
  result_json NVARCHAR(MAX) NULL,
  error NVARCHAR(MAX) NULL,
  read_at NVARCHAR(64) NULL,
  created_at NVARCHAR(64) NOT NULL,
  updated_at NVARCHAR(64) NOT NULL
);
CREATE UNIQUE INDEX one_scheduled_report
  ON dbo.weekly_reports(week_start)
  WHERE trigger_type = N'scheduled' AND status <> N'failed';

CREATE TABLE dbo.pieces (
  id NVARCHAR(128) NOT NULL PRIMARY KEY,
  title NVARCHAR(MAX) NOT NULL,
  file_type NVARCHAR(32) NOT NULL CHECK (file_type IN (N'pdf', N'image', N'musicxml', N'mxl', N'none')),
  sheet_asset_id NVARCHAR(128) NULL,
  page_count INT NOT NULL CONSTRAINT DF_pieces_page_count DEFAULT 0 CHECK (page_count >= 0),
  total_measures INT NOT NULL CONSTRAINT DF_pieces_total_measures DEFAULT 0 CHECK (total_measures >= 0),
  preview_status NVARCHAR(32) NOT NULL CONSTRAINT DF_pieces_preview_status DEFAULT N'pending' CHECK (preview_status IN (N'pending', N'initial_ready', N'failed', N'not_applicable')),
  next_take_number INT NOT NULL CONSTRAINT DF_pieces_next_take_number DEFAULT 1 CHECK (next_take_number > 0),
  last_applied_take_number INT NOT NULL CONSTRAINT DF_pieces_last_applied_take_number DEFAULT 0,
  created_at NVARCHAR(64) NOT NULL
);

CREATE TABLE dbo.media_assets (
  id NVARCHAR(128) NOT NULL PRIMARY KEY,
  relative_path NVARCHAR(450) NOT NULL UNIQUE,
  state NVARCHAR(32) NOT NULL CHECK (state IN (N'staging', N'ready', N'deleting')),
  kind NVARCHAR(32) NOT NULL CHECK (kind IN (N'sheet', N'take')),
  created_at NVARCHAR(64) NOT NULL
);

CREATE TABLE dbo.piece_preview_jobs (
  id NVARCHAR(128) NOT NULL PRIMARY KEY,
  piece_id NVARCHAR(128) NOT NULL REFERENCES dbo.pieces(id) ON DELETE CASCADE,
  expected_pages_json NVARCHAR(MAX) NOT NULL CHECK (ISJSON(expected_pages_json) = 1),
  target_paths_json NVARCHAR(MAX) NOT NULL CHECK (ISJSON(target_paths_json) = 1),
  is_initial_job TINYINT NOT NULL CHECK (is_initial_job IN (0, 1)),
  status NVARCHAR(32) NOT NULL CHECK (status IN (N'queued', N'running', N'ready', N'failed')),
  error NVARCHAR(MAX) NULL,
  attempts INT NOT NULL CONSTRAINT DF_piece_preview_jobs_attempts DEFAULT 0,
  updated_at NVARCHAR(64) NOT NULL
);

CREATE TABLE dbo.piece_preview_pages (
  piece_id NVARCHAR(128) NOT NULL REFERENCES dbo.pieces(id) ON DELETE CASCADE,
  page_number INT NOT NULL CHECK (page_number > 0),
  relative_path NVARCHAR(450) NOT NULL UNIQUE,
  state NVARCHAR(32) NOT NULL CHECK (state IN (N'staging', N'ready')),
  PRIMARY KEY (piece_id, page_number)
);

CREATE TABLE dbo.piece_score_measures (
  piece_id NVARCHAR(128) NOT NULL REFERENCES dbo.pieces(id) ON DELETE CASCADE,
  measure_number INT NOT NULL CHECK (measure_number > 0),
  content_json NVARCHAR(MAX) NOT NULL CHECK (ISJSON(content_json) = 1),
  PRIMARY KEY (piece_id, measure_number)
);

CREATE TABLE dbo.takes (
  id NVARCHAR(128) NOT NULL PRIMARY KEY,
  piece_id NVARCHAR(128) NOT NULL REFERENCES dbo.pieces(id) ON DELETE CASCADE,
  take_number INT NOT NULL CHECK (take_number > 0),
  file_type NVARCHAR(16) NOT NULL CHECK (file_type IN (N'midi', N'mp3')),
  asset_id NVARCHAR(128) NOT NULL REFERENCES dbo.media_assets(id),
  passage_key NVARCHAR(MAX) NOT NULL,
  passage_key_hash AS CONVERT(VARBINARY(32), HASHBYTES('SHA2_256', passage_key)) PERSISTED,
  passage_json NVARCHAR(MAX) NOT NULL CHECK (ISJSON(passage_json) = 1),
  analysis_status NVARCHAR(32) NOT NULL CHECK (analysis_status IN (N'queued', N'running', N'succeeded', N'failed')),
  comparability NVARCHAR(32) NULL CHECK (comparability IN (N'baseline', N'full', N'inconclusive')),
  telemetry_json NVARCHAR(MAX) NULL,
  analysis_json NVARCHAR(MAX) NULL,
  score_coverage NVARCHAR(64) NULL CHECK (score_coverage IN (N'full_musicxml', N'visual_pages_verified', N'unavailable_for_passage')),
  applied_to_points TINYINT NOT NULL CONSTRAINT DF_takes_applied_to_points DEFAULT 0 CHECK (applied_to_points IN (0, 1)),
  applied_reason NVARCHAR(256) NULL,
  conflict_notes_json NVARCHAR(MAX) NOT NULL CONSTRAINT DF_takes_conflict_notes_json DEFAULT N'[]',
  error NVARCHAR(MAX) NULL,
  created_at NVARCHAR(64) NOT NULL,
  UNIQUE (piece_id, take_number)
);
CREATE INDEX take_baseline ON dbo.takes(piece_id, passage_key_hash, file_type, take_number);

CREATE TABLE dbo.improvement_points (
  id NVARCHAR(128) NOT NULL PRIMARY KEY,
  piece_id NVARCHAR(128) NOT NULL REFERENCES dbo.pieces(id) ON DELETE CASCADE,
  category NVARCHAR(64) NOT NULL CHECK (category IN (N'Timing & Rhythm', N'Dynamics & Balance', N'Pitch & Accuracy', N'Articulation & Pedal', N'Technique & Fingering', N'Phrasing')),
  facet NVARCHAR(32) NOT NULL CHECK (facet IN (N'timing', N'dynamics', N'hand_balance', N'pitch')),
  text NVARCHAR(MAX) NOT NULL,
  status NVARCHAR(16) NOT NULL CHECK (status IN (N'open', N'resolved')),
  version INT NOT NULL CONSTRAINT DF_improvement_points_version DEFAULT 1 CHECK (version > 0),
  source_take_id NVARCHAR(128) NULL REFERENCES dbo.takes(id) ON DELETE NO ACTION,
  created_at NVARCHAR(64) NOT NULL,
  updated_at NVARCHAR(64) NOT NULL
);
CREATE UNIQUE INDEX open_point_facet
  ON dbo.improvement_points(piece_id, facet)
  WHERE status = N'open';

CREATE TABLE dbo.teacher_requests (
  id NVARCHAR(128) NOT NULL PRIMARY KEY,
  piece_id NVARCHAR(128) NOT NULL REFERENCES dbo.pieces(id) ON DELETE CASCADE,
  passage_json NVARCHAR(MAX) NOT NULL,
  score_coverage NVARCHAR(64) NOT NULL,
  result_json NVARCHAR(MAX) NOT NULL,
  created_at NVARCHAR(64) NOT NULL
);
`,
    ],
  },
  {
    version: 2,
    batches: [
      `
ALTER TABLE dbo.tasks ADD planned_date NVARCHAR(32) NULL;
ALTER TABLE dbo.tasks ADD board_status NVARCHAR(32) NOT NULL CONSTRAINT DF_tasks_board_status DEFAULT N'todo' CHECK (board_status IN (N'todo', N'active', N'finished'));
ALTER TABLE dbo.pieces ADD composer NVARCHAR(MAX) NOT NULL CONSTRAINT DF_pieces_composer DEFAULT N'';
ALTER TABLE dbo.pieces ADD genre NVARCHAR(MAX) NOT NULL CONSTRAINT DF_pieces_genre DEFAULT N'';
DROP INDEX open_point_facet ON dbo.improvement_points;
CREATE INDEX open_point_facet
  ON dbo.improvement_points(piece_id, facet)
  WHERE status = N'open';
`,
      `UPDATE dbo.tasks SET board_status = N'finished' WHERE finished = 1;`,
    ],
  },
  {
    version: 3,
    batches: [
      `
CREATE TABLE dbo.restore_state (
  id TINYINT NOT NULL PRIMARY KEY CHECK (id = 1),
  generation NVARCHAR(64) NULL,
  committed_at NVARCHAR(64) NULL,
  pending_generation NVARCHAR(64) NULL,
  pending_started_at NVARCHAR(64) NULL
);
`,
      `
IF NOT EXISTS (SELECT 1 FROM dbo.restore_state WHERE id = 1)
  INSERT INTO dbo.restore_state (id) VALUES (1);
`,
    ],
  },
  {
    version: 4,
    batches: [
      `
CREATE TABLE dbo.practice_days (
  practice_date NVARCHAR(16) NOT NULL PRIMARY KEY,
  piece_id NVARCHAR(128) NULL REFERENCES dbo.pieces(id) ON DELETE SET NULL,
  source NVARCHAR(32) NOT NULL CHECK (source IN (N'manual', N'take', N'coaching')),
  note NVARCHAR(500) NULL,
  occurred_at NVARCHAR(64) NOT NULL
);

CREATE TABLE dbo.piece_progress (
  piece_id NVARCHAR(128) NOT NULL PRIMARY KEY REFERENCES dbo.pieces(id) ON DELETE CASCADE,
  current_section NVARCHAR(200) NOT NULL CONSTRAINT DF_piece_progress_section DEFAULT N'',
  current_measure_start INT NULL,
  current_measure_end INT NULL,
  current_page INT NULL CHECK (current_page > 0),
  learned_sections_json NVARCHAR(MAX) NOT NULL CONSTRAINT DF_piece_progress_learned DEFAULT N'[]' CHECK (ISJSON(learned_sections_json) = 1),
  status_note NVARCHAR(1000) NOT NULL CONSTRAINT DF_piece_progress_note DEFAULT N'',
  version INT NOT NULL CONSTRAINT DF_piece_progress_version DEFAULT 1 CHECK (version > 0),
  tips_cache_key NVARCHAR(256) NULL,
  tips_json NVARCHAR(MAX) NULL CHECK (tips_json IS NULL OR ISJSON(tips_json) = 1),
  tips_generated_at NVARCHAR(64) NULL,
  updated_at NVARCHAR(64) NOT NULL,
  CHECK ((current_measure_start IS NULL AND current_measure_end IS NULL) OR
         (current_measure_start IS NOT NULL AND current_measure_end IS NOT NULL AND
          current_measure_start > 0 AND current_measure_end >= current_measure_start))
);

CREATE TABLE dbo.practice_sessions (
  id NVARCHAR(128) NOT NULL PRIMARY KEY,
  piece_id NVARCHAR(128) NOT NULL REFERENCES dbo.pieces(id) ON DELETE CASCADE,
  selected_point_id NVARCHAR(128) NULL,
  selected_point_version INT NULL,
  suggestion_json NVARCHAR(MAX) NULL CHECK (suggestion_json IS NULL OR ISJSON(suggestion_json) = 1),
  disposition NVARCHAR(32) NULL CHECK (disposition IS NULL OR disposition IN (N'pending', N'dismissed', N'snoozed', N'completed', N'empty')),
  created_at NVARCHAR(64) NOT NULL,
  responded_at NVARCHAR(64) NULL
);

CREATE TABLE dbo.point_coaching_state (
  point_id NVARCHAR(128) NOT NULL PRIMARY KEY REFERENCES dbo.improvement_points(id) ON DELETE CASCADE,
  passage_json NVARCHAR(MAX) NULL CHECK (passage_json IS NULL OR ISJSON(passage_json) = 1),
  snoozed_until NVARCHAR(64) NULL,
  last_suggested_at NVARCHAR(64) NULL,
  last_dismissed_at NVARCHAR(64) NULL,
  last_completed_at NVARCHAR(64) NULL,
  cache_key NVARCHAR(256) NULL,
  cached_coaching_json NVARCHAR(MAX) NULL CHECK (cached_coaching_json IS NULL OR ISJSON(cached_coaching_json) = 1),
  updated_at NVARCHAR(64) NOT NULL
);
`,
    ],
  },
];

export async function runMigrations(
  db: Db,
  options?: { signal?: AbortSignal },
): Promise<void> {
  const signal = options?.signal;
  assertSignalOwned(signal);
  const fence = signal ? { signal } : undefined;

  await db.transaction(
    async (tx) => {
      const lockResult = await tx.queryOne<{ rc: number }>(
        `
DECLARE @rc INT;
EXEC @rc = sp_getapplock
  @Resource = N'cadence_schema_migrations',
  @LockMode = N'Exclusive',
  @LockOwner = N'Transaction',
  @LockTimeout = 30000;
SELECT @rc AS rc;
`,
        [],
        fence,
      );
      if (!lockResult || typeof lockResult.rc !== "number" || lockResult.rc < 0) {
        throw new Error(
          `Could not acquire schema migration lock (sp_getapplock rc=${String(lockResult?.rc)})`,
        );
      }

      await tx.execute(
        `
IF OBJECT_ID(N'dbo.schema_migrations', N'U') IS NULL
  CREATE TABLE dbo.schema_migrations (
    version INT NOT NULL PRIMARY KEY,
    applied_at NVARCHAR(64) NOT NULL
  );
`,
        [],
        fence,
      );

      const appliedRows = await tx.query<{ version: number }>(
        "SELECT version FROM dbo.schema_migrations ORDER BY version;",
        [],
        fence,
      );
      const applied = new Set(appliedRows.map((row) => row.version));

      for (const migration of migrations) {
        if (applied.has(migration.version)) continue;
        for (const batch of migration.batches) {
          assertSignalOwned(signal);
          await tx.execute(batch, [], fence);
        }
        assertSignalOwned(signal);
        await tx.execute(
          "INSERT INTO dbo.schema_migrations (version, applied_at) VALUES (@p0, @p1);",
          [migration.version, new Date().toISOString()],
          fence,
        );
      }
    },
    fence,
  );
}
