import { assertSignalOwned } from "../../runtime-lock.js";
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
    private database: Db,
    private cfg: Config,
    private media: MediaStore,
    private previews: PreviewService,
    private takes: TakeService,
    private teacher: TeacherService,
    private signal?: AbortSignal,
  ) {}
  private get db() {
    assertSignalOwned(this.signal);
    return this.database;
  }

  recover() {
    this.db
      .prepare(
        "UPDATE takes SET analysis_status='queued' WHERE analysis_status='running'",
      )
      .run();
  }
  private exists(take: Take) {
    return !!this.db
      .prepare(
        "SELECT 1 FROM takes t JOIN pieces p ON p.id=t.piece_id WHERE t.id=? AND p.id=?",
      )
      .get(take.id, take.piece_id);
  }
  async tick() {
    assertSignalOwned(this.signal);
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
      if (!take || !this.exists(take)) return;
      const piece = this.db
        .prepare("SELECT * FROM pieces WHERE id=?")
        .get(take.piece_id) as Piece | undefined;
      if (!piece) return;
      const passage = JSON.parse(take.passage_json) as Passage;
      const score = await selectScoreCoverage(
        this.db,
        this.media,
        this.previews,
        piece,
        passage,
      );
      if (!this.exists(take)) return;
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
      const path = await assetPath(take.asset_id);
      if (!this.exists(take)) return;
      const baselinePath = b
        ? await assetPath(b.asset_id).catch(
            () => "/nonexistent/cadence-baseline-missing",
          )
        : null;
      if (!this.exists(take)) return;
      const { stdout } = await runProcess(
        this.cfg.python,
        [this.cfg.analyzer],
        {
          signal: this.signal,
          timeoutMs: 180000,
          input: JSON.stringify({
            path,
            fileType: take.file_type,
            baselineFileType: b?.file_type,
            baselinePath,
            scoreCoverage: score.coverage,
            scoreMeasures: score.measures,
          }),
        },
      );
      if (!this.exists(take)) return;
      const analysis = analysisSchema.parse(JSON.parse(stdout));
      let mutations: Awaited<ReturnType<TeacherService["ask"]>>["mutations"] =
        [];
      let teacherError: string | undefined;
      // Analyzer success is durable even if every optional teacher provider fails.
      try {
        const response = await this.teacher.ask(
          piece,
          passage,
          {
            ...analysis,
            baseline: b ? JSON.parse(b.telemetry_json ?? "null") : null,
          },
          { takeId: take.id },
        );
        mutations = response.mutations;
      } catch (error) {
        if (!this.exists(take)) return;
        teacherError = error instanceof Error ? error.message : String(error);
      }
      if (!this.exists(take)) return;
      this.takes.commit(
        take.id, analysis, score.coverage, mutations,
        teacherError === undefined ? [] : [`teacher_failed:${teacherError}`],
        teacherError,
      );
    } catch (e) {
      if (!this.signal?.aborted && take && this.exists(take))
        this.db
          .prepare(
            "UPDATE takes SET analysis_status='failed',error=?,applied_to_points=0,applied_reason='analysis_failed' WHERE id=? AND analysis_status!='succeeded' AND EXISTS (SELECT 1 FROM pieces WHERE pieces.id=takes.piece_id)",
          )
          .run(String(e), take.id);
    } finally {
      this.busy = false;
    }
  }
}
