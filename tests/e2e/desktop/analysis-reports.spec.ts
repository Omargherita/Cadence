import { expect, fixtures, test } from "./electron-harness.js";

function encodeVarLen(value: number): number[] {
  const bytes = [value & 0x7f];
  for (let v = value >> 7; v > 0; v >>= 7) bytes.unshift((v & 0x7f) | 0x80);
  return bytes;
}

/** Build a Type-0 SMF MIDI with 6 notes, >= 8 beats, >= 3s duration, and uneven spacing so TakeWorker + analyze.py reach full comparability and timing eligibility. */
function buildTimingMidiFixture() {
  const notes = [60, 62, 64, 65, 67, 69];
  const gapsAfterOff = [120, 960, 120, 960, 120];
  const trackEvents: number[] = [];
  notes.forEach((pitch, index) => {
    const startDelta = index === 0 ? 0 : gapsAfterOff[index - 1]!;
    const holdTicks = index === notes.length - 1 ? 960 : 240;
    trackEvents.push(...encodeVarLen(startDelta), 0x90, pitch, 0x40);
    trackEvents.push(...encodeVarLen(holdTicks), 0x80, pitch, 0x00);
  });
  trackEvents.push(0x00, 0xff, 0x2f, 0x00);

  const header = Buffer.from([
    0x4d, 0x54, 0x68, 0x64,
    0x00, 0x00, 0x00, 0x06,
    0x00, 0x00,
    0x00, 0x01,
    0x01, 0xe0, // 480 TPQN (120 BPM default -> 0.5s/beat)
  ]);
  const trackHeader = Buffer.alloc(8);
  trackHeader.write("MTrk", 0, "ascii");
  trackHeader.writeUInt32BE(trackEvents.length, 4);
  return {
    name: "take.mid",
    mimeType: "audio/midi",
    buffer: Buffer.concat([header, trackHeader, Buffer.from(trackEvents)]),
  };
}

