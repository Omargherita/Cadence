import { createHash } from "node:crypto";
import { DateTime } from "luxon";
import { z } from "zod";
import {
  passageSchema,
  proactiveSuggestionSchema,
  telemetrySchema,
  type Passage,
  type PieceProgress,
  type PracticeSession,
  type ProactiveSuggestion,
  type Telemetry,
} from "../../../shared/types.js";
import {
  assertSignalOwned,
  now,
  type Db,
  type DbExecutor,
} from "../../db/index.js";
import { HttpError } from "../../errors.js";
import type { TeacherService } from "../teacher/service.js";
import { parsePages, type ScoreContext } from "./coverage.js";
import type { Piece } from "./previews.js";
import type { StreakService } from "./streak.js";

type Point = ProactiveSuggestion["point"] & {
  status: string;
  source_take_id: string | null;
  updated_at: string;
};
type State = {
  point_id: string;
  passage_json: string | null;
  snoozed_until: string | null;
  last_suggested_at: string | null;
  last_dismissed_at: string | null;
  cache_key: string | null;
  cached_coaching_json: string | null;
};
type Take = {
  id: string;
  take_number: number;
  passage_json: string;
  telemetry_json: string | null;
};
type Measures = ScoreContext["measures"];

function location(
  point: Point,
  progress: PieceProgress,
  state?: State,
  take?: Take,
) {
  for (const json of [state?.passage_json, take?.passage_json]) {
    if (!json) continue;
    const p = passageSchema.safeParse(JSON.parse(json)).data;
    if (
      p &&
      (p.measureStart || p.scorePages || p.passageLabel !== "Full piece")
    )
      return p;
  }
  const range =
    /\b(?:measures?|bars?|mm?\.?)\s*(\d+)(?:\s*(?:[-–—]|to)\s*(\d+))?\b/i.exec(
      point.text,
    );
  if (range)
    return (
      passageSchema.safeParse({
        measureStart: Number(range[1]),
        measureEnd: Number(range[2] ?? range[1]),
      }).data ?? null
    );
  const section = progress.currentSection;
  const words = (s: string) =>
    " " +
    s
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim() +
    " ";
  if (section && words(point.text).includes(words(section)))
    return passageSchema.parse({ passageLabel: section });
  const label = /\bsection\s+([\w-]+)/i.exec(point.text)?.[1];
  return label
    ? passageSchema.parse({ passageLabel: "Section " + label })
    : null;
}

function matches(p: Passage | null, progress: PieceProgress) {
  if (!p) return false;
  if (p.measureStart && progress.currentMeasureStart)
    return (
      p.measureStart <= progress.currentMeasureEnd! &&
      p.measureEnd! >= progress.currentMeasureStart
    );
  if (p.scorePages && progress.currentPage)
    return !!parsePages(p.scorePages, 2147483647)?.includes(
      progress.currentPage,
    );
  return (
    p.passageLabel !== "Full piece" &&
    p.passageLabel.toLowerCase() === progress.currentSection.toLowerCase()
  );
}
function describe(p: Passage | null) {
  return p
    ? [
        p.passageLabel !== "Full piece" && p.passageLabel,
        p.measureStart && `mm. ${p.measureStart}–${p.measureEnd}`,
        p.scorePages && `p. ${p.scorePages}`,
      ]
        .filter(Boolean)
        .join(", ")
    : "";
}

