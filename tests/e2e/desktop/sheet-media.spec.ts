import { expect, fixtures, test } from "./electron-harness.js";

test.describe("Sheet viewer & media desktop workflow", () => {
  test.use({ desktopOptions: { providers: "disabled" } });

  test("piece changes reset PDF pages and ignore delayed media and preview responses", async ({ desktop, page }) => {
    const firstCreated = await desktop.seedPiece("Six page score", fixtures.pdf(6));
    const secondCreated = await desktop.seedPiece("Two page score", fixtures.pdf(2));
    const first = await desktop.json<{ id: string; sheet_asset_id: string }>(`/api/v2/pieces/${firstCreated.id}`);
    const second = await desktop.json<{ id: string; sheet_asset_id: string }>(`/api/v2/pieces/${secondCreated.id}`);

    let selected = first;
    let hold = false;
    let release!: () => void;
    const delayed = new Promise<void>((resolve) => {
      release = resolve;
    });
    let previewRead!: () => void;
    let previewWrite!: () => void;
    let mediaRead!: () => void;
    const readStarted = new Promise<void>((resolve) => {
      previewRead = resolve;
    });
    const writeStarted = new Promise<void>((resolve) => {
      previewWrite = resolve;
    });
    const mediaStarted = new Promise<void>((resolve) => {
      mediaRead = resolve;
    });

    // Keep the workspace mounted while its piece prop changes, exercising the
    // viewer's reset itself rather than a reset caused by leaving the workspace.
    await page.route(`**/api/v2/pieces/${first.id}`, (route) => route.fulfill({ json: selected }));
    await page.route(`**/api/v2/pieces/${first.id}/previews`, async (route) => {
      if (hold) {
        if (route.request().method() === "POST") previewWrite();
        else previewRead();
        await delayed;
      }
      await route.fulfill(
        route.request().method() === "POST"
          ? { status: 500, json: { error: "Old preview request failed" } }
          : { json: [1, 6].map((page_number) => ({ page_number, state: "ready" })) },
      );
    });
    await page.route(`**/api/v2/pieces/${second.id}/previews`, (route) => route.fulfill({ json: [] }));
    await page.route(`**/api/v2/media/${first.sheet_asset_id}`, async (route) => {
      if (!hold) return route.continue();
      mediaRead();
      await delayed;
      await route.fulfill({ status: 500, body: "Old score failed" }).catch(() => {});
    });

    await page.getByRole("button", { name: "Piano Studio", exact: true }).click();
    await page.getByRole("button", { name: /Six page score/ }).click();

    const panel = page.locator(".score-panel");
    async function rendered(pageNumber: number) {
      await expect(page.getByLabel("Score page", { exact: true })).toHaveValue(String(pageNumber));
      const canvas = page.locator(`canvas[aria-label="Score page ${pageNumber}"]`);
      await expect(canvas).toBeVisible();
      await expect(panel.getByRole("status")).toHaveCount(0);
      await expect.poll(() => canvas.evaluate((node) => (node as HTMLCanvasElement).width)).toBeGreaterThan(0);
      expect(
        await canvas.evaluate((node) =>
          Array.from((node as HTMLCanvasElement).getContext("2d")!.getImageData(1, 1, 1, 1).data),
        ),
      ).toEqual([255, 255, 255, 255]);
      await expect(panel.getByRole("alert")).toHaveCount(0);
    }

    await page.getByLabel("Score page", { exact: true }).selectOption("6");
    await rendered(6);
    await expect(panel).toContainText("Page 6 preview ready");

    hold = true;
    await page.getByLabel("Score page", { exact: true }).selectOption("5");
    await page.getByRole("button", { name: "Load page preview" }).click();
    await Promise.all([readStarted, writeStarted, mediaStarted]);

    selected = second;
    await expect(page.getByRole("heading", { name: "Two page score" })).toBeVisible({ timeout: 10_000 });
    await rendered(1);
    await expect(panel).toContainText("Page 1 preview not generated");
    await expect(page.getByRole("button", { name: "Load page preview" })).toBeVisible();

    const staleRead = page.waitForResponse(
      (response) => response.url().endsWith(`/pieces/${first.id}/previews`) && response.request().method() === "GET",
    );
    const staleWrite = page.waitForResponse(
      (response) => response.url().endsWith(`/pieces/${first.id}/previews`) && response.request().method() === "POST",
    );
    release();
    await Promise.all([staleRead, staleWrite]);
    await rendered(1);
    await expect(panel).toContainText("Page 1 preview not generated");
    await expect(panel).not.toContainText("Old preview request failed");

    hold = false;
    selected = first;
    await expect(page.getByRole("heading", { name: "Six page score" })).toBeVisible({ timeout: 10_000 });
    await rendered(1);
    await expect(panel).toContainText("Page 1 preview ready");
    await expect(page.getByRole("button", { name: "Load page preview" })).toHaveCount(0);
  });

  test("preview request errors are ignored after changing the PDF page", async ({ desktop, page }) => {
    const piece = await desktop.seedPiece("Preview request study", fixtures.pdf(6));
    let release!: () => void;
    let started!: () => void;
    const delayed = new Promise<void>((resolve) => {
      release = resolve;
    });
    const requested = new Promise<void>((resolve) => {
      started = resolve;
    });

    await page.route(`**/api/v2/pieces/${piece.id}/previews`, async (route) => {
      if (route.request().method() === "GET") return route.fulfill({ json: [] });
      if (route.request().postDataJSON().pages[0] === 6) {
        started();
        await delayed;
      }
      await route.fulfill({ status: 500, json: { error: "Preview request failed" } });
    });

    await page.getByRole("button", { name: "Piano Studio", exact: true }).click();
    await page.getByRole("button", { name: /Preview request study/ }).click();

    const selector = page.getByLabel("Score page", { exact: true });
    const panel = page.locator(".score-panel");
    await selector.selectOption("6");
    await page.getByRole("button", { name: "Load page preview" }).click();
    await requested;
    await selector.selectOption("1");
    await expect(panel.getByRole("status")).toHaveCount(0);

    const settled = page.waitForResponse(
      (response) => response.url().endsWith("/previews") && response.request().method() === "POST",
    );
    release();
    await settled;

    await expect
      .poll(() =>
        page.evaluate(async () => {
          await fetch("/api/v2/health");
          return document.querySelector(".score-panel [role=alert]")?.textContent ?? "";
        }),
      )
      .toBe("");
    await expect(selector).toHaveValue("1");

    // Current-page failures still appear, proving the guard does not hide all errors.
    await page.getByRole("button", { name: "Load page preview" }).click();
    await expect(panel.getByRole("alert")).toHaveText("Preview request failed");
  });

  test("MP3 upload uses native playable audio and image sheet viewer", async ({ desktop, page }) => {
    await desktop.seedPiece("Image score", await fixtures.png());
    const mp3 = await fixtures.mp3(desktop.paths.root);

    await page.getByRole("button", { name: "Piano Studio", exact: true }).click();
    await page.getByRole("button", { name: /Image score/ }).click();

    const sheetImage = page.getByRole("img", { name: "Sheet music for Image score" });
    await expect(sheetImage).toBeVisible();
    await expect.poll(() => sheetImage.evaluate((node) => (node as HTMLImageElement).naturalWidth)).toBe(100);

    await page.getByRole("button", { name: "Upload take", exact: true }).click();
    await page.getByLabel("Performance file").setInputFiles({
      name: mp3.name,
      mimeType: mp3.mimeType,
      buffer: mp3.buffer,
    });
    await page.getByRole("dialog").getByRole("button", { name: "Upload take", exact: true }).click();

    const player = page.getByLabel("Take 1 playback");
    await expect(player).toBeVisible();
    await player.evaluate(async (node) => {
      await (node as HTMLAudioElement).play();
    });
    await expect.poll(() => player.evaluate((node) => (node as HTMLAudioElement).duration)).toBeGreaterThan(1);
  });
});
