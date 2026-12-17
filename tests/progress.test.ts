import { afterEach, expect, it, vi } from "vitest";
import { buildApp } from "../server/app.js";
import { config } from "../server/config.js";
import { parseScore } from "../server/features/piano/musicxml.js";
import { extractMusicXmlSpotTips } from "../server/features/piano/spot-tips.js";
import { fixture, midi, passage, pdf } from "./helpers.js";

const note = (step: string, octave: number, duration: number, voice = 1) =>
  `<note><pitch><step>${step}</step><octave>${octave}</octave></pitch><duration>${duration}</duration><voice>${voice}</voice></note>`;
const score = Buffer.from(`<score-partwise><part id="P1">
<measure number="1"><attributes><divisions>4</divisions></attributes>
${note("C", 4, 2)}${note("G", 4, 2)}<backup><duration>4</duration></backup>${note("C", 2, 4, 2)}</measure>
<measure number="2"><direction><direction-type><pedal type="start"/></direction-type></direction>
<note><rest/><duration>1</duration></note>${note("G", 4, 1)}${note("G", 4, 2)}
<backup><duration>4</duration></backup>${note("F", 2, 4, 2)}</measure>
${Array.from({ length: 10 }, (_, i) => `<measure number="${i + 3}">${note("A", 4, 4)}</measure>`).join("")}
</part></score-partwise>`);

it("cites the score measures for leaps, subdivisions, bass changes and staggered entries", async () => {
  const measures = (await parseScore(score, false))
    .slice(0, 2)
    .map((m, i) => ({ ...m, measureNumber: i + 7 }));
  const tips = extractMusicXmlSpotTips(measures, "Bridge");
  expect(tips.fingering).toMatch(/m\. 7 .*C4 to G4 leap/);
  expect(tips.fingering).toMatch(/m\. 8 .*repeated G4/);
  expect(tips.timing).toMatch(/m\. 7 .*off-beat G4/);
  expect(tips.timing).toContain("0.25 beat");
  expect(tips.pedal).toMatch(/m\. 8 .*Clear C2 and catch F2/);
  expect(tips.pedal).toContain("marked pedal");
  expect(tips.handCoordination).toMatch(/m\. 8 .*staggered entries/);
});

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function setup() {
  const f = await fixture();
  cleanup.push(f.close);
  const system = await buildApp({
    db: f.db,
    cfg: config(process.env, { dataDir: f.dir, db: f.dbConfig }),
    workers: false,
    probeProviders: false,
  });
  cleanup.push(() => system.app.close());
  const piece = await system.piano.create("Study", {
    filename: "study.xml",
    data: score,
  });
  const url = `/api/v2/pieces/${piece.id}/progress`;
  const headers = { "x-cadence-client-version": "2" };
  const put = (payload: object, path = url) =>
    system.app.inject({ url: path, method: "PUT", headers, payload });
  const generate = (path = url) =>
    system.app.inject({ url: path + "/tips", method: "POST", headers });
  return { ...system, piece, url, put, generate };
}
const range = (id: string, measureStart: number, measureEnd: number) => ({
  id,
  label: id,
  measureStart,
  measureEnd,
  pageStart: null,
  pageEnd: null,
  learnedAt: new Date().toISOString(),
});
const input = {
  currentSection: "Bridge",
  currentMeasureStart: 1,
  currentMeasureEnd: 2,
  currentPage: null,
  statusNote: "",
  version: 0,
  learnedSections: [range("a", 1, 8), range("b", 5, 12)],
};

