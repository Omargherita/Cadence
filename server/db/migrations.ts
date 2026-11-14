export const migrations = [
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
