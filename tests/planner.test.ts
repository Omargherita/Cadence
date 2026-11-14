import { afterEach, expect, it, vi } from "vitest";
import { fixture } from "./helpers.js";
import { saveTask, taskInput } from "../server/features/tasks/service.js";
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
    taskInput.safeParse({
      title: "Invalid",
      status: "finished",
      canceled: true,
    }).success,
  ).toBe(false);
});
