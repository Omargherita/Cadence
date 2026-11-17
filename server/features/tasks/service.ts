import { randomUUID } from "node:crypto";
import { DateTime } from "luxon";
import { weekAt } from "../reports/calendar.js";
import { z } from "zod";
import { type Db, now } from "../../db/index.js";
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
export async function saveTask(
  db: Db,
  input: z.infer<typeof taskInput>,
  id: string = randomUUID(),
  tz = "Asia/Amman",
  signal?: AbortSignal,
): Promise<Task> {
  return db.transaction(
    async (tx) => {
      const old = await tx.queryOne<Task>(
        "SELECT id, title, finished, completed_at, canceled_at, created_at, updated_at, planned_date, board_status FROM dbo.tasks WITH (UPDLOCK, HOLDLOCK) WHERE id = @p0;",
        [id],
      );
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
      if (old) {
        await tx.execute(
          `UPDATE dbo.tasks
           SET title = @p1, finished = @p2, completed_at = @p3, canceled_at = @p4,
               updated_at = @p5, planned_date = @p6, board_status = @p7
           WHERE id = @p0;`,
          [
            task.id,
            task.title,
            task.finished,
            task.completed_at,
            task.canceled_at,
            task.updated_at,
            task.planned_date ?? null,
            task.board_status ?? "todo",
          ],
        );
      } else {
        await tx.execute(
          `INSERT INTO dbo.tasks (id, title, finished, completed_at, canceled_at, created_at, updated_at, planned_date, board_status)
           VALUES (@p0, @p1, @p2, @p3, @p4, @p5, @p6, @p7, @p8);`,
          [
            task.id,
            task.title,
            task.finished,
            task.completed_at,
            task.canceled_at,
            task.created_at,
            task.updated_at,
            task.planned_date ?? null,
            task.board_status ?? "todo",
          ],
        );
      }
      const type = !old
        ? "created"
        : task.canceled_at
          ? "canceled"
          : task.finished
            ? "completed"
            : old.finished
              ? "reopened"
              : "updated";
      await tx.execute(
        "INSERT INTO dbo.task_events (task_id, event_type, occurred_at, snapshot_json) VALUES (@p0, @p1, @p2, @p3);",
        [id, type, at, JSON.stringify(task)],
      );
      return task;
    },
    { signal },
  );
}
