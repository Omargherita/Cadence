import { assertSignalOwned } from "../../runtime-lock.js";
import { analysisSchema, type Passage } from "../../../shared/types.js";
import { TAKE_COLUMNS, type Db } from "../../db/index.js";
import type { Config } from "../../config.js";
import { runProcess } from "../../providers/process.js";
import { MediaStore } from "../piano/media-store.js";
import { PreviewService, type Piece } from "../piano/previews.js";
import { selectScoreCoverage } from "../piano/coverage.js";
import { TeacherService } from "../teacher/service.js";
import { type Take, TakeService } from "./service.js";
const takeColumnsSql = TAKE_COLUMNS.join(", ");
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

  async recover() {
    await this.db.execute(
      "UPDATE dbo.takes SET analysis_status = N'queued' WHERE analysis_status = N'running';",
      [],
      this.signal,
    );
  }
  private async exists(take: Take) {
    return !!(await this.db.queryOne(
      "SELECT 1 AS present FROM dbo.takes t INNER JOIN dbo.pieces p ON p.id = t.piece_id WHERE t.id = @p0 AND p.id = @p1;",
      [take.id, take.piece_id],
      this.signal,
    ));
  }
  async tick() {
    assertSignalOwned(this.signal);
    if (this.busy) return;
    this.busy = true;
    let take: Take | undefined;
    try {
      take = await this.db.transaction(
        async (tx) => {
          const t = await tx.queryOne<Take>(
            `SELECT TOP 1 ${takeColumnsSql}
             FROM dbo.takes WITH (UPDLOCK, ROWLOCK)
             WHERE analysis_status = N'queued'
             ORDER BY created_at, take_number;`,
          );
          if (t) {
            await tx.execute(
              "UPDATE dbo.takes SET analysis_status = N'running' WHERE id = @p0;",
              [t.id],
            );
          }
          return t;
        },
        { signal: this.signal },
      );
      if (!take || !(await this.exists(take))) return;
      const piece = await this.db.queryOne<Piece>(
        "SELECT * FROM dbo.pieces WHERE id = @p0;",
        [take.piece_id],
        this.signal,
      );
      if (!piece) return;
      const passage = JSON.parse(take.passage_json) as Passage;
      const score = await selectScoreCoverage(
        this.db,
        this.media,
        this.previews,
        piece,
        passage,
        this.signal,
      );
      if (!(await this.exists(take))) return;
      const assetPath = async (assetId: string) => {
        const row = await this.db.queryOne<{ relative_path: string }>(
          "SELECT relative_path FROM dbo.media_assets WHERE id = @p0 AND state = N'ready';",
          [assetId],
          this.signal,
        );
        if (!row) throw new Error("Missing committed take media");
        return this.media.path(row.relative_path);
      };
      const b =
        (await this.takes.baseline(take)) ??
        (await this.takes.crossFormatBaseline(take));
      const path = await assetPath(take.asset_id);
      if (!(await this.exists(take))) return;
      const baselinePath = b
        ? await assetPath(b.asset_id).catch(
            () => "/nonexistent/cadence-baseline-missing",
          )
        : null;
      if (!(await this.exists(take))) return;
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
      if (!(await this.exists(take))) return;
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
        if (!(await this.exists(take))) return;
        teacherError = error instanceof Error ? error.message : String(error);
      }
      if (!(await this.exists(take))) return;
      await this.takes.commit(
        take.id,
        analysis,
        score.coverage,
        mutations,
        teacherError === undefined ? [] : [`teacher_failed:${teacherError}`],
        teacherError,
      );
    } catch (e) {
      if (!this.signal?.aborted && take && (await this.exists(take)))
        await this.db.execute(
          `UPDATE dbo.takes
           SET analysis_status = N'failed',
               error = @p0,
               applied_to_points = 0,
               applied_reason = N'analysis_failed'
           WHERE id = @p1
             AND analysis_status <> N'succeeded'
             AND EXISTS (SELECT 1 FROM dbo.pieces WHERE dbo.pieces.id = dbo.takes.piece_id);`,
          [String(e), take.id],
          this.signal,
        );
    } finally {
      this.busy = false;
    }
  }
}
