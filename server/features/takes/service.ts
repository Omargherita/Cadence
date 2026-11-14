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
import { type Db, immediate, now } from "../../db/index.js";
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
};
export class TakeService {
  constructor(
    private db: Db,
    private media: MediaStore,
    private signal?: AbortSignal,
  ) {}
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
      (assetId) => {
        assertSignalOwned(this.signal);
        // MediaStore commit uses BEGIN IMMEDIATE; counter and row are in that transaction.
        const piece = this.db
          .prepare(
            "UPDATE pieces SET next_take_number=next_take_number+1 WHERE id=? RETURNING next_take_number-1 number",
          )
          .get(pieceId) as { number: number } | undefined;
        if (!piece) throw new Error("Piece not found");
        const id = randomUUID();
        this.db
          .prepare(
            "INSERT INTO takes(id,piece_id,take_number,file_type,asset_id,passage_key,passage_json,analysis_status,created_at) VALUES(?,?,?,?,?,?,?,'queued',?)",
          )
          .run(
            id,
            pieceId,
            piece.number,
            type,
            assetId,
            passageKey(passage),
            JSON.stringify(passage),
            now(),
          );
        return this.get(id)!;
      },
    );
  }
  get(id: string) {
    return this.db.prepare("SELECT * FROM takes WHERE id=?").get(id) as
      Take | undefined;
  }
  baseline(t: Take) {
    return this.db
      .prepare(
        "SELECT * FROM takes WHERE piece_id=? AND take_number<? AND analysis_status='succeeded' AND comparability IN ('baseline','full') AND passage_key=? AND file_type=? ORDER BY take_number DESC LIMIT 1",
      )
      .get(t.piece_id, t.take_number, t.passage_key, t.file_type) as
      Take | undefined;
  }
  crossFormatBaseline(t: Take) {
    return this.db
      .prepare(
        "SELECT * FROM takes WHERE piece_id=? AND take_number<? AND analysis_status='succeeded' AND comparability IN ('baseline','full') AND passage_key=? AND file_type!=? ORDER BY take_number DESC LIMIT 1",
      )
      .get(t.piece_id, t.take_number, t.passage_key, t.file_type) as
      Take | undefined;
  }
  private streak(t: Take, current: Telemetry) {
    const rows = this.db
      .prepare(
        "SELECT * FROM takes WHERE piece_id=? AND take_number<? ORDER BY take_number DESC",
      )
      .all(t.piece_id, t.take_number) as Take[];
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
  commit(
    takeId: string,
    analysis: Analysis,
    coverage: Coverage,
    mutations: Mutation[],
    notes: string[] = [],
    teacherError?: string,
  ) {
    assertSignalOwned(this.signal);
    return immediate(this.db, () => {
      const take = this.get(takeId);
      if (!take) throw new Error("Take not found");
      const piece = this.db
        .prepare("SELECT last_applied_take_number FROM pieces WHERE id=?")
        .get(take.piece_id) as { last_applied_take_number: number } | undefined;
      if (!piece) throw new Error("Piece not found");
      if (take.analysis_status === "succeeded") return;
      const superseded =
        take.take_number <= piece.last_applied_take_number ||
        !!this.db
          .prepare(
            "SELECT 1 FROM takes WHERE piece_id=? AND take_number>? AND analysis_status='succeeded' LIMIT 1",
          )
          .get(take.piece_id, take.take_number);
      const conflicts: string[] = [...notes];
      let changed = 0;
      if (!superseded) {
        const b = this.baseline(take),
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
              ? this.streak(take, analysis.telemetry)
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
            if (
              this.db
                .prepare(
                  "SELECT 1 FROM improvement_points WHERE piece_id=? AND facet=? AND status='open'",
                )
                .get(take.piece_id, mutation.facet)
            ) {
              conflicts.push(`existing_open:${mutation.facet}`);
              continue;
            }
            const result = this.db
              .prepare(
                "INSERT OR IGNORE INTO improvement_points VALUES(?,?,?,?,?,'open',1,?,?,?)",
              )
              .run(
                randomUUID(),
                take.piece_id,
                mutation.category,
                mutation.facet,
                mutation.text,
                take.id,
                now(),
                now(),
              );
            changed += result.changes;
            if (!result.changes)
              conflicts.push(`existing_open:${mutation.facet}`);
          } else {
            if (!mutation.pointId || !mutation.version) {
              conflicts.push("missing_point_id_or_version");
              continue;
            }
            const result = this.db
              .prepare(
                "UPDATE improvement_points SET text=?,status=?,version=version+1,source_take_id=?,updated_at=? WHERE id=? AND piece_id=? AND category=? AND facet=? AND version=? AND status='open'",
              )
              .run(
                mutation.text,
                mutation.action === "resolve" ? "resolved" : "open",
                take.id,
                now(),
                mutation.pointId,
                take.piece_id,
                mutation.category,
                mutation.facet,
                mutation.version,
              );
            changed += result.changes;
            if (!result.changes)
              conflicts.push(
                `version_or_identity_conflict:${mutation.pointId}`,
              );
          }
        }
        this.db
          .prepare("UPDATE pieces SET last_applied_take_number=? WHERE id=?")
          .run(take.take_number, take.piece_id);
      }
      this.db
        .prepare(
          "UPDATE takes SET analysis_status='succeeded',comparability=?,telemetry_json=?,analysis_json=?,score_coverage=?,applied_to_points=?,applied_reason=?,conflict_notes_json=?,error=NULL WHERE id=?",
        )
        .run(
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
        );
    });
  }
  async delete(id: string) {
    assertSignalOwned(this.signal);
    const take = this.get(id);
    if (!take) return;
    immediate(this.db, () => {
      this.db.prepare("DELETE FROM takes WHERE id=?").run(id);
      this.db
        .prepare("UPDATE media_assets SET state='deleting' WHERE id=?")
        .run(take.asset_id);
    });
    await this.media.remove(take.asset_id);
  }
}
