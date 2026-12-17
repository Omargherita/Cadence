import { DateTime } from "luxon";
import type { PracticeStreak } from "../../../shared/types.js";
import { type Db, type DbExecutor, now } from "../../db/index.js";
import { HttpError } from "../../errors.js";
import { assertSignalOwned } from "../../runtime-lock.js";

const graceWindowDays = 2;
// ISO date labels are already local. Compare on a uniform calendar across DST.
function diffDays(later: string, earlier: string) {
  return (Date.parse(later) - Date.parse(earlier)) / 86400000;
}

export function computePracticeStreak(
  practiceDates: Iterable<string>,
  todayIso: string,
  timezone: string,
): PracticeStreak {
  const dates = [...new Set(practiceDates)].filter((d) => d <= todayIso).sort();
  let current = 0,
    longestStreak = 0;
  let lastPracticeDate: string | null = null;
  for (const date of dates) {
    current =
      lastPracticeDate && diffDays(date, lastPracticeDate) <= graceWindowDays
        ? current + 1
        : 1;
    longestStreak = Math.max(longestStreak, current);
    lastPracticeDate = date;
  }
  const gap = lastPracticeDate
    ? diffDays(todayIso, lastPracticeDate)
    : Infinity;
  const broken = gap > graceWindowDays;
  return {
    currentStreak: broken ? 0 : current,
    longestStreak,
    daysLeftBeforeBreak: Math.max(0, graceWindowDays - gap),
    practicedToday: gap === 0,
    status: !lastPracticeDate
      ? "none"
      : broken
        ? "broken"
        : gap === graceWindowDays
          ? "at_risk"
          : "active",
    lastPracticeDate,
    breakAfterDate:
      lastPracticeDate && !broken
        ? DateTime.fromISO(lastPracticeDate, { zone: "utc" })
            .plus({ days: graceWindowDays })
            .toISODate()
        : null,
    graceWindowDays,
    recentPracticeDates: dates,
    localToday: todayIso,
    timezone,
  };
}

type PracticeInput = {
  pieceId?: string | null;
  source?: "manual" | "take" | "coaching";
  note?: string | null;
};

export class StreakService {
  private backfilled?: Promise<void>;
  constructor(
    private db: Db,
    private tz: string,
    private signal?: AbortSignal,
  ) {}

  private localDate(instant: DateTime) {
    const date = instant.setZone(this.tz).toISODate();
    if (!date) throw new Error("Invalid practice timestamp or CADENCE_TZ");
    return date;
  }

  private async backfill() {
    const takes = await this.db.query<{ piece_id: string; created_at: string }>(
      "SELECT piece_id, created_at FROM dbo.takes ORDER BY created_at, id;",
      [],
      this.signal,
    );
    const seen = new Set<string>();
    for (const take of takes) {
      const date = this.localDate(
        DateTime.fromISO(take.created_at, { zone: this.tz }),
      );
      if (seen.has(date)) continue;
      seen.add(date);
      await this.insert(
        this.db,
        date,
        { source: "take", pieceId: take.piece_id },
        take.created_at,
      );
    }
  }

  private async insert(
    exec: DbExecutor,
    date: string,
    input: PracticeInput,
    occurredAt: string,
  ) {
    await exec.execute(
      `INSERT INTO dbo.practice_days (practice_date, piece_id, source, note, occurred_at)
       SELECT @p0, @p1, @p2, @p3, @p4
       WHERE NOT EXISTS (
         SELECT 1 FROM dbo.practice_days WITH (UPDLOCK, HOLDLOCK) WHERE practice_date = @p0
       );`,
      [
        date,
        input.pieceId ?? null,
        input.source ?? "manual",
        input.note ?? null,
        occurredAt,
      ],
      this.signal,
    );
  }

  async recordPracticeDay(
    input: PracticeInput & {
      source: NonNullable<PracticeInput["source"]>;
      occurredAt?: string;
    },
    executor?: DbExecutor,
  ) {
    assertSignalOwned(this.signal);
    const occurredAt = input.occurredAt ?? now();
    const date = this.localDate(
      DateTime.fromISO(occurredAt, { zone: this.tz }),
    );
    if (executor) return this.insert(executor, date, input, occurredAt);
    if (input.pieceId == null)
      return this.insert(this.db, date, input, occurredAt);
    await this.db.transaction(
      async (tx) => {
        if (
          !(await tx.queryOne(
            "SELECT id FROM dbo.pieces WHERE id = @p0;",
            [input.pieceId],
            this.signal,
          ))
        )
          throw new HttpError(404, "Piece not found");
        await this.insert(tx, date, input, occurredAt);
      },
      { signal: this.signal },
    );
  }

  async getSummary(instant: DateTime = DateTime.utc()) {
    assertSignalOwned(this.signal);
    await (this.backfilled ??= this.backfill().catch((error) => {
      this.backfilled = undefined;
      throw error;
    }));
    const rows = await this.db.query<{ practice_date: string }>(
      "SELECT practice_date FROM dbo.practice_days;",
      [],
      this.signal,
    );
    return computePracticeStreak(
      rows.map((row) => row.practice_date),
      this.localDate(instant),
      this.tz,
    );
  }

  async logPractice(input: PracticeInput) {
    await this.recordPracticeDay({
      ...input,
      source: input.source ?? "manual",
    });
    return this.getSummary();
  }
}
