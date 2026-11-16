import { assertSignalOwned } from "../../runtime-lock.js";
import { randomUUID } from "node:crypto";
import { join, dirname } from "node:path";
import { type Db, immediate, now } from "../../db/index.js";
import { runProcess } from "../../providers/process.js";
import { MediaStore, ownedFs, assertMediaRecoverySafe } from "./media-store.js";
export type Piece = {
  id: string;
  title: string;
  composer: string;
  genre: string;
  file_type: "pdf" | "image" | "musicxml" | "mxl" | "none";
  sheet_asset_id: string | null;
  page_count: number;
  total_measures: number;
  preview_status: string;
  next_take_number: number;
  last_applied_take_number: number;
};
type Job = {
  id: string;
  piece_id: string;
  expected_pages_json: string;
  target_paths_json: string;
  is_initial_job: number;
  status: string;
  attempts: number;
};
export async function validImage(path: string, pngOnly = false, signal?: AbortSignal) {
  try {
    const b = await ownedFs(signal).readFile(path);
    if (!b.length || b.length > 40_000_000) return false;
    if (
      pngOnly &&
      !b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    )
      return false;
    const probe = await runProcess(
      "ffprobe",
      ["-v", "error", "-select_streams", "v:0", "-show_entries",
        "format=nb_streams:stream=codec_name,width,height,nb_frames", "-of", "json", path],
      { timeoutMs: 15000, signal },
    );
    const metadata = JSON.parse(probe.stdout);
    const stream = metadata.streams?.[0];
    if (Number(metadata.format?.nb_streams) !== 1 || metadata.streams?.length !== 1 ||
        !stream || !(stream.width > 0) || !(stream.height > 0) ||
        stream.width * stream.height > 40_000_000 ||
        !(pngOnly ? ["png"] : ["png", "mjpeg", "webp"]).includes(stream.codec_name) ||
        Number(stream.nb_frames) > 1)
      return false;
    await runProcess(
      "ffmpeg",
      ["-v", "error", "-xerror", "-i", path, "-frames:v", "1", "-f", "null", "-"],
      { timeoutMs: 30000, signal },
    );
    assertSignalOwned(signal);
    return true;
  } catch {
    assertSignalOwned(signal);
    return false;
  }
}
export const initialPages = (piece: Piece) =>
  Array.from({ length: Math.min(4, piece.page_count) }, (_, i) => i + 1);
