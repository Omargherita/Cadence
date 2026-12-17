import { StreakService } from "../piano/streak.js";
import { assertSignalOwned } from "../../runtime-lock.js";
import { randomUUID } from "node:crypto";
import {
  type Analysis,
  type Passage,
  type Telemetry,
  type Mutation,
  type Coverage,
  telemetrySchema,
} from "../../../shared/types.js";
import { type Db, type DbExecutor, now, TAKE_COLUMNS } from "../../db/index.js";
import { MediaStore } from "../piano/media-store.js";
import { eligibleMutation } from "./policy.js";
export class PreflightError extends Error {
  statusCode = 422;
}
export function midiPreflight(data: Buffer) {
  if (
    data.length < 14 ||
    data.toString("ascii", 0, 4) !== "MThd" ||
    data.readUInt32BE(4) !== 6
  )
    throw new PreflightError("Invalid MIDI header");
  const format = data.readUInt16BE(8),
    tracks = data.readUInt16BE(10),
    division = data.readUInt16BE(12);
  if (format === 2) throw new PreflightError("Type 2 MIDI is not supported");
  if (
    ![0, 1].includes(format) ||
    !tracks ||
    (format === 0 && tracks !== 1) ||
    !division ||
    division & 0x8000
  )
    throw new PreflightError("Invalid or unsupported MIDI header");
  if (data.length < 22 || data.toString("ascii", 14, 18) !== "MTrk")
    throw new PreflightError("Missing MIDI track");
}
export function passageKey(p: Passage) {
  let pages: string | number[] | null = p.scorePages;
  if (pages !== null) {
    const result = new Set<number>();
    let valid = true;
    for (const token of pages.split(",")) {
      const match = /^\s*(\d+)(?:\s*-\s*(\d+))?\s*$/.exec(token);
      if (!match) {
        valid = false;
        break;
      }
      const first = Number(match[1]),
        last = Number(match[2] ?? match[1]);
      if (
        !Number.isSafeInteger(first) ||
        !Number.isSafeInteger(last) ||
        first < 1 ||
        last < first ||
        last - first > 500
      ) {
        valid = false;
        break;
      }
      for (let n = first; n <= last; n++) result.add(n);
    }
    pages = valid ? [...result].sort((a, b) => a - b) : pages.trim();
  }
  return JSON.stringify({
    label: p.passageLabel
      .normalize("NFKC")
      .trim()
      .toLowerCase()
      .replace(/\s+/g, " "),
    start: p.measureStart,
    end: p.measureEnd,
    pages,
  });
}

const takeColumnsSql = TAKE_COLUMNS.join(", ");

