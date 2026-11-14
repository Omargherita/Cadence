import { DateTime } from "luxon";
import { randomUUID } from "node:crypto";
import { type Db, immediate, now } from "../../db/index.js";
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
function snapshot(db: Db, cutoff: string) {
  return db
    .prepare(
      `SELECT e.snapshot_json FROM task_events e JOIN (SELECT task_id,MAX(id) id FROM task_events WHERE occurred_at < ? GROUP BY task_id) latest ON e.id=latest.id ORDER BY e.task_id`,
    )
    .all(cutoff)
    .map(
      (r) => JSON.parse((r as { snapshot_json: string }).snapshot_json) as Task,
    )
    .filter((t) => !t.finished && !t.canceled_at);
}
export function freezeBaseline(
  db: Db,
  weekStart: string,
  tz: string,
  instant: DateTime = DateTime.utc(),
) {
  return immediate(db, () => {
    const { start, end } = weekBounds(weekStart, tz);
    const row = db
      .prepare("SELECT * FROM week_baselines WHERE week_start=?")
      .get(weekStart) as { kind: string; tasks_json: string } | undefined;
    if (instant < start) throw new Error("Week has not started");
    if (row && row.kind !== "planned") return row;
    const first = db
      .prepare("SELECT MIN(occurred_at) at FROM task_events")
      .get() as { at: string | null };
    const initial = !first.at || DateTime.fromISO(first.at) > start;
    const kind = initial ? "midweek_initial" : "frozen";
    let state = snapshot(
      db,
      initial
        ? (instant < end ? instant : end).toUTC().toISO()!
        : start.toUTC().toISO()!,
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
    db.prepare(
      `INSERT INTO week_baselines(id,week_start,starts_at,kind,tasks_json,frozen_at,created_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(week_start) DO UPDATE SET kind=excluded.kind,tasks_json=excluded.tasks_json,frozen_at=excluded.frozen_at`,
    ).run(
      randomUUID(),
      weekStart,
      start.toUTC().toISO(),
      kind,
      tasks,
      instant.toISO(),
      now(),
    );
    return { kind, tasks_json: tasks };
  });
}
export function editFutureBaseline(
  db: Db,
  weekStart: string,
  tasks: Task[],
  tz: string,
  instant: DateTime = DateTime.utc(),
) {
  return immediate(db, () => {
    const { start } = weekBounds(weekStart, tz);
    if (instant >= start) throw new Error("Baseline is frozen at week start");
    db.prepare(
      `INSERT INTO week_baselines VALUES(?,?,?,'planned',?,NULL,?) ON CONFLICT(week_start) DO UPDATE SET tasks_json=excluded.tasks_json WHERE week_baselines.frozen_at IS NULL`,
    ).run(
      randomUUID(),
      weekStart,
      start.toUTC().toISO(),
      JSON.stringify(tasks),
      now(),
    );
  });
}
