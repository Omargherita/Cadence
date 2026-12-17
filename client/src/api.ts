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
    throw new ApiError(
      response.status,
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
  progress_summary?: PieceProgressSummary | null;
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

import type {
  LearnedRange,
  Passage,
  PieceProgress,
  PieceProgressInput,
  PieceProgressSummary,
  PracticeSession,
  ProactiveSuggestion,
  PracticeStreak,
  SpotTips,
} from "../../shared/types";
export type {
  LearnedRange,
  PieceProgress,
  PieceProgressInput,
  PieceProgressSummary,
  PracticeSession,
  PracticeStreak,
  SpotTips,
};
export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
export type PieceProgressResponse = {
  progress: PieceProgress;
  stats: {
    learnedMeasureCount: number;
    totalMeasures: number;
    percentComplete: number | null;
  };
  tips: SpotTips;
  suggestedStart?: Passage;
};
export const studioApi = {
  streak: () => api<PracticeStreak>("studio/streak"),
  log: (input: { pieceId?: string; note?: string }) =>
    write<PracticeStreak>("studio/practice-log", input),
  progress: (id: string) => api<PieceProgressResponse>(`pieces/${id}/progress`),
  save: (id: string, input: PieceProgressInput) =>
    write<PieceProgressResponse>(`pieces/${id}/progress`, input, "PUT"),
  tips: (id: string) => write<SpotTips>(`pieces/${id}/progress/tips`, {}),
  start: (id: string, sessionId: string) =>
    write<{ session: PracticeSession; suggestion: ProactiveSuggestion | null }>(
      `pieces/${id}/practice-sessions`,
      { sessionId },
    ).then((r) => r.session),
  respond: (id: string, action: "dismiss" | "snooze", days?: 1 | 3 | 7) =>
    write<{ session: PracticeSession }>(`practice-sessions/${id}/respond`, {
      action,
      days,
    }),
  complete: (id: string, sessionId?: string) =>
    write<{ streak: PracticeStreak }>(`points/${id}/coaching/complete`, {
      sessionId,
    }),
};
