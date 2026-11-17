import { afterEach, expect, it, vi } from "vitest";
import { writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { fixture, midi, passage, analysis } from "./helpers.js";
import { buildApp } from "../server/app.js";
import { config } from "../server/config.js";
import { parseScore, type ScoreNote } from "../server/features/piano/musicxml.js";
import { selectScoreCoverage } from "../server/features/piano/coverage.js";
const clean: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const fn of clean.splice(0).reverse()) await fn();
});
const scoreXml = (contents: string) => Buffer.from(
  `<score-partwise><part id="P1"><measure number="1">${contents}</measure></part></score-partwise>`,
);

async function expectMusicxmlCoverage(data: Buffer, notes: ScoreNote[]) {
  const parsed = await parseScore(data, false);
  expect(parsed[0]!.parts[0]!.notes).toEqual(notes);
  const f = await fixture();
  clean.push(f.close);
  const piece = await f.piano.create("Scalar regression", {
    filename: "score.musicxml",
    data,
  });
  expect(piece.total_measures).toBe(parsed.length);
  const coverage = await selectScoreCoverage(
    f.db, f.media, f.previews, piece, passage,
  );
  expect(coverage).toEqual({
    coverage: "full_musicxml",
    images: [],
    measures: parsed.map((measure, i) => ({ measureNumber: i + 1, ...measure })),
  });
  return parsed;
}

it("unwraps attributed MusicXML scalars and preserves voices and cursor movements in coverage", async () => {
  const data = scoreXml(`
    <attributes><divisions color="#000">4</divisions></attributes>
    <note><pitch><step color="#000">C</step><octave font-size="10">4</octave><alter color="#000">1</alter></pitch>
      <duration default-x="10">2</duration><voice color="#000">02</voice><notations><staccato/></notations></note>
    <note><chord/><pitch><step color="#000">E</step><alter color="#000">-1</alter><octave font-size="10">4</octave></pitch>
      <duration default-x="10">1</duration><voice color="#000">02</voice></note>
    <backup><duration default-x="10">2</duration></backup>
    <forward><duration default-x="10">1</duration></forward>
    <note><rest/><duration default-x="10">1</duration><voice color="#000">2</voice></note>
    <note><pitch><step>F</step><octave>4</octave></pitch><duration default-x="10">2</duration>
      <voice color="#000"/><notations><tenuto/></notations></note>
    <note><pitch><step>G</step><octave>4</octave></pitch><duration>1</duration><notations><accent/></notations></note>
  `);
  const parsed = await expectMusicxmlCoverage(data, [
    { pitch: "C#4", midi: 61, onsetBeat: 0, durationBeats: 0.5, voice: "02", isRest: false },
    { pitch: "Eb4", midi: 63, onsetBeat: 0, durationBeats: 0.25, voice: "02", isRest: false },
    { pitch: null, midi: null, onsetBeat: 0.25, durationBeats: 0.25, voice: "2", isRest: true },
    { pitch: "F4", midi: 65, onsetBeat: 0.5, durationBeats: 0.5, voice: "1", isRest: false },
    { pitch: "G4", midi: 67, onsetBeat: 1, durationBeats: 0.25, voice: "1", isRest: false },
  ]);
  expect(parsed[0]!.parts[0]!.markings).toEqual([
    { type: "notations", voice: "02", onsetBeat: 0, value: { staccato: "" } },
    { type: "notations", voice: "1", onsetBeat: 0.5, value: { tenuto: "" } },
    { type: "notations", voice: "1", onsetBeat: 1, value: { accent: "" } },
  ]);
});

it("preserves chorded and unchorded unpitched timing without inventing pitches in coverage", async () => {
  const unpitched = "<unpitched><display-step>C</display-step><display-octave>4</display-octave></unpitched>";
  await expectMusicxmlCoverage(scoreXml(`
    <attributes><divisions>4</divisions></attributes>
    <note>${unpitched}<duration>2</duration><voice color="#000">2</voice></note>
    <note><chord/>${unpitched}<duration>1</duration><voice>2</voice></note>
    <note><pitch><step>D</step><octave>4</octave></pitch><duration>1</duration></note>
    <note><chord/>${unpitched}<duration>4</duration></note>
    <note>${unpitched}<duration default-x="10">3</duration><voice/></note>
    <note><pitch><step>E</step><octave>4</octave></pitch><duration>2</duration></note>
  `), [
    { pitch: null, midi: null, onsetBeat: 0, durationBeats: 0.5, voice: "2", isRest: false },
    { pitch: null, midi: null, onsetBeat: 0, durationBeats: 0.25, voice: "2", isRest: false },
    { pitch: "D4", midi: 62, onsetBeat: 0.5, durationBeats: 0.25, voice: "1", isRest: false },
    { pitch: null, midi: null, onsetBeat: 0.5, durationBeats: 1, voice: "1", isRest: false },
    { pitch: null, midi: null, onsetBeat: 0.75, durationBeats: 0.75, voice: "1", isRest: false },
    { pitch: "E4", midi: 64, onsetBeat: 1.5, durationBeats: 0.5, voice: "1", isRest: false },
  ]);
});

