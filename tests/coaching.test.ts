import { randomUUID } from "node:crypto";
import { DateTime } from "luxon";
import { afterEach, expect, it, vi } from "vitest";
import { buildApp } from "../server/app.js";
import { config } from "../server/config.js";
import { selectMostRelevantPoint } from "../server/features/piano/coaching.js";
import { fixture, xml } from "./helpers.js";
import { practiceSessionSchema } from "../shared/types.js";

const at = "2026-03-01T00:00:00.000Z";
const progress = {
  pieceId: "test",
  currentSection: "Bridge",
  currentMeasureStart: 7,
  currentMeasureEnd: 9,
  currentPage: null,
  version: 1,
  updatedAt: at,
  statusNote: "",
  learnedSections: [],
};
const base = {
  id: "a",
  category: "Timing & Rhythm",
  facet: "timing",
  text: "Slow down in mm. 2–4",
  version: 1,
  status: "open",
  updated_at: at,
  source_take_id: null,
} as const;
const state = {
  point_id: "b",
  last_suggested_at: null,
  last_dismissed_at: null,
  snoozed_until: null,
  passage_json: null,
  cache_key: null,
  cached_coaching_json: null,
};
it("selects one of five, ranks overlaps, rotates dismissed points and honors the snooze boundary", () => {
  const points = [
    base,
    { ...base, id: "b", text: "Check measures 6–7" },
    { ...base, id: "c", text: "Bridge", status: "resolved" },
    { ...base, id: "d" },
    { ...base, id: "e" },
  ];
  const choose = (change = {}) =>
    selectMostRelevantPoint(
      points,
      [{ ...state, ...change }],
      progress,
      [],
      at,
    );
  expect(choose()).toMatchObject({
    point: { id: "b" },
    relevanceReason: expect.stringContaining("Matches your current spot"),
  });
  expect(choose({ last_dismissed_at: at })).toMatchObject({
    point: { id: "a" },
    relevanceReason: expect.stringContaining("2–4"),
  });
  expect(choose({ snoozed_until: "2026-03-02T00:00:00Z" })?.point.id).toBe("a");
  expect(choose({ snoozed_until: at })?.point.id).toBe("b");
});
it("prioritizes linked takes and saved passages over recurring points", () => {
  const points = [
    { ...base, version: 2 },
    { ...base, id: "b", source_take_id: "take" },
  ];
  const takes = [
    {
      id: "take",
      take_number: 3,
      passage_json: '{"measureStart":10,"measureEnd":12}',
      telemetry_json: null,
    },
  ];
  expect(
    selectMostRelevantPoint(points, [], progress, takes, at)?.relevanceReason,
  ).toBe("From your latest take · mm. 10–12");
  expect(
    selectMostRelevantPoint(
      points,
      [{ ...state, point_id: "a", passage_json: '{"passageLabel":"Bridge"}' }],
      progress,
      takes,
      at,
    )?.point.id,
  ).toBe("a");
});

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function setup() {
  const f = await fixture();
  cleanup.push(f.close);
  const tz = "Asia/Amman";
  const system = await buildApp({
    db: f.db,
    cfg: config(process.env, { dataDir: f.dir, db: f.dbConfig, tz }),
    workers: false,
    probeProviders: false,
  });
  cleanup.push(() => system.app.close());
  const piece = await system.piano.create("Study", {
    filename: "score.xml",
    data: xml,
  });
  const root = "/api/v2/pieces/" + piece.id;
  const request = async (
    url: string,
    payload: object,
    method: "POST" | "PUT" = "POST",
  ) => {
    const res = await system.app.inject({
      url,
      method,
      payload,
      headers: { "x-cadence-client-version": "2" },
    });
    expect(res.statusCode, res.body).toBeLessThan(300);
    return res.json();
  };
  const add = async (facet = "timing") =>
    (
      await request(root + "/points", {
        ...base,
        text: "Slow down in measure 1",
        facet,
      })
    ).id as string;
  const start = async (sessionId: string = randomUUID()) => {
    const body = await request(root + "/practice-sessions", { sessionId });
    expect(body.session.suggestion).toEqual(body.suggestion);
    return practiceSessionSchema.parse(body.session);
  };
  const respond = (id: string, action: string, days?: number) =>
    request("/api/v2/practice-sessions/" + id + "/respond", { action, days });
  return { ...system, start, respond, add, request, tz };
}
it("reserves once across duplicate starts, never replaces dismissed or empty sessions, and credits completion", async () => {
  const { db, start, respond, add, request } = await setup();
  const empty = await start();
  expect(empty).toMatchObject({ disposition: "empty", suggestion: null });
  for (const facet of ["timing", "pitch", "dynamics", "hand_balance"])
    await add(facet);
  expect(await start(empty.id)).toEqual(empty);
  const id = randomUUID();
  const [a, b] = await Promise.all([start(id), start(id)]);
  expect(a).toEqual(b);
  expect(await start(id)).toEqual(a);
  expect(a.suggestion?.source).toBe("fallback");
  expect(a.suggestion?.explanation).toContain("MusicXML measure 1");
  await respond(id, "dismiss");
  expect(await start(id)).toMatchObject({
    disposition: "dismissed",
    suggestion: null,
    selectedPointId: a.selectedPointId,
  });
  const next = await start();
  expect(next.selectedPointId).not.toEqual(a.selectedPointId);
  const result = await request(
    "/api/v2/points/" + next.selectedPointId + "/coaching/complete",
    { sessionId: next.id },
  );
  expect(result.streak.practicedToday).toBe(true);
  expect(await start(next.id)).toMatchObject({
    disposition: "completed",
    suggestion: null,
  });
  expect(await db.query("SELECT source FROM dbo.practice_days")).toEqual([
    { source: "coaching" },
  ]);
});
it("credits exercise completion without a session", async () => {
  const { db, add, request } = await setup();
  const id = await add();
  const result = await request(
    "/api/v2/points/" + id + "/coaching/complete",
    {},
  );
  expect(result.streak.practicedToday).toBe(true);
  expect(
    await db.queryOne(
      "SELECT last_completed_at FROM dbo.point_coaching_state WHERE point_id=@p0",
      [id],
    ),
  ).toEqual({ last_completed_at: expect.any(String) });
});
it.each([3, undefined])(
  "persists snooze until local midnight for days=%s",
  async (days) => {
    const { db, tz, add, start, respond } = await setup();
    await add();
    const session = await start();
    await respond(session.id, "snooze", days);
    expect(await start()).toMatchObject({
      disposition: "empty",
      suggestion: null,
    });
    expect(
      await db.queryOne("SELECT snoozed_until FROM dbo.point_coaching_state"),
    ).toEqual({
      snoozed_until: DateTime.utc()
        .setZone(tz)
        .plus({ days: days ?? 1 })
        .startOf("day")
        .toUTC()
        .toISO(),
    });
  },
);
it("reuses coaching by version and falls back after provider failure without mutating points or requests", async () => {
  const { db, providers, add, start, request } = await setup();
  const id = await add();
  const provider = providers[0]!;
  provider.readiness = {
    installed: true,
    configured: true,
    capable: true,
    lastRun: null,
  };
  const answer = {
    relevanceReason: "Focus",
    explanation: "Slow practice",
    exercise: { title: "Loop", durationMinutes: 3, steps: ["Play twice"] },
  };
  const run = vi
    .spyOn(provider, "run")
    .mockResolvedValueOnce(answer)
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValue(answer);
  expect((await start()).suggestion?.source).toBe("teacher_ai");
  expect(run.mock.calls[0]?.[0]).toContain(
    "Coach this single saved improvement point.",
  );
  expect((await start()).suggestion?.source).toBe("teacher_ai");
  expect(run).toHaveBeenCalledTimes(1);
  await request(
    "/api/v2/points/" + id,
    { ...base, text: "Repeat measure 1" },
    "PUT",
  );
  const before = await db.query("SELECT * FROM dbo.improvement_points");
  const fallback = (await start()).suggestion;
  expect(fallback?.source).toBe("fallback");
  expect(fallback?.explanation).toContain("Repeat measure 1");
  expect(run).toHaveBeenCalledTimes(2);
  expect((await start()).suggestion?.source).toBe("teacher_ai");
  expect(run).toHaveBeenCalledTimes(3);
  expect(await db.query("SELECT * FROM dbo.improvement_points")).toEqual(
    before,
  );
  expect(await db.query("SELECT * FROM dbo.teacher_requests")).toEqual([]);
});

it("rejects cross-piece reuse and drops stale provider output without selecting a replacement", async () => {
  const { add, start, providers, request, piano, app } = await setup();
  const point = await add();
  const provider = providers[0]!;
  provider.readiness = {
    installed: true,
    configured: true,
    capable: true,
    lastRun: null,
  };
  vi.spyOn(provider, "run").mockImplementationOnce(async () => {
    await request(
      "/api/v2/points/" + point,
      { ...base, text: "Updated focus" },
      "PUT",
    );
    return {
      relevanceReason: "Focus",
      explanation: "Stale advice",
      exercise: { title: "Loop", durationMinutes: 3, steps: ["Play twice"] },
    };
  });
  const session = await start();
  expect(session).toMatchObject({ disposition: "empty", suggestion: null });
  expect(await start(session.id)).toEqual(session);
  const other = await piano.create("Other", {
    filename: "other.xml",
    data: xml,
  });
  const res = await app.inject({
    method: "POST",
    url: "/api/v2/pieces/" + other.id + "/practice-sessions",
    headers: { "x-cadence-client-version": "2" },
    payload: { sessionId: session.id },
  });
  expect(res.statusCode).toBe(409);
});