export function selectMostRelevantPoint(
  points: Point[],
  coachingStates: State[],
  progress: PieceProgress,
  takes: Take[],
  nowIso: string,
) {
  const states = new Map(coachingStates.map((s) => [s.point_id, s]));
  const linked = new Map(takes.map((t) => [t.id, t]));
  const latest = takes.reduce((n, t) => Math.max(n, t.take_number), 0);
  const recent = (at?: string | null) =>
    !!at && Date.parse(at) > Date.parse(nowIso) - 86400000;
  const candidates = points.flatMap((point) => {
    const state = states.get(point.id);
    if (
      point.status !== "open" ||
      (state?.snoozed_until &&
        Date.parse(state.snoozed_until) > Date.parse(nowIso))
    )
      return [];
    const take = linked.get(point.source_take_id ?? "");
    const passage = location(point, progress, state, take);
    const match = matches(passage, progress);
    const category = ["Timing & Rhythm", "Pitch & Accuracy"].includes(
      point.category,
    )
      ? 2
      : ["Dynamics & Balance", "Technique & Fingering"].includes(point.category)
        ? 1
        : 0;
    const reason = match
      ? "Matches your current spot"
      : take && take.take_number === latest
        ? "From your latest take"
        : point.source_take_id
          ? "From a previous take"
          : point.version > 1
            ? "Recurring focus area"
            : point.category;
    const spot = describe(passage);
    const rank = [
      Number(!recent(state?.last_dismissed_at)),
      Number(match),
      Number(!!point.source_take_id),
      take?.take_number ?? 0,
      Number(point.version > 1),
      category - (recent(state?.last_suggested_at) ? 3 : 0),
    ];
    return [
      {
        point,
        rank,
        relevanceReason: reason + (spot ? " · " + spot : ""),
      },
    ];
  });
  candidates.sort((a, b) => {
    for (const [i, n] of a.rank.entries())
      if (n !== b.rank[i]) return b.rank[i]! - n;
    if (a.point.updated_at !== b.point.updated_at)
      return a.point.updated_at > b.point.updated_at ? -1 : 1;
    return a.point.id < b.point.id ? -1 : a.point.id > b.point.id ? 1 : 0;
  });
  const best = candidates[0];
  return best
    ? { point: best.point, relevanceReason: best.relevanceReason }
    : null;
}

export function buildDeterministicCoaching(
  point: Point,
  progress: PieceProgress,
  takeTelemetry: Telemetry | null,
  scoreMeasures: Measures,
  passage = location(point, progress),
) {
  const spot = describe(passage);
  const current = describe({
    passageLabel: progress.currentSection,
    measureStart: progress.currentMeasureStart,
    measureEnd: progress.currentMeasureEnd,
    scorePages: progress.currentPage?.toString() ?? null,
  });
  const target = spot || current || "a short passage";
  const cue = {
    timing: "keep the pulse steady",
    pitch: "match each note to the score",
    dynamics: "repeat the same volume changes",
    hand_balance: "keep the intended part audible throughout",
  }[point.facet];
  return {
    relevanceReason: matches(passage, progress)
      ? "Matches your current spot"
      : spot || point.category,
    explanation: [
      `Saved focus “${point.text}”.`,
      spot && `Passage: ${spot}.`,
      current && `Current spot: ${current}.`,
      takeTelemetry &&
        `Linked take: ${takeTelemetry.duration.toFixed(1)} seconds.`,
      scoreMeasures.length > 0 &&
        `Check MusicXML measure ${scoreMeasures[0]!.measureNumber} before playing.`,
    ]
      .filter(Boolean)
      .join(" "),
    exercise: {
      title: `Slow repetitions · ${point.category}`,
      durationMinutes: 4,
      steps: [
        `Spend 1 minute choosing a short loop in ${target}. Play slowly and listen for the saved focus.`,
        `For 2 minutes, repeat the loop three times. Aim to ${cue}.`,
        `In the final minute, check whether you can ${cue} twice in a row without stopping. Slow down if needed.`,
      ],
    },
  };
}

