export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set("X-Cadence-Client-Version", "2");
  if (init.body && !(init.body instanceof FormData))
    headers.set("Content-Type", "application/json");
  const response = await fetch(`/api/v2/${path}`, {
    ...init,
    headers,
    cache: "no-store",
  });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(
      response.status === 410
        ? "Reload Cadence to continue."
        : (data.error ?? `Request failed (${response.status})`),
    );
  }
  return response.status === 204 ? (undefined as T) : response.json();
}
export const write = <T>(path: string, body: unknown, method = "POST") =>
  api<T>(path, { method, body: JSON.stringify(body) });
export type Task = {
  id: string;
  title: string;
  finished: number;
  canceled_at: string | null;
  planned_date: string | null;
  board_status: "todo" | "active" | "finished";
};
export type Piece = {
  id: string;
  title: string;
  composer: string;
  genre: string;
  file_type: string;
  sheet_asset_id: string;
  page_count: number;
  total_measures: number;
  preview_status: string;
};
export type Point = {
  id: string;
  category: string;
  facet: string;
  text: string;
  status: string;
  version: number;
};
export type Take = {
  id: string;
  take_number: number;
  file_type: string;
  asset_id: string;
  passage_json: string;
  analysis_status: string;
  comparability: string | null;
  telemetry_json: string | null;
  analysis_json: string | null;
  score_coverage: string;
  applied_reason: string;
  conflict_notes_json: string;
  created_at: string;
  error: string | null;
};
export type Teacher = {
  summary: string;
  score_coverage: string;
  observations: { text: string; basis: string }[];
  references: {
    id: string;
    title: string;
    claim: string;
    verified: boolean;
    sourceUrl: string;
  }[];
};
export type Report = {
  id: string;
  week_start: string;
  status: string;
  read_at: string | null;
  error: string | null;
  result_json: string | null;
};
export function parse<T>(value: string | null, fallback: T): T {
  try {
    return value ? JSON.parse(value) : fallback;
  } catch {
    return fallback;
  }
}
export function today() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Amman",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}
export function plusDay(date: string, amount: number) {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + amount);
  return d.toISOString().slice(0, 10);
}
export function weekStart(date: string) {
  const d = new Date(`${date}T12:00:00Z`);
  return plusDay(date, -((d.getUTCDay() + 1) % 7));
}
