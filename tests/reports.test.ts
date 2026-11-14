import { afterEach, expect, it, vi } from "vitest";
import { DateTime } from "luxon";
import { fixture } from "./helpers.js";
import { saveTask } from "../server/features/tasks/service.js";
import {
  weekAt,
  freezeBaseline,
  editFutureBaseline,
} from "../server/features/reports/calendar.js";
import { ReportService } from "../server/features/reports/service.js";
import { CliProvider } from "../server/providers/index.js";
const clean: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const fn of clean.splice(0).reverse()) await fn();
});
it("reconstructs offline weeks from event snapshots and respects Friday 24:00 Amman", async () => {
  const f = await fixture();
  clean.push(f.close);
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-10-30T10:00:00Z"));
  const task = saveTask(f.db, {
    title: "Original",
    finished: false,
    canceled: false,
    plannedDate: null,
  });
  vi.setSystemTime(new Date("2026-11-02T10:00:00Z"));
  saveTask(
    f.db,
    { title: "Original", finished: true, canceled: false, plannedDate: null },
    task.id,
  );
  vi.setSystemTime(new Date("2026-11-20T20:59:59Z"));
  expect(weekAt(DateTime.utc()).weekStart).toBe("2026-11-14");
  vi.setSystemTime(new Date("2026-11-20T21:00:00Z"));
  expect(weekAt(DateTime.utc()).weekStart).toBe("2026-11-21");
  const service = new ReportService(f.db, [], "Asia/Amman");
  service.schedule();
  expect(
    f.db
      .prepare("SELECT week_start FROM weekly_reports ORDER BY week_start")
      .all(),
  ).toEqual(
    ["2026-10-24", "2026-10-31", "2026-11-07", "2026-11-14"].map(
      (week_start) => ({ week_start }),
    ),
  );
  expect(
    JSON.parse(freezeBaseline(f.db, "2026-10-31", "Asia/Amman").tasks_json).map(
      (t: any) => t.title,
    ),
  ).toEqual(["Original"]);
  expect(
    JSON.parse(freezeBaseline(f.db, "2026-11-07", "Asia/Amman").tasks_json),
  ).toEqual([]);
});
it("renews at 30 seconds and fences stale completion after reclaim", async () => {
  const f = await fixture();
  clean.push(f.close);
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-18T10:00:00Z"));
  let finish!: (v: any) => void;
  const p = new CliProvider("codex", "unused");
  p.readiness = {
    installed: true,
    configured: true,
    capable: true,
    lastRun: null,
  };
  p.run = vi.fn(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  ) as any;
  const service = new ReportService(f.db, [p], "Asia/Amman"),
    id = service.enqueue("2026-11-07", "manual")!;
  const work = service.tick();
  const first = f.db
    .prepare("SELECT * FROM weekly_reports WHERE id=?")
    .get(id) as any;
  await vi.advanceTimersByTimeAsync(29999);
  expect(
    (
      f.db
        .prepare("SELECT lease_expires_at FROM weekly_reports WHERE id=?")
        .get(id) as any
    ).lease_expires_at,
  ).toBe(first.lease_expires_at);
  await vi.advanceTimersByTimeAsync(1);
  expect(
    (
      f.db
        .prepare("SELECT lease_expires_at FROM weekly_reports WHERE id=?")
        .get(id) as any
    ).lease_expires_at,
  ).toBe(new Date(Date.now() + 90000).toISOString());
  f.db
    .prepare("UPDATE weekly_reports SET lease_expires_at=? WHERE id=?")
    .run("2000-01-01T00:00:00.000Z", id);
  const next = service.claim()!;
  expect(next.claim_token).not.toBe(first.claim_token);
  finish({ summary: "stale", completed: [], concerns: [], nextWeek: [] });
  await work;
  expect(
    f.db
      .prepare(
        "SELECT status,claim_token,result_json FROM weekly_reports WHERE id=?",
      )
      .get(id),
  ).toEqual({
    status: "running",
    claim_token: next.claim_token,
    result_json: null,
  });
});
it("freezes planned baseline at Saturday exactly and synthesizes provider attribution with exact breakdown", async () => {
  const f = await fixture();
  clean.push(f.close);
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-13T12:00:00Z"));
  const task = saveTask(f.db, {
    title: "Practice",
    finished: false,
    canceled: false,
    plannedDate: "2026-11-14",
  });
  editFutureBaseline(f.db, "2026-11-14", [task], "Asia/Amman");
  vi.setSystemTime(new Date("2026-11-13T21:00:00Z"));
  expect(() =>
    editFutureBaseline(f.db, "2026-11-14", [], "Asia/Amman"),
  ).toThrow("frozen");
  expect(
    JSON.parse(freezeBaseline(f.db, "2026-11-14", "Asia/Amman").tasks_json),
  ).toHaveLength(1);
  saveTask(
    f.db,
    {
      title: "Practice",
      finished: true,
      canceled: false,
      plannedDate: "2026-11-14",
    },
    task.id,
  );
  vi.setSystemTime(new Date("2026-11-21T12:00:00Z"));
  const providers = (["codex", "antigravity"] as const).map((name) => {
    const p = new CliProvider(name, "unused");
    p.readiness = {
      installed: true,
      configured: true,
      capable: true,
      lastRun: null,
    };
    p.run = vi.fn(async () => ({
      summary: `${name} summary`,
      completed: ["Practice"],
      concerns: [],
      nextWeek: ["Continue"],
    })) as any;
    return p;
  });
  const service = new ReportService(f.db, providers, "Asia/Amman");
  const id = service.enqueue("2026-11-14", "manual")!;
  await service.tick();
  const row = f.db
    .prepare("SELECT * FROM weekly_reports WHERE id=?")
    .get(id) as any;
  expect(row.status).toBe("succeeded");
  const result = JSON.parse(row.result_json);
  expect(result.breakdown.completed).toHaveLength(1);
  expect(result.breakdown.missed).toHaveLength(0);
  expect(result.synthesis.summaries.map((s: any) => s.provider)).toEqual([
    "codex",
    "antigravity",
  ]);
});
it.each([2, 3])("requeues failed reports and can succeed on attempt %i", async (successAttempt) => {
  const f = await fixture();
  clean.push(f.close);
  const provider = new CliProvider("codex", "unused");
  provider.readiness = {
    installed: true, configured: true, capable: true, lastRun: null,
  };
  const run = vi.fn();
  for (let attempt = 1; attempt < successAttempt; attempt++)
    run.mockRejectedValueOnce(new Error("Provider failed"));
  run.mockResolvedValueOnce({
    summary: "Recovered", completed: [], concerns: [], nextWeek: [],
  });
  provider.run = run;
  const service = new ReportService(f.db, [provider], "Asia/Amman");
  const id = service.enqueue("2026-11-07", "manual")!;
  for (let attempt = 1; attempt < successAttempt; attempt++) {
    await service.tick();
    expect(f.db.prepare(
      "SELECT status,attempts,claim_token,lease_expires_at,error FROM weekly_reports WHERE id=?",
    ).get(id)).toEqual({
      status: "pending", attempts: attempt, claim_token: null,
      lease_expires_at: null, error: "Error: Error: Provider failed",
    });
  }
  await service.tick();
  expect(f.db.prepare(
    "SELECT status,attempts,lease_expires_at FROM weekly_reports WHERE id=?",
  ).get(id)).toEqual({
    status: "succeeded", attempts: successAttempt, lease_expires_at: null,
  });
  await service.tick();
  expect(run).toHaveBeenCalledTimes(successAttempt);
});
it("fails permanently on the third report attempt", async () => {
  const f = await fixture();
  clean.push(f.close);
  const provider = new CliProvider("codex", "unused");
  provider.readiness = {
    installed: true, configured: true, capable: true, lastRun: null,
  };
  provider.run = vi.fn().mockRejectedValue(new Error("Provider failed"));
  const service = new ReportService(f.db, [provider], "Asia/Amman");
  const id = service.enqueue("2026-11-07", "manual")!;
  for (let attempt = 1; attempt <= 3; attempt++) {
    await service.tick();
    expect(f.db.prepare(
      "SELECT status,attempts,claim_token,lease_expires_at,error FROM weekly_reports WHERE id=?",
    ).get(id)).toEqual({
      status: attempt < 3 ? "pending" : "failed", attempts: attempt,
      claim_token: null, lease_expires_at: null, error: "Error: Error: Provider failed",
    });
  }
  await service.tick();
  expect(provider.run).toHaveBeenCalledTimes(3);
});
it.each(["pending", "running"])("never claims an exhausted %s report", async (status) => {
  const f = await fixture();
  clean.push(f.close);
  const service = new ReportService(f.db, [], "Asia/Amman");
  const id = service.enqueue("2026-11-07", "manual")!;
  f.db.prepare(
    "UPDATE weekly_reports SET status=?,attempts=3,lease_expires_at=NULL WHERE id=?",
  ).run(status, id);
  expect(service.claim()).toBeUndefined();
  f.db.prepare("UPDATE weekly_reports SET attempts=2 WHERE id=?").run(id);
  expect(service.claim()?.attempts).toBe(3);
});
