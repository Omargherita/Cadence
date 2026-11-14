import { afterEach, expect, it } from "vitest";
import { fixture, midi, passage, telemetry, analysis } from "./helpers.js";
import { openDb } from "../server/db/index.js";
import { MediaStore } from "../server/features/piano/media-store.js";
import { TakeService } from "../server/features/takes/service.js";
import {
  eligibleMutation,
  type Evidence,
} from "../server/features/takes/policy.js";
import type { Mutation } from "../shared/types.js";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

it("bounds score page expansion and falls back for unsafe endpoints without hanging", () => {
  const cases: [string, string | number[]][] = [
    ["9007199254740992", "9007199254740992"],
    ["9007199254740992-9007199254740993", "9007199254740992-9007199254740993"],
    ["9007199254740991-9007199254740992", "9007199254740991-9007199254740992"],
    ["1-9007199254740992", "1-9007199254740992"],
    ["9".repeat(309), "9".repeat(309)],
    ["1e30", "1e30"],
    ["1-3, 2, 5", [1, 2, 3, 5]],
    ["1-501", Array.from({ length: 501 }, (_, i) => i + 1)],
    ["1-502", "1-502"],
    ["9007199254740991", [Number.MAX_SAFE_INTEGER]],
    ["0", "0"],
    ["3-1", "3-1"],
    [" 1-3, invalid ", "1-3, invalid"],
  ];
  // A Vitest timeout cannot interrupt a synchronous infinite loop in passageKey.
  const child = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "--eval",
      `import { passageKey } from ${JSON.stringify(new URL("../server/features/takes/service.ts", import.meta.url).href)};
       const { passage, pages } = JSON.parse(process.argv[1]);
       console.log(JSON.stringify(pages.map(scorePages =>
         JSON.parse(passageKey({ ...passage, scorePages })).pages)));`,
      JSON.stringify({ passage, pages: cases.map(([pages]) => pages) }),
    ],
    {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      encoding: "utf8",
      timeout: 5000,
      killSignal: "SIGKILL",
    },
  );
  expect(child.error, child.stderr).toBeUndefined();
  expect(child.status, child.stderr).toBe(0);
  const results = JSON.parse(child.stdout);
  for (const [index, [pages, expected]] of cases.entries())
    expect(results[index], `scorePages: ${pages}`).toEqual(expected);
});