it("allows grace notes without duration and defaults empty or nonscalar voices", async () => {
  await expectMusicxmlCoverage(scoreXml(`
    <attributes><divisions color="#000">2</divisions></attributes>
    <note><grace/><pitch><step>C</step><octave font-size="10">4</octave><alter color="#000">1</alter></pitch>
      <voice><unexpected/></voice></note>
    <note><pitch><step>D</step><octave>4</octave></pitch>
      <duration default-x="10">2</duration><voice> </voice></note>
  `), [
    { pitch: "C#4", midi: 61, onsetBeat: 0, durationBeats: 0, voice: "1", isRest: false },
    { pitch: "D4", midi: 62, onsetBeat: 0, durationBeats: 1, voice: "1", isRest: false },
  ]);
});

it.each([
  "",
  '<octave/>',
  '<octave color="#000"/>',
  '<octave>not-a-number</octave>',
  '<octave><unexpected/></octave>',
  '<octave>4.5</octave>',
  '<octave>Infinity</octave>',
])("rejects missing, empty or invalid octaves: %s", async (octave) => {
  await expect(parseScore(scoreXml(`
    <note><pitch><step>C</step>${octave}</pitch><duration>1</duration></note>
  `), false)).rejects.toThrow("Invalid score pitch");
});

it.each([
  '<alter/>',
  '<alter color="#000"/>',
  '<alter>not-a-number</alter>',
  '<alter><unexpected/></alter>',
  '<alter>Infinity</alter>',
])("rejects empty or invalid explicit alters: %s", async (alter) => {
  await expect(parseScore(scoreXml(`
    <note><pitch><step>C</step><octave>4</octave>${alter}</pitch><duration>1</duration></note>
  `), false)).rejects.toThrow("Invalid score pitch");
});

it.each([
  '<rest/><unpitched/>',
  '<rest/><pitch><step>C</step><octave>4</octave></pitch>',
  '<unpitched/><pitch><step>C</step><octave>4</octave></pitch>',
  '<rest/><unpitched/><pitch><step>C</step><octave>4</octave></pitch>',
])("rejects conflicting note types: %s", async (pitch) => {
  await expect(parseScore(scoreXml(`<note>${pitch}<duration>1</duration></note>`), false))
    .rejects.toThrow("Invalid score pitch");
});

const invalidDurations = [
  "",
  '<duration/>',
  '<duration default-x="10"/>',
  '<duration>not-a-number</duration>',
  '<duration><unexpected/></duration>',
  '<duration>Infinity</duration>',
  '<duration>-1</duration>',
];
it.each(["note", "backup", "forward"])("rejects invalid durations on %s", async (tag) => {
  for (const duration of invalidDurations) {
    const contents = tag === "note"
      ? `<note><pitch><step>C</step><octave>4</octave></pitch>${duration}</note>`
      : `<${tag}>${duration}</${tag}>`;
    await expect(parseScore(scoreXml(contents), false), contents)
      .rejects.toThrow("Invalid score timing");
  }
});

it.each(invalidDurations.slice(1))("rejects invalid explicit grace durations: %s", async (duration) => {
  await expect(parseScore(scoreXml(`
    <note><grace/><pitch><step>C</step><octave>4</octave></pitch>${duration}</note>
  `), false)).rejects.toThrow("Invalid score timing");
});

it.each(["note", "backup", "forward"])("rejects division overflow on %s", async (tag) => {
  for (const [divisions, duration] of [["1e-308", "10"], ["1e-309", "1"]]) {
    const contents = tag === "note"
      ? `<note><rest/><duration>${duration}</duration></note>`
      : `<${tag}><duration>${duration}</duration></${tag}>`;
    await expect(parseScore(scoreXml(`
      <attributes><divisions>${divisions}</divisions></attributes>
      ${contents}
    `), false), `${tag}: ${duration} / ${divisions}`)
      .rejects.toThrow("Invalid score timing");
  }
});

