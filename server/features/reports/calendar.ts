import { DateTime } from "luxon";
import { randomUUID } from "node:crypto";
import { type Db, type DbExecutor, now } from "../../db/index.js";
import type { Task } from "../tasks/service.js";
export function weekAt(instant: DateTime = DateTime.utc(), tz = "Asia/Amman") {
  const local = instant.setZone(tz);
  if (!local.isValid) throw new Error("Invalid CADENCE_TZ");
  const start = local.startOf("day").minus({ days: (local.weekday + 1) % 7 });
  return {
    weekStart: start.toISODate()!,
    start,
    end: start.plus({ weeks: 1 }),
  };
}
export function weekBounds(weekStart: string, tz: string) {
  const start = DateTime.fromISO(weekStart, { zone: tz }).startOf("day");
  if (!start.isValid || start.weekday !== 6 || start.toISODate() !== weekStart)
    throw new Error("Week must start on Saturday");
  return { start, end: start.plus({ weeks: 1 }) };
}
async function snapshot(
  exec: DbExecutor,
  cutoff: string,
  signal?: AbortSignal,
): Promise<Task[]> {
  const rows = await exec.query<{ snapshot_json: string }>(
    `SELECT e.snapshot_json
     FROM dbo.task_events e
     JOIN (SELECT task_id, MAX(id) AS id FROM dbo.task_events WHERE occurred_at < @p0 GROUP BY task_id) latest
       ON e.id = latest.id
     ORDER BY e.task_id;`,
    [cutoff],
    signal,
  );
  return rows
    .map((r) => JSON.parse(r.snapshot_json) as Task)
    .filter((t) => !t.finished && !t.canceled_at);
}
export async function freezeBaselineTx(
  tx: DbExecutor,
  weekStart: string,
  tz: string,
  instant: DateTime = DateTime.utc(),
  signal?: AbortSignal,
): Promise<{ kind: string; tasks_json: string }> {
  const { start, end } = weekBounds(weekStart, tz);
  const row = await tx.queryOne<{ kind: string; tasks_json: string }>(
    "SELECT kind, tasks_json FROM dbo.week_baselines WITH (UPDLOCK, HOLDLOCK) WHERE week_start = @p0;",
    [weekStart],
    signal,
  );
  if (instant < start) throw new Error("Week has not started");
  if (row && row.kind !== "planned") return row;
  const first = await tx.queryOne<{ at: string | null }>(
    "SELECT MIN(occurred_at) AS at FROM dbo.task_events;",
    [],
    signal,
  );
  const initial = !first?.at || DateTime.fromISO(first.at) > start;
  const kind = initial ? "midweek_initial" : "frozen";
  let state = await snapshot(
    tx,
    initial
      ? (instant < end ? instant : end).toUTC().toISO()!
      : start.toUTC().toISO()!,
    signal,
  );
  if (row?.kind === "planned") {
    const selected = new Set(
      (JSON.parse(row.tasks_json) as Task[]).map((t) => t.id),
    );
    state = state.filter((t) => selected.has(t.id));
  }
  state = state.filter(
    (t) =>
      !t.planned_date ||
      (t.planned_date >= weekStart && t.planned_date < end.toISODate()!),
  );
  const tasks = JSON.stringify(state);
  if (row) {
    await tx.execute(
      `UPDATE dbo.week_baselines
       SET kind = @p1, tasks_json = @p2, frozen_at = @p3
       WHERE week_start = @p0;`,
      [weekStart, kind, tasks, instant.toISO()!],
      signal,
    );
  } else {
    await tx.execute(
      `INSERT INTO dbo.week_baselines (id, week_start, starts_at, kind, tasks_json, frozen_at, created_at)
       VALUES (@p0, @p1, @p2, @p3, @p4, @p5, @p6);`,
      [
        randomUUID(),
        weekStart,
        start.toUTC().toISO()!,
        kind,
        tasks,
        instant.toISO()!,
        now(),
      ],
      signal,
    );
  }
  return { kind, tasks_json: tasks };
}
export async function freezeBaseline(
  db: Db,
  weekStart: string,
  tz: string,
  instant: DateTime = DateTime.utc(),
  signal?: AbortSignal,
) {
  return db.transaction(
    (tx) => freezeBaselineTx(tx, weekStart, tz, instant, signal),
    { signal },
  );
}
export async function editFutureBaseline(
  db: Db,
  weekStart: string,
  tasks: Task[],
  tz: string,
  instant: DateTime = DateTime.utc(),
  signal?: AbortSignal,
) {
  return db.transaction(
    async (tx) => {
      const { start } = weekBounds(weekStart, tz);
      if (instant >= start) throw new Error("Baseline is frozen at week start");
      const existing = await tx.queryOne<{ frozen_at: string | null }>(
        "SELECT frozen_at FROM dbo.week_baselines WITH (UPDLOCK, HOLDLOCK) WHERE week_start = @p0;",
        [weekStart],
      );
      if (existing) {
        if (existing.frozen_at === null) {
          await tx.execute(
            "UPDATE dbo.week_baselines SET tasks_json = @p1 WHERE week_start = @p0 AND frozen_at IS NULL;",
            [weekStart, JSON.stringify(tasks)],
          );
        }
      } else {
        await tx.execute(
          `INSERT INTO dbo.week_baselines (id, week_start, starts_at, kind, tasks_json, frozen_at, created_at)
           VALUES (@p0, @p1, @p2, N'planned', @p3, NULL, @p4);`,
          [
            randomUUID(),
            weekStart,
            start.toUTC().toISO()!,
            JSON.stringify(tasks),
            now(),
          ],
        );
      }
    },
    { signal },
  );
}
