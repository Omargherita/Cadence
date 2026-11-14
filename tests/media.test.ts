import { afterEach, expect, it } from "vitest";
import { mkdir, writeFile, access, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import sharp from "sharp";
import { fixture, pdf } from "./helpers.js";
const clean: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const fn of clean.splice(0).reverse()) await fn();
});
const png = () =>
  sharp({ create: { width: 8, height: 8, channels: 3, background: "#ffffff" } })
    .png()
    .toBuffer();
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
  const target = await f.media.path(f.previews.target(piece.id, 1));
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, await png());
  await f.previews.reconcile();
  await expect(access(target)).resolves.toBeUndefined();
  await expect(access(await f.media.path(active))).resolves.toBeUndefined();
  await expect(access(await f.media.path(orphan))).rejects.toThrow();
  expect(f.piano.get(piece.id)!.preview_status).toBe("initial_ready");
});
