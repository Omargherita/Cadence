import { afterEach, expect, it, vi } from "vitest";
import { fixture, midi, passage, telemetry, analysis } from "./helpers.js";
import { TakeWorker } from "../server/features/takes/worker.js";
import { TeacherService } from "../server/features/teacher/service.js";
import { CliProvider } from "../server/providers/index.js";
import * as processModule from "../server/providers/process.js";
import * as coverageModule from "../server/features/piano/coverage.js";
import { openDb } from "../server/db/index.js";
import { MediaStore } from "../server/features/piano/media-store.js";
import { TakeService } from "../server/features/takes/service.js";
import {
  eligibleMutation,
  type Evidence,
} from "../server/features/takes/policy.js";
import { passageSchema, type Mutation, type TeacherResponse } from "../shared/types.js";
import { buildApp } from "../server/app.js";
import { config } from "../server/config.js";
import { readdir } from "node:fs/promises";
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
  vi.restoreAllMocks();
  for (const fn of clean.splice(0).reverse()) await fn();
});

it("normalizes empty passage text and preserves strict JSON field types", () => {
  for (const blank of [undefined, "", " \t\n "])
    expect(passageSchema.parse({ passageLabel: blank, scorePages: blank }))
      .toEqual(passage);
  expect(passageSchema.parse({ passageLabel: " Coda ", scorePages: " 1-3 " }))
    .toEqual({ ...passage, passageLabel: "Coda", scorePages: "1-3" });
  for (const invalid of [null, true, 2, [], {}])
    expect(passageSchema.safeParse({ passageLabel: invalid }).success).toBe(false);
  for (const invalid of [true, 2, [], {}])
    expect(passageSchema.safeParse({ scorePages: invalid }).success).toBe(false);
  for (const invalid of [
    1.5, 0, -1, Infinity, -Infinity, NaN, true, false, "", " ",
    "abc", "1.5", "2", [], [2], {},
  ]) {
    for (const field of ["measureStart", "measureEnd"])
      expect(passageSchema.safeParse({
        measureStart: 2, measureEnd: 5, [field]: invalid,
      }).success, `${field}: ${String(invalid)}`).toBe(false);
  }
  expect(passageSchema.parse({ measureStart: null, measureEnd: null }))
    .toEqual(passage);
  expect(passageSchema.parse({ measureStart: 2, measureEnd: 2 }))
    .toEqual({ ...passage, measureStart: 2, measureEnd: 2 });
  for (const range of [
    { measureStart: 2 }, { measureEnd: 5 },
    { measureStart: 2, measureEnd: null },
    { measureStart: null, measureEnd: 5 },
    { measureStart: 10, measureEnd: 5 },
  ]) expect(passageSchema.safeParse(range).success).toBe(false);
});

