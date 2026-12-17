import { useEffect, useState, type FormEvent } from "react";
import {
  studioApi,
  type PieceProgress,
  type PieceProgressResponse,
  type PracticeSession,
  api,
  write,
  parse,
  type Piece,
  type Point,
  type Take,
  type Teacher,
} from "./api";
import { Modal, ErrorMessage, categories } from "./ui";
import { ScoreViewer } from "./score";
import { TakePlayer } from "./player";
import { openCitation, safeCitationUrl } from "./runtime";
import {
  useStreak,
  StreakBanner,
  StreakPill,
  type StreakState,
} from "./streak";
import { PieceProgressCard, spotName } from "./progress";
import { ProactiveCoachingCard } from "./coaching";
function AddPiece({
  close,
  added,
}: {
  close: () => void;
  added: (p: Piece) => void;
}) {
  const [file, setFile] = useState<File | null>(null),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!file) return;
    setBusy(true);
    setError("");
    try {
      const data = new FormData(e.currentTarget);
      data.set("file", file);
      added(await api<Piece>("pieces", { method: "POST", body: data }));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal title="Add Piece" close={close}>
      <form onSubmit={submit} className="stack">
        <p>
          Your score is the starting point. Attach sheet music to add a piece.
        </p>
        <label>
          Title
          <input name="title" required maxLength={500} />
        </label>
        <label>
          Composer
          <input name="composer" maxLength={300} />
        </label>
        <label>
          Genre / Type
          <input
            name="genre"
            placeholder="Sonata, jazz, study…"
            maxLength={300}
          />
        </label>
        <label className="file-field">
          Sheet music
          <input
            type="file"
            accept=".pdf,.xml,.musicxml,.mxl,.png,.jpg,.jpeg,.webp"
            onChange={(e) => setFile(e.target.files?.[0] ?? null)}
            required
          />
        </label>
        <small>PDF, MusicXML/MXL, or a score image. Required.</small>
        <ErrorMessage message={error} />
        <button className="primary" disabled={!file || busy}>
          {busy ? "Adding…" : "Add Piece"}
        </button>
      </form>
    </Modal>
  );
}
function PassageFields({ progress }: { progress?: PieceProgress }) {
  return (
    <fieldset>
      <legend>Passage (optional)</legend>
      <label>
        Passage label
        <input
          name="passageLabel"
          defaultValue={progress?.currentSection ?? ""}
          placeholder="Full piece"
          maxLength={200}
        />
      </label>
      <div className="inline">
        <label>
          First measure
          <input
            name="measureStart"
            defaultValue={progress?.currentMeasureStart ?? ""}
            type="number"
            min="1"
          />
        </label>
        <label>
          Last measure
          <input
            name="measureEnd"
            defaultValue={progress?.currentMeasureEnd ?? ""}
            type="number"
            min="1"
          />
        </label>
      </div>
      <label>
        Score pages
        <input
          name="scorePages"
          defaultValue={progress?.currentPage ?? ""}
          placeholder="e.g. 2-4, 7"
        />
      </label>
    </fieldset>
  );
}
function passage(data: FormData) {
  return {
    passageLabel: data.get("passageLabel") || "Full piece",
    measureStart: data.get("measureStart")
      ? Number(data.get("measureStart"))
      : null,
    measureEnd: data.get("measureEnd") ? Number(data.get("measureEnd")) : null,
    scorePages: data.get("scorePages") || null,
  };
}
function UploadTake({
  piece,
  progress,
  close,
  done,
}: {
  piece: Piece;
  progress?: PieceProgress;
  close: () => void;
  done: () => void;
}) {
  const [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true);
    try {
      const data = new FormData(e.currentTarget);
      for (const [k, v] of Object.entries(passage(data)))
        if (v === null) data.delete(k);
        else data.set(k, String(v));
      await api(`pieces/${piece.id}/takes`, { method: "POST", body: data });
      done();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal title="Upload take" close={close}>
      <form className="stack" onSubmit={submit}>
        <label>
          Performance file
          <input type="file" name="file" accept=".mid,.midi,.mp3" required />
        </label>
        <p>
          MIDI Type 0/1 or MP3. Type 2 MIDI must be exported as Type 0 or Type 1
          first.
        </p>
        <PassageFields progress={progress} />
        <ErrorMessage message={error} />
        <button className="primary" disabled={busy}>
          {busy ? "Uploading…" : "Upload take"}
        </button>
      </form>
    </Modal>
  );
}
function Consult({
  piece,
  progress,
  close,
  done,
}: {
  piece: Piece;
  progress?: PieceProgress;
  close: () => void;
  done: () => void;
}) {
  const [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [result, setResult] = useState<Teacher | null>(null);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      setResult(
        await write<Teacher>(
          `pieces/${piece.id}/teacher`,
          passage(new FormData(e.currentTarget)),
        ),
      );
      done();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal title="Consult Master Teacher" close={close} wide>
      <form className="stack" onSubmit={submit}>
        <PassageFields progress={progress} />
        <button className="primary" disabled={busy}>
          {busy ? "Consulting…" : "Consult Master Teacher"}
        </button>
      </form>
      <ErrorMessage message={error} />
      {result && <TeacherResult result={result} />}
    </Modal>
  );
}
function TeacherResult({ result }: { result: Teacher }) {
  return (
    <section className="teacher-result">
      <p className="pill">Score coverage: {result.score_coverage}</p>
      <p>{result.summary}</p>
      {result.observations.map((o, i) => (
        <p key={i}>
          <span className="pill">{o.basis}</span> {o.text}
        </p>
      ))}
      {[true, false].map((verified) => (
        <section key={String(verified)}>
          <h3>{verified ? "Verified citations" : "Research leads"}</h3>
          {!result.references.some((r) => r.verified === verified) && (
            <p className="muted">
              {verified
                ? "No verified citations in this consultation."
                : "No research leads."}
            </p>
          )}
          {result.references
            .filter((r) => r.verified === verified)
            .map((r) => (
              <article key={r.id}>
                <a
                  href={safeCitationUrl(r.sourceUrl)}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={(event) => {
                    void openCitation(
                      event,
                      r.sourceUrl,
                      window.cadenceDesktop,
                    );
                  }}
                >
                  {r.title}
                </a>
                <p>{r.claim}</p>
              </article>
            ))}
        </section>
      ))}
    </section>
  );
}
function PointEditor({
  piece,
  point,
  close,
  done,
}: {
  piece: Piece;
  point?: Point;
  close: () => void;
  done: () => void;
}) {
  const [error, setError] = useState("");
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const d = new FormData(e.currentTarget);
    try {
      await write(
        point ? `points/${point.id}` : `pieces/${piece.id}/points`,
        {
          text: d.get("text"),
          category: d.get("category"),
          facet: d.get("facet"),
          status: d.get("status"),
          version: point?.version,
        },
        point ? "PUT" : "POST",
      );
      done();
    } catch (e) {
      setError((e as Error).message);
    }
  }
  return (
    <Modal
      title={point ? "Edit improvement point" : "Add improvement point"}
      close={close}
    >
      <form onSubmit={submit} className="stack">
        <label>
          Category
          <select
            name="category"
            defaultValue={point?.category ?? categories[0]}
          >
            {categories.map((c) => (
              <option key={c}>{c}</option>
            ))}
          </select>
        </label>
        <label>
          Focus
          <select name="facet" defaultValue={point?.facet ?? "timing"}>
            {["timing", "dynamics", "hand_balance", "pitch"].map((f) => (
              <option key={f} value={f}>
                {f.replaceAll("_", " ")}
              </option>
            ))}
          </select>
        </label>
        <label>
          Practice point
          <textarea
            name="text"
            required
            maxLength={4000}
            defaultValue={point?.text}
          />
        </label>
        <label>
          Status
          <select name="status" defaultValue={point?.status ?? "open"}>
            <option value="open">Open</option>
            <option value="resolved">Resolved</option>
          </select>
        </label>
        <ErrorMessage message={error} />
        <button className="primary">Save point</button>
      </form>
    </Modal>
  );
}
type OpenPiece = { id: string; session: Promise<PracticeSession | null> };
function Workspace({
  id,
  session,
  streak,
  back,
}: OpenPiece & { streak: StreakState; back: () => void }) {
  const [progress, setProgress] = useState<PieceProgressResponse>(),
    [jump, setJump] = useState(0);
  const [piece, setPiece] = useState<Piece | null>(null),
    [points, setPoints] = useState<Point[]>([]),
    [takes, setTakes] = useState<Take[]>([]),
    [consultations, setConsultations] = useState<any[]>([]),
    [error, setError] = useState(""),
    [modal, setModal] = useState(""),
    [edit, setEdit] = useState<Point | undefined>();
  const load = () =>
    Promise.all([
      api<Piece>(`pieces/${id}`).then(setPiece),
      api<Point[]>(`pieces/${id}/points`).then(setPoints),
      api<{ takes: Take[]; consultations: any[] }>(
        `pieces/${id}/practice`,
      ).then((p) => {
        setTakes(p.takes);
        setConsultations(p.consultations);
      }),
    ]).catch((e) => setError(e.message));
  useEffect(() => {
    void load();
    const t = setInterval(load, 4000);
    return () => clearInterval(t);
  }, [id]);
  if (!piece)
    return (
      <>
        <button onClick={back}>Back to repertoire</button>
        <ErrorMessage message={error} />
        <p>Opening workspace…</p>
      </>
    );
  const done = () => {
    setModal("");
    void load();
  };
  async function resolve(p: Point) {
    try {
      await write(`points/${p.id}`, { ...p, status: "resolved" }, "PUT");
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  }
  return (
    <>
      <button className="back" onClick={back}>
        Back to repertoire
      </button>
      <div className="page-heading">
        <div>
          <h1>{piece.title}</h1>
          <StreakPill {...streak} />
          <p>
            {piece.composer || "Composer not specified"}
            {piece.genre ? ` · ${piece.genre}` : ""}
          </p>
        </div>
        <div className="inline">
          <button onClick={() => setModal("teacher")}>
            Consult Master Teacher
          </button>
          <button className="primary" onClick={() => setModal("take")}>
            Upload take
          </button>
        </div>
      </div>
      <PieceProgressCard
        piece={piece}
        data={progress}
        change={setProgress}
        streak={streak}
        practice={() => setModal("take")}
        jump={() => setJump((n) => n + 1)}
      />
      <ProactiveCoachingCard request={session} update={streak.update} />
      <ErrorMessage message={error} />
      <div className="workspace">
        <ScoreViewer
          piece={piece}
          targetPage={progress?.progress.currentPage}
          jump={jump}
        />
        <section className="points-panel">
          <div className="section-heading">
            <h2>Improvement Points</h2>
            <button
              onClick={() => {
                setEdit(undefined);
                setModal("point");
              }}
            >
              Add point
            </button>
          </div>
          {!points.length && (
            <p className="empty">
              What needs your attention? Add a practice point, or consult your
              teacher.
            </p>
          )}
          {points.map((p) => (
            <article className={`point ${p.status}`} key={p.id}>
              <span className="pill">{p.category}</span>
              <p>{p.text}</p>
              <div className="inline">
                <span className="muted">{p.status}</span>
                <button
                  onClick={() => {
                    setEdit(p);
                    setModal("point");
                  }}
                >
                  Edit
                </button>
                {p.status === "open" && (
                  <button onClick={() => resolve(p)}>Resolve</button>
                )}
              </div>
            </article>
          ))}
          {takes.some(
            (t) =>
              parse<string[]>(t.conflict_notes_json, []).length ||
              t.applied_reason === "superseded_by_watermark",
          ) && (
            <details>
              <summary>Take conflicts and superseded feedback</summary>
              {takes
                .filter(
                  (t) =>
                    parse<string[]>(t.conflict_notes_json, []).length ||
                    t.applied_reason === "superseded_by_watermark",
                )
                .map((t) => (
                  <p key={t.id}>
                    Take {t.take_number}:{" "}
                    {t.applied_reason.replaceAll("_", " ")}.{" "}
                    {parse<string[]>(t.conflict_notes_json, []).join("; ")}
                  </p>
                ))}
            </details>
          )}
        </section>
      </div>
      <section className="practice">
        <div className="section-heading">
          <h2>Practice Log</h2>
          <span>{takes.length} takes</span>
        </div>
        {!takes.length && !consultations.length && (
          <p className="empty">
            Your practice history starts with a take or a teacher consultation.
          </p>
        )}
        {[
          ...takes.map((t) => ({
            type: "take",
            at: t.created_at,
            id: t.id,
            t,
          })),
          ...consultations.map((c) => ({
            type: "teacher",
            at: c.created_at,
            id: c.id,
            c,
          })),
        ]
          .sort((a, b) => b.at.localeCompare(a.at))
          .map((event) => (
            <article className="timeline-entry" key={event.id}>
              <time>{new Date(event.at).toLocaleString()}</time>
              {event.type === "take" ? (
                (() => {
                  const t = (event as any).t as Take,
                    analysis = parse<any>(t.analysis_json, {}),
                    telemetry = parse<Record<string, number | null>>(
                      t.telemetry_json,
                      {},
                    );
                  return (
                    <div>
                      <div className="section-heading">
                        <h3>
                          Take {t.take_number}{" "}
                          <span className="pill">
                            {t.file_type.toUpperCase()}
                          </span>
                        </h3>
                        <button
                          onClick={async () => {
                            try {
                              await api(`takes/${t.id}`, { method: "DELETE" });
                              await load();
                            } catch (e) {
                              setError((e as Error).message);
                            }
                          }}
                        >
                          Delete take
                        </button>
                      </div>
                      <p>
                        {parse<any>(t.passage_json, {}).passageLabel} ·{" "}
                        {t.analysis_status}
                        {t.comparability ? ` · ${t.comparability}` : ""}
                      </p>
                      <TakePlayer take={t} />
                      {t.error && <p className="error">{t.error}</p>}
                      <details>
                        <summary>Telemetry & comparability details</summary>
                        <p>Score coverage: {t.score_coverage ?? "Pending"}</p>
                        <p>Point update: {t.applied_reason ?? "Pending"}</p>
                        {analysis.alignment && (
                          <p>
                            DTW similarity:{" "}
                            {analysis.alignment.similarity ?? "Unavailable"} ·
                            Duration ratio:{" "}
                            {analysis.alignment.durationRatio ?? "Unavailable"}{" "}
                            · {analysis.alignment.reason}
                          </p>
                        )}
                        <dl className="metrics">
                          {Object.entries(telemetry).map(([k, v]) => (
                            <div key={k}>
                              <dt>{k}</dt>
                              <dd>
                                {v === null
                                  ? "Unavailable"
                                  : Number.isInteger(v)
                                    ? v
                                    : v?.toFixed(4)}
                              </dd>
                            </div>
                          ))}
                        </dl>
                      </details>
                    </div>
                  );
                })()
              ) : (
                <div>
                  <h3>Master Teacher consultation</h3>
                  <details>
                    <summary>Read consultation</summary>
                    <TeacherResult
                      result={{
                        ...parse<Teacher>(
                          (event as any).c.result_json,
                          {} as Teacher,
                        ),
                        score_coverage: (event as any).c.score_coverage,
                      }}
                    />
                  </details>
                </div>
              )}
            </article>
          ))}
      </section>
      {modal === "take" && (
        <UploadTake
          piece={piece}
          progress={progress?.progress}
          close={() => setModal("")}
          done={() => {
            done();
            void streak.refresh();
          }}
        />
      )}{" "}
      {modal === "teacher" && (
        <Consult
          progress={progress?.progress}
          piece={piece}
          close={() => setModal("")}
          done={() => {
            void load();
          }}
        />
      )}
      {modal === "point" && (
        <PointEditor
          piece={piece}
          point={edit}
          close={() => setModal("")}
          done={done}
        />
      )}
    </>
  );
}
export function Studio() {
  const streak = useStreak();
  // Only a deliberate open reserves a suggestion, even under StrictMode.
  function openPiece(id: string) {
    const session = studioApi.start(id, crypto.randomUUID()).catch(() => null);
    setSelected({ id, session });
  }
  const [pieces, setPieces] = useState<Piece[]>([]),
    [group, setGroup] = useState<"composer" | "genre">("composer"),
    [selected, setSelected] = useState<OpenPiece | null>(null),
    [add, setAdd] = useState(false),
    [error, setError] = useState("");
  const load = () =>
    api<Piece[]>("pieces")
      .then(setPieces)
      .catch((e) => setError(e.message));
  useEffect(() => {
    void load();
  }, []);
  if (selected)
    return (
      <Workspace
        key={selected.id}
        {...selected}
        streak={streak}
        back={() => {
          setSelected(null);
          void load();
        }}
      />
    );
  const groups = pieces.reduce<Record<string, Piece[]>>((groups, p) => {
    const key =
      p[group] ||
      (group === "composer" ? "Composer not specified" : "Uncategorized");
    (groups[key] ??= []).push(p);
    return groups;
  }, {});
  return (
    <>
      <div className="page-heading">
        <div>
          <h1>Keep the music close.</h1>
          <p>Your scores, practice, and progress in one place.</p>
        </div>
        <button className="primary" onClick={() => setAdd(true)}>
          Add Piece
        </button>
      </div>
      <StreakBanner {...streak} />
      <div className="library-controls">
        <h2>Repertoire</h2>
        <label>
          Group by
          <select
            value={group}
            onChange={(e) => setGroup(e.target.value as "composer" | "genre")}
          >
            <option value="composer">Composer</option>
            <option value="genre">Genre / Type</option>
          </select>
        </label>
      </div>
      <ErrorMessage message={error} />
      {!pieces.length && (
        <section className="library-empty">
          <span className="music-mark" aria-hidden="true">
            𝄞
          </span>
          <h2>Begin with a score.</h2>
          <p>
            Add the piece you want to spend time with. Every take and practice
            point will find a home beside it.
          </p>
          <button onClick={() => setAdd(true)}>Add your first piece</button>
        </section>
      )}
      {Object.entries(groups)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, rows]) => (
          <section className="repertoire-group" key={name}>
            <h2>{name}</h2>
            <div className="piece-list">
              {rows?.map((p) => (
                <button
                  key={p.id}
                  className="piece"
                  onClick={() => openPiece(p.id)}
                >
                  <span className="score-icon" aria-hidden="true">
                    ♫
                  </span>
                  <span>
                    <strong>{p.title}</strong>
                    <small>
                      {p.genre || "Score"} · {p.file_type.toUpperCase()}
                    </small>
                    {p.progress_summary && (
                      <small>
                        {[
                          spotName(p.progress_summary),
                          p.progress_summary.learnedCount + " learned",
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </small>
                    )}
                  </span>
                  <span>Open workspace</span>
                </button>
              ))}
            </div>
          </section>
        ))}
      {add && (
        <AddPiece
          close={() => setAdd(false)}
          added={(p) => {
            setAdd(false);
            openPiece(p.id);
            void load();
          }}
        />
      )}
    </>
  );
}
