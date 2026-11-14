import { afterEach, expect, it, vi } from "vitest";
import { writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { fixture, midi, passage, analysis } from "./helpers.js";
import { buildApp } from "../server/app.js";
import { config } from "../server/config.js";
const clean: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const fn of clean.splice(0).reverse()) await fn();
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
      f.db
        .prepare("UPDATE pieces SET total_measures=0 WHERE id=?")
        .run(piece.id);
    if (kind === "missing_bounds") input = { ...passage, passageLabel: "Coda" };
    if (kind.includes("pdf")) {
      f.db
        .prepare("UPDATE pieces SET file_type='pdf',page_count=? WHERE id=?")
        .run(kind === "unmapped_large_pdf" ? 6 : 2, piece.id);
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
      cfg: { ...config({ CADENCE_DATA_DIR: f.dir }), python: fake },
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
    cfg: { ...config({ CADENCE_DATA_DIR: f.dir }), python: fake },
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
  expect(system.takes.get(take.id)?.analysis_status).toBe("succeeded");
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
    cfg: config({
      CADENCE_DATA_DIR: f.dir,
      CADENCE_PYTHON_BIN: config().python,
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
  const consultation = f.db
    .prepare(
      "SELECT result_json FROM teacher_requests WHERE piece_id=? ORDER BY created_at DESC LIMIT 1",
    )
    .get(p.id) as any;
  expect(JSON.parse(consultation.result_json).observations[0].text).not.toBe(
    "Pitch accuracy is 100%",
  );
});