it("keeps progress unsaved until PUT, validates bounds, merges counts and protects versions", async () => {
  const { app, piece, url, put, piano, takes, db } = await setup();
  expect(
    (await app.inject("/api/v2/pieces")).json()[0].progress_summary,
  ).toBeNull();
  await takes.upload(piece.id, "midi", midi, {
    ...passage,
    measureStart: 3,
    measureEnd: 4,
  });
  expect((await app.inject(url)).json()).toMatchObject({
    progress: { version: 0, learnedSections: [] },
    suggestedStart: { measureStart: 3 },
    tips: { source: "unavailable" },
  });
  expect(await db.query("SELECT * FROM dbo.piece_progress")).toHaveLength(0);
  expect(
    (
      await put(
        input,
        "/api/v2/pieces/00000000-0000-0000-0000-000000000000/progress",
      )
    ).statusCode,
  ).toBe(404);
  for (const change of [
    { currentMeasureEnd: 13 },
    { currentMeasureEnd: 0 },
    { learnedSections: [range("a", 1, 14)] },
    { learnedSections: [range("a", 1, 2), range("b", 1, 2)] },
    { learnedSections: [range("a", 1, 2), range("a", 3, 4)] },
  ])
    expect((await put({ ...input, ...change })).statusCode).toBe(400);
  const visual = await piano.create("Page", {
    filename: "page.pdf",
    data: pdf(1),
  });
  expect(
    (
      await put(
        { ...input, currentPage: 2 },
        `/api/v2/pieces/${visual.id}/progress`,
      )
    ).statusCode,
  ).toBe(400);
  expect((await put({ ...input, version: 1 })).statusCode).toBe(409);
  const writes = await Promise.all([put(input), put(input)]);
  expect(writes.map((r) => r.statusCode).sort()).toEqual([200, 409]);
  expect((await app.inject(url)).json()).toMatchObject({
    progress: { version: 1, learnedSections: input.learnedSections },
    stats: { learnedMeasureCount: 12, totalMeasures: 12, percentComplete: 100 },
    tips: { source: "score_analysis" },
  });
  expect(
    (await app.inject("/api/v2/pieces")).json()[0].progress_summary,
  ).toMatchObject({
    pieceId: piece.id,
    version: 1,
    currentSection: "Bridge",
    learnedCount: 2,
  });
});

it("caches enrichment across reads, invalidates on edits and falls back safely", async () => {
  const { app, url, providers, put, generate, db } = await setup();
  await put(input);
  expect((await generate()).json().source).toBe("score_analysis");
  const provider = providers[0]!;
  provider.readiness = {
    installed: true,
    configured: true,
    capable: true,
    lastRun: null,
  };
  const run = vi.fn().mockResolvedValue({
    fingering: "Prepare G4.",
    timing: "Count.",
    pedal: "Clear.",
    handCoordination: "Tap.",
  });
  provider.run = run;
  const enriched = (await generate()).json();
  expect(enriched.source).toBe("teacher_ai");
  expect(run.mock.calls[0]![0]).toContain(
    "Generate spot-specific practical piano tips.",
  );
  expect((await app.inject(url)).json().tips).toEqual(enriched);
  expect(run).toHaveBeenCalledTimes(1);
  expect(
    (await put({ ...input, version: 1, statusNote: "Slowly" })).json().tips
      .source,
  ).toBe("score_analysis");
  expect(
    await db.queryOne("SELECT tips_cache_key FROM dbo.piece_progress"),
  ).toEqual({ tips_cache_key: null });
  run.mockRejectedValueOnce(new Error("offline"));
  expect((await generate()).json().source).toBe("score_analysis");
  await put({
    ...input,
    version: 2,
    currentMeasureStart: null,
    currentMeasureEnd: null,
  });
  expect((await generate()).json().source).toBe("unavailable");
  expect(run).toHaveBeenCalledTimes(2);
  for (const table of [
    "teacher_requests",
    "improvement_points",
    "practice_days",
  ])
    expect(await db.query("SELECT * FROM dbo." + table)).toHaveLength(0);
});

it("sends verified score pages only to a visual provider", async () => {
  const { piano, providers, put, generate } = await setup();
  const visual = await piano.create("Page", {
    filename: "page.pdf",
    data: pdf(1),
  });
  const path = `/api/v2/pieces/${visual.id}/progress`;
  const ready = {
    installed: true,
    configured: true,
    capable: true,
    lastRun: null,
  };
  const textOnly = providers[1]!,
    codex = providers[0]!;
  textOnly.readiness = ready;
  textOnly.run = vi.fn();
  const saved = await put(
    {
      ...input,
      currentMeasureStart: null,
      currentMeasureEnd: null,
      currentPage: 1,
      learnedSections: [],
    },
    path,
  );
  expect(saved.json().tips.coverage).toBe("visual_pages_verified");
  expect((await generate(path)).json().source).toBe("unavailable");
  expect(textOnly.run).not.toHaveBeenCalled();
  codex.readiness = ready;
  const run = vi
    .fn()
    .mockResolvedValue({
      fingering: "Prepare.",
      timing: "Count.",
      pedal: "Clear.",
      handCoordination: "Tap.",
    });
  codex.run = run;
  expect((await generate(path)).json().source).toBe("teacher_ai");
  expect(run.mock.calls[0]![2]).toHaveLength(1);
});
