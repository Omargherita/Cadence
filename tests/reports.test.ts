import { afterEach, expect, it, vi } from "vitest";
import { writeFile, readFile, access } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { buildApp } from "../server/app.js";
import { config } from "../server/config.js";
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
import * as processRunner from "../server/providers/process.js";
const clean: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const fn of clean.splice(0).reverse()) await fn();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it.each([
  { name: "callback", notify: () => {} },
  { name: "async callback", notify: async () => {} },
  { name: "throwing callback", notify: () => { throw new Error("Notification unavailable"); } },
  { name: "rejecting callback", notify: async () => { throw new Error("Notification unavailable"); } },
  { name: "unexpected callback error", notify: () => { throw "Notification unavailable"; } },
  { name: "invalid thenable callback", notify: () => ({ get then() { throw new Error("Invalid thenable"); } }) },
  { name: "notify-send fallback", notify: undefined },
  { name: "failed notify-send fallback", notify: undefined, fallbackFails: true },
])("delivers report-ready notifications best-effort with $name", async ({ notify, fallbackFails }) => {
  const f = await fixture();
  clean.push(f.close);
  const runProcess = vi.spyOn(processRunner, "runProcess");
  if (fallbackFails) runProcess.mockRejectedValue(new Error("notify-send unavailable"));
  else runProcess.mockResolvedValue({ stdout: "", stderr: "" });
  const onReportReady = notify === undefined ? undefined : vi.fn(notify);
  const built = await buildApp({
    db: f.db,
    cfg: config(process.env, { dataDir: f.dir, db: f.dbConfig }),
    workers: false,
    probeProviders: false,
    onReportReady,
  });
  clean.push(() => built.app.close());
  const provider = built.providers[0]!;
  provider.readiness = { installed: true, configured: true, capable: true, lastRun: null };
  provider.run = vi.fn().mockResolvedValue({
    summary: "Ready", completed: [], concerns: [], nextWeek: [],
  });
  const id = (await built.reports.enqueue("2026-11-07", "scheduled"))!;
  if (onReportReady) expect(onReportReady).not.toHaveBeenCalled();
  expect(runProcess).not.toHaveBeenCalled();
  await expect(built.reports.tick()).resolves.toBeUndefined();
  // A completed report must not be regenerated or notified a second time.
  await built.reports.tick();
  expect(
    await f.db.queryOne(
      "SELECT status, attempts, error, read_at FROM dbo.weekly_reports WHERE id = @p0;",
      [id],
    ),
  ).toEqual({ status: "succeeded", attempts: 1, error: null, read_at: null });
  const inbox = (await built.reports.inbox()) as {
    id: string;
    result_json: string;
  }[];
  expect(inbox).toHaveLength(1);
  expect(inbox[0]!.id).toBe(id);
  expect(JSON.parse(inbox[0]!.result_json).synthesis.summaries[0].text).toBe(
    "Ready",
  );
  expect(await built.reports.read(id)).toBe(1);
  if (onReportReady) {
    expect(onReportReady).toHaveBeenCalledExactlyOnceWith(id);
    expect(runProcess).not.toHaveBeenCalled();
  } else {
    expect(runProcess).toHaveBeenCalledExactlyOnceWith(
      "notify-send",
      ["Cadence", "Your weekly report is ready"],
      { timeoutMs: 5000, signal: expect.any(AbortSignal) },
    );
  }
});
it("reconstructs offline weeks from event snapshots and respects Friday 24:00 Amman", async () => {
  const f = await fixture();
  clean.push(f.close);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-30T10:00:00Z"));
  const task = await saveTask(f.db, {
    title: "Original",
    finished: false,
    canceled: false,
    plannedDate: null,
  });
  vi.setSystemTime(new Date("2026-11-02T10:00:00Z"));
  await saveTask(
    f.db,
    { title: "Original", finished: true, canceled: false, plannedDate: null },
    task.id,
  );
  vi.setSystemTime(new Date("2026-11-20T20:59:59Z"));
  expect(weekAt(DateTime.utc()).weekStart).toBe("2026-11-14");
  vi.setSystemTime(new Date("2026-11-20T21:00:00Z"));
  expect(weekAt(DateTime.utc()).weekStart).toBe("2026-11-21");
  const service = new ReportService(f.db, [], "Asia/Amman");
  await service.schedule();
  expect(
    await f.db.query("SELECT week_start FROM dbo.weekly_reports ORDER BY week_start;"),
  ).toEqual(
    ["2026-10-24", "2026-10-31", "2026-11-07", "2026-11-14"].map(
      (week_start) => ({ week_start }),
    ),
  );
  expect(
    JSON.parse(
      (await freezeBaseline(f.db, "2026-10-31", "Asia/Amman")).tasks_json,
    ).map((t: any) => t.title),
  ).toEqual(["Original"]);
  expect(
    JSON.parse(
      (await freezeBaseline(f.db, "2026-11-07", "Asia/Amman")).tasks_json,
    ),
  ).toEqual([]);
});
it("renews at 30 seconds and fences stale completion after reclaim", async () => {
  const f = await fixture();
  clean.push(f.close);
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  vi.setSystemTime(new Date("2026-11-18T10:00:00Z"));
  let finish!: (v: any) => void;
  let started!: () => void;
  const runStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  const p = new CliProvider("codex", "unused");
  p.readiness = {
    installed: true,
    configured: true,
    capable: true,
    lastRun: null,
  };
  p.run = vi.fn(() => {
    started();
    return new Promise((resolve) => {
      finish = resolve;
    });
  }) as any;
  const onReportReady = vi.fn();
  const service = new ReportService(
      f.db,
      [p],
      "Asia/Amman",
      undefined,
      onReportReady,
    ),
    id = (await service.enqueue("2026-11-07", "manual"))!;
  const work = service.tick();
  await runStarted;
  const first = (await f.db.queryOne(
    "SELECT * FROM dbo.weekly_reports WHERE id = @p0;",
    [id],
  )) as any;
  await vi.advanceTimersByTimeAsync(29999);
  expect(
    (
      (await f.db.queryOne(
        "SELECT lease_expires_at FROM dbo.weekly_reports WHERE id = @p0;",
        [id],
      )) as any
    ).lease_expires_at,
  ).toBe(first.lease_expires_at);
  await vi.advanceTimersByTimeAsync(1);
  const expectedRenewed = new Date(Date.now() + 90000).toISOString();
  await vi.waitFor(
    async () =>
      expect(
        (
          (await f.db.queryOne(
            "SELECT lease_expires_at FROM dbo.weekly_reports WHERE id = @p0;",
            [id],
          )) as any
        ).lease_expires_at,
      ).toBe(expectedRenewed),
    { timeout: 5000 },
  );
  await f.db.execute(
    "UPDATE dbo.weekly_reports SET lease_expires_at = @p0 WHERE id = @p1;",
    ["2000-01-01T00:00:00.000Z", id],
  );
  const next = (await service.claim())!;
  expect(next.claim_token).not.toBe(first.claim_token);
  finish({ summary: "stale", completed: [], concerns: [], nextWeek: [] });
  await work;
  expect(
    await f.db.queryOne(
      "SELECT status, claim_token, result_json FROM dbo.weekly_reports WHERE id = @p0;",
      [id],
    ),
  ).toEqual({
    status: "running",
    claim_token: next.claim_token,
    result_json: null,
  });
  expect(onReportReady).not.toHaveBeenCalled();
});
it("freezes planned baseline at Saturday exactly and synthesizes provider attribution with exact breakdown", async () => {
  const f = await fixture();
  clean.push(f.close);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-13T12:00:00Z"));
  const task = await saveTask(f.db, {
    title: "Practice",
    finished: false,
    canceled: false,
    plannedDate: "2026-11-14",
  });
  await editFutureBaseline(f.db, "2026-11-14", [task], "Asia/Amman");
  vi.setSystemTime(new Date("2026-11-13T21:00:00Z"));
  await expect(
    editFutureBaseline(f.db, "2026-11-14", [], "Asia/Amman"),
  ).rejects.toThrow("frozen");
  expect(
    JSON.parse(
      (await freezeBaseline(f.db, "2026-11-14", "Asia/Amman")).tasks_json,
    ),
  ).toHaveLength(1);
  await saveTask(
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
  const id = (await service.enqueue("2026-11-14", "manual"))!;
  await service.tick();
  const row = (await f.db.queryOne(
    "SELECT * FROM dbo.weekly_reports WHERE id = @p0;",
    [id],
  )) as any;
  expect(row.status).toBe("succeeded");
  const result = JSON.parse(row.result_json);
  expect(result.breakdown.completed).toHaveLength(1);
  expect(result.breakdown.missed).toHaveLength(0);
  expect(result.synthesis.summaries.map((s: any) => s.provider)).toEqual([
    "codex",
    "antigravity",
  ]);
});
it.each([2, 3])(
  "requeues failed reports and can succeed on attempt %i",
  async (successAttempt) => {
    const f = await fixture();
    clean.push(f.close);
    const provider = new CliProvider("codex", "unused");
    provider.readiness = {
      installed: true,
      configured: true,
      capable: true,
      lastRun: null,
    };
    const run = vi.fn();
    for (let attempt = 1; attempt < successAttempt; attempt++)
      run.mockRejectedValueOnce(new Error("Provider failed"));
    run.mockResolvedValueOnce({
      summary: "Recovered",
      completed: [],
      concerns: [],
      nextWeek: [],
    });
    provider.run = run;
    const service = new ReportService(f.db, [provider], "Asia/Amman");
    const id = (await service.enqueue("2026-11-07", "manual"))!;
    for (let attempt = 1; attempt < successAttempt; attempt++) {
      await service.tick();
      expect(
        await f.db.queryOne(
          "SELECT status, attempts, claim_token, lease_expires_at, error FROM dbo.weekly_reports WHERE id = @p0;",
          [id],
        ),
      ).toEqual({
        status: "pending",
        attempts: attempt,
        claim_token: null,
        lease_expires_at: null,
        error: "Error: Error: Provider failed",
      });
    }
    await service.tick();
    expect(
      await f.db.queryOne(
        "SELECT status, attempts, lease_expires_at FROM dbo.weekly_reports WHERE id = @p0;",
        [id],
      ),
    ).toEqual({
      status: "succeeded",
      attempts: successAttempt,
      lease_expires_at: null,
    });
    await service.tick();
    expect(run).toHaveBeenCalledTimes(successAttempt);
  },
);
it("fails permanently on the third report attempt", async () => {
  const f = await fixture();
  clean.push(f.close);
  const provider = new CliProvider("codex", "unused");
  provider.readiness = {
    installed: true,
    configured: true,
    capable: true,
    lastRun: null,
  };
  provider.run = vi.fn().mockRejectedValue(new Error("Provider failed"));
  const onReportReady = vi.fn();
  const service = new ReportService(
    f.db,
    [provider],
    "Asia/Amman",
    undefined,
    onReportReady,
  );
  const id = (await service.enqueue("2026-11-07", "manual"))!;
  for (let attempt = 1; attempt <= 3; attempt++) {
    await service.tick();
    expect(
      await f.db.queryOne(
        "SELECT status, attempts, claim_token, lease_expires_at, error FROM dbo.weekly_reports WHERE id = @p0;",
        [id],
      ),
    ).toEqual({
      status: attempt < 3 ? "pending" : "failed",
      attempts: attempt,
      claim_token: null,
      lease_expires_at: null,
      error: "Error: Error: Provider failed",
    });
  }
  await service.tick();
  expect(provider.run).toHaveBeenCalledTimes(3);
  expect(onReportReady).not.toHaveBeenCalled();
});
it.each(["pending", "running"])(
  "never claims an exhausted %s report",
  async (status) => {
    const f = await fixture();
    clean.push(f.close);
    const service = new ReportService(f.db, [], "Asia/Amman");
    const id = (await service.enqueue("2026-11-07", "manual"))!;
    await f.db.execute(
      "UPDATE dbo.weekly_reports SET status = @p0, attempts = 3, lease_expires_at = NULL WHERE id = @p1;",
      [status, id],
    );
    expect(await service.claim()).toBeUndefined();
    await f.db.execute(
      "UPDATE dbo.weekly_reports SET attempts = 2 WHERE id = @p0;",
      [id],
    );
    expect((await service.claim())?.attempts).toBe(3);
  },
);

it.each(["claim", "tick"] as const)(
  "%s recovers only expired exhausted running leases",
  async (operation) => {
    const f = await fixture();
    clean.push(f.close);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-18T10:00:00.000Z"));
    const service = new ReportService(f.db, [], "Asia/Amman");
    const at = new Date().toISOString();
    const cases = [
      { attempts: 3, lease: at, error: null, failed: true },
      {
        attempts: 4,
        lease: "2000-01-01T00:00:00.000Z",
        error: "Prior error",
        failed: true,
      },
      { attempts: 3, lease: null, error: null, failed: false },
      {
        attempts: 3,
        lease: "2099-01-01T00:00:00.000Z",
        error: null,
        failed: false,
      },
    ];
    for (const test of cases) {
      const id = (await service.enqueue("2026-11-07", "manual"))!;
      await f.db.execute(
        "UPDATE dbo.weekly_reports SET status = N'running', attempts = @p0, claim_token = N'old', lease_expires_at = @p1, error = @p2, updated_at = N'old' WHERE id = @p3;",
        [test.attempts, test.lease, test.error, id],
      );
      await service[operation]();
      expect(
        await f.db.queryOne(
          "SELECT status, attempts, claim_token, lease_expires_at, error, updated_at FROM dbo.weekly_reports WHERE id = @p0;",
          [id],
        ),
      ).toEqual({
        status: test.failed ? "failed" : "running",
        attempts: test.attempts,
        claim_token: test.failed ? null : "old",
        lease_expires_at: test.failed ? null : test.lease,
        error: test.failed
          ? (test.error ?? "Report lease expired after maximum attempts")
          : test.error,
        updated_at: test.failed ? at : "old",
      });
    }
  },
);

it.each(["installed", "configured", "capable"] as const)(
  "waits without consuming attempts until provider %s readiness returns",
  async (field) => {
    const f = await fixture();
    clean.push(f.close);
    const provider = new CliProvider("codex", "unused");
    provider.readiness = {
      installed: true,
      configured: true,
      capable: true,
      lastRun: null,
    };
    provider.readiness[field] = false;
    provider.run = vi.fn().mockResolvedValue({
      summary: "Recovered",
      completed: [],
      concerns: [],
      nextWeek: [],
    });
    const service = new ReportService(f.db, [provider], "Asia/Amman");
    const pending = (await service.enqueue("2026-11-07", "manual"))!;
    const expired = (await service.enqueue("2026-10-31", "manual"))!;
    const active = (await service.enqueue("2026-10-24", "manual"))!;
    await f.db.execute(
      "UPDATE dbo.weekly_reports SET status = N'running', attempts = 2, claim_token = N'old', lease_expires_at = @p0 WHERE id = @p1;",
      ["2000-01-01T00:00:00.000Z", expired],
    );
    await f.db.execute(
      "UPDATE dbo.weekly_reports SET status = N'running', attempts = 1, claim_token = N'active', lease_expires_at = @p0 WHERE id = @p1;",
      ["2099-01-01T00:00:00.000Z", active],
    );
    const claim = vi.spyOn(service, "claim");
    for (let i = 0; i < 3; i++) await service.tick();
    expect(claim).not.toHaveBeenCalled();
    const read = (id: string) =>
      f.db.queryOne(
        "SELECT status, attempts, claim_token, lease_expires_at FROM dbo.weekly_reports WHERE id = @p0;",
        [id],
      );
    expect(await read(pending)).toEqual({
      status: "pending",
      attempts: 0,
      claim_token: null,
      lease_expires_at: null,
    });
    expect(await read(expired)).toEqual({
      status: "pending",
      attempts: 2,
      claim_token: null,
      lease_expires_at: null,
    });
    expect(await read(active)).toEqual({
      status: "running",
      attempts: 1,
      claim_token: "active",
      lease_expires_at: "2099-01-01T00:00:00.000Z",
    });
    expect(provider.run).not.toHaveBeenCalled();
    provider.readiness[field] = true;
    await service.tick();
    await service.tick();
    expect(
      await f.db.queryOne(
        "SELECT status, attempts FROM dbo.weekly_reports WHERE id = @p0;",
        [pending],
      ),
    ).toEqual({ status: "succeeded", attempts: 1 });
    expect(
      await f.db.queryOne(
        "SELECT status, attempts FROM dbo.weekly_reports WHERE id = @p0;",
        [expired],
      ),
    ).toEqual({ status: "succeeded", attempts: 3 });
    expect(provider.run).toHaveBeenCalledTimes(2);
  },
);

it("serializes concurrent freezeBaseline calls for the same week without duplicate errors", async () => {
  const f = await fixture();
  clean.push(f.close);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-13T12:00:00Z"));
  await saveTask(f.db, {
    title: "Baseline task",
    finished: false,
    canceled: false,
    plannedDate: "2026-11-14",
  });
  vi.setSystemTime(new Date("2026-11-18T10:00:00Z"));
  const [a, b, c] = await Promise.all([
    freezeBaseline(f.db, "2026-11-14", "Asia/Amman"),
    freezeBaseline(f.db, "2026-11-14", "Asia/Amman"),
    freezeBaseline(f.db, "2026-11-14", "Asia/Amman"),
  ]);
  expect(a).toEqual(b);
  expect(b).toEqual(c);
  const rows = await f.db.query(
    "SELECT week_start FROM dbo.week_baselines WHERE week_start = @p0;",
    ["2026-11-14"],
  );
  expect(rows).toHaveLength(1);
});

it("claims pending reports exclusively under concurrent ReportService.claim() calls without READPAST", async () => {
  const f = await fixture();
  clean.push(f.close);
  const s1 = new ReportService(f.db, [], "Asia/Amman");
  const s2 = new ReportService(f.db, [], "Asia/Amman");
  const id1 = (await s1.enqueue("2026-11-07", "manual"))!;
  const id2 = (await s1.enqueue("2026-11-14", "manual"))!;
  const claims = await Promise.all([s1.claim(), s2.claim(), s1.claim()]);
  const claimed = claims.filter((c): c is NonNullable<typeof c> => Boolean(c));
  expect(claimed).toHaveLength(2);
  expect(new Set(claimed.map((c) => c.id))).toEqual(new Set([id1, id2]));
  expect(new Set(claimed.map((c) => c.claim_token)).size).toBe(2);
  for (const c of claimed) expect(c.attempts).toBe(1);
});

const codexFlags =
  "--image --skip-git-repo-check --ephemeral --sandbox --add-dir --output-schema --output-last-message";
it("coalesces probes and atomically publishes readiness while preserving a concurrent lastRun", async () => {
  const f = await fixture();
  clean.push(f.close);
  vi.stubEnv("CADENCE_CONFIGURED_PROVIDERS", "codex");
  const command = join(f.dir, "codex"),
    started = join(f.dir, "started"),
    release = join(f.dir, "release"),
    calls = join(f.dir, "calls");
  await writeFile(
    command,
    `#!/usr/bin/node
const fs = require('fs'), args = process.argv.slice(2);
if (args.includes('--help')) {
  fs.appendFileSync(${JSON.stringify(calls)}, 'probe\\n');
  fs.writeFileSync(${JSON.stringify(started)}, '');
  const timer = setInterval(() => {
    if (fs.existsSync(${JSON.stringify(release)})) {
      const help = fs.readFileSync(${JSON.stringify(release)}, 'utf8');
      if (help) {
        clearInterval(timer);
        console.log(help);
      }
    }
  }, 10);
} else {
  fs.readFileSync(0);
  fs.writeFileSync(args[args.indexOf('-o') + 1], JSON.stringify({ok:true}));
}
`,
    { mode: 0o700 },
  );
  const provider = new CliProvider("codex", command);
  provider.readiness = {
    installed: true,
    configured: true,
    capable: true,
    error: "Old error",
    lastRun: { at: "old", ok: false },
  };
  const prior = provider.readiness;
  const first = provider.probe(),
    second = provider.probe();
  clean.push(async () => {
    await writeFile(release, codexFlags);
    await first;
  });
  expect(second).toBe(first);
  await vi.waitFor(() => access(started));
  expect(provider.readiness).toBe(prior);
  expect(await provider.run("Test", z.object({ ok: z.boolean() }))).toEqual({
    ok: true,
  });
  const lastRun = provider.readiness.lastRun;
  await writeFile(release, codexFlags);
  const [one, two] = await Promise.all([first, second]);
  expect(one).toBe(two);
  expect(provider.readiness).toEqual({
    installed: true,
    configured: true,
    capable: true,
    lastRun,
  });
  expect(await readFile(calls, "utf8")).toBe("probe\n");
  await writeFile(release, "missing flags");
  await provider.probe();
  expect(provider.readiness).toEqual({
    installed: true,
    configured: true,
    capable: false,
    error: "Installed CLI is missing required flags",
    lastRun,
  });
  expect(await readFile(calls, "utf8")).toBe("probe\nprobe\n");
});

it("periodically refreshes readiness and completes a waiting report after configuration becomes ready", async () => {
  const f = await fixture();
  clean.push(f.close);
  vi.stubEnv("PATH", f.dir);
  vi.stubEnv("CADENCE_OPENCODE_BIN", join(f.dir, "missing-opencode"));
  vi.stubEnv("CADENCE_CONFIGURED_PROVIDERS", undefined);
  const credentials = join(f.dir, "logged-in");
  await writeFile(
    join(f.dir, "codex"),
    `#!/usr/bin/node
const fs = require('fs'), args = process.argv.slice(2);
if (args.includes('--help')) console.log(${JSON.stringify(codexFlags)});
else if (args[0] === "login") process.exit(fs.existsSync(${JSON.stringify(credentials)}) ? 0 : 1);
else {
  fs.readFileSync(0);
  fs.writeFileSync(args[args.indexOf('-o') + 1], JSON.stringify({summary:'Ready now',completed:[],concerns:[],nextWeek:[]}));
}
`,
    { mode: 0o700 },
  );
  const built = await buildApp({
    db: f.db,
    cfg: config(process.env, { dataDir: f.dir, db: f.dbConfig }),
    probeIntervalMs: 50,
  });
  clean.push(() => built.app.close());
  const provider = built.providers[0]!;
  expect(provider.readiness).toMatchObject({
    installed: true,
    capable: true,
    configured: false,
  });
  const id = (await built.reports.enqueue("2026-11-07", "manual"))!;
  await built.reports.tick();
  expect(
    await f.db.queryOne(
      "SELECT status, attempts FROM dbo.weekly_reports WHERE id = @p0;",
      [id],
    ),
  ).toEqual({ status: "pending", attempts: 0 });
  await writeFile(credentials, "ready");
  await vi.waitFor(() => expect(provider.readiness.configured).toBe(true), {
    timeout: 3000,
  });
  await vi.waitFor(
    async () =>
      expect(
        await f.db.queryOne(
          "SELECT status, attempts FROM dbo.weekly_reports WHERE id = @p0;",
          [id],
        ),
      ).toEqual({ status: "succeeded", attempts: 1 }),
    { timeout: 10000 },
  );
  expect(provider.readiness.lastRun?.ok).toBe(true);
});
