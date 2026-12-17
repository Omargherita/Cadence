import { useState, useEffect } from "react";
import {
  ApiError,
  studioApi,
  type Piece,
  type LearnedRange,
  type PieceProgressInput,
  type PieceProgressResponse,
  type PieceProgressSummary,
} from "./api";
import { Modal, ErrorMessage } from "./ui";
import { LogPractice, type StreakState } from "./streak";

type Spot = Pick<
  PieceProgressSummary,
  "currentSection" | "currentMeasureStart" | "currentMeasureEnd" | "currentPage"
>;
function range(start: number | null, end: number | null) {
  return start === end ? String(start) : `${start}–${end}`;
}
export function spotName(p: Spot) {
  return [
    p.currentSection,
    p.currentMeasureStart &&
      "m." + range(p.currentMeasureStart, p.currentMeasureEnd),
    p.currentPage && "Page " + p.currentPage,
  ]
    .filter(Boolean)
    .join(" · ");
}
function learnedName(r: LearnedRange) {
  return [
    r.label,
    r.measureStart && "m." + range(r.measureStart, r.measureEnd),
    r.pageStart && "Page " + range(r.pageStart, r.pageEnd),
  ]
    .filter(Boolean)
    .join(" · ");
}
function asLearned(p: Spot): LearnedRange {
  return {
    id: crypto.randomUUID(),
    label: p.currentSection,
    measureStart: p.currentMeasureStart,
    measureEnd: p.currentMeasureEnd,
    pageStart: p.currentPage,
    pageEnd: p.currentPage,
    learnedAt: new Date().toISOString(),
  };
}
function alreadyLearned(p: PieceProgressInput) {
  return p.learnedSections.some(
    (r) =>
      r.measureStart === p.currentMeasureStart &&
      r.measureEnd === p.currentMeasureEnd &&
      r.pageStart === p.currentPage &&
      r.pageEnd === p.currentPage &&
      (p.currentPage || p.currentMeasureStart || p.currentSection === r.label),
  );
}
const categories = [
  ["fingering", "Fingering"],
  ["timing", "Timing"],
  ["pedal", "Pedal"],
  ["handCoordination", "Hand coordination"],
] as const;

export function PieceProgressCard({
  piece,
  data,
  change,
  streak,
  jump,
  practice,
}: {
  piece: Piece;
  data?: PieceProgressResponse;
  change: (data: PieceProgressResponse) => void;
  streak: StreakState;
  jump: () => void;
  practice: () => void;
}) {
  const [editing, setEditing] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [conflict, setConflict] = useState(false);
  useEffect(() => {
    let live = true;
    studioApi
      .progress(piece.id)
      .then((result) => {
        if (live) change(result);
      })
      .catch((e) => {
        if (live) setError(e.message);
      });
    return () => {
      live = false;
    };
  }, [piece.id, change]);
  async function run(task: () => Promise<void>) {
    setError("");
    setBusy(true);
    try {
      await task();
      setConflict(false);
    } catch (e) {
      setError((e as Error).message);
      if (e instanceof ApiError && e.status === 409) setConflict(true);
    } finally {
      setBusy(false);
    }
  }
  const reload = () =>
    run(async () => {
      change(await studioApi.progress(piece.id));
      setEditing(false);
    });
  if (!data)
    return (
      <section className="progress-card">
        {error ? (
          <>
            <ErrorMessage message={error} />
            <button onClick={reload}>Retry progress</button>
          </>
        ) : (
          <span role="status">Loading progress…</span>
        )}
      </section>
    );
  const { progress: p, stats, tips, suggestedStart: s } = data;
  const spot = spotName(p),
    learned = alreadyLearned(p);
  const editLabel = p.version ? "Edit progress" : "Set progress";
  const feedback = (
    <>
      <ErrorMessage message={error} />
      {conflict && (
        <button type="button" disabled={busy} onClick={reload}>
          {editing ? "Discard edits and reload progress" : "Reload progress"}
        </button>
      )}
    </>
  );
  const save = (input: PieceProgressInput) =>
    run(async () => {
      change(await studioApi.save(piece.id, input));
      setEditing(false);
    });
  return (
    <section className="progress-card">
      <div className="section-heading">
        <h2>
          {p.version
            ? spot || "Piece progress"
            : "Where are you in this piece?"}
        </h2>
        <div className="inline">
          <button
            disabled={busy}
            onClick={() => {
              setError("");
              setConflict(false);
              setEditing(true);
            }}
          >
            {editLabel}
          </button>
          {spot && !learned && (
            <button
              disabled={busy}
              onClick={() =>
                save({
                  version: p.version,
                  currentSection: p.currentSection,
                  currentMeasureStart: p.currentMeasureStart,
                  currentMeasureEnd: p.currentMeasureEnd,
                  currentPage: p.currentPage,
                  statusNote: p.statusNote,
                  learnedSections: [...p.learnedSections, asLearned(p)],
                })
              }
            >
              Mark learned
            </button>
          )}
          <LogPractice state={streak} pieceId={piece.id} />
          {piece.file_type === "pdf" && p.currentPage ? (
            <button onClick={jump}>Jump to page {p.currentPage}</button>
          ) : (
            spot && <button onClick={practice}>Practice this spot</button>
          )}
        </div>
      </div>
      {s && (
        <p>
          Suggested start from a previous take ·{" "}
          {[
            s.passageLabel,
            s.measureStart && "m." + range(s.measureStart, s.measureEnd),
            s.scorePages &&
              (/^\d+$/.test(s.scorePages) ? "Page " : "Pages ") + s.scorePages,
          ]
            .filter(Boolean)
            .join(" · ")}
        </p>
      )}
      {p.statusNote && <p className="spot-note">{p.statusNote}</p>}
      {learned && (
        <p className="practiced" role="status">
          Spot learned. Edit progress to choose your next spot.
        </p>
      )}
      {p.learnedSections.length > 0 && (
        <div className="learned-list">
          Learned{" "}
          {p.learnedSections.map((r) => (
            <span key={r.id}>{learnedName(r)}</span>
          ))}
        </div>
      )}
      {stats.totalMeasures > 0 && (
        <label className="completion">
          {stats.learnedMeasureCount} of {stats.totalMeasures} measures learned
          ({stats.percentComplete}%)
          <progress
            max={stats.totalMeasures}
            value={stats.learnedMeasureCount}
          />
        </label>
      )}
      <div className="section-heading tips-heading">
        <div className="inline">
          <h3>Practical Spot Tips</h3>
          <span className="pill">
            {tips.coverage === "full_musicxml" && p.currentMeasureStart
              ? "MusicXML m." +
                range(p.currentMeasureStart, p.currentMeasureEnd)
              : tips.coverage === "visual_pages_verified" && p.currentPage
                ? "Page " + p.currentPage
                : p.currentPage
                  ? "Preview unavailable for page " + p.currentPage
                  : "Set a measure range or page"}
          </span>
        </div>
        <button
          disabled={busy || !p.version}
          onClick={() =>
            run(async () =>
              change({ ...data, tips: await studioApi.tips(piece.id) }),
            )
          }
        >
          Refresh tips
        </button>
      </div>
      {tips.source === "unavailable" && (
        <p className="muted">{tips.fingering}</p>
      )}
      <div className="spot-tips-grid">
        {categories.map(([key, title]) => (
          <div key={key}>
            <strong>{title}</strong>
            {tips.source !== "unavailable" && <p>{tips[key]}</p>}
          </div>
        ))}
      </div>
      {editing ? (
        <ProgressEditorModal
          data={data}
          title={editLabel}
          close={() => {
            setEditing(false);
            setError("");
            setConflict(false);
          }}
          save={save}
          busy={busy}
          feedback={feedback}
        />
      ) : (
        feedback
      )}
    </section>
  );
}

