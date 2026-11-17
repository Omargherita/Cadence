import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { DateTime } from "luxon";
import sharp from "sharp";
import JSZip from "jszip";
import { buildApp } from "../server/app.js";
import { openDb, now } from "../server/db/index.js";
import { acquireDbRuntimeLock } from "../server/db/client.js";
import { acquireRuntimeLock } from "../server/runtime-lock.js";
import { config } from "../server/config.js";
import { classifyHttpError } from "../server/errors.js";
import {
  eligibleMutation,
  type Evidence,
} from "../server/features/takes/policy.js";
import {
  TakeService,
  midiPreflight,
} from "../server/features/takes/service.js";
import { MediaStore } from "../server/features/piano/media-store.js";
import { PreviewService } from "../server/features/piano/previews.js";
import { PianoService } from "../server/features/piano/service.js";
import { selectScoreCoverage } from "../server/features/piano/coverage.js";
import {
  passageSchema,
  type Analysis,
  type Mutation,
  type Telemetry,
} from "../shared/types.js";
import { saveTask } from "../server/features/tasks/service.js";
import {
  weekAt,
  freezeBaseline,
  editFutureBaseline,
} from "../server/features/reports/calendar.js";
import { ReportService } from "../server/features/reports/service.js";
import { parseScore } from "../server/features/piano/musicxml.js";
import { provisionTestDatabase } from "./db-provision.js";
const clean: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const fn of clean.splice(0).reverse()) await fn();
});
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "cadence-test-"));
  clean.push(() => rm(dir, { recursive: true, force: true }));
  const provisioned = await provisionTestDatabase();
  clean.push(() => provisioned.cleanup());
  const db = await openDb(provisioned.dbConfig);
  clean.push(async () => {
    if (db.open) await db.close();
  });
  const media = new MediaStore(db, dir);
  await media.init();
  const previews = new PreviewService(db, media),
    piano = new PianoService(db, media, previews),
    takes = new TakeService(db, media);
  return { dir, db, dbConfig: provisioned.dbConfig, media, previews, piano, takes };
}
const telemetry: Telemetry = {
  duration: 10,
  ioiCv: 0.08,
  hesitationPauseCount: 0,
  beatCount: 16,
  noteCount: 30,
  rmsDynamicRangeDb: 10,
  velocityRange: 40,
  splitRegisterMeanDiff: 1,
  pitchMatchRate: 0.98,
  lowRegisterCount: 12,
  highRegisterCount: 18,
};
const full: Analysis = {
  telemetry,
  comparability: "full",
  alignment: { similarity: 0.99, durationRatio: 1, reason: "aligned" },
};
const midi = Buffer.from(
  "4d546864000000060000000101e04d54726b0000000400ff2f00",
  "hex",
);
const change = (
  action: Mutation["action"],
  facet: Mutation["facet"],
  category: Mutation["category"],
): Mutation => ({ action, facet, category, text: "Measured feedback" });
describe("Phase 1 invariants", () => {
  it("classifies only exact legacy domain errors and keeps infrastructure details private", () => {
    for (const message of ["Invalid planned date", "Invalid preview pages", "Unsafe XML",
      "Week must start on Saturday", "Baseline is frozen at week start",
      "No configured teacher providers", "Codex visual inspection unavailable"])
      expect(classifyHttpError(new Error(message))).toEqual({ statusCode: 400, message });
    for (const message of ["Piece not found", "Take not found"])
      expect(classifyHttpError(new Error(message))).toEqual({ statusCode: 404, message });
    for (const error of [new Error("Unexpected internal failure"),
      new TypeError("Invalid planned date"), new SyntaxError("Invalid XML"),
      Object.assign(new Error("Invalid planned date"), { code: "EREQUEST" }),
      Object.assign(new Error("Invalid planned date"), { number: 547 }),
      Object.assign(new Error("Invalid planned date"), { state: 1 }),
      Object.assign(new Error("Invalid planned date"), { class: 16 }),
      Object.assign(new Error("Invalid planned date"), { statusCode: 500 }),
      Object.assign(new Error("Invalid planned date"), { statusCode: 400.5 }),
      Object.assign(new Error("Invalid planned date"), { statusCode: "400" }),
      "private failure", null])
      expect(classifyHttpError(error)).toEqual({ statusCode: 500, message: "Internal server error" });
  });
  it("guards old and unversioned mutations before multipart handling, and retires caches", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cadence-http-"));
    clean.push(() => rm(dir, { recursive: true, force: true }));
    const provisioned = await provisionTestDatabase();
    clean.push(() => provisioned.cleanup());
    const { app } = await buildApp({
      cfg: config(process.env, { dataDir: dir, db: provisioned.dbConfig }),
      workers: false,
      probeProviders: false,
    });
    clean.push(() => app.close());
    for (const url of [
      "/api/pieces",
      "/api/v1/takes",
      "/api/v2/tasks",
      "/api%2fpieces",
    ])
      for (const method of ["POST", "PUT", "PATCH", "DELETE"] as const) {
        const r = await app.inject({
          method,
          url,
          headers: {
            "content-type": "multipart/form-data; boundary=incomplete",
          },
          payload: "broken",
        });
        expect(r.statusCode).toBe(410);
      }
    const r = await app.inject({
      method: "POST",
      url: "/api/v2/tasks",
      headers: { "x-cadence-client-version": "2" },
      payload: { title: "Practice" },
    });
    expect(r.statusCode).toBe(201);
    const sw = await app.inject("/sw.js");
    expect(sw.headers["cache-control"]).toBe(
      "no-store, no-cache, must-revalidate",
    );
    expect(sw.body).toContain("caches.keys()");
    expect(sw.body).toContain("unregister()");
    expect((await app.inject("/")).headers["cache-control"]).toBe("no-store");
  });
  it("awaits reports.schedule() before buildApp resolves and cleans up locks/DB if schedule() fails", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cadence-sched-startup-"));
    clean.push(() => rm(dir, { recursive: true, force: true }));
    const provisioned = await provisionTestDatabase();
    clean.push(() => provisioned.cleanup());
    const cfg = config(process.env, { dataDir: dir, db: provisioned.dbConfig });

    let releaseSchedule!: () => void;
    let scheduleEntered!: () => void;
    const entered = new Promise<void>((r) => { scheduleEntered = r; });
    const spy = vi.spyOn(ReportService.prototype, "schedule").mockImplementationOnce(async () => {
      scheduleEntered();
      await new Promise<void>((r) => { releaseSchedule = r; });
    });
    let resolved = false;
    const building = buildApp({ cfg, probeProviders: false }).then((built) => {
      resolved = true;
      return built;
    });
    await entered;
    expect(resolved).toBe(false);
    releaseSchedule();
    const built = await building;
    expect(resolved).toBe(true);
    await built.app.close();
    spy.mockRestore();

    vi.spyOn(ReportService.prototype, "schedule").mockRejectedValueOnce(new Error("schedule boom"));
    await expect(buildApp({ cfg, probeProviders: false })).rejects.toThrow("schedule boom");
    const fileLock = await acquireRuntimeLock(dir);
    await fileLock.release();
    const dbLock = await acquireDbRuntimeLock(provisioned.dbConfig);
    await dbLock.release();
  });
  it("enforces canceled/completed exclusivity and writes event snapshots atomically", async () => {
    const { db } = await fixture();
    const task = await saveTask(db, {
      title: "Task",
      finished: false,
      canceled: false,
    });
    expect(await db.queryOne("SELECT COUNT(*) AS n FROM dbo.task_events;")).toEqual({
      n: 1,
    });
    await expect(
      db.execute(
        "UPDATE dbo.tasks SET canceled_at = @p0, finished = 1, completed_at = @p1 WHERE id = @p2;",
        [now(), now(), task.id],
      ),
    ).rejects.toThrow();
  });
  it("uses Amman Saturday boundaries and freezes a first partial week without future edits", async () => {
    const { db } = await fixture();
    expect(
      weekAt(DateTime.fromISO("2026-11-13T21:00:00Z"), "Asia/Amman").weekStart,
    ).toBe("2026-11-14");
    await saveTask(db, { title: "Practice", finished: false, canceled: false });
    const baseline = await freezeBaseline(
      db,
      "2026-11-14",
      "Asia/Amman",
      DateTime.fromISO("2026-11-16T12:00:00Z"),
    );
    expect(baseline.kind).toBe("midweek_initial");
    await expect(
      editFutureBaseline(
        db,
        "2026-11-14",
        [],
        "Asia/Amman",
        DateTime.fromISO("2026-11-14T00:00:00Z"),
      ),
    ).rejects.toThrow("frozen");
  });
  it("reclaims an expired report lease and fences the prior claimant", async () => {
    const { db } = await fixture();
    const service = new ReportService(db, [], "Asia/Amman");
    const id = (await service.enqueue("2026-11-07", "scheduled"))!;
    expect(await service.enqueue("2026-11-07", "scheduled")).toBeNull();
    const first = (await service.claim())!;
    await db.execute("UPDATE dbo.weekly_reports SET lease_expires_at = @p0 WHERE id = @p1;", [
      "2000-01-01T00:00:00.000Z",
      id,
    ]);
    const second = (await service.claim())!;
    expect(second.claim_token).not.toBe(first.claim_token);
    expect(second.attempts).toBe(2);
    expect(
      (
        await db.execute(
          "UPDATE dbo.weekly_reports SET status = N'succeeded' WHERE id = @p0 AND claim_token = @p1;",
          [id, first.claim_token],
        )
      ).rowsAffected,
    ).toBe(0);
    await db.execute("UPDATE dbo.weekly_reports SET lease_expires_at = @p0 WHERE id = @p1;", [
      "2000-01-01T00:00:00.000Z",
      id,
    ]);
    await service.tick();
    expect(
      await db.queryOne(
        "SELECT status, attempts, claim_token, lease_expires_at FROM dbo.weekly_reports WHERE id = @p0;",
        [id],
      ),
    ).toEqual({
      status: "pending",
      attempts: 2,
      claim_token: null,
      lease_expires_at: null,
    });
    const { CliProvider } = await import("../server/providers/index.js");
    const provider = new CliProvider("codex", "unused");
    provider.readiness = {
      installed: true, configured: true, capable: true, lastRun: null,
    };
    provider.run = async () => {
      const reclaimed = (await db.queryOne(
        "SELECT attempts, claim_token FROM dbo.weekly_reports WHERE id = @p0;",
        [id],
      )) as { attempts: number; claim_token: string };
      expect(reclaimed.attempts).toBe(3);
      expect(reclaimed.claim_token).not.toBe(second.claim_token);
      throw new Error("Provider failed");
    };
    const readyService = new ReportService(db, [provider], "Asia/Amman");
    await db.execute(
      "UPDATE dbo.weekly_reports SET status = N'running', claim_token = @p0, lease_expires_at = @p1 WHERE id = @p2;",
      [second.claim_token, "2000-01-01T00:00:00.000Z", id],
    );
    await readyService.tick();
    expect(
      await db.queryOne(
        "SELECT status, attempts, error FROM dbo.weekly_reports WHERE id = @p0;",
        [id],
      ),
    ).toEqual({
      status: "failed",
      attempts: 3,
      error: "Error: Error: Provider failed",
    });
  });
  it("rejects Type 2 MIDI before allocating a take number and never reuses deleted numbers", async () => {
    const { piano, takes, db } = await fixture();
    const piece = await piano.create("Piece", {
      filename: "score.musicxml",
      data: Buffer.from('<score-partwise><part id="P1"><measure number="1"><note><rest/><duration>1</duration></note></measure></part></score-partwise>'),
    });
    const bad = Buffer.from(midi);
    bad.writeUInt16BE(2, 8);
    expect(() => midiPreflight(bad)).toThrow("Type 2");
    await expect(
      takes.upload(piece.id, "midi", bad, passageSchema.parse({})),
    ).rejects.toThrow();
    expect((await piano.get(piece.id))!.next_take_number).toBe(1);
    const first = await takes.upload(
      piece.id,
      "midi",
      midi,
      passageSchema.parse({}),
    );
    await takes.delete(first.id);
    const next = await takes.upload(
      piece.id,
      "midi",
      midi,
      passageSchema.parse({}),
    );
    expect(next.take_number).toBe(2);
    expect(await db.queryOne("SELECT COUNT(*) AS n FROM dbo.takes;")).toEqual({ n: 1 });
  });
  it("commits a superseded take as succeeded with telemetry and zero point changes", async () => {
    const { piano, takes, db } = await fixture();
    const piece = await piano.create("Piece", {
        filename: "score.musicxml",
        data: Buffer.from('<score-partwise><part id="P1"><measure number="1"><note><rest/><duration>1</duration></note></measure></part></score-partwise>'),
      }),
      p = passageSchema.parse({});
    const old = await takes.upload(piece.id, "midi", midi, p),
      newer = await takes.upload(piece.id, "midi", midi, p);
    await takes.commit(newer.id, full, "unavailable_for_passage", []);
    await takes.commit(old.id, full, "full_musicxml", [
      change("add", "timing", "Timing & Rhythm"),
    ]);
    expect(
      await db.queryOne(
        "SELECT analysis_status, applied_reason, applied_to_points FROM dbo.takes WHERE id = @p0;",
        [old.id],
      ),
    ).toEqual({
      analysis_status: "succeeded",
      applied_reason: "superseded_by_watermark",
      applied_to_points: 0,
    });
    expect(JSON.parse((await takes.get(old.id))!.telemetry_json!)).toEqual(telemetry);
  });
  it("applies gated points with optimistic versions and rejects unsupported follow-up changes", async () => {
    const { piano, takes, db } = await fixture();
    const piece = await piano.create("Policy", {
      filename: "score.musicxml",
      data: Buffer.from('<score-partwise><part id="P1"><measure number="1"><note><rest/><duration>1</duration></note></measure></part></score-partwise>'),
    });
    const passage = passageSchema.parse({});
    const first = await takes.upload(piece.id, "midi", midi, passage);
    await takes.commit(
      first.id,
      { ...full, telemetry: { ...telemetry, ioiCv: 0.2 } },
      "full_musicxml",
      [change("add", "timing", "Timing & Rhythm")],
    );
    const point = (await db.queryOne("SELECT * FROM dbo.improvement_points;")) as {
      id: string;
      version: number;
    };
    expect(point.version).toBe(1);
    const next = await takes.upload(piece.id, "midi", midi, passage);
    await takes.commit(next.id, full, "full_musicxml", [
      {
        ...change("resolve", "timing", "Timing & Rhythm"),
        pointId: point.id,
        version: 1,
      },
    ]);
    expect(
      await db.queryOne(
        "SELECT status, version FROM dbo.improvement_points WHERE id = @p0;",
        [point.id],
      ),
    ).toEqual({ status: "resolved", version: 2 });
    const third = await takes.upload(piece.id, "midi", midi, passage);
    await takes.commit(third.id, full, "full_musicxml", [
      {
        ...change("update", "timing", "Timing & Rhythm"),
        pointId: point.id,
        version: 1,
      },
    ]);
    expect(
      (
        (await db.queryOne(
          "SELECT conflict_notes_json FROM dbo.takes WHERE id = @p0;",
          [third.id],
        )) as { conflict_notes_json: string }
      ).conflict_notes_json,
    ).toContain("evidence_blocked");
  });
  it("allows absolute improvements from negative or zero baselines and guards ratios", () => {
    const e: Evidence = {
      type: "mp3",
      comparability: "full",
      coverage: "full_musicxml",
      current: telemetry,
      baseline: {
        ...telemetry,
        rmsDynamicRangeDb: -2,
        velocityRange: 0,
        splitRegisterMeanDiff: -10,
        pitchMatchRate: 0,
      },
      streak: [telemetry, telemetry],
    };
    expect(
      eligibleMutation(change("update", "dynamics", "Dynamics & Balance"), e),
    ).toBe(true);
    e.type = "midi";
    expect(
      eligibleMutation(change("update", "dynamics", "Dynamics & Balance"), e),
    ).toBe(false);
    expect(
      eligibleMutation(
        change("update", "hand_balance", "Dynamics & Balance"),
        e,
      ),
    ).toBe(true);
    e.current = { ...telemetry, pitchMatchRate: 0.95 };
    expect(
      eligibleMutation(change("update", "pitch", "Pitch & Accuracy"), e),
    ).toBe(true);
    e.coverage = "unavailable_for_passage";
    expect(
      eligibleMutation(
        change("update", "hand_balance", "Dynamics & Balance"),
        e,
      ),
    ).toBe(false);
    e.comparability = "inconclusive";
    expect(
      eligibleMutation(change("add", "timing", "Timing & Rhythm"), e),
    ).toBe(false);
  });
  it("adopts a published initial preview after a crash and never degrades it for a later failed job", async () => {
    const { db, piano, media, previews } = await fixture();
    const png = await sharp({
      create: { width: 2, height: 2, channels: 3, background: "#ffffff" },
    })
      .png()
      .toBuffer();
    const piece = await piano.create("Image", {
      filename: "score.png",
      data: png,
    });
    const target = await media.path(previews.target(piece.id, 1));
    await mkdir(join(media.root, "sheet-previews", piece.id), {
      recursive: true,
    });
    await writeFile(target, png);
    await previews.reconcile();
    expect((await piano.get(piece.id))!.preview_status).toBe("initial_ready");
    expect(await previews.validPage(piece.id, 1)).toBe(true);
    await db.execute(
      "UPDATE dbo.pieces SET page_count = 5, file_type = N'pdf' WHERE id = @p0;",
      [piece.id],
    );
    // Preserve all four initial pages, then fail page 5 only.
    for (let page = 2; page <= 4; page++) {
      const rel = previews.target(piece.id, page);
      await writeFile(await media.path(rel), png);
      await db.execute(
        "INSERT INTO dbo.piece_preview_pages (piece_id, page_number, relative_path, state) VALUES (@p0, @p1, @p2, N'ready');",
        [piece.id, page, rel],
      );
    }
    const later = await previews.enqueue((await piano.get(piece.id))!, [5], false);
    await db.execute(
      "UPDATE dbo.piece_preview_jobs SET attempts = 3, status = N'failed' WHERE id = @p0;",
      [later],
    );
    await previews.recompute((await piano.get(piece.id))!);
    expect((await piano.get(piece.id))!.preview_status).toBe("initial_ready");
    await writeFile(target, "corrupt");
    await previews.reconcile();
    expect((await piano.get(piece.id))!.preview_status).toBe("pending");
  });
  it("requires explicit pages for PDF passages even when there are fewer than four pages", async () => {
    const { db, piano, media, previews } = await fixture();
    const piece = await piano.create("Fake PDF", {
      filename: "score.musicxml",
      data: Buffer.from('<score-partwise><part id="P1"><measure number="1"><note><rest/><duration>1</duration></note></measure></part></score-partwise>'),
    });
    await db.execute("UPDATE dbo.pieces SET file_type = N'pdf', page_count = 2 WHERE id = @p0;", [
      piece.id,
    ]);
    const p = (await piano.get(piece.id))!;
    expect(
      (
        await selectScoreCoverage(
          db,
          media,
          previews,
          p,
          passageSchema.parse({ passageLabel: "Chorus" }),
        )
      ).coverage,
    ).toBe("unavailable_for_passage");
    await db.execute(
      "UPDATE dbo.pieces SET file_type = N'musicxml', total_measures = 0 WHERE id = @p0;",
      [piece.id],
    );
    expect(
      await selectScoreCoverage(
        db,
        media,
        previews,
        (await piano.get(piece.id))!,
        passageSchema.parse({}),
      ),
    ).toEqual({
      coverage: "unavailable_for_passage",
      images: [],
      measures: [],
    });
  });
  it("requires every PDF page for full-piece coverage and maps explicit passage pages", async () => {
    const { db, piano, media, previews } = await fixture();
    const objects = [
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Contents 4 0 R >>",
      "<< /Length 0 >>\nstream\n\nendstream",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Contents 6 0 R >>",
      "<< /Length 0 >>\nstream\n\nendstream",
    ];
    let pdf = "%PDF-1.4\n";
    const offsets = [0];
    objects.forEach((obj, i) => {
      offsets.push(Buffer.byteLength(pdf));
      pdf += `${i + 1} 0 obj\n${obj}\nendobj\n`;
    });
    const xref = Buffer.byteLength(pdf);
    pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    for (const offset of offsets.slice(1))
      pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
    pdf += `trailer\n<< /Size 7 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    const piece = await piano.create("PDF", {
      filename: "score.pdf",
      data: Buffer.from(pdf),
    });
    expect(piece.page_count).toBe(2);
    const all = await selectScoreCoverage(
      db,
      media,
      previews,
      piece,
      passageSchema.parse({}),
    );
    expect(all.coverage).toBe("visual_pages_verified");
    expect(all.images.length).toBe(2);
    const specific = await selectScoreCoverage(
      db,
      media,
      previews,
      piece,
      passageSchema.parse({ passageLabel: "Coda", scorePages: "2" }),
    );
    expect(specific.coverage).toBe("visual_pages_verified");
    expect(specific.images.length).toBe(1);
    expect(
      (
        await selectScoreCoverage(
          db,
          media,
          previews,
          piece,
          passageSchema.parse({ passageLabel: "Coda", scorePages: "3" }),
        )
      ).coverage,
    ).toBe("unavailable_for_passage");
  });
  it("accepts bounded MXL and rejects ZIP traversal before score parsing", async () => {
    const zip = new JSZip();
    zip.file(
      "META-INF/container.xml",
      '<container><rootfiles><rootfile full-path="score.xml" media-type="application/vnd.recordare.musicxml+xml"/></rootfiles></container>',
    );
    zip.file(
      "score.xml",
      '<score-partwise><part id="P1"><measure number="1"><note><rest/><duration>1</duration></note></measure></part></score-partwise>',
    );
    expect(
      (await parseScore(await zip.generateAsync({ type: "nodebuffer" }), true))
        .length,
    ).toBe(1);
    zip.file("../escape.xml", "<x/>");
    await expect(
      parseScore(await zip.generateAsync({ type: "nodebuffer" }), true),
    ).rejects.toThrow("Unsafe ZIP path");
  });
  it("retains MusicXML voices, rests and markings and blocks external entities", async () => {
    const xml = Buffer.from(
      '<score-partwise><part id="P1"><measure number="1"><attributes><divisions>2</divisions></attributes><direction><direction-type><words>dolce</words></direction-type></direction><note><pitch><step>C</step><octave>4</octave></pitch><duration>2</duration><voice>1</voice></note><backup><duration>2</duration></backup><note><rest/><duration>2</duration><voice>2</voice></note></measure></part></score-partwise>',
    );
    const score = await parseScore(xml, false);
    expect(score[0]!.parts[0]!.notes).toEqual([
      {
        voice: "1",
        pitch: "C4",
        midi: 60,
        onsetBeat: 0,
        durationBeats: 1,
        isRest: false,
      },
      {
        voice: "2",
        pitch: null,
        midi: null,
        onsetBeat: 0,
        durationBeats: 1,
        isRest: true,
      },
    ]);
    expect(score[0]!.parts[0]!.markings.length).toBe(1);
    await expect(
      parseScore(
        Buffer.from(
          '<!DOCTYPE score SYSTEM "file:///etc/passwd"><score-partwise/>',
        ),
        false,
      ),
    ).rejects.toThrow("Unsafe XML");
  });
});
