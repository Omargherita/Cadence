import { assertSignalOwned } from "../../runtime-lock.js";
import { randomUUID } from "node:crypto";
import { extname } from "node:path";
import { type Db, now, immediate } from "../../db/index.js";
import { runProcess } from "../../providers/process.js";
import { MediaStore, ownedFs } from "./media-store.js";
import { type Piece, PreviewService, validImage } from "./previews.js";
import { parseScore } from "./musicxml.js";
export class PianoService {
  constructor(
    private database: Db,
    private media: MediaStore,
    private previews: PreviewService,
    private signal?: AbortSignal,
  ) {}
  private get io() { return ownedFs(this.signal); }
  private get db() {
    assertSignalOwned(this.signal);
    return this.database;
  }

  async create(
    title: string,
    file?: { filename: string; data: Buffer },
    metadata = { composer: "", genre: "" },
  ) {
    const id = randomUUID();
    let kind: Piece["file_type"] = "none",
      pageCount = 0;
    let measures: Awaited<ReturnType<typeof parseScore>> = [];
    if (!file)
      throw new Error(
        "Attach PDF, MusicXML/MXL, or a score image before adding a piece",
      );
    const ext = extname(file.filename).toLowerCase().slice(1);
    if (["xml", "musicxml", "mxl"].includes(ext)) {
      kind = ext === "mxl" ? "mxl" : "musicxml";
      measures = await parseScore(file.data, kind === "mxl");
    } else if (ext === "pdf") {
      if (!file.data.subarray(0, 5).equals(Buffer.from("%PDF-")))
        throw new Error("Invalid PDF");
      kind = "pdf";
    } else if (["png", "jpg", "jpeg", "webp"].includes(ext)) {
      kind = "image";
      pageCount = 1;
    } else throw new Error("Unsupported sheet format");
    return this.putValidated(
      id,
      title,
      kind,
      ext,
      file.data,
      measures,
      pageCount,
      metadata,
    );
  }
  private async putValidated(
    id: string,
    title: string,
    kind: Piece["file_type"],
    ext: string,
    data: Buffer,
    measures: Awaited<ReturnType<typeof parseScore>>,
    pages: number,
    metadata: { composer: string; genre: string },
  ) {
    // Validation happens in a separate temporary file; only the final commit publishes a sheet reference.
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const temp = await this.io.mkdtemp(join(tmpdir(), "cadence-sheet-"));
    try {
      const path = join(temp, `sheet.${ext}`);
      await this.io.writeFile(path, data);
      if (kind === "pdf") {
        const info = await runProcess("pdfinfo", [path], { timeoutMs: 15000, signal: this.signal });
        pages = Number(/^Pages:\s+(\d+)/m.exec(info.stdout)?.[1]);
        if (!Number.isInteger(pages) || pages <= 0 || pages > 500)
          throw new Error("Invalid PDF page count");
      }
      if (kind === "image" && !(await validImage(path, false, this.signal)))
        throw new Error("Invalid sheet image");
      return await this.media.put("sheet", ext, data, (assetId) => {
        this.db
          .prepare(
            "INSERT INTO pieces(id,title,file_type,sheet_asset_id,page_count,total_measures,preview_status,created_at) VALUES(?,?,?,?,?,?,?,?)",
          )
          .run(
            id,
            title,
            kind,
            assetId,
            pages,
            measures.length,
            ["pdf", "image"].includes(kind) ? "pending" : "not_applicable",
            now(),
          );
        this.db
          .prepare("UPDATE pieces SET composer=?,genre=? WHERE id=?")
          .run(metadata.composer, metadata.genre, id);
        measures.forEach((m, i) =>
          this.db
            .prepare("INSERT INTO piece_score_measures VALUES(?,?,?)")
            .run(id, i + 1, JSON.stringify(m)),
        );
        const piece = this.get(id)!;
        if (["pdf", "image"].includes(kind))
          this.previews.enqueue(
            piece,
            Array.from({ length: Math.min(4, pages) }, (_, i) => i + 1),
            true,
          );
        return piece;
      });
    } finally {
      if (!this.signal?.aborted) await this.io.rm(temp, { recursive: true, force: true });
    }
  }
  async delete(id: string) {
    const piece = this.get(id);
    if (!piece) return;
    const assets = this.db
      .prepare("SELECT asset_id id FROM takes WHERE piece_id=?")
      .all(id) as { id: string }[];
    if (piece.sheet_asset_id) assets.push({ id: piece.sheet_asset_id });
    immediate(this.db, () => {
      this.db.prepare("DELETE FROM pieces WHERE id=?").run(id);
      for (const asset of assets)
        this.db
          .prepare("UPDATE media_assets SET state='deleting' WHERE id=?")
          .run(asset.id);
    });
    for (const asset of assets) await this.media.remove(asset.id);
    await this.io.rm(await this.media.path(`sheet-previews/${id}`), {
      recursive: true,
      force: true,
      maxRetries: 3,
    });
    try {
      await this.io.syncDir(await this.media.path("sheet-previews"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  get(id: string) {
    return this.db.prepare("SELECT * FROM pieces WHERE id=?").get(id) as
      Piece | undefined;
  }
}
