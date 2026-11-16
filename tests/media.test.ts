import { watch } from "node:fs";
import { afterEach, expect, it } from "vitest";
import { mkdir, writeFile, access, readFile, mkdtemp, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { buildApp } from "../server/app.js";
import { config } from "../server/config.js";
import { dirname, join } from "node:path";
import sharp from "sharp";
import { validImage } from "../server/features/piano/previews.js";
import { runProcess } from "../server/providers/process.js";
import { fixture, pdf, midi, passage } from "./helpers.js";
const clean: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const fn of clean.splice(0).reverse()) await fn();
});
const png = () =>
  sharp({ create: { width: 8, height: 8, channels: 3, background: "#ffffff" } })
    .png()
    .toBuffer();
const appOptions = (dataDir: string) => ({
  cfg: config({ CADENCE_DATA_DIR: dataDir }),
  workers: false,
  probeProviders: false,
});
it.each(["png", "jpeg", "webp"] as const)("validates still %s images", async (format) => {
  const dir = await mkdtemp(join(tmpdir(), "cadence-image-"));
  clean.push(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "image.png");
  const bytes = await sharp(await png()).toFormat(format).toBuffer();
  await writeFile(path, bytes);
  expect(await validImage(path)).toBe(true);
  expect(await validImage(path, true)).toBe(format === "png");
  await writeFile(path, bytes.subarray(0, Math.floor(bytes.length / 2)));
  expect(await validImage(path)).toBe(false);
});
it("rejects empty, non-image, corrupt and oversized image data", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cadence-invalid-image-"));
  clean.push(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "image.png");
  const corrupt = await png();
  corrupt.fill(0, 45, corrupt.length - 12);
  // A tiny PNG with a valid oversized IHDR avoids allocating a huge fixture.
  const oversized = await png();
  oversized.writeUInt32BE(40_000_001, 16);
  let crc = 0xffffffff;
  for (const byte of oversized.subarray(12, 29)) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  oversized.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 29);
  for (const bytes of [Buffer.alloc(0), Buffer.from("not an image"), corrupt, oversized]) {
    await writeFile(path, bytes);
    expect(await validImage(path)).toBe(false);
  }
});
it("propagates ownership aborts during image validation", async () => {
  const controller = new AbortController();
  const reason = new Error("ownership lost");
  controller.abort(reason);
  await expect(validImage("unused.png", false, controller.signal)).rejects.toThrow(reason);
});
it.each(["jpeg", "webp"] as const)("converts %s sheet images to PNG previews", async (format) => {
  const f = await fixture();
  clean.push(f.close);
  const piece = await f.piano.create("Image sheet", {
    filename: `score.${format}`,
    data: await sharp(await png()).toFormat(format).toBuffer(),
  });
  await f.previews.runNext();
  expect(f.piano.get(piece.id)!.preview_status).toBe("initial_ready");
  const path = await f.media.path(f.previews.target(piece.id, 1));
  expect(path.endsWith("page-1.png")).toBe(true);
  expect(await validImage(path, true)).toBe(true);
  const probe = await runProcess("ffprobe", ["-v", "error", "-show_entries",
    "stream=codec_name,width,height", "-of", "json", path]);
  expect(JSON.parse(probe.stdout).streams).toEqual([
    { codec_name: "png", width: 8, height: 8 },
  ]);
});
it("initializes a fresh install without a database or media", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cadence-fresh-"));
  clean.push(() => rm(dir, { recursive: true, force: true }));
  const f = await buildApp(appOptions(dir));
  clean.push(() => f.app.close());
  await expect(access(join(dir, "db/app.db"))).resolves.toBeUndefined();
  expect(f.db.prepare("SELECT COUNT(*) n FROM pieces").get()).toEqual({ n: 0 });
});
it.each(["sheets/score.pdf", "takes/nested/take.mid", "sheet-previews/piece/page-1.png"])(
  "refuses a missing database with durable %s without creating the DB or touching media",
  async (rel) => {
    const dir = await mkdtemp(join(tmpdir(), "cadence-missing-db-"));
    clean.push(() => rm(dir, { recursive: true, force: true }));
    const file = join(dir, "media", rel);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, "durable media");
    const staging = join(dirname(file), ".staging-keep");
    await writeFile(staging, "staging");
    await expect(buildApp(appOptions(dir))).rejects.toThrow(/missing database.*Restore the matching db\/app.db/);
    await expect(access(join(dir, "db/app.db"))).rejects.toThrow();
    expect(await readFile(file, "utf8")).toBe("durable media");
    expect(await readFile(staging, "utf8")).toBe("staging");
    await expect(access(join(dir, "media/.orphans"))).rejects.toThrow();
  },
);
it("refuses to reconcile an empty database and preserves durable and staging media", async () => {
  const f = await fixture();
  clean.push(f.close);
  const files = ["sheets/score.pdf", "takes/take.mid", "sheet-previews/piece/page-1.png", "takes/.staging-keep"];
  for (const rel of files) {
    const file = await f.media.path(rel);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, rel);
  }
  const before = f.db.serialize();
  await expect(f.previews.reconcile()).rejects.toThrow(/empty database.*Restore the matching db\/app.db/);
  expect(f.db.serialize()).toEqual(before);
  for (const rel of files)
    expect(await readFile(await f.media.path(rel), "utf8")).toBe(rel);
  await expect(access(join(f.media.root, ".orphans"))).rejects.toThrow();
});
it("allows an empty database with only staging files to recover", async () => {
  const f = await fixture();
  clean.push(f.close);
  const staging = await f.media.path("takes/.staging-interrupted");
  await writeFile(staging, "incomplete");
  await f.previews.reconcile();
  await expect(access(staging)).rejects.toThrow();
});
it.each([1, 4])(
  "recovers crash after %i of the initial page moves before DB commit",
  async (moved) => {
    const f = await fixture();
    clean.push(f.close);
    const piece = await f.piano.create("Five pages", {
      filename: "score.pdf",
      data: pdf(5),
    });
    f.db
      .prepare(
        "UPDATE piece_preview_jobs SET status='running',attempts=1 WHERE piece_id=?",
      )
      .run(piece.id);
    for (let n = 1; n <= moved; n++) {
      const path = await f.media.path(f.previews.target(piece.id, n));
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, await png());
    }
    await f.previews.reconcile();
    expect(f.piano.get(piece.id)!.preview_status).toBe(
      moved === 4 ? "initial_ready" : "pending",
    );
    expect(
      f.db
        .prepare(
          "SELECT COUNT(*) n FROM piece_preview_pages WHERE piece_id=? AND state='ready'",
        )
        .get(piece.id),
    ).toEqual({ n: moved });
    if (moved === 1) {
      await f.previews.runNext();
      expect(f.piano.get(piece.id)!.preview_status).toBe("initial_ready");
    }
    const page = await f.media.path(f.previews.target(piece.id, 1));
    expect((await readFile(page)).subarray(0, 8)).toEqual(
      (await png()).subarray(0, 8),
    );
  },
);
it("serializes overlapping later-page jobs and preserves initial readiness on later-page failure", async () => {
  const f = await fixture();
  clean.push(f.close);
  const piece = await f.piano.create("Six pages", {
    filename: "score.pdf",
    data: pdf(6),
  });
  await f.previews.runNext();
  expect(
    await Promise.all([
      f.previews.ensurePages(f.piano.get(piece.id)!, [5]),
      f.previews.ensurePages(f.piano.get(piece.id)!, [5, 6]),
    ]),
  ).toEqual([true, true]);
  const asset = f.db
    .prepare("SELECT relative_path FROM media_assets WHERE id=?")
    .get(piece.sheet_asset_id) as any;
  await writeFile(await f.media.path(asset.relative_path), "bad pdf");
  const { rm } = await import("node:fs/promises");
  await rm(await f.media.path(f.previews.target(piece.id, 6)));
  f.db
    .prepare(
      "DELETE FROM piece_preview_pages WHERE piece_id=? AND page_number=6",
    )
    .run(piece.id);
  const job = f.previews.enqueue(f.piano.get(piece.id)!, [6]);
  f.db.prepare("UPDATE piece_preview_jobs SET attempts=2 WHERE id=?").run(job);
  await f.previews.runNext();
  expect(f.piano.get(piece.id)!.preview_status).toBe("initial_ready");
  expect(
    (
      f.db
        .prepare("SELECT status FROM piece_preview_jobs WHERE id=?")
        .get(job) as any
    ).status,
  ).toBe("failed");
});
it("rolls back failed media publication; sweep excludes active uploads and committed/adopted rows", async () => {
  const f = await fixture();
  clean.push(f.close);
  await expect(
    f.media.put("sheet", "png", await png(), () => {
      throw new Error("simulated DB failure");
    }),
  ).rejects.toThrow("DB failure");
  expect(f.db.prepare("SELECT COUNT(*) n FROM media_assets").get()).toEqual({
    n: 0,
  });
  const piece = await f.piano.create("Image", {
    filename: "score.png",
    data: await png(),
  });
  const active = "takes/.staging-active",
    orphan = "takes/orphan.mid";
  f.media.activeUploads.add(active);
  await writeFile(await f.media.path(active), "active");
  await writeFile(await f.media.path(orphan), "orphan");
  await writeFile(await f.media.path("sheets/orphan.pdf"), "orphan score");
  const target = await f.media.path(f.previews.target(piece.id, 1));
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, await png());
  await f.previews.reconcile();
  await expect(access(target)).resolves.toBeUndefined();
  await expect(access(await f.media.path(active))).resolves.toBeUndefined();
  await expect(access(await f.media.path(orphan))).rejects.toThrow();
  await expect(access(await f.media.path("sheets/orphan.pdf"))).rejects.toThrow();
  const quarantineRoot = join(f.media.root, ".orphans");
  const batches = await readdir(quarantineRoot);
  expect(batches).toHaveLength(1);
  const quarantined = join(quarantineRoot, batches[0]!);
  expect(await readFile(join(quarantined, orphan), "utf8")).toBe("orphan");
  expect(await readFile(join(quarantined, "sheets/orphan.pdf"), "utf8")).toBe("orphan score");
  await f.previews.reconcile();
  expect(await readdir(quarantineRoot)).toEqual(batches);
  expect(await readFile(join(quarantined, orphan), "utf8")).toBe("orphan");
  expect(await readFile(join(quarantined, "sheets/orphan.pdf"), "utf8")).toBe("orphan score");
  await expect(access(target)).resolves.toBeUndefined();
  await expect(access(await f.media.path(active))).resolves.toBeUndefined();
  expect(f.piano.get(piece.id)!.preview_status).toBe("initial_ready");
});

