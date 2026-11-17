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
