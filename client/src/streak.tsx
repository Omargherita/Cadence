import { useState, useRef, useCallback, useEffect } from "react";
import { DateTime } from "luxon";
import { studioApi, type PracticeStreak } from "./api";
import { ErrorMessage } from "./ui";

export function useStreak() {
  const [data, setData] = useState<PracticeStreak>(),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const generation = useRef(0);
  const update = useCallback((value: PracticeStreak) => {
    generation.current++;
    setData(value);
    setError("");
  }, []);
  const refresh = useCallback(async () => {
    const request = ++generation.current;
    try {
      const value = await studioApi.streak();
      if (request === generation.current) update(value);
    } catch (e) {
      if (request === generation.current) setError((e as Error).message);
    }
  }, [update]);
  useEffect(() => {
    void refresh();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [refresh]);
  useEffect(() => {
    let timer: number;
    function schedule() {
      const now = DateTime.now().setZone(data?.timezone);
      if (!now.isValid) return;
      timer = window.setTimeout(
        () => {
          void refresh();
          schedule();
        },
        Math.max(
          1000,
          now.plus({ days: 1 }).startOf("day").diff(now).toMillis() + 250,
        ),
      );
    }
    schedule();
    return () => clearTimeout(timer);
  }, [data?.timezone, refresh]);
  async function log(pieceId?: string) {
    setBusy(true);
    try {
      update(await studioApi.log({ pieceId }));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return { data, error, busy, log, refresh, update };
}
export type StreakState = ReturnType<typeof useStreak>;
function cue(s: PracticeStreak) {
  switch (s.status) {
    case "none":
      return "Log your first practice";
    case "broken":
      return "Broken";
    case "at_risk":
      return "Last day today · breaks after midnight";
    default:
      return `${s.daysLeftBeforeBreak} ${s.daysLeftBeforeBreak === 1 ? "day" : "days"} left`;
  }
}
export function StreakPill({ data: s }: StreakState) {
  return (
    s && (
      <span className={`streak-pill ${s.status}`} role="status">
        {s.currentStreak}-day streak ·{" "}
        {s.practicedToday ? "Practiced today" : cue(s)}
      </span>
    )
  );
}
export function LogPractice({
  state,
  pieceId,
}: {
  state: StreakState;
  pieceId?: string;
}) {
  return (
    <>
      {state.data?.practicedToday ? (
        <strong className="practiced" role="status">
          Practiced today
        </strong>
      ) : (
        <button disabled={state.busy} onClick={() => state.log(pieceId)}>
          {pieceId ? "Log practice" : "Log practice today"}
        </button>
      )}
      <ErrorMessage message={state.error} />
      {state.error && <button onClick={state.refresh}>Retry streak</button>}
    </>
  );
}
export function StreakBanner(state: StreakState) {
  const s = state.data;
  return (
    <section className={`streak-banner ${s?.status ?? ""}`}>
      {s ? (
        <>
          <div>
            <h2>{s.currentStreak}-day practice streak</h2>
            <small>
              Longest streak · {s.longestStreak}{" "}
              {s.longestStreak === 1 ? "day" : "days"}
            </small>
          </div>
          <div>
            <strong>{cue(s)}</strong>
            {s.breakAfterDate &&
              (s.status === "active" || s.status === "at_risk") && (
                <small>
                  Practice by{" "}
                  <time dateTime={s.breakAfterDate}>{s.breakAfterDate}</time>
                </small>
              )}
          </div>
        </>
      ) : (
        !state.error && "Loading practice streak…"
      )}
      <LogPractice state={state} />
    </section>
  );
}