it("restricts media paths to valid media subtrees", async () => {
  const f = await fixture();
  clean.push(f.close);
  for (const rel of ["../outside", ".orphans/saved.mid", "other/file", "takes/../../outside"])
    await expect(f.media.path(rel)).rejects.toThrow("Unsafe media path");
});

async function expectPieceRemoved(f: Awaited<ReturnType<typeof fixture>>, id: string) {
  expect(f.piano.get(id)).toBeUndefined();
  for (const table of ["piece_preview_pages", "piece_preview_jobs", "takes"])
    expect(f.db.prepare(`SELECT COUNT(*) n FROM ${table} WHERE piece_id=?`).get(id))
      .toEqual({ n: 0 });
  expect(f.db.pragma("foreign_key_check")).toEqual([]);
  await expect(access(await f.media.path(`sheet-previews/${id}`)))
    .rejects.toMatchObject({ code: "ENOENT" });
}

it("deletes rendered previews, sheets and takes immediately without a restart sweep", async () => {
  const f = await fixture();
  clean.push(f.close);
  const piece = await f.piano.create("Delete image", {
    filename: "score.png", data: await png(),
  });
  await f.takes.upload(piece.id, "midi", midi, passage);
  await f.previews.runNext();
  await expect(access(await f.media.path(f.previews.target(piece.id, 1))))
    .resolves.toBeUndefined();
  const assets = f.db.prepare("SELECT relative_path FROM media_assets").all() as
    { relative_path: string }[];
  expect(assets).toHaveLength(2);
  await f.piano.delete(piece.id);
  await expectPieceRemoved(f, piece.id);
  expect(f.db.prepare("SELECT COUNT(*) n FROM media_assets").get()).toEqual({ n: 0 });
  for (const asset of assets)
    await expect(access(await f.media.path(asset.relative_path)))
      .rejects.toMatchObject({ code: "ENOENT" });
});

