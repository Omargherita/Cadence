import { assertSignalOwned } from "../../runtime-lock.js";
import { randomUUID } from "node:crypto";
import { join, dirname } from "node:path";
import { type Db, type DbExecutor, now } from "../../db/index.js";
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
  async pieceExistsTx(tx: DbExecutor, id: string): Promise<boolean> {
    return !!(await tx.queryOne(
      "SELECT 1 AS present FROM dbo.pieces WHERE id = @p0;",
      [id],
      this.signal,
    ));
  }
  private pieceExists(id: string): Promise<boolean> {
    return this.pieceExistsTx(this.db, id);
  }
  async jobExistsTx(tx: DbExecutor, job: Job): Promise<boolean> {
    return (
      (await this.pieceExistsTx(tx, job.piece_id)) &&
      !!(await tx.queryOne(
        "SELECT 1 AS present FROM dbo.piece_preview_jobs WHERE id = @p0 AND piece_id = @p1;",
        [job.id, job.piece_id],
        this.signal,
      ))
    );
  }
  private jobExists(job: Job): Promise<boolean> {
    return this.jobExistsTx(this.db, job);
  }
  async enqueue(piece: Piece, pages: number[], initial = false): Promise<string | undefined> {
    assertSignalOwned(this.signal);
    return this.db.transaction(
      (tx) => this.enqueueTx(tx, piece, pages, initial),
      { signal: this.signal },
    );
  }
  async enqueueTx(
    tx: DbExecutor,
    piece: Piece,
    pages: number[],
    initial: boolean,
  ): Promise<string | undefined> {
    if (!(await this.pieceExistsTx(tx, piece.id))) return undefined;
    if (
      !pages.length ||
      pages.some((n) => !Number.isInteger(n) || n < 1 || n > piece.page_count)
    )
      throw new Error("Invalid preview pages");
    const existing = await tx.queryOne<{ id: string }>(
      `SELECT id
       FROM dbo.piece_preview_jobs WITH (UPDLOCK, HOLDLOCK)
       WHERE piece_id = @p0 AND is_initial_job = @p1 AND status IN (N'queued', N'running');`,
      [piece.id, +initial],
      this.signal,
    );
    if (initial && existing) return existing.id;
    const id = randomUUID();
    await tx.execute(
      `INSERT INTO dbo.piece_preview_jobs (id, piece_id, expected_pages_json, target_paths_json, is_initial_job, status, error, attempts, updated_at)
       VALUES (@p0, @p1, @p2, @p3, @p4, N'queued', NULL, 0, @p5);`,
      [
        id,
        piece.id,
        JSON.stringify(pages),
        JSON.stringify(pages.map((p) => this.target(piece.id, p))),
        +initial,
        now(),
      ],
      this.signal,
    );
    return id;
  }
  async readyTx(tx: DbExecutor, id: string, page: number, path: string): Promise<void> {
    const existing = await tx.queryOne<{ piece_id: string }>(
      `SELECT piece_id
       FROM dbo.piece_preview_pages WITH (UPDLOCK, HOLDLOCK)
       WHERE piece_id = @p0 AND page_number = @p1;`,
      [id, page],
      this.signal,
    );
    if (existing) {
      await tx.execute(
        `UPDATE dbo.piece_preview_pages
         SET relative_path = @p2, state = N'ready'
         WHERE piece_id = @p0 AND page_number = @p1;`,
        [id, page, path],
        this.signal,
      );
    } else {
      await tx.execute(
        `INSERT INTO dbo.piece_preview_pages (piece_id, page_number, relative_path, state)
         VALUES (@p0, @p1, @p2, N'ready');`,
        [id, page, path],
        this.signal,
      );
    }
  }
  async validPage(piece: string, page: number) {
    const row = await this.db.queryOne<{ relative_path: string }>(
      `SELECT relative_path
       FROM dbo.piece_preview_pages
       WHERE piece_id = @p0 AND page_number = @p1 AND state = N'ready';`,
      [piece, page],
      this.signal,
    );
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
    await this.db.transaction(
      async (tx) => {
        if (!(await this.pieceExistsTx(tx, piece.id))) return;
        const failure = await tx.queryOne(
          `SELECT 1 AS present
           FROM dbo.piece_preview_jobs
           WHERE piece_id = @p0 AND is_initial_job = 1 AND attempts >= 3 AND status = N'failed';`,
          [piece.id],
        );
        await tx.execute(
          "UPDATE dbo.pieces SET preview_status = @p0 WHERE id = @p1;",
          [valid ? "initial_ready" : failure ? "failed" : "pending", piece.id],
        );
        if (!valid && !failure && pages.length) {
          await this.enqueueTx(tx, piece, pages, true);
        }
      },
      { signal: this.signal },
    );
  }
  async reconcile() {
    await assertMediaRecoverySafe(dirname(this.media.root), this.db, this.signal);
    // Validate existing ready rows first so corrupt or missing files cannot keep initial_ready.
    const pageRows = await this.db.query<{
      piece_id: string;
      page_number: number;
      relative_path: string;
      state: string;
    }>(
      "SELECT piece_id, page_number, relative_path, state FROM dbo.piece_preview_pages;",
      [],
      this.signal,
    );
    for (const row of pageRows) {
      const valid =
        row.relative_path === this.target(row.piece_id, row.page_number) &&
        (await validImage(await this.media.path(row.relative_path), true, this.signal));
      await this.db.transaction(
        async (tx) => {
          if (!(await this.pieceExistsTx(tx, row.piece_id))) return;
          if (valid) {
            await tx.execute(
              "UPDATE dbo.piece_preview_pages SET state = N'ready' WHERE piece_id = @p0 AND page_number = @p1;",
              [row.piece_id, row.page_number],
            );
          } else {
            await tx.execute(
              "DELETE FROM dbo.piece_preview_pages WHERE piece_id = @p0 AND page_number = @p1;",
              [row.piece_id, row.page_number],
            );
          }
        },
        { signal: this.signal },
      );
    }
    const jobs = await this.db.query<Job>(
      `SELECT id, piece_id, expected_pages_json, target_paths_json, is_initial_job, status, attempts
       FROM dbo.piece_preview_jobs
       WHERE status IN (N'queued', N'running');`,
      [],
      this.signal,
    );
    for (const job of jobs) {
      const pages = JSON.parse(job.expected_pages_json) as number[];
      const paths = JSON.parse(job.target_paths_json) as string[];
      const valid = await Promise.all(
        pages.map(
          async (p, i) =>
            paths[i] === this.target(job.piece_id, p) &&
            (await validImage(await this.media.path(paths[i]!), true, this.signal)),
        ),
      );
      await this.db.transaction(
        async (tx) => {
          if (!(await this.jobExistsTx(tx, job))) return;
          for (let i = 0; i < pages.length; i++) {
            if (valid[i]) await this.readyTx(tx, job.piece_id, pages[i]!, paths[i]!);
          }
          await tx.execute(
            "UPDATE dbo.piece_preview_jobs SET status = @p0, error = @p1, updated_at = @p2 WHERE id = @p3;",
            [
              valid.every(Boolean)
                ? "ready"
                : job.attempts >= 3
                  ? "failed"
                  : "queued",
              valid.every(Boolean) ? null : "Recovering missing or invalid pages",
              now(),
              job.id,
            ],
          );
        },
        { signal: this.signal },
      );
    }
    const pieces = await this.db.query<Piece>(
      "SELECT * FROM dbo.pieces WHERE file_type IN (N'pdf', N'image');",
      [],
      this.signal,
    );
    for (const piece of pieces) await this.recompute(piece);
    // Ordered after jobs and initial-readiness reconciliation.
    await this.media.cleanupIncomplete();
    await this.media.sweep();
  }
  async runNext() {
    return this.exclusive(() => this.runNextExclusive());
  }
  private async runNextExclusive() {
    const job = await this.db.transaction(
      async (tx) => {
        const row = await tx.queryOne<Job>(
          `SELECT TOP 1 id, piece_id, expected_pages_json, target_paths_json, is_initial_job, status, attempts
           FROM dbo.piece_preview_jobs WITH (UPDLOCK, ROWLOCK)
           WHERE status = N'queued'
           ORDER BY updated_at;`,
        );
        if (row) {
          await tx.execute(
            "UPDATE dbo.piece_preview_jobs SET status = N'running', attempts = attempts + 1, updated_at = @p0 WHERE id = @p1;",
            [now(), row.id],
          );
        }
        return row;
      },
      { signal: this.signal },
    );
    if (!job) return false;
    await this.render(job);
    return true;
  }
  private async render(job: Job) {
    const piece = await this.db.queryOne<Piece>(
      "SELECT * FROM dbo.pieces WHERE id = @p0;",
      [job.piece_id],
      this.signal,
    );
    if (!piece) return;
    const pages = JSON.parse(job.expected_pages_json) as number[],
      paths = JSON.parse(job.target_paths_json) as string[];
    const staging = await this.media.path(
      `sheet-previews/${piece.id}/.staging-${job.id}`,
    );
    try {
      const asset = piece.sheet_asset_id
        ? await this.db.queryOne<{ relative_path: string }>(
            "SELECT relative_path FROM dbo.media_assets WHERE id = @p0 AND state = N'ready';",
            [piece.sheet_asset_id],
            this.signal,
          )
        : undefined;
      if (!asset) throw new Error("Missing sheet");
      const source = await this.media.path(asset.relative_path);
      if (!(await this.jobExists(job))) return;
      await this.io.mkdir(staging, { recursive: true });
      for (const [i, page] of pages.entries()) {
        if (paths[i] !== this.target(piece.id, page))
          throw new Error("Invalid job target");
        const target = await this.media.path(paths[i]!);
        // Adopt a file published before a crash without re-rendering it.
        if (await validImage(target, true, this.signal)) continue;
        if (!(await this.jobExists(job))) return;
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
        if (!(await this.jobExists(job))) return;
        await this.io.mkdir(dirname(target), { recursive: true });
        if (!(await this.jobExists(job))) return;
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
      await this.db.transaction(
        async (tx) => {
          if (!(await this.jobExistsTx(tx, job))) return;
          for (let i = 0; i < pages.length; i++) {
            await this.readyTx(tx, piece.id, pages[i]!, paths[i]!);
          }
          await tx.execute(
            "UPDATE dbo.piece_preview_jobs SET status = N'ready', error = NULL, updated_at = @p0 WHERE id = @p1;",
            [now(), job.id],
          );
          if (initialValid) {
            await tx.execute(
              "UPDATE dbo.pieces SET preview_status = N'initial_ready' WHERE id = @p0;",
              [piece.id],
            );
          }
        },
        { signal: this.signal },
      );
    } catch (e) {
      if (this.signal?.aborted) throw e;
      const failed = job.attempts + 1 >= 3;
      const retained = await this.db.transaction(
        async (tx) => {
          if (!(await this.jobExistsTx(tx, job))) return false;
          await tx.execute(
            "UPDATE dbo.piece_preview_jobs SET status = @p0, error = @p1, updated_at = @p2 WHERE id = @p3;",
            [failed ? "failed" : "queued", String(e), now(), job.id],
          );
          return true;
        },
        { signal: this.signal },
      );
      if (retained && job.is_initial_job && failed) await this.recompute(piece);
    } finally {
      if (!this.signal?.aborted) {
        await this.io.rm(staging, { recursive: true, force: true });
        // A delete may race an awaited mkdir/rename. The renderer owns the last
        // cleanup after its filesystem work settles, without delaying deletion.
        if (!(await this.pieceExists(piece.id))) {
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
      const job = await this.db.transaction(
        async (tx) => {
          if (!(await this.pieceExistsTx(tx, piece.id))) return undefined;
          const id = await this.enqueueTx(tx, piece, missing, false);
          if (!id) return undefined;
          const row = await tx.queryOne<Job>(
            `SELECT id, piece_id, expected_pages_json, target_paths_json, is_initial_job, status, attempts
             FROM dbo.piece_preview_jobs WITH (UPDLOCK, HOLDLOCK)
             WHERE id = @p0;`,
            [id],
          );
          if (!row) return undefined;
          await tx.execute(
            "UPDATE dbo.piece_preview_jobs SET status = N'running', attempts = attempts + 1 WHERE id = @p0;",
            [id],
          );
          return row;
        },
        { signal: this.signal },
      );
      if (!job) return false;
      await this.render(job);
    }
    const valid = (
      await Promise.all(pages.map((p) => this.validPage(piece.id, p)))
    ).every(Boolean);
    return (await this.pieceExists(piece.id)) && valid;
  }
}
