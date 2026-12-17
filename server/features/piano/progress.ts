import {
  passageSchema,
  pieceProgressInputSchema,
  spotTipsSchema,
  type PieceProgress,
  type PieceProgressInput,
  type SpotTips,
  type Passage,
} from "../../../shared/types.js";
import { assertSignalOwned, now, type Db } from "../../db/index.js";
import { HttpError } from "../../errors.js";
import type { TeacherService } from "../teacher/service.js";
import { selectScoreCoverage } from "./coverage.js";
import type { MediaStore } from "./media-store.js";
import type { Piece, PreviewService } from "./previews.js";
import { buildTipsCacheKey, extractMusicXmlSpotTips } from "./spot-tips.js";

type Row = Omit<PieceProgress, "learnedSections"> & {
  learned: string;
  cacheKey: string | null;
  cached: string | null;
};
function stats(progress: PieceProgress, totalMeasures: number) {
  let learnedMeasureCount = 0,
    end = 0;
  const ranges = progress.learnedSections
    .filter((r) => r.measureStart !== null)
    .sort((a, b) => a.measureStart! - b.measureStart!);
  for (const range of ranges) {
    learnedMeasureCount += Math.max(
      0,
      range.measureEnd! - Math.max(end, range.measureStart! - 1),
    );
    end = Math.max(end, range.measureEnd!);
  }
  return {
    learnedMeasureCount,
    totalMeasures,
    percentComplete: totalMeasures
      ? Math.round((100 * learnedMeasureCount) / totalMeasures)
      : null,
  };
}

function validate(piece: Piece, input: PieceProgressInput) {
  const bounds = (end: number | null, page: number | null) => {
    if (end && end > (piece.total_measures || 2147483647))
      throw new HttpError(400, "Measure exceeds score bounds");
    if (page && page > (piece.page_count || 2147483647))
      throw new HttpError(400, "Page exceeds score bounds");
  };
  bounds(input.currentMeasureEnd, input.currentPage);
  const ids = new Set<string>(),
    ranges = new Set<string>();
  for (const r of input.learnedSections) {
    bounds(r.measureEnd, r.pageEnd);
    const key = JSON.stringify([
      r.measureStart,
      r.measureEnd,
      r.pageStart,
      r.pageEnd,
      r.measureStart || r.pageStart ? null : r.label,
    ]);
    if (ids.has(r.id) || ranges.has(key))
      throw new HttpError(400, "Duplicate learned section");
    if (!r.label && !r.measureStart && !r.pageStart)
      throw new HttpError(400, "Learned section needs a label or range");
    ids.add(r.id);
    ranges.add(key);
  }
}

type Spot = Omit<PieceProgressInput, "learnedSections">;
function spot(p: Spot) {
  return [
    p.currentSection,
    p.currentMeasureStart,
    p.currentMeasureEnd,
    p.currentPage,
    p.statusNote,
  ];
}
export class ProgressService {
  constructor(
    private db: Db,
    private media: MediaStore,
    private previews: PreviewService,
    private teacher: TeacherService,
    private signal?: AbortSignal,
  ) {}

  private async load(piece: Piece) {
    assertSignalOwned(this.signal);
    const row = await this.db.queryOne<Row>(
      `SELECT piece_id AS pieceId,current_section AS currentSection,
      current_measure_start AS currentMeasureStart,current_measure_end AS currentMeasureEnd,
      current_page AS currentPage,status_note AS statusNote,version,updated_at AS updatedAt,
      learned_sections_json AS learned,tips_cache_key AS cacheKey,tips_json AS cached
      FROM dbo.piece_progress WHERE piece_id=@p0`,
      [piece.id],
      this.signal,
    );
    if (row) {
      const { learned, cacheKey, cached, ...fields } = row;
      const progress: PieceProgress = {
        ...fields,
        learnedSections: JSON.parse(learned),
      };
      return { progress, cacheKey, cached };
    }
    const progress: PieceProgress = {
      pieceId: piece.id,
      currentSection: "",
      currentMeasureStart: null,
      currentMeasureEnd: null,
      currentPage: null,
      statusNote: "",
      version: 0,
      learnedSections: [],
      updatedAt: null,
    };
    return { progress, cacheKey: null, cached: null };
  }

  async get(piece: Piece) {
    const state = await this.load(piece);
    const { progress } = state;
    const tips = await this.resolve(piece, state, false, false);
    let suggestedStart: Passage | undefined;
    if (!progress.version) {
      const take = await this.db.queryOne<{ passage_json: string }>(
        `SELECT TOP (1) passage_json FROM dbo.takes
        WHERE piece_id=@p0 AND (JSON_VALUE(passage_json,'$.measureStart') IS NOT NULL
        OR JSON_VALUE(passage_json,'$.scorePages') IS NOT NULL OR JSON_VALUE(passage_json,'$.passageLabel') <> N'Full piece')
        ORDER BY take_number DESC`,
        [piece.id],
        this.signal,
      );
      if (take)
        suggestedStart = passageSchema.parse(JSON.parse(take.passage_json));
    }
    return {
      progress,
      stats: stats(progress, piece.total_measures),
      tips,
      ...(suggestedStart && { suggestedStart }),
    };
  }