test.describe("Packaged analysis & weekly reports desktop workflow", () => {
  test.describe("TakeWorker & packaged analyzer", () => {
    test.use({
      desktopOptions: {
        providers: "deterministic",
        providerResponses: {
          teacher: {
            summary: "Focus on steady subdivisions.",
            observations: [
              { text: "Timing drifted near the cadence.", basis: "telemetry", metric: "ioiCv" },
            ],
            references: [
              { id: "abrsm-hands-separate", claim: "Practice separate hands" },
            ],
            mutations: [
              {
                action: "add",
                category: "Timing & Rhythm",
                facet: "timing",
                text: "Subdivide eighth notes steadily",
              },
              {
                action: "add",
                category: "Timing & Rhythm",
                facet: "timing",
                text: "Duplicate open timing facet should warn",
              },
            ],
          },
        },
      },
    });

    test("TakeWorker runs packaged analyzer.py, commits baseline/full telemetry, applies teacher point mutations and conflict warnings, and persists across restart", async ({
      desktop,
      page,
    }) => {
      const piece = await desktop.seedPiece("Sonatina study", fixtures.musicxml());

      await page.getByRole("button", { name: "Piano Studio", exact: true }).click();
      await page.getByRole("button", { name: /Sonatina study/ }).click();

      const validMidi = buildTimingMidiFixture();
      // Take 1 establishes the baseline for the Full piece passage.
      await page.getByRole("button", { name: "Upload take", exact: true }).click();
      await page.getByLabel("Performance file").setInputFiles({
        name: "take1.mid",
        mimeType: validMidi.mimeType,
        buffer: validMidi.buffer,
      });
      await page.getByRole("dialog").getByRole("button", { name: "Upload take", exact: true }).click();
      await expect(page.getByRole("heading", { name: "Take 1" })).toBeVisible();

      await expect
        .poll(
          async () => {
            const practice = await desktop.json<{
              takes: { take_number: number; analysis_status: string; comparability: string | null }[];
            }>(`/api/v2/pieces/${piece.id}/practice`);
            return practice.takes.find((t) => t.take_number === 1)?.analysis_status;
          },
          { timeout: 25_000 },
        )
        .toBe("succeeded");

      // Take 2 compares against Take 1, achieves full comparability, applies the point mutation, and records the conflict warning.
      await page.getByRole("button", { name: "Upload take", exact: true }).click();
      await page.getByLabel("Performance file").setInputFiles({
        name: "take2.mid",
        mimeType: validMidi.mimeType,
        buffer: validMidi.buffer,
      });
      await page.getByRole("dialog").getByRole("button", { name: "Upload take", exact: true }).click();
      await expect(page.getByRole("heading", { name: "Take 2" })).toBeVisible();

      await expect
        .poll(
          async () => {
            const practice = await desktop.json<{
              takes: {
                take_number: number;
                analysis_status: string;
                comparability: string | null;
                applied_to_points: number;
                applied_reason: string;
                conflict_notes_json: string;
              }[];
            }>(`/api/v2/pieces/${piece.id}/practice`);
            return practice.takes.find((t) => t.take_number === 2);
          },
          { timeout: 25_000 },
        )
        .toMatchObject({
          analysis_status: "succeeded",
          comparability: "full",
          applied_to_points: 1,
          applied_reason: "applied",
        });

      await expect(page.getByText("Subdivide eighth notes steadily")).toBeVisible({ timeout: 10_000 });
      await expect(page.getByRole("heading", { name: "Take 2 MIDI" })).toBeVisible();
      await expect(page.getByText(/Full piece · succeeded · full/)).toBeVisible();

      const conflicts = page.locator("details", { hasText: "Take conflicts and superseded feedback" });
      await expect(conflicts).toBeVisible();
      await conflicts.locator("summary").click();
      await expect(conflicts).toContainText("Take 2: applied.");
      await expect(conflicts).toContainText("existing_open:timing");

      const restartedPage = await desktop.restart({ providers: "deterministic" });
      await restartedPage.getByRole("button", { name: "Piano Studio", exact: true }).click();
      await restartedPage.getByRole("button", { name: /Sonatina study/ }).click();
      await expect(restartedPage.getByText("Subdivide eighth notes steadily")).toBeVisible();
      await expect(restartedPage.getByText(/Full piece · succeeded · full/)).toBeVisible();
      const persistedConflicts = restartedPage.locator("details", {
        hasText: "Take conflicts and superseded feedback",
      });
      await persistedConflicts.locator("summary").click();
      await expect(persistedConflicts).toContainText("existing_open:timing");
    });
  });

  test.describe("Weekly reports", () => {
    test.use({
      desktopOptions: {
        providers: "deterministic",
      },
    });

    test("weekly report unread inbox, attributed synthesis, breakdown, manual trigger, and SQL Server persistence", async ({
      desktop,
      page,
    }) => {
      await expect(page.getByRole("heading", { name: "A week with intention" })).toBeVisible();

      await page.getByLabel("Task title").fill("Finish Chopin nocturne");
      await page.getByRole("button", { name: "Add task", exact: true }).click();
      await expect(page.getByTestId("column-todo")).toContainText("Finish Chopin nocturne");

      await page.getByLabel("Status for Finish Chopin nocturne").selectOption("finished");
      await expect(page.getByTestId("column-finished")).toContainText("Finish Chopin nocturne");

      const currentWeek = await desktop.json<{ weekStart: string }>("/api/v2/weeks/current");
      const queued = await desktop.json<{ id: string | null }>("/api/v2/reports", {
        method: "POST",
        json: { weekStart: currentWeek.weekStart },
      });
      expect(queued.id).toBeTruthy();

      await expect
        .poll(
          async () => {
            const reports = await desktop.json<{ id: string; status: string }[]>("/api/v2/reports");
            return reports.find((r) => r.id === queued.id)?.status;
          },
          { timeout: 25_000 },
        )
        .toBe("succeeded");

      await expect(page.getByRole("button", { name: /Weekly Reports 1 unread/ })).toBeVisible({ timeout: 15_000 });
      await page.getByRole("button", { name: /Weekly Reports 1 unread/ }).click();

      const dialog = page.getByRole("dialog");
      const previousWeek = await dialog.getByLabel("Week starting Saturday").inputValue();
      await expect(dialog.getByRole("heading", { name: "Combined guidance" })).toBeVisible();
      await expect(dialog.getByText("codex:")).toBeVisible();
      await expect(dialog.getByText("antigravity:")).toBeVisible();
      await expect(dialog.getByText("opencode:")).toBeVisible();
      await expect(dialog.getByText("completed: 1", { exact: true })).toBeVisible();

      await dialog.getByRole("button", { name: "Mark read" }).click();
      await expect(dialog.getByText("Read", { exact: true })).toBeVisible();

      // Default form value generates a manual report for the previous week.
      await dialog.getByRole("button", { name: "Generate report" }).click();
      await expect(dialog.getByRole("status")).toContainText("Report queued");

      await expect
        .poll(
          async () => {
            const reports = await desktop.json<{ status: string }[]>("/api/v2/reports");
            return reports.length >= 2 && reports.every((r) => r.status === "succeeded");
          },
          { timeout: 25_000 },
        )
        .toBe(true);

      const restartedPage = await desktop.restart({ providers: "deterministic" });
      await expect
        .poll(
          async () => {
            const reports = await desktop.json<{ status: string }[]>("/api/v2/reports");
            return reports.length >= 2 && reports.every((r) => r.status === "succeeded");
          },
          { timeout: 25_000 },
        )
        .toBe(true);

      const persistedReports = await desktop.json<{ week_start: string; read_at: string | null }[]>("/api/v2/reports");
      const unreadCount = persistedReports.filter((r) => !r.read_at).length;
      expect(unreadCount).toBeGreaterThanOrEqual(1);

      await restartedPage.getByRole("button", { name: new RegExp(`Weekly Reports ${unreadCount} unread`) }).click();
      const persistedDialog = restartedPage.getByRole("dialog");
      const currentReport = persistedDialog.locator("article.report").filter({ hasText: `Week of ${currentWeek.weekStart}` });
      await expect(currentReport).toHaveCount(1);
      await expect(currentReport.getByText("Read", { exact: true })).toBeVisible();
      await expect(currentReport.getByText("completed: 1", { exact: true })).toBeVisible();

      const previousReport = persistedDialog.locator("article.report").filter({ hasText: `Week of ${previousWeek}` }).first();
      await expect(previousReport.getByText("Unread", { exact: true })).toBeVisible();
    });
  });
});
