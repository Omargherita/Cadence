import { useEffect, useState, type FormEvent } from "react";
import {
  DndContext,
  pointerWithin,
  rectIntersection,
  KeyboardSensor,
  PointerSensor,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  api,
  write,
  today,
  plusDay,
  weekStart,
  parse,
  type Task,
  type Report,
} from "./api";
import { Modal, ErrorMessage } from "./ui";
const columns = [
  ["todo", "To Do"],
  ["active", "Active"],
  ["finished", "Finished"],
] as const;
function TaskCard({
  task,
  change,
  disabled,
  editable,
  edit,
}: {
  task: Task;
  change: (t: Task, s: Task["board_status"], c?: boolean) => void;
  disabled: boolean;
  editable: boolean;
  edit: () => void;
}) {
  const { attributes, listeners, setNodeRef, transform } = useDraggable({
    id: task.id,
    disabled: disabled || !!task.canceled_at,
  });
  return (
    <article
      ref={setNodeRef}
      className={`task ${task.canceled_at ? "canceled" : ""}`}
      style={
        transform
          ? {
              transform: `translate(${transform.x}px, ${transform.y}px)`,
              zIndex: 10,
            }
          : undefined
      }
    >
      <div className="task-line">
        <button
          className="drag-handle"
          aria-label={`Drag ${task.title}`}
          {...attributes}
          {...listeners}
          disabled={disabled || !!task.canceled_at}
        >
          ⠿
        </button>
        <h3>{task.title}</h3>
      </div>
      {editable && <button onClick={edit}>Edit task</button>}
      {task.canceled_at ? (
        <>
          <span className="pill">Canceled</span>
          <button
            disabled={disabled && !editable}
            onClick={() => change(task, "todo", false)}
          >
            Reopen
          </button>
        </>
      ) : (
        <div className="task-actions">
          <label>
            Move to
            <select
              aria-label={`Status for ${task.title}`}
              value={task.board_status}
              disabled={disabled}
              onChange={(e) =>
                change(task, e.target.value as Task["board_status"])
              }
            >
              {columns.map(([s, n]) => (
                <option key={s} value={s}>
                  {n}
                </option>
              ))}
            </select>
          </label>
          <button
            disabled={disabled && !editable}
            onClick={() => change(task, "todo", true)}
          >
            Cancel
          </button>
        </div>
      )}
    </article>
  );
}
function Column({
  id,
  title,
  children,
}: {
  id: string;
  title: string;
  children: React.ReactNode;
}) {
  const { setNodeRef, isOver } = useDroppable({ id });
  return (
    <section
      ref={setNodeRef}
      data-testid={`column-${id}`}
      className={`kanban-column ${isOver ? "over" : ""}`}
    >
      <h2>{title}</h2>
      {children}
    </section>
  );
}
function Reports({ close }: { close: () => void }) {
  const [rows, setRows] = useState<Report[]>([]),
    [error, setError] = useState(""),
    [week, setWeek] = useState(plusDay(weekStart(today()), -7)),
    [message, setMessage] = useState("");
  const load = () =>
    api<Report[]>("reports")
      .then(setRows)
      .catch((e) => setError(e.message));
  useEffect(() => {
    void load();
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, []);
  return (
    <Modal title="Weekly Reports" close={close} wide>
      <ErrorMessage message={error} />
      <form
        className="inline"
        onSubmit={async (e) => {
          e.preventDefault();
          try {
            await write("reports", { weekStart: week });
            setMessage("Report queued. It will appear here when ready.");
            void load();
          } catch (e) {
            setError((e as Error).message);
          }
        }}
      >
        <label>
          Week starting Saturday
          <input
            type="date"
            value={week}
            onChange={(e) => setWeek(e.target.value)}
            required
          />
        </label>
        <button className="primary">Generate report</button>
      </form>
      <p role="status">{message}</p>
      {!rows.length && (
        <p>
          No weekly reports yet. Generate a report or return after Friday’s
          close.
        </p>
      )}
      {rows.map((r) => {
        const data = parse<any>(r.result_json, {});
        return (
          <article className="report" key={r.id}>
            <header>
              <h3>Week of {r.week_start}</h3>
              <span className="pill">
                {r.read_at
                  ? "Read"
                  : r.status === "succeeded"
                    ? "Unread"
                    : r.status}
              </span>
              {r.status === "succeeded" && !r.read_at && (
                <button
                  onClick={async () => {
                    await write(`reports/${r.id}/read`, {});
                    void load();
                  }}
                >
                  Mark read
                </button>
              )}
            </header>
            {r.error && <p className="error">{r.error}</p>}
            {data.breakdown && (
              <div className="breakdown">
                {["completed", "missed", "expected"].map((k) => (
                  <details key={k}>
                    <summary>
                      {k}: {data.breakdown[k].length}
                    </summary>
                    <ul>
                      {data.breakdown[k].map((t: Task) => (
                        <li key={t.id}>{t.title}</li>
                      ))}
                    </ul>
                  </details>
                ))}
              </div>
            )}
            {data.synthesis && (
              <>
                <h4>Combined guidance</h4>
                {data.synthesis.summaries.map((s: any) => (
                  <p key={s.provider}>
                    <strong>{s.provider}: </strong>
                    {s.text}
                  </p>
                ))}
                <ul>
                  {data.synthesis.nextWeek.map((s: string) => (
                    <li key={s}>{s}</li>
                  ))}
                </ul>
              </>
            )}
            {data.reports?.map((r: any) => (
              <details key={r.provider}>
                <summary>{r.provider} report</summary>
                <p>{r.report.summary}</p>
                {["completed", "concerns", "nextWeek"].map((k) => (
                  <div key={k}>
                    <h4>{k === "nextWeek" ? "Next week" : k}</h4>
                    <ul>
                      {r.report[k].map((t: string) => (
                        <li key={t}>{t}</li>
                      ))}
                    </ul>
                  </div>
                ))}
              </details>
            ))}
            {data.errors?.map((e: any) => (
              <p key={e.provider} className="error">
                {e.provider}: {e.error}
              </p>
            ))}
          </article>
        );
      })}
    </Modal>
  );
}
export function Planner() {
  const now = today(),
    [start, setStart] = useState(weekStart(now)),
    [day, setDay] = useState(now),
    [tasks, setTasks] = useState<Task[]>([]),
    [title, setTitle] = useState(""),
    [error, setError] = useState(""),
    [reports, setReports] = useState(false),
    [unread, setUnread] = useState(0),
    [editing, setEditing] = useState<Task | null>(null);
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor),
  );
  const load = () =>
    Promise.all([
      api<Task[]>("tasks").then(setTasks),
      api<Report[]>("reports").then((rows) =>
        setUnread(
          rows.filter((r) => r.status === "succeeded" && !r.read_at).length,
        ),
      ),
    ]).catch((e) => setError(e.message));
  useEffect(() => {
    void load();
    const t = setInterval(load, 10000);
    return () => clearInterval(t);
  }, []);
  const days = Array.from({ length: 7 }, (_, i) => plusDay(start, i)),
    selected = tasks.filter((t) => (t.planned_date ?? now) === day);
  const future = day > now,
    frozen = start <= weekStart(now),
    canAdd = day >= now;
  const change = async (
    t: Task,
    status: Task["board_status"],
    canceled = false,
  ) => {
    setError("");
    try {
      await write(
        `tasks/${t.id}`,
        {
          title: t.title,
          status,
          finished: status === "finished",
          canceled,
          plannedDate: t.planned_date,
        },
        "PUT",
      );
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const drag = (e: DragEndEvent) => {
    if (e.over && columns.some(([id]) => id === e.over?.id)) {
      const task = tasks.find((t) => t.id === e.active.id);
      if (task) void change(task, e.over.id as Task["board_status"]);
    }
  };
  async function add(e: FormEvent) {
    e.preventDefault();
    try {
      await write("tasks", { title, plannedDate: day });
      setTitle("");
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  }
  return (
    <>
      <div className="page-heading">
        <div>
          <h1>A week with intention.</h1>
          <p>Plan the days ahead. Give today’s work your attention.</p>
        </div>
        <button onClick={() => setReports(true)}>
          Weekly Reports{" "}
          {unread > 0 && <span className="badge">{unread} unread</span>}
        </button>
      </div>
      <section className="week">
        <div className="week-controls">
          <button
            aria-label="Previous week"
            onClick={() => {
              const d = plusDay(start, -7);
              setStart(d);
              setDay(d);
            }}
          >
            Previous
          </button>
          <p>
            Week of {start}{" "}
            <span className="muted">
              {frozen
                ? "· Plan frozen Saturday 00:00"
                : "· Editable until Saturday 00:00"}
            </span>
          </p>
          <button
            aria-label="Next week"
            onClick={() => {
              const d = plusDay(start, 7);
              setStart(d);
              setDay(d);
            }}
          >
            Next
          </button>
        </div>
        <div className="day-strip">
          {days.map((d) => (
            <button key={d} aria-pressed={day === d} onClick={() => setDay(d)}>
              <span>
                {new Date(`${d}T12:00Z`).toLocaleDateString("en", {
                  weekday: "short",
                  timeZone: "UTC",
                })}
              </span>
              <strong>{Number(d.slice(-2))}</strong>
              <small>
                {
                  tasks.filter((t) => t.planned_date === d && !t.canceled_at)
                    .length
                }{" "}
                tasks{d === now ? " · Today" : ""}
              </small>
            </button>
          ))}
        </div>
      </section>
      <ErrorMessage message={error} />
      <div className="board-heading">
        <h2>{day === now ? "Today" : day}</h2>
        <p>
          {future
            ? "Pre-plan this day. Progress controls open on the day."
            : day < now
              ? "Past practice, preserved."
              : "Add, cancel, finish, or reopen as the day unfolds."}
        </p>
      </div>
      {canAdd && (
        <form onSubmit={add} className="task-entry">
          <label className="sr-only" htmlFor="task-title">
            Task title
          </label>
          <input
            id="task-title"
            placeholder="Make space for…"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            required
            maxLength={1000}
          />
          <button className="primary">Add task</button>
        </form>
      )}
      <DndContext
        collisionDetection={(args) => {
          const hits = pointerWithin(args);
          return hits.length ? hits : rectIntersection(args);
        }}
        sensors={sensors}
        onDragEnd={drag}
      >
        <div className="kanban">
          {columns.map(([id, label]) => (
            <Column key={id} id={id} title={label}>
              {selected
                .filter((t) => t.board_status === id)
                .map((t) => (
                  <TaskCard
                    key={t.id}
                    task={t}
                    change={change}
                    disabled={day !== now}
                    editable={day === now || (future && !frozen)}
                    edit={() => setEditing(t)}
                  />
                ))}
              {!selected.some((t) => t.board_status === id) && (
                <p className="empty-column">
                  {id === "todo"
                    ? "Room for your next intention."
                    : id === "active"
                      ? "Choose one task to begin."
                      : "Finished work will gather here."}
                </p>
              )}
            </Column>
          ))}
        </div>
      </DndContext>
      {editing && (
        <Modal title="Edit task" close={() => setEditing(null)}>
          <form
            className="stack"
            onSubmit={async (e) => {
              e.preventDefault();
              const form = new FormData(e.currentTarget);
              try {
                await write(
                  `tasks/${editing.id}`,
                  {
                    title: form.get("title"),
                    plannedDate: form.get("plannedDate"),
                    status: editing.board_status,
                    finished: !!editing.finished,
                    canceled: !!editing.canceled_at,
                  },
                  "PUT",
                );
                setEditing(null);
                await load();
              } catch (e) {
                setError((e as Error).message);
              }
            }}
          >
            <label>
              Task title
              <input name="title" defaultValue={editing.title} required />
            </label>
            <label>
              Planned day
              <input
                type="date"
                name="plannedDate"
                defaultValue={editing.planned_date ?? now}
                min={now}
                readOnly={!future || frozen}
                required
              />
            </label>
            <button className="primary">Save task</button>
          </form>
        </Modal>
      )}
      {reports && (
        <Reports
          close={() => {
            setReports(false);
            void load();
          }}
        />
      )}
    </>
  );
}