it.each([
  ["note", "note"],
  ["note", "forward"],
  ["forward", "note"],
  ["forward", "forward"],
  ["backup", "backup"],
])("rejects cumulative cursor overflow across %s and %s", async (first, second) => {
  const contents = [first, second].map((tag) => tag === "note"
    ? "<note><rest/><duration>1e308</duration></note>"
    : `<${tag}><duration>1e308</duration></${tag}>`).join("");
  await expect(parseScore(scoreXml(`
    <attributes><divisions>1</divisions></attributes>
    ${contents}
  `), false)).rejects.toThrow("Invalid score timing");
});

it.each(["0", "-4", "", "not-a-number", "<unexpected/>", "Infinity"])(
  "rejects invalid attributed divisions %j", async (divisions) => {
    await expect(parseScore(scoreXml(`
      <attributes><divisions color="#000">${divisions}</divisions></attributes>
      <note><rest/><duration>1</duration></note>
    `), false)).rejects.toThrow("Invalid score divisions");
  },
);

it("rejects a self-closing attributed divisions element", async () => {
  await expect(parseScore(scoreXml(`
    <attributes><divisions color="#000"/></attributes>
    <note><rest/><duration>1</duration></note>
  `), false)).rejects.toThrow("Invalid score divisions");
});

it.each([
  "",
  "<pitch><step color='#000'/><octave>4</octave></pitch>",
  "<pitch><step><unexpected/></step><octave>4</octave></pitch>",
  "<pitch><step>H</step><octave>4</octave></pitch>",
  "<pitch><step>C</step><octave>-2</octave></pitch>",
  "<pitch><step>C</step><octave>10</octave></pitch>",
])("rejects notes without a valid pitch, rest or unpitched element: %s", async (pitch) => {
  const data = scoreXml(`<note>${pitch}<duration>1</duration></note>`);
  await expect(parseScore(data, false)).rejects.toThrow("Invalid score pitch");
  const f = await fixture();
  clean.push(f.close);
  await expect(f.piano.create("Invalid pitch", { filename: "score.musicxml", data }))
    .rejects.toThrow("Invalid score pitch");
});

it.each([
  '<backup><duration default-x="10">1</duration></backup><note><unpitched/><duration>1</duration></note>',
  '<note><unpitched/><duration default-x="10">-1</duration></note>',
])("validates unpitched note timing: %s", async (contents) => {
  await expect(parseScore(scoreXml(contents), false)).rejects.toThrow("Invalid score timing");
});

