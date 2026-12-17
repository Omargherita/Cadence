import { useEffect, useState } from "react";
import { studioApi, type PracticeSession, type PracticeStreak } from "./api";
import { ErrorMessage } from "./ui";

export function ProactiveCoachingCard({
  request,
  update,
}: {
  request: Promise<PracticeSession | null>;
  update: (s: PracticeStreak) => void;
}) {
  const [session, setSession] = useState<PracticeSession | null>(null),
    [days, setDays] = useState<1 | 3 | 7>(1),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    void request.then((s) => {
      if (live) setSession(s);
    });
    return () => {
      live = false;
    };
  }, [request]);
  if (session?.disposition !== "pending" || !session.suggestion) return null;
  const { point, exercise, explanation, relevanceReason } = session.suggestion;
  const current = session;
  async function act(action: "dismiss" | "snooze" | "complete") {
    setBusy(true);
    setError("");
    if (action === "dismiss") setSession(null);
    try {
      if (action === "complete")
        update((await studioApi.complete(point.id, current.id)).streak);
      else
        await studioApi.respond(
          current.id,
          action,
          action === "snooze" ? days : undefined,
        );
      setSession(null);
    } catch (e) {
      setSession(current);
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="coach-card">
      <div className="inline">
        <h2>Today's focus</h2>
        <span className="pill">{point.category}</span>
        {relevanceReason !== point.category && (
          <span className="pill">{relevanceReason}</span>
        )}
      </div>
      <div className="coach-content">
        <div>
          <blockquote>“{point.text}”</blockquote>
          <p>{explanation}</p>
        </div>
        <div>
          <h3>
            {exercise.title} · {exercise.durationMinutes} min
          </h3>
          <ol>
            {exercise.steps.map((step, i) => (
              <li key={i}>{step}</li>
            ))}
          </ol>
        </div>
      </div>
      <div className="inline">
        <button
          className="primary"
          disabled={busy}
          onClick={() => act("complete")}
        >
          Done with exercise
        </button>
        <select
          aria-label="Snooze duration"
          disabled={busy}
          value={days}
          onChange={(e) => setDays(Number(e.target.value) as 1 | 3 | 7)}
        >
          <option value="1">Until tomorrow</option>
          <option value="3">3 days</option>
          <option value="7">7 days</option>
        </select>
        <button disabled={busy} onClick={() => act("snooze")}>
          Snooze
        </button>
        <button disabled={busy} onClick={() => act("dismiss")}>
          Dismiss
        </button>
      </div>
      <ErrorMessage message={error} />
    </section>
  );
}
