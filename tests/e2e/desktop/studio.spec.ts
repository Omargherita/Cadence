import { expect, fixtures, test } from "./electron-harness.js";

test.describe("Piano Studio desktop workflow", () => {
  test.use({ desktopOptions: { providers: "deterministic" } });

  test("sheet-gated Add Piece, MusicXML, manual points, Type-2 rejection, playable MIDI, real analysis, teacher citations, and SQL Server persistence", async ({
    desktop,
    electronApp,
    page,
  }) => {
    await page.getByRole("button", { name: "Piano Studio", exact: true }).click();
    await page.getByRole("button", { name: "Add Piece", exact: true }).click();

    const addDialog = page.getByRole("dialog");
    await addDialog.getByLabel("Title", { exact: true }).fill("Evening study");
    await expect(addDialog.getByRole("button", { name: "Add Piece", exact: true })).toBeDisabled();

    await addDialog.getByLabel("Composer", { exact: true }).fill("Clara Schumann");
    await addDialog.getByLabel("Genre / Type", { exact: true }).fill("Study");
    const musicXml = fixtures.musicxml();
    await addDialog.getByLabel("Sheet music", { exact: true }).setInputFiles({
      name: musicXml.name,
      mimeType: musicXml.mimeType,
      buffer: musicXml.buffer,
    });
    await addDialog.getByRole("button", { name: "Add Piece", exact: true }).click();

    await expect(page.getByRole("heading", { name: "Evening study" })).toBeVisible();
    await expect(page.locator(".score-surface svg").first()).toBeVisible();

    await page.getByRole("button", { name: "Add point", exact: true }).click();
    await page.getByLabel("Practice point").fill("Keep the pulse even");
    await page.getByRole("button", { name: "Save point" }).click();
    await expect(page.getByText("Keep the pulse even")).toBeVisible();
    await page.getByRole("button", { name: "Resolve", exact: true }).click();
    await expect(page.locator(".point.resolved")).toContainText("Keep the pulse even");

    await page.getByRole("button", { name: "Upload take", exact: true }).click();
    const validMidi = fixtures.midi();
    const type2Midi = Buffer.from(validMidi.buffer);
    type2Midi.writeUInt16BE(2, 8);
    await page.getByLabel("Performance file").setInputFiles({
      name: "type2.mid",
      mimeType: "audio/midi",
      buffer: type2Midi,
    });
    await page.getByRole("dialog").getByRole("button", { name: "Upload take", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText("Type 2");

    await page.getByLabel("Performance file").setInputFiles({
      name: validMidi.name,
      mimeType: validMidi.mimeType,
      buffer: validMidi.buffer,
    });
    await page.getByRole("dialog").getByRole("button", { name: "Upload take", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Take 1" })).toBeVisible();

    await page.getByRole("button", { name: "Play MIDI take 1" }).click();
    await expect(page.getByRole("button", { name: "Stop MIDI take 1" })).toBeVisible();
    await page.getByRole("button", { name: "Stop MIDI take 1" }).click();

    const pieces = await desktop.json<{ id: string; title: string }[]>("/api/v2/pieces");
    const piece = pieces.find((entry) => entry.title === "Evening study");
    expect(piece).toBeDefined();
    await expect
      .poll(async () => {
        const practice = await desktop.json<{ takes: { analysis_status: string }[] }>(
          `/api/v2/pieces/${piece!.id}/practice`,
        );
        return practice.takes[0]?.analysis_status;
      }, { timeout: 20_000 })
      .toBe("succeeded");

    await page.getByRole("button", { name: "Consult Master Teacher", exact: true }).click();
    const consultDialog = page.getByRole("dialog");
    await consultDialog.getByRole("button", { name: "Consult Master Teacher", exact: true }).click();
    await expect(consultDialog.getByRole("heading", { name: "Verified citations" })).toBeVisible();
    await expect(consultDialog.getByRole("heading", { name: "Research leads" })).toBeVisible();
    await expect(consultDialog.getByText("Practice in short sections.")).toBeVisible();

    const appUrlBeforeCitation = page.url();
    await electronApp.evaluate(({ shell }) => {
      const original = shell.openExternal.bind(shell);
      const opened: string[] = [];
      (globalThis as Record<string, unknown>).__cadenceTestOpenedUrls = opened;
      (globalThis as Record<string, unknown>).__cadenceTestRestoreOpenExternal = () => {
        shell.openExternal = original;
      };
      shell.openExternal = async (url: string) => {
        opened.push(url);
      };
    });
    try {
      await consultDialog.getByRole("link", { name: "ABRSM Piano Practice Partner" }).click();
      await expect
        .poll(() => electronApp.evaluate(() => (globalThis as Record<string, unknown>).__cadenceTestOpenedUrls))
        .toEqual(["https://www.abrsm.org/en-eg/for-learners/apps-and-practice-tools/piano-practice-partner"]);
      expect(page.url()).toBe(appUrlBeforeCitation);
    } finally {
      await electronApp.evaluate(() => {
        const restore = (globalThis as Record<string, unknown>).__cadenceTestRestoreOpenExternal as
          | (() => void)
          | undefined;
        restore?.();
        delete (globalThis as Record<string, unknown>).__cadenceTestOpenedUrls;
        delete (globalThis as Record<string, unknown>).__cadenceTestRestoreOpenExternal;
      });
    }

    await consultDialog.getByRole("button", { name: "Close", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Master Teacher consultation" }).first()).toBeVisible();

    const restartedPage = await desktop.restart({ providers: "deterministic" });
    await restartedPage.getByRole("button", { name: "Piano Studio", exact: true }).click();
    await restartedPage.getByRole("button", { name: /Evening study/ }).click();
    await expect(restartedPage.getByText("Keep the pulse even")).toBeVisible();
    await expect(restartedPage.getByRole("heading", { name: "Take 1" })).toBeVisible();
    await expect(restartedPage.getByText(/Full piece · succeeded/)).toBeVisible();
    await expect(restartedPage.getByRole("heading", { name: "Master Teacher consultation" }).first()).toBeVisible();
  });
  test("practice streak, learned MusicXML spot, tips and snoozed coaching survive restart", async ({ desktop, page }) => {
    await desktop.seedPiece("Morning study", fixtures.musicxml());

    async function checkStreak(current: typeof page) {
      const banner = current.locator(".streak-banner");
      await expect(banner.getByRole("heading")).toHaveText("1-day practice streak");
      await expect(banner).toContainText("Longest streak · 1 day");
      await expect(banner).toContainText("2 days left");
      await expect(banner.getByRole("status")).toHaveText("Practiced today");
    }

    async function checkProgress(current: typeof page) {
      const progress = current.locator(".progress-card");
      await expect(progress.locator("h2")).toHaveText("Section A · m.1");
      await expect(progress.locator(".learned-list span")).toHaveText("Section A · m.1");
      await expect(progress.locator(".spot-tips-grid strong")).toHaveText([
        "Fingering", "Timing", "Pedal", "Hand coordination",
      ]);
      await expect(progress.locator(".spot-tips-grid p")).toHaveText([
        "Plan finger changes in measure 1.", "Count measure 1 aloud.",
        "Try measure 1 without pedal.", "Rehearse each hand separately.",
      ]);
    }

    await page.getByRole("button", { name: "Piano Studio", exact: true }).click();
    await expect(page.locator(".streak-banner h2")).toHaveText("0-day practice streak");
    await page.getByRole("button", { name: "Log practice today" }).click();
    await checkStreak(page);

    const piece = page.getByRole("button", { name: /Morning study/ });
    await piece.click();
    await expect(page.locator(".score-surface svg").first()).toBeVisible();
    const panels = page.locator(".progress-card, .score-panel, .points-panel");
    await expect(panels).toHaveCount(3);
    await expect(panels.first()).toHaveClass(/progress-card/);
    await page.getByRole("button", { name: "Set progress" }).click();
    await page.getByLabel("Current section").fill("Section A");
    await page.getByLabel("First measure").fill("1");
    await page.getByLabel("Last measure").fill("1");
    await page.getByRole("button", { name: "Save progress" }).click();
    await page.getByRole("button", { name: "Mark learned" }).click();
    await expect(page.locator(".learned-list")).toContainText("Section A");
    await page.getByRole("button", { name: "Refresh tips" }).click();
    await checkProgress(page);

    const points = ["Keep the pulse even", "Synchronize both hands"];
    for (const point of points) {
      await page.getByRole("button", { name: "Add point" }).click();
      await page.getByLabel("Practice point").fill(point);
      await page.getByRole("button", { name: "Save point" }).click();
      await expect(page.locator(".points-panel").getByText(point)).toBeVisible();
    }
    await expect(page.locator(".point.open")).toHaveCount(2);

    const back = page.getByRole("button", { name: "Back to repertoire" });
    await back.click();
    await piece.click();
    const card = page.locator(".coach-card");
    await expect(card).toHaveCount(1);
    await expect(card.locator("p")).toHaveText("Slow repetitions help you hear uneven attacks.");
    await expect(card.locator("h3")).toHaveText("Pulse check · 3 min");
    await expect(card.locator("li")).toHaveText(["Tap a steady beat.", "Play three times without losing the beat."]);
    const dismissed = page.waitForResponse("**/practice-sessions/*/respond");
    await card.getByRole("button", { name: "Dismiss" }).click();
    expect((await dismissed).ok()).toBeTruthy();
    await expect(card).toHaveCount(0);

    await back.click();
    await piece.click();
    await expect(card).toHaveCount(1);
    const snoozed = await card.locator("blockquote").innerText();
    const quotes = points.map((point) => `“${point}”`);
    expect(quotes).toContain(snoozed);
    await card.getByRole("button", { name: "Snooze" }).click();
    await expect(card).toHaveCount(0);

    const restarted = await desktop.restart({ providers: "deterministic" });
    await restarted.getByRole("button", { name: "Piano Studio", exact: true }).click();
    await checkStreak(restarted);
    await restarted.getByRole("button", { name: /Morning study/ }).click();
    await checkProgress(restarted);
    await expect(restarted.locator(".coach-card blockquote")).toHaveText(quotes.filter((quote) => quote !== snoozed));
  });
});

test.describe("Piano Studio repertoire & MXL desktop workflow", () => {
  test.use({ desktopOptions: { providers: "disabled" } });

  test("MXL notation loads and repertoire groups by composer or type across restart", async ({ desktop, page }) => {
    await desktop.seedPiece("Compressed study", await fixtures.mxl(), {
      composer: "Clara Schumann",
      genre: "Study",
    });

    await page.getByRole("button", { name: "Piano Studio", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Clara Schumann" })).toBeVisible();
    await page.getByLabel("Group by").selectOption("genre");
    await expect(page.getByRole("heading", { name: "Study", exact: true })).toBeVisible();
    await page.getByRole("button", { name: /Compressed study/ }).click();
    await expect(page.locator(".score-surface svg").first()).toBeVisible();
    await page.getByRole("button", { name: "Back to repertoire" }).click();
    await expect(page.getByRole("heading", { name: "Repertoire" })).toBeVisible();
    await expect(page.getByRole("button", { name: /Compressed study/ })).toBeVisible();

    const restartedPage = await desktop.restart({ providers: "disabled" });
    await restartedPage.getByRole("button", { name: "Piano Studio", exact: true }).click();
    await expect(restartedPage.getByRole("heading", { name: "Clara Schumann" })).toBeVisible();
    await restartedPage.getByRole("button", { name: /Compressed study/ }).click();
    await expect(restartedPage.locator(".score-surface svg").first()).toBeVisible();
  });
});