  async upsert(piece: Piece, raw: PieceProgressInput) {
    const input = pieceProgressInputSchema.parse(raw);
    validate(piece, input);
    await this.db.transaction(
      async (tx) => {
        const old = await tx.queryOne<Spot>(
          `SELECT version,current_section AS currentSection,
        current_measure_start AS currentMeasureStart,current_measure_end AS currentMeasureEnd,
        current_page AS currentPage,status_note AS statusNote FROM dbo.piece_progress WITH (UPDLOCK,HOLDLOCK)
        WHERE piece_id=@p0`,
          [piece.id],
        );
        if ((old?.version ?? 0) !== input.version)
          throw new HttpError(
            409,
            "Progress has changed. Reload and try again.",
          );
        const values = [
          piece.id,
          ...spot(input),
          JSON.stringify(input.learnedSections),
          now(),
        ];
        if (!old) {
          await tx.execute(
            `INSERT INTO dbo.piece_progress (piece_id,current_section,current_measure_start,current_measure_end,
          current_page,status_note,learned_sections_json,updated_at) VALUES (@p0,@p1,@p2,@p3,@p4,@p5,@p6,@p7)`,
            values,
          );
        } else {
          const changed =
            JSON.stringify(spot(old)) !== JSON.stringify(spot(input));
          await tx.execute(
            `UPDATE dbo.piece_progress SET current_section=@p1,current_measure_start=@p2,current_measure_end=@p3,
          current_page=@p4,status_note=@p5,learned_sections_json=@p6,updated_at=@p7,version=version+1
          ${changed ? ",tips_cache_key=NULL,tips_json=NULL,tips_generated_at=NULL" : ""} WHERE piece_id=@p0`,
            values,
          );
        }
      },
      { signal: this.signal },
    );
    return this.get(piece);
  }

  async generateTips(piece: Piece, forceRefresh = false) {
    return this.resolve(piece, await this.load(piece), true, forceRefresh);
  }

  private async resolve(
    piece: Piece,
    {
      progress: p,
      cacheKey,
      cached,
    }: Awaited<ReturnType<ProgressService["load"]>>,
    generate: boolean,
    force: boolean,
  ): Promise<SpotTips> {
    const passage: Passage = {
      passageLabel: p.currentSection || "Current spot",
      measureStart: p.currentMeasureStart,
      measureEnd: p.currentMeasureEnd,
      scorePages: p.currentPage?.toString() ?? null,
    };
    const spotSummary =
      [
        p.currentSection,
        p.currentMeasureStart &&
          `mm. ${p.currentMeasureStart}–${p.currentMeasureEnd}`,
        p.currentPage && `p. ${p.currentPage}`,
      ]
        .filter(Boolean)
        .join(" · ") || "No spot selected";
    const context =
      p.currentMeasureStart || p.currentPage
        ? await selectScoreCoverage(
            this.db,
            this.media,
            this.previews,
            piece,
            passage,
            this.signal,
          )
        : {
            coverage: "unavailable_for_passage" as const,
            images: [],
            measures: [],
          };
    const providers = this.teacher
      .spotProviders(context.images.length > 0)
      .map((provider) => provider.name);
    const key = buildTipsCacheKey(piece, p, context.coverage, providers);
    if (!force && cached && cacheKey === key) {
      const result = spotTipsSchema.safeParse(JSON.parse(cached));
      if (result.success) return result.data;
    }
    const guidance = context.images.length
      ? "Generate tips with a visual teacher to inspect this page."
      : piece.file_type === "musicxml" || piece.file_type === "mxl"
        ? "Set a measure range with complete score coverage."
        : "Select an available score page.";
    let tips: SpotTips = {
      spotSummary,
      coverage: context.coverage,
      generatedAt: now(),
      source: "unavailable",
      fingering: guidance,
      timing: guidance,
      pedal: guidance,
      handCoordination: guidance,
    };
    if (context.measures.length)
      tips = {
        ...tips,
        ...extractMusicXmlSpotTips(context.measures, spotSummary),
        source: "score_analysis",
      };
    if (!generate || !p.version) return tips;
    if (providers.length && context.coverage !== "unavailable_for_passage") {
      try {
        const enriched = await this.teacher.spotTips(
          piece,
          p,
          passage,
          tips,
          context,
        );
        if (enriched)
          tips = {
            ...tips,
            ...enriched,
            source: "teacher_ai",
            generatedAt: now(),
          };
      } catch {
        assertSignalOwned(this.signal);
      }
    }
    const saved = await this.db.execute(
      `UPDATE dbo.piece_progress SET tips_cache_key=@p2,tips_json=@p3,tips_generated_at=@p4
      WHERE piece_id=@p0 AND version=@p1`,
      [piece.id, p.version, key, JSON.stringify(tips), tips.generatedAt],
      this.signal,
    );
    if (!saved.rowsAffected)
      throw new HttpError(409, "Progress changed while generating tips");
    return tips;
  }
}