export const sessionIdentifier = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
async function readSession(tx: DbExecutor, id: string) {
  const row = await tx.queryOne<
    Omit<PracticeSession, "suggestion"> & { json: string | null }
  >(
    `SELECT id,piece_id AS pieceId,selected_point_id AS selectedPointId,
    selected_point_version AS selectedPointVersion,suggestion_json AS json,
    disposition,created_at AS createdAt,responded_at AS respondedAt
    FROM dbo.practice_sessions WITH (UPDLOCK,HOLDLOCK) WHERE id=@p0`,
    [id],
  );
  if (!row) return null;
  const { json, ...fields } = row;
  const suggestion =
    fields.disposition === "pending" && json
      ? proactiveSuggestionSchema.parse(JSON.parse(json))
      : null;
  return { ...fields, suggestion };
}
async function ensureState(tx: DbExecutor, id: string, at: string) {
  await tx.execute(
    `INSERT INTO dbo.point_coaching_state(point_id,updated_at)
  SELECT @p0,@p1 WHERE NOT EXISTS (SELECT 1 FROM dbo.point_coaching_state WITH (UPDLOCK,HOLDLOCK) WHERE point_id=@p0)`,
    [id, at],
  );
}
export class ProactiveCoachingService {
  constructor(
    private db: Db,
    private teacher: TeacherService,
    private streak: StreakService,
    private tz: string,
    private signal?: AbortSignal,
  ) {}
  private starting = new Map<string, Promise<PracticeSession>>();
  async startSession(piece: Piece, sessionId: string) {
    assertSignalOwned(this.signal);
    sessionIdentifier.parse(sessionId);
    const key = JSON.stringify([piece.id, sessionId]);
    let work = this.starting.get(key);
    if (!work) {
      work = this.reserve(piece, sessionId).finally(() =>
        this.starting.delete(key),
      );
      this.starting.set(key, work);
    }
    const session = await work;
    return { session, suggestion: session.suggestion };
  }

