import { DateTime } from "luxon";
import { expect, it, vi } from "vitest";
import { buildApp } from "../server/app.js";
import { config } from "../server/config.js";
import {
  computePracticeStreak,
  StreakService,
} from "../server/features/piano/streak.js";
import { practiceStreakSchema } from "../shared/types.js";
import { fixture, midi, passage } from "./helpers.js";

const tz = "Asia/Amman";
const monday = "2026-03-02";
it("ignores future days and reports empty history", () => {
  for (const dates of [[], ["2026-03-03"]]) {
    expect(computePracticeStreak(dates, monday, tz)).toEqual({
      currentStreak: 0,
      longestStreak: 0,
      daysLeftBeforeBreak: 0,
      practicedToday: false,
      status: "none",
      lastPracticeDate: null,
      breakAfterDate: null,
      graceWindowDays: 2,
      recentPracticeDates: [],
      localToday: monday,
      timezone: tz,
    });
  }
});

it.each([
  ["2026-03-02", "active", 2, 1],
  ["2026-03-03", "active", 1, 1],
  ["2026-03-04", "at_risk", 0, 1],
  ["2026-03-05", "broken", 0, 0],
] as const)(
  "tracks grace on %s",
  (today, status, daysLeftBeforeBreak, currentStreak) => {
    expect(computePracticeStreak([monday], today, tz)).toMatchObject({
      status,
      daysLeftBeforeBreak,
      currentStreak,
      longestStreak: 1,
      practicedToday: today === monday,
      breakAfterDate: currentStreak ? "2026-03-04" : null,
    });
  },
);

it("counts distinct consecutive and alternating dates and preserves the longest chain", () => {
  const dates = ["2026-03-06", monday, "2026-03-04", monday, "2026-03-07"];
  expect(computePracticeStreak(dates, "2026-03-06", tz)).toMatchObject({
    currentStreak: 3,
    recentPracticeDates: [monday, "2026-03-04", "2026-03-06"],
  });
  expect(
    computePracticeStreak([...dates, "2026-03-10"], "2026-03-10", tz),
  ).toMatchObject({ currentStreak: 1, longestStreak: 4 });
});

async function setup() {
  const f = await fixture();
  try {
    const system = await buildApp({
      db: f.db,
      cfg: config(process.env, { dataDir: f.dir, db: f.dbConfig }),
      workers: false,
      probeProviders: false,
    });
    return {
      ...system,
      piece: f.piece,
      close: async () => {
        try {
          await system.app.close();
        } finally {
          await f.close();
        }
      },
    };
  } catch (error) {
    await f.close();
    throw error;
  }
}

it("validates manual logs and credits concurrent writes once", async () => {
  const s = await setup();
  try {
    const get = async () =>
      practiceStreakSchema.parse(
        (
          await s.app.inject({ method: "GET", url: "/api/v2/studio/streak" })
        ).json(),
      );
    const post = (payload: Record<string, string>) =>
      s.app.inject({
        method: "POST",
        url: "/api/v2/studio/practice-log",
        headers: { "x-cadence-client-version": "2" },
        payload,
      });
    expect((await get()).status).toBe("none");
    expect((await post({ note: "x".repeat(501) })).statusCode).toBe(400);
    expect((await post({ pieceId: crypto.randomUUID() })).statusCode).toBe(404);
    const responses = await Promise.all(
      Array.from({ length: 6 }, () => post({ note: "Scales" })),
    );
    for (const response of responses) {
      expect(response.statusCode, response.body).toBe(201);
      expect(response.json().currentStreak).toBe(1);
    }
    expect((await get()).practicedToday).toBe(true);
    expect(
      await s.db.query("SELECT source, note FROM dbo.practice_days;"),
    ).toEqual([{ source: "manual", note: "Scales" }]);
  } finally {
    await s.close();
  }
});

it("commits practice with uploads and retains it after take and piece deletion", async () => {
  const s = await setup();
  try {
    const piece = await s.piece();
    await s.streak.getSummary();
    const upload = () => s.takes.upload(piece.id, "midi", midi, passage);
    vi.spyOn(s.takes, "getTx").mockRejectedValueOnce(new Error("rollback"));
    await expect(upload()).rejects.toThrow("rollback");
    expect(await s.db.query("SELECT id FROM dbo.takes;")).toEqual([]);
    expect((await s.streak.getSummary()).status).toBe("none");
    const take = await upload();
    expect(
      await s.db.query(
        "SELECT source,piece_id,occurred_at FROM dbo.practice_days;",
      ),
    ).toEqual([
      { source: "take", piece_id: piece.id, occurred_at: take.created_at },
    ]);
    await s.takes.delete(take.id);
    await s.piano.delete(piece.id);
    expect((await s.streak.getSummary()).currentStreak).toBe(1);
  } finally {
    await s.close();
  }
});

it("backfills historical takes once in local time across midnight and DST", async () => {
  const s = await setup();
  try {
    const piece = await s.piece();
    await s.takes.upload(piece.id, "midi", midi, passage);
    await s.db.execute(
      "UPDATE dbo.takes SET created_at = N'2026-03-08T04:59:00Z'; DELETE FROM dbo.practice_days;",
    );
    const ny = new StreakService(s.db, "America/New_York");
    const instant = DateTime.fromISO("2026-03-10T03:59:00Z");
    expect(await ny.getSummary(instant)).toMatchObject({
      lastPracticeDate: "2026-03-07",
      localToday: "2026-03-09",
      status: "at_risk",
    });
    expect((await ny.getSummary(instant.plus({ minutes: 1 }))).status).toBe(
      "broken",
    );
    const amman = new StreakService(s.db, tz);
    await amman.recordPracticeDay({
      source: "manual",
      occurredAt: "2026-03-08T21:00:00Z",
    });
    expect(
      await amman.getSummary(DateTime.fromISO("2026-03-08T20:59:00Z")),
    ).toMatchObject({
      localToday: "2026-03-08",
      lastPracticeDate: "2026-03-08",
    });
    expect(
      (await amman.getSummary(DateTime.fromISO("2026-03-08T21:00:00Z")))
        .practicedToday,
    ).toBe(true);
  } finally {
    await s.close();
  }
});