async function passageUploadFixture() {
  const f = await fixture();
  clean.push(f.close);
  const system = await buildApp({
    db: f.db,
    cfg: config({ CADENCE_DATA_DIR: f.dir }),
    workers: false,
    probeProviders: false,
  });
  clean.push(() => system.app.close());
  const pieceId = crypto.randomUUID();
  // Seed a piece without a sheet asset so rejected uploads must leave zero assets.
  f.db.prepare(
    "INSERT INTO pieces(id,title,file_type,created_at) VALUES(?,?,'none',?)",
  ).run(pieceId, "Passage validation", new Date().toISOString());
  const upload = (fields: Record<string, string>) => system.app.inject({
    method: "POST",
    url: `/api/v2/pieces/${pieceId}/takes`,
    headers: {
      "x-cadence-client-version": "2",
      "content-type": "multipart/form-data; boundary=passage-test",
    },
    payload: Buffer.concat([
      Buffer.from('--passage-test\r\nContent-Disposition: form-data; name="file"; filename="take.mid"\r\nContent-Type: audio/midi\r\n\r\n'),
      midi,
      Buffer.from("\r\n"),
      ...Object.entries(fields).map(([name, value]) => Buffer.from(
        `--passage-test\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
      )),
      Buffer.from("--passage-test--\r\n"),
    ]),
  });
  const expectNoAllocations = async () => {
    expect(f.db.prepare("SELECT COUNT(*) n FROM takes").get()).toEqual({ n: 0 });
    expect(f.db.prepare("SELECT COUNT(*) n FROM media_assets").get()).toEqual({ n: 0 });
    const entries = await readdir(system.media.root, {
      recursive: true, withFileTypes: true,
    });
    expect(entries.filter((entry) => !entry.isDirectory())).toEqual([]);
    expect(system.media.activeUploads.size).toBe(0);
    expect(f.db.prepare("SELECT next_take_number FROM pieces WHERE id=?")
      .get(pieceId)).toEqual({ next_take_number: 1 });
  };
  return { ...f, system, pieceId, upload, expectNoAllocations };
}

it("rejects invalid multipart measure ranges before allocating rows or media files", async () => {
  const f = await passageUploadFixture();
  const cases: Record<string, string>[] = [
    { measureStart: "2" },
    { measureEnd: "5" },
    { measureStart: "10", measureEnd: "5" },
  ];
  for (const invalid of ["abc", "1.5", "0", "-2", "Infinity", "NaN", "true", "", " ", "1e2", "0x10"])
    for (const field of ["measureStart", "measureEnd"])
      cases.push({ measureStart: "2", measureEnd: "5", [field]: invalid });
  for (const fields of cases) {
    const response = await f.upload(fields);
    expect(response.statusCode, JSON.stringify(fields)).toBe(400);
    expect(response.json().error).toContain("measure");
    await f.expectNoAllocations();
  }
});

it("accepts full-piece and paired-range multipart uploads with normalized passage text", async () => {
  const f = await passageUploadFixture();
  const cases: Record<string, string>[] = [
    {},
    { passageLabel: "", scorePages: "" },
    { passageLabel: " \t ", scorePages: " \t " },
    { passageLabel: " Coda ", measureStart: "2", measureEnd: "5", scorePages: " 1-3 " },
    { measureStart: " 2 ", measureEnd: " 2 " },
  ];
  for (const fields of cases) {
    const response = await f.upload(fields);
    expect(response.statusCode, JSON.stringify(fields)).toBe(202);
    const expected = {
      passageLabel: fields.passageLabel?.trim() || "Full piece",
      measureStart: fields.measureStart ? Number(fields.measureStart) : null,
      measureEnd: fields.measureEnd ? Number(fields.measureEnd) : null,
      scorePages: fields.scorePages?.trim() || null,
    };
    expect(JSON.parse(response.json().passage_json)).toEqual(expected);
    const row = f.db.prepare("SELECT passage_json FROM takes WHERE id=?")
      .get(response.json().id) as { passage_json: string };
    expect(JSON.parse(row.passage_json)).toEqual(expected);
  }
  expect(f.db.prepare("SELECT COUNT(*) n FROM takes").get()).toEqual({ n: 5 });
  expect(f.db.prepare("SELECT COUNT(*) n FROM media_assets").get()).toEqual({ n: 5 });
});

it("rejects loose JSON measure coercions through the teacher endpoint", async () => {
  const f = await passageUploadFixture();
  for (const invalid of [true, false, [], [2], {}, "2", "abc", "1.5", "", " ", 1.5, 0, -1]) {
    for (const field of ["measureStart", "measureEnd"]) {
      const response = await f.system.app.inject({
        method: "POST",
        url: `/api/v2/pieces/${f.pieceId}/teacher`,
        headers: { "x-cadence-client-version": "2" },
        payload: { measureStart: 2, measureEnd: 5, [field]: invalid },
      });
      expect(response.statusCode).toBe(400);
      expect(response.json().error).toContain(field);
      await f.expectNoAllocations();
    }
  }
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

async function workerFixture(providers: CliProvider[] = []) {
  const f = await fixture();
  clean.push(f.close);
  const piece = await f.piece();
  const take = await f.takes.upload(piece.id, "midi", midi, passage);
  const teacher = new TeacherService(f.db, f.media, f.previews, providers);
  const worker = new TakeWorker(
    f.db, config({ CADENCE_DATA_DIR: f.dir }), f.media, f.previews, f.takes, teacher,
  );
  const process = vi.spyOn(processModule, "runProcess").mockResolvedValue({
    stdout: JSON.stringify(analysis), stderr: "",
  });
  const ask = vi.spyOn(teacher, "ask");
  const commit = vi.spyOn(f.takes, "commit");
  return { ...f, piece, take, teacher, worker, process, ask, commit };
}

const teacherResponse: TeacherResponse = {
  summary: "Measured practice", observations: [], references: [],
  mutations: [change("add", "timing", "Timing & Rhythm")],
};
function readyProvider() {
  const provider = new CliProvider("codex", "unused");
  provider.readiness = {
    installed: true, configured: true, capable: true, lastRun: null,
  };
  return provider;
}

it.each(["take", "piece"] as const)(
  "cancels deleted %s work at every worker boundary",
  async (target) => {
    for (const boundary of ["claim", "coverage", "media", "analysis", "teacher", "teacher_result", "coverage_error", "analysis_error", "teacher_error"] as const) {
      const provider = readyProvider();
      vi.spyOn(provider, "run").mockResolvedValue(teacherResponse);
      const f = await workerFixture([provider]);
      const remove = () => {
        f.db.prepare(`DELETE FROM ${target === "take" ? "takes" : "pieces"} WHERE id=?`)
          .run(target === "take" ? f.take.id : f.piece.id);
      };
      if (boundary === "claim") {
        // Delete in the claim transaction, before tick receives its claimed row.
        f.db.exec(`CREATE TRIGGER cancel_claim AFTER UPDATE OF analysis_status ON takes
          WHEN NEW.analysis_status='running' BEGIN
          DELETE FROM ${target === "take" ? "takes WHERE id=NEW.id" : "pieces WHERE id=NEW.piece_id"}; END`);
      } else if (boundary.startsWith("coverage")) {
        const select = coverageModule.selectScoreCoverage;
        vi.spyOn(coverageModule, "selectScoreCoverage").mockImplementationOnce(async (...args) => {
          const score = await select(...args);
          remove();
          if (boundary === "coverage_error") throw new Error("coverage interrupted");
          return score;
        });
      } else if (boundary === "media") {
        const path = f.media.path.bind(f.media);
        vi.spyOn(f.media, "path").mockImplementationOnce(async (...args) => {
          const result = await path(...args);
          remove();
          return result;
        });
      } else if (boundary.startsWith("analysis")) {
        f.process.mockImplementationOnce(async () => {
          remove();
          if (boundary === "analysis_error") throw new Error("analyzer interrupted");
          return { stdout: JSON.stringify(analysis), stderr: "" };
        });
      } else if (boundary === "teacher_result") {
        f.ask.mockImplementationOnce(async () => {
          remove();
          return { ...teacherResponse, id: crypto.randomUUID(), references: [], score_coverage: "full_musicxml" };
        });
      } else {
        // The real TeacherService must also cancel before writing its request.
        vi.mocked(provider.run).mockImplementationOnce(async () => {
          remove();
          if (boundary === "teacher_error") throw new Error("provider interrupted");
          return teacherResponse;
        });
      }
      const failureWrites: string[] = [];
      const prepare = f.db.prepare.bind(f.db);
      vi.spyOn(f.db, "prepare").mockImplementation((sql) => {
        if (sql.includes("analysis_status='failed'")) failureWrites.push(sql);
        return prepare(sql);
      });
      await expect(f.worker.tick(), boundary).resolves.toBeUndefined();
      expect(f.ask.mock.calls.length, boundary).toBe(boundary.startsWith("teacher") ? 1 : 0);
      expect(f.commit, boundary).not.toHaveBeenCalled();
      expect(failureWrites, boundary).toEqual([]);
      if (["claim", "coverage", "coverage_error", "media"].includes(boundary))
        expect(f.process, boundary).not.toHaveBeenCalled();
      for (const table of ["takes", "improvement_points", "teacher_requests"])
        expect(f.db.prepare(`SELECT COUNT(*) n FROM ${table}`).get(), boundary).toEqual({ n: 0 });
      expect(f.db.pragma("foreign_key_check"), boundary).toEqual([]);
      vi.restoreAllMocks();
    }
  },
);

it.each(["piece", "take"] as const)(
  "TeacherService revalidates deleted %s after coverage and provider completion",
  async (target) => {
    for (const boundary of ["coverage", "provider"] as const) {
      const provider = readyProvider();
      const run = vi.spyOn(provider, "run").mockResolvedValue(teacherResponse);
      const f = await workerFixture([provider]);
      const remove = () => f.db
        .prepare(`DELETE FROM ${target === "piece" ? "pieces" : "takes"} WHERE id=?`)
        .run(target === "piece" ? f.piece.id : f.take.id);
      if (boundary === "coverage") {
        const select = coverageModule.selectScoreCoverage;
        vi.spyOn(coverageModule, "selectScoreCoverage").mockImplementationOnce(async (...args) => {
          const result = await select(...args);
          remove();
          return result;
        });
      } else {
        run.mockImplementationOnce(async () => { remove(); return teacherResponse; });
      }
      await expect(f.teacher.ask(f.piece, passage, analysis, target === "take" ? { takeId: f.take.id } : undefined))
        .rejects.toThrow(target === "piece" ? "Piece not found" : "Take not found");
      expect(run.mock.calls.length).toBe(boundary === "coverage" ? 0 : 1);
      expect(f.db.prepare("SELECT COUNT(*) n FROM teacher_requests").get()).toEqual({ n: 0 });
      expect(f.db.pragma("foreign_key_check")).toEqual([]);
      vi.restoreAllMocks();
    }
  },
);

it.each(["missing", "throwing"] as const)(
  "persists analyzer success and teacher diagnostics with %s providers",
  async (failure) => {
    for (const reason of ["teacher_failed", "comparability_blocked", "superseded_by_watermark"] as const) {
      const provider = readyProvider();
      vi.spyOn(provider, "run").mockRejectedValue(new Error("provider offline"));
      const f = await workerFixture(failure === "missing" ? [] : [provider]);
      const result = reason === "comparability_blocked"
        ? { ...analysis, comparability: "inconclusive" as const } : analysis;
      f.process.mockResolvedValue({ stdout: JSON.stringify(result), stderr: "" });
      if (reason === "superseded_by_watermark")
        f.db.prepare("UPDATE pieces SET last_applied_take_number=? WHERE id=?")
          .run(f.take.take_number, f.piece.id);
      await expect(f.worker.tick()).resolves.toBeUndefined();
      const diagnostic = `teacher_failed:${failure === "missing" ? "No configured teacher providers" : "provider offline"}`;
      expect(f.db.prepare(`SELECT analysis_status,telemetry_json,analysis_json,score_coverage,
        error,applied_reason,conflict_notes_json,applied_to_points FROM takes WHERE id=?`)
        .get(f.take.id)).toEqual({
          analysis_status: "succeeded", telemetry_json: JSON.stringify(telemetry),
          analysis_json: JSON.stringify(result), score_coverage: "full_musicxml",
          error: null, applied_reason: reason, conflict_notes_json: JSON.stringify([diagnostic]),
          applied_to_points: 0,
        });
      expect(f.db.prepare("SELECT COUNT(*) n FROM improvement_points").get()).toEqual({ n: 0 });
      expect(f.db.prepare("SELECT COUNT(*) n FROM teacher_requests").get()).toEqual({ n: 0 });
      vi.restoreAllMocks();
    }
  },
);

it("preserves diagnostic notes alongside mutation conflict notes", async () => {
  const f = await fixture();
  clean.push(f.close);
  const piece = await f.piece();
  const take = await f.takes.upload(piece.id, "midi", midi, passage);
  f.takes.commit(take.id, analysis, "full_musicxml", [
    change("update", "timing", "Timing & Rhythm"),
  ], ["diagnostic"]);
  const row = f.db.prepare("SELECT conflict_notes_json FROM takes WHERE id=?")
    .get(take.id) as { conflict_notes_json: string };
  expect(JSON.parse(row.conflict_notes_json)).toEqual(["diagnostic", "evidence_blocked:timing:update"]);
});
