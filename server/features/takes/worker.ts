import { analysisSchema, type Passage } from "../../../shared/types.js";
import type { Db } from "../../db/index.js";
import type { Config } from "../../config.js";
import { runProcess } from "../../providers/process.js";
import { MediaStore } from "../piano/media-store.js";
import { PreviewService, type Piece } from "../piano/previews.js";
import { selectScoreCoverage } from "../piano/coverage.js";
import { TeacherService } from "../teacher/service.js";
import { type Take, TakeService } from "./service.js";
export class TakeWorker {
  private busy = false;
  constructor(
    private db: Db,
    private cfg: Config,
    private media: MediaStore,
    private previews: PreviewService,
    private takes: TakeService,
    private teacher: TeacherService,
  ) {}
  recover() {
    this.db
      .prepare(
        "UPDATE takes SET analysis_status='queued' WHERE analysis_status='running'",
      )
      .run();
  }
  async tick() {
    if (this.busy) return;
    this.busy = true;
    let take: Take | undefined;
    try {
      take = this.db
        .transaction(() => {
          const t = this.db
            .prepare(
              "SELECT * FROM takes WHERE analysis_status='queued' ORDER BY created_at,take_number LIMIT 1",
            )
            .get() as Take | undefined;
          if (t)
            this.db
              .prepare("UPDATE takes SET analysis_status='running' WHERE id=?")
              .run(t.id);
          return t;
        })
        .immediate();
      if (!take) return;
      const piece = this.db
        .prepare("SELECT * FROM pieces WHERE id=?")
        .get(take.piece_id) as Piece;
      const passage = JSON.parse(take.passage_json) as Passage;
      const score = await selectScoreCoverage(
        this.db,
        this.media,
        this.previews,
        piece,
        passage,
      );
      const assetPath = async (assetId: string) => {
        const row = this.db
          .prepare(
            "SELECT relative_path FROM media_assets WHERE id=? AND state='ready'",
          )
          .get(assetId) as { relative_path: string } | undefined;
        if (!row) throw new Error("Missing committed take media");
        return this.media.path(row.relative_path);
      };
      const b =
        this.takes.baseline(take) ?? this.takes.crossFormatBaseline(take);
      const { stdout } = await runProcess(
        this.cfg.python,
        [this.cfg.analyzer],
        {
          timeoutMs: 180000,
          input: JSON.stringify({
            path: await assetPath(take.asset_id),
            fileType: take.file_type,
            baselineFileType: b?.file_type,
            baselinePath: b
              ? await assetPath(b.asset_id).catch(
                  () => "/nonexistent/cadence-baseline-missing",
                )
              : null,
            scoreCoverage: score.coverage,
            scoreMeasures: score.measures,
          }),
        },
      );
      const analysis = analysisSchema.parse(JSON.parse(stdout));
      let mutations: Awaited<ReturnType<TeacherService["ask"]>>["mutations"] =
        [];
      // Analyzer success is durable even if every optional teacher provider fails.
      try {
        const response = await this.teacher.ask(piece, passage, {
          ...analysis,
          baseline: b ? JSON.parse(b.telemetry_json ?? "null") : null,
        });
        mutations = response.mutations;
      } catch {}
      this.takes.commit(take.id, analysis, score.coverage, mutations);
    } catch (e) {
      if (take)
        this.db
          .prepare(
            "UPDATE takes SET analysis_status='failed',error=?,applied_to_points=0,applied_reason='analysis_failed' WHERE id=? AND analysis_status!='succeeded'",
          )
          .run(String(e), take.id);
    } finally {
      this.busy = false;
    }
  }
}