it.each([
  "empty_xml",
  "missing_bounds",
  "failed_full_pdf",
  "unmapped_small_pdf",
  "unmapped_large_pdf",
] as const)(
  "returns total unavailable coverage for %s through take and teacher endpoints",
  async (kind) => {
    const f = await fixture();
    clean.push(f.close);
    const piece = await f.piece();
    let input = passage;
    if (kind === "empty_xml")
      await f.db.execute(
        "UPDATE dbo.pieces SET total_measures = 0 WHERE id = @p0;",
        [piece.id],
      );
    if (kind === "missing_bounds") input = { ...passage, passageLabel: "Coda" };
    if (kind.includes("pdf")) {
      await f.db.execute(
        "UPDATE dbo.pieces SET file_type = N'pdf', page_count = @p0 WHERE id = @p1;",
        [kind === "unmapped_large_pdf" ? 6 : 2, piece.id],
      );
      if (kind !== "failed_full_pdf")
        input = { ...passage, passageLabel: "Coda" };
    }
    const fake = join(f.dir, "analyzer");
    await writeFile(
      fake,
      `#!/usr/bin/node\nprocess.stdin.resume();process.stdin.on('end',()=>console.log(${JSON.stringify(JSON.stringify(analysis))}));`,
      { mode: 0o700 },
    );
    const system = await buildApp({
      db: f.db,
      cfg: config(process.env, {
        dataDir: f.dir,
        db: f.dbConfig,
        python: fake,
      }),
      workers: false,
      probeProviders: false,
    });
    clean.push(() => system.app.close());
    const provider = system.providers[0]!;
    provider.readiness = {
      installed: true,
      configured: true,
      capable: true,
      lastRun: null,
    };
    provider.run = vi.fn(async () => ({
      summary: "Invented score claim",
      observations: [{ text: "Invented note", basis: "score", metric: null }],
      references: [
        { id: "abrsm-hands-separate", claim: "Invented claim" },
        { id: "mental-practice-lead", claim: "Proof" },
        { id: "fake", claim: "fake" },
      ],
      mutations: [],
    })) as any;
    const response = await system.app.inject({
      method: "POST",
      url: `/api/v2/pieces/${piece.id}/teacher`,
      headers: { "x-cadence-client-version": "2" },
      payload: input,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().score_coverage).toBe("unavailable_for_passage");
    expect(response.json().observations).toEqual([]);
    expect(response.json().references).toHaveLength(2);
    expect(response.json().references[0].claim).not.toContain("Invented");
    expect(response.json().references[1].verified).toBe(false);
    const take = await system.takes.upload(piece.id, "midi", midi, input);
    await system.takeWorker.tick();
    const result = await system.app.inject(`/api/v2/takes/${take.id}`);
    expect(result.json().analysis_status).toBe("succeeded");
    expect(result.json().score_coverage).toBe("unavailable_for_passage");
  },
);
it("zero providers fails teacher explicitly while optional teacher failure preserves take telemetry", async () => {
  const f = await fixture();
  clean.push(f.close);
  const p = await f.piece(),
    fake = join(f.dir, "analyzer");
  await writeFile(
    fake,
    `#!/usr/bin/node\nprocess.stdin.resume();process.stdin.on('end',()=>console.log(${JSON.stringify(JSON.stringify(analysis))}));`,
    { mode: 0o700 },
  );
  const system = await buildApp({
    db: f.db,
    cfg: config(process.env, {
      dataDir: f.dir,
      db: f.dbConfig,
      python: fake,
    }),
    workers: false,
    probeProviders: false,
  });
  clean.push(() => system.app.close());
  const r = await system.app.inject({
    method: "POST",
    url: `/api/v2/pieces/${p.id}/teacher`,
    headers: { "x-cadence-client-version": "2" },
    payload: {},
  });
  expect(r.statusCode).toBe(400);
  expect(r.json().error).toContain("No configured");
  const take = await system.takes.upload(p.id, "midi", midi, passage);
  await system.takeWorker.tick();
  expect((await system.takes.get(take.id))?.analysis_status).toBe("succeeded");
});
it("same pitch range with different notes cannot masquerade as score accuracy in either endpoint", async () => {
  const f = await fixture();
  clean.push(f.close);
  const notes = Array.from(
    { length: 20 },
    (_, i) =>
      `<note><pitch><step>${["C", "D", "E", "F", "G"][i % 5]}</step><octave>4</octave></pitch><duration>1</duration></note>`,
  ).join("");
  const score = Buffer.from(
    `<score-partwise><part id="P1"><measure number="1"><attributes><divisions>1</divisions></attributes>${notes}</measure></part></score-partwise>`,
  );
  const p = await f.piano.create("Mismatch", {
    filename: "score.musicxml",
    data: score,
  });
  const pitches = [60, 65, 65, 65, 67];
  const bytes: number[] = [];
  for (let i = 0; i < 20; i++)
    bytes.push(
      0,
      0x90,
      pitches[i % 5]!,
      80,
      0x83,
      0x60,
      0x80,
      pitches[i % 5]!,
      0,
    );
  bytes.push(0, 0xff, 0x2f, 0);
  const track = Buffer.from(bytes),
    size = Buffer.alloc(4);
  size.writeUInt32BE(track.length);
  const performance = Buffer.concat([
    Buffer.from("4d546864000000060000000101e04d54726b", "hex"),
    size,
    track,
  ]);
  const system = await buildApp({
    db: f.db,
    cfg: config(process.env, {
      dataDir: f.dir,
      db: f.dbConfig,
      python: config().python,
    }),
    workers: false,
    probeProviders: false,
  });
  clean.push(() => system.app.close());
  const provider = system.providers[0]!;
  provider.readiness = {
    installed: true,
    configured: true,
    capable: true,
    lastRun: null,
  };
  provider.run = vi.fn(async () => ({
    summary: "Measured practice",
    observations: [
      {
        text: "Pitch accuracy is 100%",
        basis: "telemetry",
        metric: "pitchMatchRate",
      },
    ],
    references: [],
    mutations: [],
  })) as any;
  const manual = await system.app.inject({
    method: "POST",
    url: `/api/v2/pieces/${p.id}/teacher`,
    headers: { "x-cadence-client-version": "2" },
    payload: {},
  });
  expect(manual.json().score_coverage).toBe("full_musicxml");
  expect(manual.json().observations).toEqual([]);
  const take = await system.takes.upload(p.id, "midi", performance, passage);
  await system.takeWorker.tick();
  const result = (await system.app.inject(`/api/v2/takes/${take.id}`)).json();
  expect(result.analysis_status).toBe("succeeded");
  expect(result.score_coverage).toBe("full_musicxml");
  expect(JSON.parse(result.telemetry_json).pitchMatchRate).toBeLessThan(0.7);
  const consultation = (await f.db.queryOne(
    "SELECT TOP 1 result_json FROM dbo.teacher_requests WHERE piece_id = @p0 ORDER BY created_at DESC;",
    [p.id],
  )) as any;
  expect(JSON.parse(consultation.result_json).observations[0].text).not.toBe(
    "Pitch accuracy is 100%",
  );
});
