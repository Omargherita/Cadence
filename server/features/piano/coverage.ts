import type { Coverage, Passage } from "../../../shared/types.js";
import type { DbExecutor } from "../../db/index.js";
import { MediaStore } from "./media-store.js";
import type { ScoreMeasure } from "./musicxml.js";
import { type Piece, PreviewService, validImage } from "./previews.js";
export type ScoreContext = {
  coverage: Coverage;
  images: string[];
  measures: (ScoreMeasure & { measureNumber: number })[];
};
export function parsePages(
  value: string | null,
  count: number,
): number[] | null {
  if (value === null || !value.trim() || count <= 0) return null;
  const pages = new Set<number>();
  for (const token of value.split(",")) {
    const match = /^\s*(\d+)(?:\s*-\s*(\d+))?\s*$/.exec(token);
    if (!match) return null;
    const first = Number(match[1]),
      last = Number(match[2] ?? match[1]);
    if (first < 1 || last < first || last > count || last - first > 500)
      return null;
    for (let p = first; p <= last; p++) pages.add(p);
  }
  return [...pages].sort((a, b) => a - b);
}
export async function selectScoreCoverage(
  db: DbExecutor,
  media: MediaStore,
  previews: PreviewService,
  piece: Piece,
  passage: Passage,
  signal?: AbortSignal,
): Promise<ScoreContext> {
  const unavailable: ScoreContext = {
    coverage: "unavailable_for_passage",
    images: [],
    measures: [],
  };
  const isFullPiece =
    passage.passageLabel === "Full piece" &&
    passage.measureStart === null &&
    passage.measureEnd === null &&
    passage.scorePages === null;
  if (piece.file_type === "musicxml" || piece.file_type === "mxl") {
    const start = isFullPiece ? 1 : passage.measureStart,
      end = isFullPiece ? piece.total_measures : passage.measureEnd;
    if (
      piece.total_measures <= 0 ||
      start === null ||
      end === null ||
      start < 1 ||
      end < start ||
      end > piece.total_measures
    )
      return unavailable;
    const rows = await db.query<{
      measure_number: number;
      content_json: string;
    }>(
      `SELECT measure_number, content_json
       FROM dbo.piece_score_measures
       WHERE piece_id = @p0 AND measure_number BETWEEN @p1 AND @p2
       ORDER BY measure_number;`,
      [piece.id, start, end],
      signal,
    );
    if (
      rows.length !== end - start + 1 ||
      rows.some((r, i) => r.measure_number !== start + i)
    )
      return unavailable;
    return {
      coverage: "full_musicxml",
      images: [],
      measures: rows.map((r) => ({
        measureNumber: r.measure_number,
        ...(JSON.parse(r.content_json) as ScoreMeasure),
      })),
    };
  }
  if (piece.file_type === "pdf") {
    if (piece.page_count <= 0) return unavailable;
    const pages = isFullPiece
      ? Array.from({ length: piece.page_count }, (_, i) => i + 1)
      : parsePages(passage.scorePages, piece.page_count);
    if (!pages?.length) return unavailable;
    if (!(await previews.ensurePages(piece, pages))) return unavailable;
    return {
      coverage: "visual_pages_verified",
      images: await Promise.all(
        pages.map((p) => media.path(previews.target(piece.id, p))),
      ),
      measures: [],
    };
  }
  if (piece.file_type === "image") {
    if (!isFullPiece && passage.scorePages !== "1") return unavailable;
    if (!piece.sheet_asset_id) return unavailable;
    const asset = await db.queryOne<{ relative_path: string }>(
      "SELECT relative_path FROM dbo.media_assets WHERE id = @p0 AND state = N'ready';",
      [piece.sheet_asset_id],
      signal,
    );
    if (!asset) return unavailable;
    const path = await media.path(asset.relative_path);
    if (!(await validImage(path, false, signal))) return unavailable;
    return { coverage: "visual_pages_verified", images: [path], measures: [] };
  }
  return unavailable;
}