function ProgressEditorModal({
  data,
  title,
  close,
  save,
  busy,
  feedback,
}: {
  data: PieceProgressResponse;
  title: string;
  close: () => void;
  save: (input: PieceProgressInput) => void;
  busy: boolean;
  feedback: React.ReactNode;
}) {
  const { progress: p, suggestedStart: s } = data;
  const [rows, setRows] = useState(p.learnedSections);
  return (
    <Modal title={title} close={close}>
      <form
        className="stack progress-editor"
        onSubmit={(e) => {
          e.preventDefault();
          const fields = new FormData(e.currentTarget);
          const str = (name: string) => String(fields.get(name) ?? "").trim();
          const num = (name: string) => Number(str(name)) || null;
          save({
            version: p.version,
            currentSection: str("section"),
            currentMeasureStart: num("start"),
            currentMeasureEnd: num("end"),
            currentPage: num("page"),
            statusNote: str("note"),
            learnedSections: rows.map((r) => ({
              ...r,
              label: str(r.id + "label"),
              measureStart: num(r.id + "start"),
              measureEnd: num(r.id + "end"),
              pageStart: num(r.id + "first"),
              pageEnd: num(r.id + "last"),
            })),
          });
        }}
      >
        <label>
          Current section
          <input
            name="section"
            maxLength={200}
            defaultValue={
              s && s.passageLabel !== "Full piece"
                ? s.passageLabel
                : p.currentSection
            }
          />
        </label>
        <div className="inline">
          <label>
            First measure
            <input
              type="number"
              min={1}
              name="start"
              defaultValue={p.currentMeasureStart ?? s?.measureStart ?? ""}
            />
          </label>
          <label>
            Last measure
            <input
              type="number"
              min={1}
              name="end"
              defaultValue={p.currentMeasureEnd ?? s?.measureEnd ?? ""}
            />
          </label>
          <label>
            Current page
            <input
              type="number"
              min={1}
              name="page"
              defaultValue={
                p.currentPage ?? s?.scorePages?.match(/^\d+/)?.[0] ?? ""
              }
            />
          </label>
        </div>
        <label>
          Status note
          <textarea name="note" defaultValue={p.statusNote} maxLength={1000} />
        </label>
        <h3>Learned sections</h3>
        {rows.map((r, i) => (
          <fieldset key={r.id}>
            <legend>Learned section {i + 1}</legend>
            <label>
              Section label
              <input
                name={r.id + "label"}
                defaultValue={r.label}
                maxLength={200}
              />
            </label>
            <div className="inline">
              {(
                [
                  ["start", "First measure", r.measureStart],
                  ["end", "Last measure", r.measureEnd],
                  ["first", "First page", r.pageStart],
                  ["last", "Last page", r.pageEnd],
                ] as const
              ).map(([key, label, value]) => (
                <label key={key}>
                  {label}
                  <input
                    type="number"
                    min={1}
                    name={r.id + key}
                    defaultValue={value ?? ""}
                  />
                </label>
              ))}
            </div>
            <button
              type="button"
              onClick={() => setRows(rows.filter((row) => row.id !== r.id))}
            >
              Remove section
            </button>
          </fieldset>
        ))}
        <button
          type="button"
          onClick={() =>
            setRows([
              ...rows,
              asLearned({
                currentSection: "",
                currentMeasureStart: null,
                currentMeasureEnd: null,
                currentPage: null,
              }),
            ])
          }
        >
          Add learned section
        </button>
        {feedback}
        <button disabled={busy} className="primary">
          Save progress
        </button>
      </form>
    </Modal>
  );
}
