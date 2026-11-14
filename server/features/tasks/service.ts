import { randomUUID } from "node:crypto";
import { DateTime } from "luxon";
import { weekAt } from "../reports/calendar.js";
import { z } from "zod";
import { type Db, immediate, now } from "../../db/index.js";
export const taskInput = z
  .object({
    title: z.string().trim().min(1).max(1000),
    finished: z.boolean().default(false),
    canceled: z.boolean().default(false),
    plannedDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .nullable()
      .optional(),
    status: z.enum(["todo", "active", "finished"]).optional(),
  })
  .refine(
    (v) => !((v.finished || v.status === "finished") && v.canceled),
    "Canceled tasks cannot be completed",
  );
export type Task = {
  id: string;
  title: string;
  finished: number;
  completed_at: string | null;
  canceled_at: string | null;
  created_at: string;
  updated_at: string;
  planned_date?: string | null;
  board_status?: "todo" | "active" | "finished";
};
export function saveTask(
  db: Db,
  input: z.infer<typeof taskInput>,
  id: string = randomUUID(),
  tz = "Asia/Amman",
) {
  return immediate(db, () => {
    const old = db.prepare("SELECT * FROM tasks WHERE id=?").get(id) as
      Task | undefined;
    const at = now();
    const instant = DateTime.utc();
    const today = instant.setZone(tz).toISODate()!;
    const date =
      input.plannedDate === undefined
        ? (old ? (old.planned_date ?? null) : today)
        : input.plannedDate;
    if (date && !DateTime.fromISO(date).isValid)
      throw new Error("Invalid planned date");
    if ((old?.planned_date && old.planned_date < today) || (date && date < today))
      throw new Error("Past days cannot be edited");
    const finished = input.status
      ? input.status === "finished"
      : input.finished;
    const boardStatus = finished
      ? "finished"
      : (input.status ??
        (old?.board_status === "active" ? "active" : "todo"));
    const isFrozen = (day: string) =>
      weekAt(DateTime.fromISO(day, { zone: tz }), tz).start <= instant;
    // Check the source as well as the destination so moving a task cannot
    // bypass the permissions of its existing day.
    if (
      old?.planned_date &&
      isFrozen(old.planned_date) &&
      (old.planned_date !== date ||
        (old.planned_date > today &&
          (input.title !== old.title ||
            input.canceled !== !!old.canceled_at ||
            finished !== !!old.finished ||
            boardStatus !== old.board_status)))
    )
      throw new Error(
        "The weekly plan is frozen; cancel or reopen today's task instead",
      );
    if (
      date &&
      date > today &&
      isFrozen(date) &&
      (!old || old.planned_date !== date)
    )
      throw new Error("The weekly plan is frozen at Saturday 00:00 Asia/Amman");
    if (
      date &&
      date > today &&
      (input.finished || (input.status && input.status !== "todo"))
    )
      throw new Error(
        "Future days can be planned; progress changes are available on the day",
      );
    const task: Task = {
      id,
      title: input.title,
      finished: +finished,
      completed_at: finished ? (old?.completed_at ?? at) : null,
      canceled_at: input.canceled ? (old?.canceled_at ?? at) : null,
      created_at: old?.created_at ?? at,
      updated_at: at,
      planned_date: date,
      board_status: boardStatus,
    };
    db.prepare(
      `INSERT INTO tasks(id,title,finished,completed_at,canceled_at,created_at,updated_at,planned_date,board_status) VALUES(@id,@title,@finished,@completed_at,@canceled_at,@created_at,@updated_at,@planned_date,@board_status) ON CONFLICT(id) DO UPDATE SET title=excluded.title,finished=excluded.finished,completed_at=excluded.completed_at,canceled_at=excluded.canceled_at,updated_at=excluded.updated_at,planned_date=excluded.planned_date,board_status=excluded.board_status`,
    ).run(task);
    const type = !old
      ? "created"
      : task.canceled_at
        ? "canceled"
        : task.finished
          ? "completed"
          : old.finished
            ? "reopened"
            : "updated";
    db.prepare(
      "INSERT INTO task_events(task_id,event_type,occurred_at,snapshot_json) VALUES(?,?,?,?)",
    ).run(id, type, at, JSON.stringify(task));
    return task;
  });
}