export type Take = {
  id: string;
  piece_id: string;
  take_number: number;
  file_type: "midi" | "mp3";
  asset_id: string;
  passage_key: string;
  passage_json: string;
  analysis_status: string;
  comparability: string | null;
  telemetry_json: string | null;
  analysis_json: string | null;
  score_coverage: string | null;
  applied_to_points: number;
  applied_reason: string | null;
  conflict_notes_json: string;
  error: string | null;
  created_at: string;
};
export class TakeService {
  constructor(
    private database: Db,
    private media: MediaStore,
    private signal?: AbortSignal,
    private streak = new StreakService(database, process.env.CADENCE_TZ ?? "Asia/Amman", signal),
  ) {}
  private get db() {
    assertSignalOwned(this.signal);
    return this.database;
  }
  async upload(
    pieceId: string,
    type: "midi" | "mp3",
    data: Buffer,
    passage: Passage,
  ) {
    assertSignalOwned(this.signal);
    if (type === "midi") midiPreflight(data);
    else if (!(
      data.subarray(0, 3).toString() === "ID3" ||
      (data[0] === 0xff && ((data[1] ?? 0) & 0xe0) === 0xe0)
    ))
      throw new PreflightError("Invalid MP3 header");
    return this.media.put(
      "take",
      type === "midi" ? "mid" : "mp3",
      data,
      async (tx, assetId) => {
        assertSignalOwned(this.signal);
        // MediaStore commit runs inside SERIALIZABLE tx; counter and row commit atomically.
        const piece = await tx.queryOne<{ number: number }>(
          `UPDATE dbo.pieces
           SET next_take_number = next_take_number + 1
           OUTPUT INSERTED.next_take_number - 1 AS number
           WHERE id = @p0;`,
          [pieceId],
        );
        if (!piece) throw new Error("Piece not found");
        const id = randomUUID();
        const occurredAt = now();
        await tx.execute(
          `INSERT INTO dbo.takes (id, piece_id, take_number, file_type, asset_id, passage_key, passage_json, analysis_status, created_at)
           VALUES (@p0, @p1, @p2, @p3, @p4, @p5, @p6, N'queued', @p7);`,
          [
            id,
            pieceId,
            piece.number,
            type,
            assetId,
            passageKey(passage),
            JSON.stringify(passage),
            occurredAt,
          ],
        );
        await this.streak.recordPracticeDay({ pieceId, source: "take", occurredAt }, tx);
        return (await this.getTx(tx, id))!;
      },
    );
  }
  async getTx(exec: DbExecutor, id: string): Promise<Take | undefined> {
    return exec.queryOne<Take>(
      `SELECT ${takeColumnsSql} FROM dbo.takes WHERE id = @p0;`,
      [id],
      this.signal,
    );
  }
  async get(id: string): Promise<Take | undefined> {
    return this.getTx(this.db, id);
  }
  async baselineTx(exec: DbExecutor, t: Take): Promise<Take | undefined> {
    return exec.queryOne<Take>(
      `SELECT TOP 1 ${takeColumnsSql}
       FROM dbo.takes
       WHERE piece_id = @p0
         AND take_number < @p1
         AND analysis_status = N'succeeded'
         AND comparability IN (N'baseline', N'full')
         AND passage_key_hash = CONVERT(VARBINARY(32), HASHBYTES('SHA2_256', @p2))
         AND passage_key = @p2
         AND file_type = @p3
       ORDER BY take_number DESC;`,
      [t.piece_id, t.take_number, t.passage_key, t.file_type],
      this.signal,
    );
  }
  async baseline(t: Take): Promise<Take | undefined> {
    return this.baselineTx(this.db, t);
  }
  async crossFormatBaselineTx(exec: DbExecutor, t: Take): Promise<Take | undefined> {
    return exec.queryOne<Take>(
      `SELECT TOP 1 ${takeColumnsSql}
       FROM dbo.takes
       WHERE piece_id = @p0
         AND take_number < @p1
         AND analysis_status = N'succeeded'
         AND comparability IN (N'baseline', N'full')
         AND passage_key_hash = CONVERT(VARBINARY(32), HASHBYTES('SHA2_256', @p2))
         AND passage_key = @p2
         AND file_type <> @p3
       ORDER BY take_number DESC;`,
      [t.piece_id, t.take_number, t.passage_key, t.file_type],
      this.signal,
    );
  }
  async crossFormatBaseline(t: Take): Promise<Take | undefined> {
    return this.crossFormatBaselineTx(this.db, t);
  }
  private async streakTx(exec: DbExecutor, t: Take, current: Telemetry) {
    const rows = await exec.query<Take>(
      `SELECT ${takeColumnsSql}
       FROM dbo.takes
       WHERE piece_id = @p0 AND take_number < @p1
       ORDER BY take_number DESC;`,
      [t.piece_id, t.take_number],
      this.signal,
    );
    const result = [current];
    let expected = t.take_number - 1;
    for (const row of rows) {
      if (
        row.take_number !== expected ||
        row.analysis_status !== "succeeded" ||
        !["baseline", "full"].includes(row.comparability ?? "") ||
        row.passage_key !== t.passage_key ||
        row.file_type !== t.file_type
      )
        break;
      const telemetry = telemetrySchema.safeParse(
        JSON.parse(row.telemetry_json ?? "null"),
      );
      if (!telemetry.success) break;
      result.push(telemetry.data);
      expected--;
    }
    return result;
  }
  async commit(
    takeId: string,
    analysis: Analysis,
    coverage: Coverage,
    mutations: Mutation[],
    notes: string[] = [],
    teacherError?: string,
  ) {
    assertSignalOwned(this.signal);
    return this.db.transaction(
      async (tx) => {
        const take = await tx.queryOne<Take>(
          `SELECT ${takeColumnsSql} FROM dbo.takes WITH (UPDLOCK, HOLDLOCK) WHERE id = @p0;`,
          [takeId],
        );
        if (!take) throw new Error("Take not found");
        const piece = await tx.queryOne<{ last_applied_take_number: number }>(
          "SELECT last_applied_take_number FROM dbo.pieces WITH (UPDLOCK, HOLDLOCK) WHERE id = @p0;",
          [take.piece_id],
        );
        if (!piece) throw new Error("Piece not found");
        if (take.analysis_status === "succeeded") return;
        const newerSucceeded = await tx.queryOne(
          `SELECT TOP 1 1 AS present
           FROM dbo.takes
           WHERE piece_id = @p0 AND take_number > @p1 AND analysis_status = N'succeeded';`,
          [take.piece_id, take.take_number],
        );
        const superseded =
          take.take_number <= piece.last_applied_take_number || !!newerSucceeded;
        const conflicts: string[] = [...notes];
        let changed = 0;
        if (!superseded) {
          const b = await this.baselineTx(tx, take),
            parsed = b
              ? telemetrySchema.safeParse(JSON.parse(b.telemetry_json ?? "null"))
              : null;
          const evidence = {
            type: take.file_type,
            comparability: analysis.comparability,
            coverage,
            current: analysis.telemetry,
            baseline: parsed?.success ? parsed.data : null,
            streak:
              analysis.comparability === "full"
                ? await this.streakTx(tx, take, analysis.telemetry)
                : [],
          };
          for (const mutation of mutations) {
            if (!eligibleMutation(mutation, evidence)) {
              conflicts.push(
                `evidence_blocked:${mutation.facet}:${mutation.action}`,
              );
              continue;
            }
            if (mutation.action === "add") {
              const existingOpen = await tx.queryOne(
                `SELECT TOP 1 1 AS present
                 FROM dbo.improvement_points WITH (UPDLOCK, HOLDLOCK)
                 WHERE piece_id = @p0 AND facet = @p1 AND status = N'open';`,
                [take.piece_id, mutation.facet],
              );
              if (existingOpen) {
                conflicts.push(`existing_open:${mutation.facet}`);
                continue;
              }
              const at = now();
              const result = await tx.execute(
                `INSERT INTO dbo.improvement_points (id, piece_id, category, facet, text, status, version, source_take_id, created_at, updated_at)
                 VALUES (@p0, @p1, @p2, @p3, @p4, N'open', 1, @p5, @p6, @p7);`,
                [
                  randomUUID(),
                  take.piece_id,
                  mutation.category,
                  mutation.facet,
                  mutation.text,
                  take.id,
                  at,
                  at,
                ],
              );
              changed += result.rowsAffected;
              if (!result.rowsAffected)
                conflicts.push(`existing_open:${mutation.facet}`);
            } else {
              if (!mutation.pointId || !mutation.version) {
                conflicts.push("missing_point_id_or_version");
                continue;
              }
              const result = await tx.execute(
                `UPDATE dbo.improvement_points
                 SET text = @p0, status = @p1, version = version + 1, source_take_id = @p2, updated_at = @p3
                 WHERE id = @p4 AND piece_id = @p5 AND category = @p6 AND facet = @p7 AND version = @p8 AND status = N'open';`,
                [
                  mutation.text,
                  mutation.action === "resolve" ? "resolved" : "open",
                  take.id,
                  now(),
                  mutation.pointId,
                  take.piece_id,
                  mutation.category,
                  mutation.facet,
                  mutation.version,
                ],
              );
              changed += result.rowsAffected;
              if (!result.rowsAffected)
                conflicts.push(
                  `version_or_identity_conflict:${mutation.pointId}`,
                );
            }
          }
          await tx.execute(
            "UPDATE dbo.pieces SET last_applied_take_number = @p0 WHERE id = @p1;",
            [take.take_number, take.piece_id],
          );
        }
        await tx.execute(
          `UPDATE dbo.takes
           SET analysis_status = N'succeeded',
               comparability = @p0,
               telemetry_json = @p1,
               analysis_json = @p2,
               score_coverage = @p3,
               applied_to_points = @p4,
               applied_reason = @p5,
               conflict_notes_json = @p6,
               error = NULL
           WHERE id = @p7;`,
          [
            analysis.comparability,
            JSON.stringify(analysis.telemetry),
            JSON.stringify(analysis),
            coverage,
            changed > 0 ? 1 : 0,
            superseded
              ? "superseded_by_watermark"
              : analysis.comparability !== "full"
                ? "comparability_blocked"
                : teacherError !== undefined
                  ? "teacher_failed"
                  : changed
                    ? "applied"
                    : "no_eligible_mutations",
            JSON.stringify(conflicts),
            take.id,
          ],
        );
      },
      { signal: this.signal },
    );
  }
  async delete(id: string) {
    assertSignalOwned(this.signal);
    const assetId = await this.db.transaction(
      async (tx) => {
        const take = await this.getTx(tx, id);
        if (!take) return undefined;
        await tx.execute(
          "UPDATE dbo.improvement_points SET source_take_id = NULL WHERE source_take_id = @p0;",
          [id],
        );
        await tx.execute("DELETE FROM dbo.takes WHERE id = @p0;", [id]);
        await tx.execute(
          "UPDATE dbo.media_assets SET state = N'deleting' WHERE id = @p0;",
          [take.asset_id],
        );
        return take.asset_id;
      },
      { signal: this.signal },
    );
    if (assetId === undefined) return;
    await this.media.remove(assetId);
  }
}
