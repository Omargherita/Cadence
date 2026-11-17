import { z } from "zod";

export class HttpError extends Error {
  constructor(public statusCode: number, message: string) {
    super(message);
    this.name = "HttpError";
  }
}

// Legacy services throw plain Error for these explicit validation/state rules.
// Keep this list exact: infrastructure and programming failures must stay private.
const badRequests = new Set([
  "Invalid planned date",
  "Past days cannot be edited",
  "The weekly plan is frozen; cancel or reopen today's task instead",
  "The weekly plan is frozen at Saturday 00:00 Asia/Amman",
  "Future days can be planned; progress changes are available on the day",
  "Attach PDF, MusicXML/MXL, or a score image before adding a piece",
  "Invalid PDF",
  "Unsupported sheet format",
  "Invalid PDF page count",
  "Invalid sheet image",
  "Invalid preview pages",
  "Unsafe XML",
  "Invalid XML",
  "Unsafe ZIP path",
  "Score archive too large",
  "MXL container missing",
  "Invalid MXL root",
  "MXL score missing",
  "Only partwise MusicXML is supported",
  "Invalid score part",
  "Invalid score divisions",
  "Invalid score timing",
  "Invalid score pitch",
  "Incomplete MusicXML measures",
  "Week must start on Saturday",
  "Week has not started",
  "Baseline is frozen at week start",
  "Codex visual inspection unavailable",
  "No configured teacher providers",
]);

export function classifyHttpError(error: unknown): { statusCode: number; message: string } {
  if (error instanceof z.ZodError)
    return { statusCode: 400, message: error.message };
  if (typeof error === "object" && error !== null) {
    const { statusCode, message } = error as { statusCode?: unknown; message?: unknown };
    if (typeof statusCode === "number" && Number.isInteger(statusCode) &&
        statusCode >= 400 && statusCode < 500 && typeof message === "string")
      return { statusCode, message };
  }
  if (error instanceof Error) {
    const status = (error as Error & { statusCode?: unknown }).statusCode;
    // Never reinterpret server-status errors or errors from FS/SQL Server/subclasses.
    if (
      status === undefined &&
      error.constructor === Error &&
      !("code" in error) &&
      !("number" in error) &&
      !("state" in error) &&
      !("class" in error)
    ) {
      if (error.message === "Piece not found" || error.message === "Take not found")
        return { statusCode: 404, message: error.message };
      if (badRequests.has(error.message)) return { statusCode: 400, message: error.message };
    }
  }
  return { statusCode: 500, message: "Internal server error" };
}