it.each(["runNext", "ensurePages"] as const)(
  "%s tolerates deletion during rendering and publication with real filesystem events",
  async (method) => {
    for (const phase of ["staging", "publication"] as const) {
      const f = await fixture();
      clean.push(f.close);
      const piece = await f.piano.create(`Race ${method} ${phase}`, {
        filename: "score.pdf", data: pdf(1),
      });
      // Exercise the final-attempt catch path if deletion interrupts rendering.
      f.db.prepare("UPDATE piece_preview_jobs SET attempts=2 WHERE piece_id=?").run(piece.id);
      const dir = await f.media.path(`sheet-previews/${piece.id}`);
      await mkdir(dir, { recursive: true });
      let closeWatcher: () => void = () => {};
      const deleted = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          closeWatcher();
          reject(new Error(`No ${phase} event observed`));
        }, 3000);
        const watcher = watch(dir, (_event, filename) => {
          const name = String(filename);
          if (phase === "staging" ? !name.startsWith(".staging-") : name !== "page-1.png") return;
          closeWatcher();
          // delete() removes DB rows synchronously, before its first await.
          try {
            expect(f.db.prepare("SELECT status FROM piece_preview_jobs WHERE piece_id=? AND status='running'").get(piece.id))
              .toEqual({ status: "running" });
            f.piano.delete(piece.id).then(resolve, reject);
          } catch (error) {
            reject(error);
          }
        });
        closeWatcher = () => { clearTimeout(timer); watcher.close(); };
      });
      const rendering = method === "runNext"
        ? f.previews.runNext()
        : f.previews.ensurePages(piece, [1]);
      try {
        const [result] = await Promise.all([rendering, deleted]);
        expect(result).toBe(method === "runNext");
        await expectPieceRemoved(f, piece.id);
      } finally {
        closeWatcher();
        await rendering;
      }
    }
  },
);