const clean: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const fn of clean.splice(0).reverse()) await fn();
});
const change = (
  action: Mutation["action"],
  facet: Mutation["facet"],
  category: Mutation["category"],
): Mutation => ({ action, facet, category, text: "Measured feedback" });
it.each([
  ["mp3", "dynamics", "Dynamics & Balance", "rmsDynamicRangeDb", -2, 0, true],
  [
    "midi",
    "hand_balance",
    "Dynamics & Balance",
    "splitRegisterMeanDiff",
    -16,
    -10,
    true,
  ],
  ["midi", "pitch", "Pitch & Accuracy", "pitchMatchRate", 0, 0.05, true],
  ["midi", "timing", "Timing & Rhythm", "ioiCv", 0, 0.05, false],
  ["midi", "dynamics", "Dynamics & Balance", "velocityRange", 0, 30, false],
] as const)(
  "handles %s %s baseline %s %s to %s",
  (type, facet, category, key, b, t, expected) => {
    const e: Evidence = {
      type,
      coverage: "full_musicxml",
      comparability: "full",
      baseline: { ...telemetry, [key]: b },
      current: { ...telemetry, [key]: t },
      streak: [],
    };
    expect(eligibleMutation(change("update", facet, category), e)).toBe(
      expected,
    );
  },
);
it.each(["Articulation & Pedal", "Technique & Fingering", "Phrasing"] as const)(
  "disables automatic mutations in %s",
  (category) => {
    for (const action of ["add", "update", "resolve"] as const)
      for (const facet of [
        "timing",
        "dynamics",
        "hand_balance",
        "pitch",
      ] as const)
        expect(
          eligibleMutation(change(action, facet, category), {
            type: "midi",
            comparability: "full",
            coverage: "full_musicxml",
            current: telemetry,
            baseline: telemetry,
            streak: [telemetry, telemetry],
          }),
        ).toBe(false);
  },
);
it("requires canonical velocityRange, correct formats, coverage, note counts and consecutive eligible takes", async () => {
  const f = await fixture();
  clean.push(f.close);
  const p = await f.piece();
  const first = await f.takes.upload(
    p.id,
    "mp3",
    Buffer.from("ID3dummy"),
    passage,
  );
  f.takes.commit(first.id, analysis, "unavailable_for_passage", []);
  const gap = await f.takes.upload(
    p.id,
    "mp3",
    Buffer.from("ID3dummy"),
    passage,
  );
  f.takes.commit(
    gap.id,
    { ...analysis, comparability: "inconclusive" },
    "unavailable_for_passage",
    [],
  );
  const t = await f.takes.upload(p.id, "mp3", Buffer.from("ID3dummy"), passage);
  expect(f.takes.baseline(t)?.id).toBe(first.id);
  const pointId = crypto.randomUUID();
  f.db
    .prepare(
      "INSERT INTO improvement_points VALUES(?,?, 'Dynamics & Balance','dynamics','Practice','open',1,NULL,?,?)",
    )
    .run(pointId, p.id, new Date().toISOString(), new Date().toISOString());
  f.takes.commit(
    t.id,
    { ...analysis, telemetry: { ...telemetry, rmsDynamicRangeDb: 10 } },
    "unavailable_for_passage",
    [
      {
        ...change("resolve", "dynamics", "Dynamics & Balance"),
        pointId,
        version: 1,
      },
    ],
  );
  expect(
    (
      f.db
        .prepare("SELECT status FROM improvement_points WHERE id=?")
        .get(pointId) as any
    ).status,
  ).toBe("open");
  const e: Evidence = {
    type: "midi",
    comparability: "full",
    coverage: "full_musicxml",
    current: { ...telemetry, velocityRange: null },
    baseline: telemetry,
    streak: [],
  };
  expect(
    eligibleMutation(change("add", "dynamics", "Dynamics & Balance"), e),
  ).toBe(false);
  e.current = { ...telemetry, noteCount: 19 };
  expect(
    eligibleMutation(change("add", "dynamics", "Dynamics & Balance"), e),
  ).toBe(false);
  e.current = telemetry;
  e.type = "mp3";
  expect(eligibleMutation(change("add", "pitch", "Pitch & Accuracy"), e)).toBe(
    false,
  );
  e.type = "midi";
  e.coverage = "unavailable_for_passage";
  expect(
    eligibleMutation(change("add", "hand_balance", "Dynamics & Balance"), e),
  ).toBe(false);
});
it("allocates 13 after deleting 12 across restart and fences delayed 11", async () => {
  const f = await fixture();
  clean.push(f.close);
  const p = await f.piece();
  f.db.prepare("UPDATE pieces SET next_take_number=11 WHERE id=?").run(p.id);
  const eleven = await f.takes.upload(p.id, "midi", midi, passage),
    twelve = await f.takes.upload(p.id, "midi", midi, passage);
  f.takes.commit(twelve.id, analysis, "full_musicxml", []);
  await f.takes.delete(twelve.id);
  f.db.close();
  const db = openDb(join(f.dir, "db/app.db"));
  clean.push(async () => db.close());
  const service = new TakeService(db, new MediaStore(db, f.dir));
  const thirteen = await service.upload(p.id, "midi", midi, passage);
  expect(thirteen.take_number).toBe(13);
  service.commit(eleven.id, analysis, "full_musicxml", [
    change("add", "timing", "Timing & Rhythm"),
  ]);
  expect(
    db
      .prepare(
        "SELECT analysis_status,applied_to_points,applied_reason FROM takes WHERE id=?",
      )
      .get(eleven.id),
  ).toEqual({
    analysis_status: "succeeded",
    applied_to_points: 0,
    applied_reason: "superseded_by_watermark",
  });
});
it.each([
  [0, 1, 2],
  [2, 0, 1],
  [1, 2, 0],
])("fences concurrent completion order %j", async (...order: number[]) => {
  const f = await fixture();
  clean.push(f.close);
  const p = await f.piece();
  const takes = await Promise.all(
    Array.from({ length: 3 }, () =>
      f.takes.upload(p.id, "midi", midi, passage),
    ),
  );
  for (const i of order)
    f.takes.commit(takes[i]!.id, analysis, "full_musicxml", []);
  expect(
    (
      f.db
        .prepare("SELECT last_applied_take_number n FROM pieces WHERE id=?")
        .get(p.id) as any
    ).n,
  ).toBe(3);
  expect(
    f.db
      .prepare("SELECT COUNT(*) n FROM takes WHERE analysis_status='succeeded'")
      .get(),
  ).toEqual({ n: 3 });
});
it("discards stale point versions into conflict notes and survives piece/take deletion during analysis", async () => {
  const f = await fixture();
  clean.push(f.close);
  const p = await f.piece(),
    first = await f.takes.upload(p.id, "midi", midi, passage);
  f.takes.commit(first.id, analysis, "full_musicxml", [
    change("add", "timing", "Timing & Rhythm"),
  ]);
  const point = f.db.prepare("SELECT * FROM improvement_points").get() as any;
  f.db
    .prepare("UPDATE improvement_points SET version=2 WHERE id=?")
    .run(point.id);
  const second = await f.takes.upload(p.id, "midi", midi, passage);
  f.takes.commit(
    second.id,
    { ...analysis, telemetry: { ...telemetry, ioiCv: 0.15 } },
    "full_musicxml",
    [
      {
        ...change("update", "timing", "Timing & Rhythm"),
        pointId: point.id,
        version: 1,
      },
    ],
  );
  expect(
    (
      f.db
        .prepare("SELECT conflict_notes_json FROM takes WHERE id=?")
        .get(second.id) as any
    ).conflict_notes_json,
  ).toContain("version_or_identity_conflict");
  const third = await f.takes.upload(p.id, "midi", midi, passage);
  await f.takes.delete(third.id);
  expect(() => f.takes.commit(third.id, analysis, "full_musicxml", [])).toThrow(
    "Take not found",
  );
  const fourth = await f.takes.upload(p.id, "midi", midi, passage);
  await f.piano.delete(p.id);
  expect(() =>
    f.takes.commit(fourth.id, analysis, "full_musicxml", []),
  ).toThrow("Take not found");
  expect(f.db.prepare("SELECT COUNT(*) n FROM takes").get()).toEqual({ n: 0 });
});
it("selects cross-format context only when no eligible same-format baseline exists", async () => {
  const f = await fixture();
  clean.push(f.close);
  const p = await f.piece();
  const m = await f.takes.upload(p.id, "midi", midi, passage);
  f.takes.commit(
    m.id,
    { ...analysis, comparability: "baseline" },
    "full_musicxml",
    [],
  );
  const a = await f.takes.upload(p.id, "mp3", Buffer.from("ID3test"), passage);
  expect(f.takes.baseline(a)).toBeUndefined();
  expect(f.takes.crossFormatBaseline(a)?.id).toBe(m.id);
  f.takes.commit(
    a.id,
    {
      ...analysis,
      comparability: "baseline",
      alignment: {
        similarity: null,
        durationRatio: null,
        reason: "cross_format_limited",
      },
    },
    "full_musicxml",
    [],
  );
  const next = await f.takes.upload(
    p.id,
    "mp3",
    Buffer.from("ID3test"),
    passage,
  );
  expect(f.takes.baseline(next)?.id).toBe(a.id);
});
