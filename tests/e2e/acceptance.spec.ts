import { test, expect } from "@playwright/test";
import { pdf, xml } from "../helpers.js";
const headers = { "X-Cadence-Client-Version": "2" };
const midi = Buffer.from(
  "4d546864000000060000000101e04d54726b0000000d00903c408760803c0000ff2f00",
  "hex",
);
test.beforeEach(async ({ request }) => {
  await request.post("/__test/reset");
  await request.post("/__test/legacy", { data: { enabled: false } });
});
test("Kanban pre-planning, pointer drag, day-of cancel and reopen", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByLabel("Task title").fill("Scales before breakfast");
  await page.getByRole("button", { name: "Add task", exact: true }).click();
  await page.getByTestId("column-active").scrollIntoViewIfNeeded();
  const handle = page.getByRole("button", {
      name: "Drag Scales before breakfast",
    }),
    box = await handle.boundingBox(),
    target = await page.getByTestId("column-active").boundingBox();
  await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
  await page.mouse.down();
  await page.mouse.move(target!.x + target!.width / 2, target!.y + 100, {
    steps: 15,
  });
  await page.mouse.up();
  await expect(page.getByTestId("column-active")).toContainText(
    "Scales before breakfast",
  );
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.getByText("Canceled", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Reopen", exact: true }).click();
  await expect(page.getByTestId("column-todo")).toContainText(
    "Scales before breakfast",
  );
  await page.getByRole("button", { name: "Next week" }).click();
  await page.getByLabel("Task title").fill("Plan next study");
  await page.getByRole("button", { name: "Add task", exact: true }).click();
  await expect(page.getByTestId("column-todo")).toContainText(
    "Plan next study",
  );
  await expect(page.getByLabel("Status for Plan next study")).toBeDisabled();
  await page.getByRole("button", { name: "Edit task", exact: true }).click();
  await page.getByRole("dialog").getByLabel("Task title").fill("Edited study");
  await page.getByRole("button", { name: "Save task" }).click();
  await expect(page.getByTestId("column-todo")).toContainText("Edited study");
});
test("sheet-gated Add Piece, MusicXML, manual points, Type-2 rejection, playable MIDI, teacher citations and log", async ({
  page,
  request,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Piano Studio", exact: true }).click();
  await page.getByRole("button", { name: "Add Piece", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Title", { exact: true }).fill("Evening study");
  await expect(
    dialog.getByRole("button", { name: "Add Piece", exact: true }),
  ).toBeDisabled();
  await dialog.getByLabel("Composer", { exact: true }).fill("Clara Schumann");
  await dialog.getByLabel("Genre / Type", { exact: true }).fill("Study");
  await dialog.getByLabel("Sheet music", { exact: true }).setInputFiles({
    name: "score.musicxml",
    mimeType: "application/xml",
    buffer: xml,
  });
  await dialog.getByRole("button", { name: "Add Piece", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Evening study" }),
  ).toBeVisible();
  await expect(page.locator(".score-surface svg").first()).toBeVisible();
  await page.getByRole("button", { name: "Add point", exact: true }).click();
  await page.getByLabel("Practice point").fill("Keep the pulse even");
  await page.getByRole("button", { name: "Save point" }).click();
  await expect(page.getByText("Keep the pulse even")).toBeVisible();
  await page.getByRole("button", { name: "Resolve", exact: true }).click();
  await expect(page.locator(".point.resolved")).toContainText(
    "Keep the pulse even",
  );
  await page.getByRole("button", { name: "Upload take", exact: true }).click();
  const bad = Buffer.from(midi);
  bad.writeUInt16BE(2, 8);
  await page
    .getByLabel("Performance file")
    .setInputFiles({ name: "type2.mid", mimeType: "audio/midi", buffer: bad });
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Upload take", exact: true })
    .click();
  await expect(page.getByRole("alert")).toContainText("Type 2");
  await page
    .getByLabel("Performance file")
    .setInputFiles({ name: "take.mid", mimeType: "audio/midi", buffer: midi });
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Upload take", exact: true })
    .click();
  await expect(page.getByRole("heading", { name: "Take 1" })).toBeVisible();
  await page.getByRole("button", { name: "Play MIDI take 1" }).click();
  await expect(
    page.getByRole("button", { name: "Stop MIDI take 1" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Stop MIDI take 1" }).click();
  await request.post("/__test/finish-takes");
  await page
    .getByRole("button", { name: "Consult Master Teacher", exact: true })
    .click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Consult Master Teacher", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Verified citations" }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Research leads" }),
  ).toBeVisible();
  await expect(
    page.getByRole("dialog").getByText("Practice in short sections."),
  ).toBeVisible();
  await page.getByRole("button", { name: "Close", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Master Teacher consultation" }),
  ).toBeVisible();
});
test("piece changes reset PDF pages and ignore delayed media and preview responses", async ({
  page,
  request,
}) => {
  async function create(title: string, count: number) {
    const response = await request.post("/api/v2/pieces", {
      headers,
      multipart: {
        title,
        file: { name: "score.pdf", mimeType: "application/pdf", buffer: pdf(count) },
      },
    });
    expect(response.status()).toBe(201);
    return response.json();
  }
  const first = await create("Six page score", 6);
  const second = await create("Two page score", 2);
  let selected = first, hold = false;
  let release!: () => void;
  const delayed = new Promise<void>((resolve) => { release = resolve; });
  let previewRead!: () => void, previewWrite!: () => void, mediaRead!: () => void;
  const readStarted = new Promise<void>((resolve) => { previewRead = resolve; });
  const writeStarted = new Promise<void>((resolve) => { previewWrite = resolve; });
  const mediaStarted = new Promise<void>((resolve) => { mediaRead = resolve; });
  // Keep the workspace mounted while its piece prop changes, exercising the
  // viewer's reset itself rather than a reset caused by leaving the workspace.
  await page.route(`**/api/v2/pieces/${first.id}`, (route) =>
    route.fulfill({ json: selected }),
  );
  await page.route(`**/api/v2/pieces/${first.id}/previews`, async (route) => {
    if (hold) {
      if (route.request().method() === "POST") previewWrite();
      else previewRead();
      await delayed;
    }
    await route.fulfill(route.request().method() === "POST"
      ? { status: 500, json: { error: "Old preview request failed" } }
      : { json: [1, 6].map((page_number) => ({ page_number, state: "ready" })) });
  });
  await page.route(`**/api/v2/pieces/${second.id}/previews`, (route) =>
    route.fulfill({ json: [] }),
  );
  await page.route(`**/api/v2/media/${first.sheet_asset_id}`, async (route) => {
    if (!hold) return route.continue();
    mediaRead();
    await delayed;
    await route.fulfill({ status: 500, body: "Old score failed" }).catch(() => {});
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Piano Studio", exact: true }).click();
  await page.getByRole("button", { name: /Six page score/ }).click();
  const panel = page.locator(".score-panel");
  async function rendered(pageNumber: number) {
    await expect(page.getByLabel("Score page", { exact: true })).toHaveValue(String(pageNumber));
    const canvas = page.locator(`canvas[aria-label="Score page ${pageNumber}"]`);
    await expect(canvas).toBeVisible();
    await expect(panel.getByRole("status")).toHaveCount(0);
    await expect.poll(() => canvas.evaluate((node) => (node as HTMLCanvasElement).width)).toBeGreaterThan(0);
    // The fixture's blank PDF page must have been painted white, not left transparent.
    expect(await canvas.evaluate((node) =>
      Array.from((node as HTMLCanvasElement).getContext("2d")!.getImageData(1, 1, 1, 1).data),
    )).toEqual([255, 255, 255, 255]);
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
  await expect(page.getByRole("heading", { name: "Two page score" })).toBeVisible({ timeout: 10000 });
  await rendered(1);
  await expect(panel).toContainText("Page 1 preview not generated");
  await expect(page.getByRole("button", { name: "Load page preview" })).toBeVisible();
  const staleRead = page.waitForResponse((response) =>
    response.url().endsWith(`/pieces/${first.id}/previews`) && response.request().method() === "GET",
  );
  const staleWrite = page.waitForResponse((response) =>
    response.url().endsWith(`/pieces/${first.id}/previews`) && response.request().method() === "POST",
  );
  release();
  await Promise.all([staleRead, staleWrite]);
  await rendered(1);
  await expect(panel).toContainText("Page 1 preview not generated");
  await expect(panel).not.toContainText("Old preview request failed");
  hold = false;
  selected = first;
  await expect(page.getByRole("heading", { name: "Six page score" })).toBeVisible({ timeout: 10000 });
  await rendered(1);
  await expect(panel).toContainText("Page 1 preview ready");
  await expect(page.getByRole("button", { name: "Load page preview" })).toHaveCount(0);
});
test("preview request errors are ignored after changing the PDF page", async ({ page, request }) => {
  const response = await request.post("/api/v2/pieces", {
    headers,
    multipart: {
      title: "Preview request study",
      file: { name: "score.pdf", mimeType: "application/pdf", buffer: pdf(6) },
    },
  });
  expect(response.status()).toBe(201);
  const piece = await response.json();
  let release!: () => void, started!: () => void;
  const delayed = new Promise<void>((resolve) => { release = resolve; });
  const requested = new Promise<void>((resolve) => { started = resolve; });
  await page.route(`**/api/v2/pieces/${piece.id}/previews`, async (route) => {
    if (route.request().method() === "GET") return route.fulfill({ json: [] });
    if (route.request().postDataJSON().pages[0] === 6) {
      started();
      await delayed;
    }
    await route.fulfill({ status: 500, json: { error: "Preview request failed" } });
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Piano Studio", exact: true }).click();
  await page.getByRole("button", { name: /Preview request study/ }).click();
  const selector = page.getByLabel("Score page", { exact: true });
  const panel = page.locator(".score-panel");
  await selector.selectOption("6");
  await page.getByRole("button", { name: "Load page preview" }).click();
  await requested;
  await selector.selectOption("1");
  await expect(panel.getByRole("status")).toHaveCount(0);
  const settled = page.waitForResponse((r) => r.url().endsWith("/previews") && r.request().method() === "POST");
  release();
  await settled;
  // A new successful read provides a browser round trip after the stale error.
  await expect.poll(() => page.evaluate(async () => {
    await fetch("/api/v2/health");
    return document.querySelector(".score-panel [role=alert]")?.textContent ?? "";
  })).toBe("");
  await expect(selector).toHaveValue("1");
  // Current-page failures still appear, proving the guard does not hide all errors.
  await page.getByRole("button", { name: "Load page preview" }).click();
  await expect(panel.getByRole("alert")).toHaveText("Preview request failed");
});
test("readonly legacy export includes files and dismiss preserves every queue row", async ({
  page,
}) => {
  await page.goto("/");
  await page.evaluate(async () => {
    await new Promise<void>((resolve, reject) => {
      const r = indexedDB.open("CadenceLocalDb", 1);
      r.onupgradeneeded = () => {
        for (const s of [
          "syncOutbox",
          "pendingTakesOutbox",
          "deadLetterOutbox",
        ])
          r.result.createObjectStore(s, { keyPath: "id" });
      };
      r.onsuccess = () => {
        const db = r.result,
          tx = db.transaction(
            ["syncOutbox", "pendingTakesOutbox", "deadLetterOutbox"],
            "readwrite",
          );
        for (const s of [
          "syncOutbox",
          "pendingTakesOutbox",
          "deadLetterOutbox",
        ])
          tx.objectStore(s).put({
            id: s,
            file: new Blob(["unsent"], { type: "audio/midi" }),
            operation: "create",
          });
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
      };
      r.onerror = () => reject(r.error);
    });
  });
  await page.reload();
  await expect(
    page.getByRole("button", { name: "Export Legacy Offline Queue" }),
  ).toBeVisible();
  const downloadPromise = page.waitForEvent("download");
  await page
    .getByRole("button", { name: "Export Legacy Offline Queue" })
    .click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe(
    "cadence-legacy-offline-queue.json",
  );
  const stream = await download.createReadStream();
  const chunks: Buffer[] = [];
  for await (const c of stream!) chunks.push(c);
  const data = JSON.parse(Buffer.concat(chunks).toString());
  expect(data.stores.pendingTakesOutbox[0].file.base64).toBe("dW5zZW50");
  await page.getByRole("button", { name: "Dismiss", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Export Legacy Offline Queue" }),
  ).toHaveCount(0);
  const counts = await page.evaluate(
    async () =>
      new Promise<number[]>((resolve) => {
        const r = indexedDB.open("CadenceLocalDb");
        r.onsuccess = () => {
          const db = r.result,
            tx = db.transaction(
              ["syncOutbox", "pendingTakesOutbox", "deadLetterOutbox"],
              "readonly",
            ),
            counts: number[] = [];
          for (const s of [
            "syncOutbox",
            "pendingTakesOutbox",
            "deadLetterOutbox",
          ]) {
            const q = tx.objectStore(s).count();
            q.onsuccess = () => counts.push(q.result);
          }
          tx.oncomplete = () => {
            db.close();
            resolve(counts);
          };
        };
      }),
  );
  expect(counts).toEqual([1, 1, 1]);
});
test("retirement worker replaces old cached PWA, purges caches, unregisters and reloads the tab", async ({
  page,
  request,
}) => {
  await request.post("/__test/legacy", { data: { enabled: true } });
  await page.goto("/");
  await page.evaluate(async () => {
    await caches
      .open("cadence-v1")
      .then((c) =>
        c.put(
          "/",
          new Response(
            "<html><title>Legacy cached app</title><body>Legacy cached app</body></html>",
            { headers: { "content-type": "text/html" } },
          ),
        ),
      );
    await navigator.serviceWorker.register("/sw.js", { scope: "/" });
    await navigator.serviceWorker.ready;
  });
  await page.reload();
  await expect(page).toHaveTitle("Legacy cached app");
  await request.post("/__test/legacy", { data: { enabled: false } });
  const navigation = page.waitForNavigation();
  await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.getRegistration("/");
    await registration!.update();
  });
  await navigation;
  await expect(page).toHaveTitle("Cadence");
  await expect
    .poll(() =>
      page.evaluate(
        async () => (await navigator.serviceWorker.getRegistrations()).length,
      ),
    )
    .toBe(0);
  expect(await page.evaluate(() => caches.keys())).toEqual([]);
});
test("MP3 upload uses native playable audio and image sheet viewer", async ({
  page,
  request,
}) => {
  const sharp = (await import("sharp")).default;
  const png = await sharp({
    create: { width: 10, height: 10, channels: 3, background: "#fff" },
  })
    .png()
    .toBuffer();
  const created = await request.post("/api/v2/pieces", {
    headers,
    multipart: {
      title: "Image score",
      file: { name: "score.png", mimeType: "image/png", buffer: png },
    },
  });
  expect(created.status()).toBe(201);
  await page.goto("/");
  await page.getByRole("button", { name: "Piano Studio", exact: true }).click();
  await page.getByRole("button", { name: /Image score/ }).click();
  await expect(
    page.getByRole("img", { name: "Sheet music for Image score" }),
  ).toBeVisible();
  const audio = await request.get("/__test/audio.mp3");
  await page.getByRole("button", { name: "Upload take", exact: true }).click();
  await page.getByLabel("Performance file").setInputFiles({
    name: "take.mp3",
    mimeType: "audio/mpeg",
    buffer: await audio.body(),
  });
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Upload take", exact: true })
    .click();
  const player = page.getByLabel("Take 1 playback");
  await expect(player).toBeVisible();
  await player.evaluate(async (node) => {
    await (node as HTMLAudioElement).play();
  });
  await expect
    .poll(() => player.evaluate((node) => (node as HTMLAudioElement).duration))
    .toBeGreaterThan(1);
});
test("weekly report unread inbox, attributed synthesis, breakdown and manual trigger", async ({
  page,
  request,
}) => {
  await request.post("/__test/report");
  await page.goto("/");
  await page.getByRole("button", { name: /Weekly Reports 1 unread/ }).click();
  const dialog = page.getByRole("dialog");
  await expect(
    dialog.getByRole("heading", { name: "Combined guidance" }),
  ).toBeVisible();
  await expect(dialog.getByText("codex:")).toBeVisible();
  await expect(dialog.getByText("antigravity:")).toBeVisible();
  await expect(dialog.getByText("completed: 1", { exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "Mark read" }).click();
  await expect(dialog.getByText("Read", { exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "Generate report" }).click();
  await expect(dialog.getByRole("status")).toContainText("Report queued");
});
test("fresh client does not create the legacy IndexedDB database and every API mutation is versioned", async ({
  page,
}) => {
  const writes: { url: string; version: string | undefined }[] = [];
  page.on("request", (r) => {
    if (
      ["POST", "PUT", "DELETE", "PATCH"].includes(r.method()) &&
      r.url().includes("/api/")
    )
      writes.push({
        url: r.url(),
        version: r.headers()["x-cadence-client-version"],
      });
  });
  await page.goto("/");
  await page.getByLabel("Task title").fill("Versioned task");
  await page.getByRole("button", { name: "Add task", exact: true }).click();
  await expect(page.getByText("Versioned task", { exact: true })).toBeVisible();
  expect(writes.length).toBeGreaterThan(0);
  for (const w of writes) {
    expect(w.url).toContain("/api/v2/");
    expect(w.version).toBe("2");
  }
  expect(
    await page.evaluate(async () =>
      (await indexedDB.databases()).some((d) => d.name === "CadenceLocalDb"),
    ),
  ).toBe(false);
});
test("MXL notation loads and repertoire groups by composer or type", async ({
  page,
  request,
}) => {
  const JSZip = (await import("jszip")).default;
  const zip = new JSZip();
  zip.file(
    "META-INF/container.xml",
    '<container><rootfiles><rootfile full-path="score.musicxml" media-type="application/vnd.recordare.musicxml+xml"/></rootfiles></container>',
  );
  zip.file("score.musicxml", xml);
  const created = await request.post("/api/v2/pieces", {
    headers,
    multipart: {
      title: "Compressed study",
      composer: "Clara Schumann",
      genre: "Study",
      file: {
        name: "score.mxl",
        mimeType: "application/zip",
        buffer: await zip.generateAsync({ type: "nodebuffer" }),
      },
    },
  });
  expect(created.status()).toBe(201);
  await page.goto("/");
  await page.getByRole("button", { name: "Piano Studio", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Clara Schumann" }),
  ).toBeVisible();
  await page.getByLabel("Group by").selectOption("genre");
  await expect(
    page.getByRole("heading", { name: "Study", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: /Compressed study/ }).click();
  await expect(page.locator(".score-surface svg").first()).toBeVisible();
});