export class PreviewService {
  private queue: Promise<unknown> = Promise.resolve();
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.queue.then(fn, fn);
    this.queue = result.catch(() => {});
    return result;
  }
  constructor(
    private database: Db,
    private media: MediaStore,
    private signal?: AbortSignal,
  ) {}
  private get io() { return ownedFs(this.signal); }
  private get db() {
    assertSignalOwned(this.signal);
    return this.database;
  }

  target(pieceId: string, page: number) {
    return `sheet-previews/${pieceId}/page-${page}.png`;
  }
  private pieceExists(id: string) {
    return !!this.db.prepare("SELECT 1 FROM pieces WHERE id=?").get(id);
  }
  private jobExists(job: Job) {
    return (
      this.pieceExists(job.piece_id) &&
      !!this.db
        .prepare("SELECT 1 FROM piece_preview_jobs WHERE id=? AND piece_id=?")
        .get(job.id, job.piece_id)
    );
  }
  enqueue(piece: Piece, pages: number[], initial = false) {
    assertSignalOwned(this.signal);
    return immediate(this.db, () => {
      if (!this.pieceExists(piece.id)) return undefined;
      return this.enqueueExisting(piece, pages, initial);
    });
  }
  private enqueueExisting(piece: Piece, pages: number[], initial: boolean) {
    if (
      !pages.length ||
      pages.some((n) => !Number.isInteger(n) || n < 1 || n > piece.page_count)
    )
      throw new Error("Invalid preview pages");
    const existing = this.db
      .prepare(
        "SELECT id FROM piece_preview_jobs WHERE piece_id=? AND is_initial_job=? AND status IN ('queued','running')",
      )
      .get(piece.id, +initial) as { id: string } | undefined;
    if (initial && existing) return existing.id;
    const id = randomUUID();
    this.db
      .prepare(
        "INSERT INTO piece_preview_jobs VALUES(?,?,?,?,?, 'queued',NULL,0,?)",
      )
      .run(
        id,
        piece.id,
        JSON.stringify(pages),
        JSON.stringify(pages.map((p) => this.target(piece.id, p))),
        +initial,
        now(),
      );
    return id;
  }
  async validPage(piece: string, page: number) {
    const row = this.db
      .prepare(
        "SELECT relative_path FROM piece_preview_pages WHERE piece_id=? AND page_number=? AND state='ready'",
      )
      .get(piece, page) as { relative_path: string } | undefined;
    return (
      !!row &&
      row.relative_path === this.target(piece, page) &&
      (await validImage(await this.media.path(row.relative_path), true, this.signal))
    );
  }
  async recompute(piece: Piece) {
    if (!["pdf", "image"].includes(piece.file_type)) return;
    const pages = initialPages(piece);
    const valid =
      pages.length > 0 &&
      (await Promise.all(pages.map((p) => this.validPage(piece.id, p)))).every(
        Boolean,
      );
    immediate(this.db, () => {
      if (!this.pieceExists(piece.id)) return;
      const failure = this.db
        .prepare(
          "SELECT 1 FROM piece_preview_jobs WHERE piece_id=? AND is_initial_job=1 AND attempts>=3 AND status='failed'",
        )
        .get(piece.id);
      this.db
        .prepare("UPDATE pieces SET preview_status=? WHERE id=?")
        .run(
          valid ? "initial_ready" : failure ? "failed" : "pending",
          piece.id,
        );
      if (!valid && !failure && pages.length) this.enqueue(piece, pages, true);
    });
  }
  async reconcile() {
    await assertMediaRecoverySafe(dirname(this.media.root), this.db, this.signal);
    // Validate existing ready rows first so corrupt or missing files cannot keep initial_ready.
    for (const row of this.db
      .prepare("SELECT * FROM piece_preview_pages")
      .all() as {
      piece_id: string;
      page_number: number;
      relative_path: string;
      state: string;
    }[]) {
      const valid =
        row.relative_path === this.target(row.piece_id, row.page_number) &&
        (await validImage(await this.media.path(row.relative_path), true, this.signal));
      immediate(this.db, () => {
        if (!this.pieceExists(row.piece_id)) return;
        if (valid)
          this.db
            .prepare(
              "UPDATE piece_preview_pages SET state='ready' WHERE piece_id=? AND page_number=?",
            )
            .run(row.piece_id, row.page_number);
        else
          this.db
            .prepare(
              "DELETE FROM piece_preview_pages WHERE piece_id=? AND page_number=?",
            )
            .run(row.piece_id, row.page_number);
      });
    }
    for (const job of this.db
      .prepare(
        "SELECT * FROM piece_preview_jobs WHERE status IN ('queued','running')",
      )
      .all() as Job[]) {
      const pages = JSON.parse(job.expected_pages_json) as number[];
      const paths = JSON.parse(job.target_paths_json) as string[];
      const valid = await Promise.all(
        pages.map(
          async (p, i) =>
            paths[i] === this.target(job.piece_id, p) &&
            (await validImage(await this.media.path(paths[i]!), true, this.signal)),
        ),
      );
      immediate(this.db, () => {
        if (!this.jobExists(job)) return;
        pages.forEach((page, i) => {
          if (valid[i]) this.ready(job.piece_id, page, paths[i]!);
        });
        this.db
          .prepare(
            "UPDATE piece_preview_jobs SET status=?,error=?,updated_at=? WHERE id=?",
          )
          .run(
            valid.every(Boolean)
              ? "ready"
              : job.attempts >= 3
                ? "failed"
                : "queued",
            valid.every(Boolean) ? null : "Recovering missing or invalid pages",
            now(),
            job.id,
          );
      });
    }
    for (const piece of this.db
      .prepare("SELECT * FROM pieces WHERE file_type IN ('pdf','image')")
      .all() as Piece[])
      await this.recompute(piece);
    // Ordered after jobs and initial-readiness reconciliation.
    await this.media.cleanupIncomplete();
    await this.media.sweep();
  }
  private ready(id: string, page: number, path: string) {
    this.db
      .prepare(
        "INSERT INTO piece_preview_pages VALUES(?,?,?,'ready') ON CONFLICT(piece_id,page_number) DO UPDATE SET relative_path=excluded.relative_path,state='ready'",
      )
      .run(id, page, path);
  }
  async runNext() {
    return this.exclusive(() => this.runNextExclusive());
  }
  private async runNextExclusive() {
    const job = immediate(this.db, () => {
      const row = this.db
        .prepare(
          "SELECT * FROM piece_preview_jobs WHERE status='queued' ORDER BY updated_at LIMIT 1",
        )
        .get() as Job | undefined;
      if (row)
        this.db
          .prepare(
            "UPDATE piece_preview_jobs SET status='running',attempts=attempts+1,updated_at=? WHERE id=?",
          )
          .run(now(), row.id);
      return row;
    });
    if (!job) return false;
    await this.render(job);
    return true;
  }
  private async render(job: Job) {
    const piece = this.db
      .prepare("SELECT * FROM pieces WHERE id=?")
      .get(job.piece_id) as Piece;
    if (!piece) return;
    const pages = JSON.parse(job.expected_pages_json) as number[],
      paths = JSON.parse(job.target_paths_json) as string[];
    const staging = await this.media.path(
      `sheet-previews/${piece.id}/.staging-${job.id}`,
    );
    try {
      const asset = this.db
        .prepare(
          "SELECT relative_path FROM media_assets WHERE id=? AND state='ready'",
        )
        .get(piece.sheet_asset_id) as { relative_path: string } | undefined;
      if (!asset) throw new Error("Missing sheet");
      const source = await this.media.path(asset.relative_path);
      if (!this.jobExists(job)) return;
      await this.io.mkdir(staging, { recursive: true });
      for (const [i, page] of pages.entries()) {
        if (paths[i] !== this.target(piece.id, page))
          throw new Error("Invalid job target");
        const target = await this.media.path(paths[i]!);
        // Adopt a file published before a crash without re-rendering it.
        if (await validImage(target, true, this.signal)) continue;
        if (!this.jobExists(job)) return;
        const output = join(staging, `page-${page}.png`);
        if (piece.file_type === "pdf")
          await runProcess(
            "pdftoppm",
            [
              "-f",
              String(page),
              "-l",
              String(page),
              "-scale-to",
              "1800",
              "-singlefile",
              "-png",
              source,
              output.slice(0, -4),
            ],
            { timeoutMs: 60000, signal: this.signal },
          );
        else {
          if (!(await validImage(source, false, this.signal)))
            throw new Error("Invalid sheet image");
          await runProcess(
            "ffmpeg",
            ["-v", "error", "-xerror", "-y", "-i", source, "-frames:v", "1", "-c:v", "png", output],
            { timeoutMs: 60000, signal: this.signal },
          );
        }
        if (!(await validImage(output, true, this.signal)))
          throw new Error(`Invalid rendered page ${page}`);
        const h = await this.io.open(output, "r");
        try {
          assertSignalOwned(this.signal);
          await h.sync();
        } finally {
          await h.close();
        }
        if (!this.jobExists(job)) return;
        await this.io.mkdir(dirname(target), { recursive: true });
        if (!this.jobExists(job)) return;
        await this.io.rename(output, target);
        await this.io.syncDir(dirname(target));
      }
      const initial = initialPages(piece);
      const initialValid =
        initial.length > 0 &&
        (
          await Promise.all(
            initial.map(async (p) =>
              pages.includes(p)
                ? await validImage(
                    await this.media.path(this.target(piece.id, p)),
                    true,
                    this.signal,
                  )
                : await this.validPage(piece.id, p),
            ),
          )
        ).every(Boolean);
      immediate(this.db, () => {
        if (!this.jobExists(job)) return;
        pages.forEach((page, i) => this.ready(piece.id, page, paths[i]!));
        this.db
          .prepare(
            "UPDATE piece_preview_jobs SET status='ready',error=NULL,updated_at=? WHERE id=?",
          )
          .run(now(), job.id);
        if (initialValid)
          this.db
            .prepare(
              "UPDATE pieces SET preview_status='initial_ready' WHERE id=?",
            )
            .run(piece.id);
      });
    } catch (e) {
      if (this.signal?.aborted) throw e;
      const failed = job.attempts + 1 >= 3;
      const retained = immediate(this.db, () => {
        if (!this.jobExists(job)) return false;
        this.db
          .prepare(
            "UPDATE piece_preview_jobs SET status=?,error=?,updated_at=? WHERE id=?",
          )
          .run(failed ? "failed" : "queued", String(e), now(), job.id);
        return true;
      });
      if (retained && job.is_initial_job && failed) await this.recompute(piece);
    } finally {
      if (!this.signal?.aborted) {
        await this.io.rm(staging, { recursive: true, force: true });
        // A delete may race an awaited mkdir/rename. The renderer owns the last
        // cleanup after its filesystem work settles, without delaying deletion.
        if (!this.pieceExists(piece.id)) {
          await this.io.rm(dirname(staging), { recursive: true, force: true, maxRetries: 3 });
          await this.io.syncDir(dirname(dirname(staging)));
        }
      }
    }
  }
  async ensurePages(piece: Piece, pages: number[]) {
    return this.exclusive(() => this.ensurePagesExclusive(piece, pages));
  }
  private async ensurePagesExclusive(piece: Piece, pages: number[]) {
    const missing: number[] = [];
    for (const p of pages)
      if (!(await this.validPage(piece.id, p))) missing.push(p);
    if (missing.length) {
      const job = immediate(this.db, () => {
        if (!this.pieceExists(piece.id)) return undefined;
        const id = this.enqueue(piece, missing, false);
        if (!id) return undefined;
        const row = this.db
          .prepare("SELECT * FROM piece_preview_jobs WHERE id=?")
          .get(id) as Job | undefined;
        if (!row) return undefined;
        this.db
          .prepare(
            "UPDATE piece_preview_jobs SET status='running',attempts=attempts+1 WHERE id=?",
          )
          .run(id);
        return row;
      });
      if (!job) return false;
      await this.render(job);
    }
    const valid = (
      await Promise.all(pages.map((p) => this.validPage(piece.id, p)))
    ).every(Boolean);
    return this.pieceExists(piece.id) && valid;
  }
}
