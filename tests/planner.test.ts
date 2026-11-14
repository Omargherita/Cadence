import { afterEach, expect, it, vi } from "vitest";
import { fixture } from "./helpers.js";
import { saveTask, taskInput } from "../server/features/tasks/service.js";
import type { Db } from "../server/db/index.js";
const taskState = (db: Db) => ({
  tasks: db.prepare("SELECT * FROM tasks ORDER BY id").all(),
  events: db.prepare("SELECT * FROM task_events ORDER BY id").all(),
});
const clean: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const fn of clean.splice(0).reverse()) await fn();
});
it("allows pre-plan edits before Saturday, freezes future days at the boundary, and supports day-of state changes", async () => {
  const f = await fixture();
  clean.push(f.close);
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-13T20:59:59Z"));
  const task = saveTask(f.db, {
    title: "Scales",
    finished: false,
    canceled: false,
    plannedDate: "2026-11-15",
  });
  const edit = saveTask(
    f.db,
    {
      title: "Arpeggios",
      finished: false,
      canceled: false,
      plannedDate: "2026-11-15",
    },
    task.id,
  );
  expect(edit.title).toBe("Arpeggios");
  vi.setSystemTime(new Date("2026-11-13T21:00:00Z"));
  expect(() =>
    saveTask(
      f.db,
      {
        title: "Changed",
        finished: false,
        canceled: false,
        plannedDate: "2026-11-15",
      },
      task.id,
    ),
  ).toThrow("frozen");
  expect(() =>
    saveTask(
      f.db,
      {
        title: "Arpeggios",
        finished: false,
        canceled: false,
        plannedDate: "2026-11-16",
      },
      task.id,
    ),
  ).toThrow("frozen");
  vi.setSystemTime(new Date("2026-11-15T10:00:00Z"));
  expect(
    saveTask(
      f.db,
      {
        title: "Arpeggios",
        finished: false,
        canceled: false,
        status: "active",
      },
      task.id,
    ).board_status,
  ).toBe("active");
  expect(
    saveTask(
      f.db,
      { title: "Arpeggios", finished: false, canceled: true },
      task.id,
    ).canceled_at,
  ).not.toBeNull();
  expect(
    saveTask(
      f.db,
      { title: "Arpeggios", finished: false, canceled: false },
      task.id,
    ).canceled_at,
  ).toBeNull();
  expect(
    saveTask(
      f.db,
      { title: "Arpeggios", finished: true, canceled: false },
      task.id,
    ),
  ).toMatchObject({ finished: 1, board_status: "finished" });
  expect(
    saveTask(
      f.db,
      { title: "Arpeggios", finished: false, canceled: false },
      task.id,
    ),
  ).toMatchObject({ finished: 0, completed_at: null, board_status: "todo" });
  expect(
    saveTask(
      f.db,
      { title: "Day-of title", finished: false, canceled: false },
      task.id,
    ),
  ).toMatchObject({ title: "Day-of title", planned_date: "2026-11-15" });
  expect(
    taskInput.safeParse({
      title: "Invalid",
      status: "finished",
      canceled: true,
    }).success,
  ).toBe(false);
});

it("defaults new tasks to today but preserves explicit and existing null dates", async () => {
  const f = await fixture();
  clean.push(f.close);
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-14T10:00:00Z"));
  const input = { title: "Practice", finished: false, canceled: false };
  const dated = saveTask(f.db, input);
  const undated = saveTask(f.db, { ...input, plannedDate: null });
  expect(dated.planned_date).toBe("2026-11-14");
  expect(undated.planned_date).toBeNull();
  vi.setSystemTime(new Date("2026-11-15T10:00:00Z"));
  const updated = saveTask(
    f.db,
    { ...input, title: "Edited undated task", plannedDate: undefined },
    undated.id,
  );
  expect(updated.planned_date).toBeNull();
  expect(f.db.prepare("SELECT planned_date FROM tasks WHERE id=?").get(dated.id))
    .toEqual({ planned_date: "2026-11-14" });
  expect(f.db.prepare("SELECT planned_date FROM tasks WHERE id=?").get(undated.id))
    .toEqual({ planned_date: null });
  const event = f.db.prepare(
    "SELECT snapshot_json FROM task_events WHERE task_id=? ORDER BY id DESC LIMIT 1",
  ).get(undated.id) as { snapshot_json: string };
  expect(JSON.parse(event.snapshot_json)).toMatchObject({
    title: "Edited undated task", planned_date: null,
  });
});

it.each([
  ["same past day", "2026-11-13"],
  ["omitted date", undefined],
  ["today", "2026-11-14"],
  ["null", null],
] as const)("rejects past-day edits to %s without writing rows or events", async (_, plannedDate) => {
  const f = await fixture();
  clean.push(f.close);
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-13T10:00:00Z"));
  const input = { title: "Practice", finished: false, canceled: false };
  const task = saveTask(f.db, input);
  vi.setSystemTime(new Date("2026-11-14T10:00:00Z"));
  const before = taskState(f.db);
  expect(() => saveTask(f.db, { ...input, title: "Changed", plannedDate }, task.id))
    .toThrow("Past days");
  expect(taskState(f.db)).toEqual(before);
});

it.each([
  { title: "Changed" },
  { canceled: true },
  { plannedDate: "2026-11-16" },
  { plannedDate: "2026-11-21" },
  { plannedDate: "2026-11-14" },
  { plannedDate: null },
  { finished: true },
  { status: "active" as const },
  { status: "finished" as const },
])("rejects frozen future-day changes %j without writing rows or events", async (change) => {
  const f = await fixture();
  clean.push(f.close);
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-13T20:59:59Z"));
  const input = {
    title: "Practice", finished: false, canceled: false, plannedDate: "2026-11-15",
  };
  const task = saveTask(f.db, input);
  vi.setSystemTime(new Date("2026-11-13T21:00:00Z"));
  const before = taskState(f.db);
  expect(() => saveTask(f.db, { ...input, ...change }, task.id)).toThrow("frozen");
  expect(taskState(f.db)).toEqual(before);
});

it("allows creating, editing and moving tasks within an unfrozen future week", async () => {
  const f = await fixture();
  clean.push(f.close);
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-13T20:59:59Z"));
  const input = { title: "Practice", finished: false, canceled: false };
  const task = saveTask(f.db, { ...input, plannedDate: "2026-11-15" });
  expect(saveTask(f.db, {
    ...input, title: "Scales", plannedDate: "2026-11-16",
  }, task.id)).toMatchObject({ title: "Scales", planned_date: "2026-11-16" });
  expect(saveTask(f.db, { ...input, plannedDate: null }, task.id).planned_date).toBeNull();
  expect(saveTask(f.db, { ...input, plannedDate: "2026-11-17" }, task.id).planned_date)
    .toBe("2026-11-17");
  expect(f.db.prepare("SELECT COUNT(*) count FROM task_events WHERE task_id=?").get(task.id))
    .toEqual({ count: 4 });
});

it("rejects adding or moving an undated task into a frozen future day", async () => {
  const f = await fixture();
  clean.push(f.close);
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-14T10:00:00Z"));
  const input = { title: "Practice", finished: false, canceled: false };
  const task = saveTask(f.db, { ...input, plannedDate: null });
  const before = taskState(f.db);
  for (const id of [undefined, task.id]) {
    expect(() => saveTask(f.db, { ...input, plannedDate: "2026-11-15" }, id))
      .toThrow("frozen");
    expect(taskState(f.db)).toEqual(before);
  }
});