it.each(["ensurePages", "recompute", "reconcile"] as const)(
  "%s fences deletion while validating existing preview files",
  async (method) => {
    const f = await fixture();
    clean.push(f.close);
    const piece = await f.piano.create("Validation race", {
      filename: "score.png", data: await png(),
    });
    await f.previews.runNext();
    // A ready row forces validation to await real filesystem reads. A missing
    // second page also makes ensurePages/recompute try to enqueue new work.
    f.db.prepare("UPDATE pieces SET page_count=2 WHERE id=?").run(piece.id);
    const current = f.piano.get(piece.id)!;
    f.db.prepare("UPDATE piece_preview_jobs SET status='running' WHERE piece_id=?").run(piece.id);
    const work = method === "ensurePages" ? f.previews.ensurePages(current, [1, 2])
      : method === "recompute" ? f.previews.recompute(current)
      : f.previews.reconcile();
    // Allow exclusive/reconcile entry to start validating before deleting.
    await Promise.resolve();
    const deletion = f.piano.delete(piece.id);
    const [result] = await Promise.all([work, deletion]);
    if (method === "ensurePages") expect(result).toBe(false);
    await expectPieceRemoved(f, piece.id);
    expect(f.previews.enqueue(current, [1])).toBeUndefined();
  },
);