  private async reserve(piece: Piece, id: string): Promise<PracticeSession> {
    const reservation = await this.db.transaction(
      async (tx) => {
        const existing = await readSession(tx, id);
        if (existing) {
          if (existing.pieceId !== piece.id)
            throw new HttpError(409, "Session belongs to another piece");
          return { session: existing };
        }
        if (
          !(await tx.queryOne(
            "SELECT id FROM dbo.pieces WITH (HOLDLOCK) WHERE id=@p0",
            [piece.id],
          ))
        )
          throw new HttpError(404, "Piece not found");
        const current = await tx.queryOne<
          Omit<PieceProgress, "learnedSections"> & { learnedSections: string }
        >(
          `SELECT piece_id AS pieceId,current_section AS currentSection,
          current_measure_start AS currentMeasureStart,current_measure_end AS currentMeasureEnd,
          current_page AS currentPage,status_note AS statusNote,version,updated_at AS updatedAt,
          learned_sections_json AS learnedSections
          FROM dbo.piece_progress WITH (HOLDLOCK) WHERE piece_id=@p0`,
          [piece.id],
        );
        const progress: PieceProgress = current
          ? { ...current, learnedSections: JSON.parse(current.learnedSections) }
          : {
              pieceId: piece.id,
              currentSection: "",
              currentMeasureStart: null,
              currentMeasureEnd: null,
              currentPage: null,
              statusNote: "",
              version: 0,
              updatedAt: null,
              learnedSections: [],
            };
        const points = await tx.query<Point>(
          "SELECT * FROM dbo.improvement_points WITH (HOLDLOCK) WHERE piece_id=@p0 AND status=N'open'",
          [piece.id],
        );
        const states = await tx.query<State>(
          `SELECT s.* FROM dbo.point_coaching_state s WITH (UPDLOCK,HOLDLOCK)
        JOIN dbo.improvement_points p ON p.id=s.point_id WHERE p.piece_id=@p0`,
          [piece.id],
        );
        const takes = await tx.query<Take>(
          "SELECT id,take_number,passage_json,telemetry_json FROM dbo.takes WHERE piece_id=@p0",
          [piece.id],
        );
        const at = now();
        const selected = selectMostRelevantPoint(
          points,
          states,
          progress,
          takes,
          at,
        );
        await tx.execute(
          `INSERT INTO dbo.practice_sessions(id,piece_id,selected_point_id,selected_point_version,disposition,created_at)
        VALUES(@p0,@p1,@p2,@p3,@p4,@p5)`,
          [
            id,
            piece.id,
            selected?.point.id ?? null,
            selected?.point.version ?? null,
            selected ? "pending" : "empty",
            at,
          ],
        );
        const session: PracticeSession = (await readSession(tx, id))!;
        if (!selected) return { session };
        const { point, relevanceReason } = selected;
        const state = states.find((s) => s.point_id === point.id);
        const take = takes.find((t) => t.id === point.source_take_id);
        const passage = location(point, progress, state, take);
        let takeTelemetry: Telemetry | null = null;
        if (take?.telemetry_json) {
          try {
            takeTelemetry =
              telemetrySchema.safeParse(JSON.parse(take.telemetry_json)).data ??
              null;
          } catch {
            /* Ignore malformed legacy telemetry. */
          }
        }
        const start = passage
          ? passage.measureStart
          : progress.currentMeasureStart;
        const end = passage ? passage.measureEnd : progress.currentMeasureEnd;
        const rows =
          start && end
            ? await tx.query<{ measure_number: number; content_json: string }>(
                `SELECT TOP (16) measure_number,content_json FROM dbo.piece_score_measures
        WHERE piece_id=@p0 AND measure_number BETWEEN @p1 AND @p2 ORDER BY measure_number`,
                [piece.id, start, end],
              )
            : [];
        const scoreMeasures: Measures = rows.map((r) => ({
          ...JSON.parse(r.content_json),
          measureNumber: r.measure_number,
        }));
        const context = { progress, passage, scoreMeasures, takeTelemetry };
        const provider = this.teacher.spotProviders(false)[0]?.name;
        const cacheKey = createHash("sha256")
          .update(JSON.stringify([point.id, point.version, context, provider]))
          .digest("hex");
        const entry =
          provider &&
          state?.cache_key === cacheKey &&
          state.cached_coaching_json
            ? proactiveSuggestionSchema.safeParse(
                JSON.parse(state.cached_coaching_json),
              ).data
            : undefined;
        const cached = entry?.source === "teacher_ai" ? entry : undefined;
        const suggestion = proactiveSuggestionSchema.parse({
          ...(cached ?? {
            ...buildDeterministicCoaching(
              point,
              progress,
              takeTelemetry,
              scoreMeasures,
              passage,
            ),
            source: "fallback",
          }),
          point,
          sessionId: id,
          relevanceReason,
        });
        // Persist a usable answer before releasing the reservation lock for provider I/O.
        session.suggestion = suggestion;
        const json = JSON.stringify(suggestion);
        await tx.execute(
          "UPDATE dbo.practice_sessions SET suggestion_json=@p1 WHERE id=@p0",
          [id, json],
        );
        await ensureState(tx, point.id, at);
        await tx.execute(
          `UPDATE dbo.point_coaching_state SET last_suggested_at=@p1,updated_at=@p1 WHERE point_id=@p0`,
          [point.id, at],
        );
        return {
          session,
          enrich:
            provider && !cached ? { suggestion, context, cacheKey } : undefined,
        };
      },
      { signal: this.signal },
    );
    if (!reservation.enrich) return reservation.session;
    const { suggestion, context, cacheKey } = reservation.enrich;
    const result = await this.teacher
      .coachPoint(piece, suggestion.point, context)
      .catch(() => null);
    assertSignalOwned(this.signal);
    return this.db.transaction(
      async (tx) => {
        const session = await readSession(tx, id);
        if (!session || session.pieceId !== piece.id)
          throw new HttpError(404, "Session not found");
        const point = suggestion.point;
        if (
          session.disposition !== "pending" ||
          session.selectedPointId !== point.id ||
          session.selectedPointVersion !== point.version
        )
          return session;
        const valid = await tx.queryOne(
          `SELECT p.id FROM dbo.improvement_points p WITH (HOLDLOCK)
        JOIN dbo.point_coaching_state s WITH (UPDLOCK,HOLDLOCK) ON p.id=s.point_id
        WHERE p.id=@p0 AND p.piece_id=@p1 AND p.version=@p2 AND p.status=N'open'
        AND (s.snoozed_until IS NULL OR s.snoozed_until<=@p3)`,
          [point.id, piece.id, point.version, now()],
        );
        if (!valid) {
          await tx.execute(
            "UPDATE dbo.practice_sessions SET disposition=N'empty',suggestion_json=NULL WHERE id=@p0",
            [id],
          );
          return {
            ...session,
            disposition: "empty" as const,
            suggestion: null,
          };
        }
        if (!result) return session;
        const enriched = {
          ...suggestion,
          explanation: result.explanation,
          exercise: result.exercise,
          source: "teacher_ai" as const,
        };
        const json = JSON.stringify(enriched);
        await tx.execute(
          "UPDATE dbo.practice_sessions SET suggestion_json=@p1 WHERE id=@p0",
          [id, json],
        );
        await tx.execute(
          "UPDATE dbo.point_coaching_state SET cached_coaching_json=@p1,updated_at=@p2,cache_key=@p3 WHERE point_id=@p0",
          [point.id, json, now(), cacheKey],
        );
        return { ...session, suggestion: enriched };
      },
      { signal: this.signal },
    );
  }

  async respond(id: string, action: "dismiss" | "snooze", days: 1 | 3 | 7 = 1) {
    assertSignalOwned(this.signal);
    return this.db.transaction(
      async (tx) => {
        const session = await readSession(tx, id);
        if (!session) throw new HttpError(404, "Session not found");
        if (session.disposition !== "pending" || !session.selectedPointId)
          return session;
        const at = now(),
          pointId = session.selectedPointId;
        await ensureState(tx, pointId, at);
        if (action === "dismiss")
          await tx.execute(
            "UPDATE dbo.point_coaching_state SET last_dismissed_at=@p1,updated_at=@p1 WHERE point_id=@p0",
            [pointId, at],
          );
        else {
          const until = DateTime.utc()
            .setZone(this.tz)
            .plus({ days })
            .startOf("day")
            .toUTC()
            .toISO();
          await tx.execute(
            "UPDATE dbo.point_coaching_state SET snoozed_until=@p1,updated_at=@p2 WHERE point_id=@p0",
            [pointId, until, at],
          );
        }
        await tx.execute(
          "UPDATE dbo.practice_sessions SET disposition=@p1,responded_at=@p2 WHERE id=@p0",
          [id, action === "dismiss" ? "dismissed" : "snoozed", at],
        );
        return (await readSession(tx, id))!;
      },
      { signal: this.signal },
    );
  }

  async completeExercise(pointId: string, sessionId?: string) {
    assertSignalOwned(this.signal);
    await this.db.transaction(
      async (tx) => {
        const session = sessionId ? await readSession(tx, sessionId) : null;
        const point = await tx.queryOne<{ piece_id: string }>(
          "SELECT piece_id FROM dbo.improvement_points WITH (HOLDLOCK) WHERE id=@p0",
          [pointId],
        );
        if (!point || (sessionId && !session))
          throw new HttpError(404, "Point or session not found");
        const at = now();
        if (session) {
          if (
            session.selectedPointId !== pointId ||
            session.pieceId !== point.piece_id
          )
            throw new HttpError(409, "Session does not match point");
          if (session.disposition === "completed") return;
          if (session.disposition !== "pending")
            throw new HttpError(409, "Session already closed");
          await tx.execute(
            "UPDATE dbo.practice_sessions SET disposition=N'completed',responded_at=@p1 WHERE id=@p0",
            [session.id, at],
          );
        }
        await ensureState(tx, pointId, at);
        await tx.execute(
          "UPDATE dbo.point_coaching_state SET last_completed_at=@p1,updated_at=@p1 WHERE point_id=@p0",
          [pointId, at],
        );
        await this.streak.recordPracticeDay(
          { pieceId: point.piece_id, source: "coaching", occurredAt: at },
          tx,
        );
      },
      { signal: this.signal },
    );
    return this.streak.getSummary();
  }
}
