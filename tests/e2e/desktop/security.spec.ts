import { createServer } from "node:http";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, fixtures, test } from "./electron-harness.js";

interface ProbeHit {
  method: string | undefined;
  url: string | undefined;
  headers: Record<string, string | string[] | undefined>;
}

async function withProbeServer<T>(run: (baseUrl: string, hits: ProbeHit[]) => Promise<T>): Promise<T> {
  const hits: ProbeHit[] = [];
  const server = createServer((req, res) => {
    hits.push({ method: req.method, url: req.url, headers: { ...req.headers } });
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("ok");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Probe server failed to bind");
  try {
    return await run(`http://127.0.0.1:${address.port}`, hits);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test.describe("Electron security boundary", () => {
  test.use({ desktopOptions: { providers: "disabled" } });

  test("enforces active-port token boundary, media/PDF/blob transport, navigation/window.open guards, and IPC caller isolation", async ({
    desktop,
    electronApp,
    page,
  }) => {
    const activeOrigin = new URL(page.url()).origin;

    // 1. Bare Node POST /api/v2/tasks without token or X-Cadence-Client-Version must fail 401 BEFORE 410.
    const unauthenticatedPost = await fetch(new URL("/api/v2/tasks", activeOrigin), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Unauthorized" }),
    });
    expect(unauthenticatedPost.status).toBe(401);

    // 2. Renderer fetch, <img>, <audio>, and pdfjs-dist worker succeed through Main's active-port header injection.
    await desktop.seedPiece("Security PNG Piece", await fixtures.png(), {
      composer: "Ravel",
      genre: "Study",
    });
    const pdfPiece = await desktop.seedPiece("Security PDF Piece", fixtures.pdf(2), {
      composer: "Debussy",
      genre: "Prelude",
    });
    const mp3 = await fixtures.mp3(desktop.paths.root);
    await desktop.json(`/api/v2/pieces/${pdfPiece.id}/takes`, {
      method: "POST",
      fields: { passageLabel: "Opening" },
      files: [{ ...mp3, field: "file" }],
    });

    await page.getByRole("button", { name: "Piano Studio", exact: true }).click();
    await page.getByRole("button", { name: /Security PNG Piece/ }).click();
    const scoreImg = page.locator("img[alt='Sheet music for Security PNG Piece']");
    await expect(scoreImg).toBeVisible();
    await expect
      .poll(async () => scoreImg.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0))
      .toBe(true);

    await page.getByRole("button", { name: "Back to repertoire" }).click();
    await page.getByRole("button", { name: /Security PDF Piece/ }).click();
    const pdfCanvas = page.getByLabel("Score page 1");
    await expect(pdfCanvas).toBeVisible();
    await expect(page.getByText("Opening score…")).toBeHidden();
    await expect(page.locator(".score-panel [role='alert']")).toHaveCount(0);
    // MediaBox [0 0 100 100] scaled 1.25x in score.tsx yields 125x125 with opaque rendered page pixels.
    await expect
      .poll(async () =>
        pdfCanvas.evaluate((el: HTMLCanvasElement) => {
          if (el.width !== 125 || el.height !== 125) return false;
          const ctx = el.getContext("2d");
          if (!ctx) return false;
          return ctx.getImageData(0, 0, 1, 1).data[3] === 255;
        }),
      )
      .toBe(true);

    const audio = page.getByLabel("Take 1 playback");
    await expect(audio).toBeVisible();
    const audioDuration = await audio.evaluate(
      (el: HTMLAudioElement) =>
        new Promise<number>((resolve, reject) => {
          if (Number.isFinite(el.duration) && el.duration > 0) {
            resolve(el.duration);
            return;
          }
          el.addEventListener("loadedmetadata", () => resolve(el.duration), { once: true });
          el.addEventListener("error", () => reject(new Error(`Audio error code=${el.error?.code}`)), { once: true });
          el.load();
        }),
    );
    expect(audioDuration).toBeGreaterThan(0);

    // 3. blob: download on the active origin saves to isolated XDG_DOWNLOAD_DIR with sanitized filename.
    await page.evaluate(() => {
      const blob = new Blob([JSON.stringify({ ok: true })], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "../security-export.json";
      document.body.appendChild(a);
      a.click();
      a.remove();
    });
    let downloadedContent: unknown;
    await expect
      .poll(async () => {
        const files = await readdir(desktop.downloads);
        const downloadedName = files.find((f) => f.endsWith("security-export.json"));
        if (!downloadedName) return undefined;
        try {
          downloadedContent = JSON.parse(
            await readFile(join(desktop.downloads, downloadedName), "utf8"),
          );
          return downloadedContent;
        } catch {
          return undefined;
        }
      })
      .toEqual({ ok: true });

    // 4. Token stripping, off-origin will-navigate block, and non-HTTPS window.open denial.
    await withProbeServer(async (probeUrl, hits) => {
      // Fetching /api/v2/tasks on a non-active port must NOT receive Main's desktop token.
      await page.evaluate(async (url) => {
        const response = await fetch(url);
        if (!response.ok) throw new Error(`Probe /api/v2/tasks failed: ${response.status}`);
      }, `${probeUrl}/api/v2/tasks`);
      const wrongPortApiHit = hits.find((h) => h.method === "GET" && h.url === "/api/v2/tasks");
      expect(wrongPortApiHit).toBeDefined();
      expect(wrongPortApiHit!.headers["x-cadence-desktop-token"]).toBeUndefined();

      // Explicit CORS request carrying forged token headers must reach onBeforeSendHeaders and be stripped before wire transmission.
      await page.evaluate(async (url) => {
        const response = await fetch(url, {
          mode: "cors",
          headers: {
            "X-Cadence-Desktop-Token": "forged-upper",
            "x-cadence-desktop-token": "forged-lower",
          },
        });
        if (!response.ok) throw new Error(`Probe /leak-probe failed: ${response.status}`);
      }, `${probeUrl}/leak-probe`);
      const leakHit = hits.find((h) => h.method === "GET" && h.url === "/leak-probe");
      expect(leakHit).toBeDefined();
      expect(leakHit!.headers["x-cadence-desktop-token"]).toBeUndefined();

      // Off-origin will-navigate must be prevented before hitting the probe server.
      await page.evaluate((url) => {
        window.location.assign(url);
      }, `${probeUrl}/nav-blocked`);
      await page.waitForTimeout(300);
      expect(new URL(page.url()).origin).toBe(activeOrigin);
      expect(hits.some((h) => h.url === "/nav-blocked")).toBe(false);

      // Non-HTTPS window.open (http: and javascript:) must be denied without hitting probe server.
      const openResults = await page.evaluate((url) => ({
        httpOpen: window.open(url) === null,
        jsOpen: window.open("javascript:void(0)") === null,
      }), `${probeUrl}/popup-blocked`);
      expect(openResults).toEqual({ httpOpen: true, jsOpen: true });
      await page.waitForTimeout(200);
      expect(hits.some((h) => h.url === "/popup-blocked")).toBe(false);
    });

    // Non-HTTPS openExternal IPC call is rejected by zod schema / URL validator.
    await expect(
      page.evaluate(() => window.cadenceDesktop!.openExternal("http://example.com")),
    ).rejects.toThrow(/Invalid external URL/);

    // 5. IPC caller & origin isolation: recovery channel rejected from app document, iframe has no bridge, foreign BrowserWindow rejected.
    await expect(
      page.evaluate(() => window.cadenceDesktop!.retryStartup()),
    ).rejects.toThrow(/Unauthorized IPC document/);

    const subframeHasBridge = await page.evaluate(
      (origin) =>
        new Promise<boolean>((resolve) => {
          const frame = document.createElement("iframe");
          frame.src = `${origin}/`;
          frame.onload = () => {
            const exposed = Boolean((frame.contentWindow as (Window & { cadenceDesktop?: unknown }) | null)?.cadenceDesktop);
            frame.remove();
            resolve(exposed);
          };
          document.body.appendChild(frame);
        }),
      activeOrigin,
    );
    expect(subframeHasBridge).toBe(false);

    const foreignIpcResult = await electronApp.evaluate(async ({ BrowserWindow, app }, origin) => {
      const foreign = new BrowserWindow({
        show: false,
        webPreferences: {
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          webSecurity: true,
          preload: `${app.getAppPath()}/dist-electron/electron/preload.cjs`,
        },
      });
      try {
        await foreign.loadURL(`${origin}/`);
        await foreign.webContents.executeJavaScript("window.cadenceDesktop.getStatus()");
        return "unexpected-success";
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      } finally {
        if (!foreign.isDestroyed()) foreign.destroy();
      }
    }, activeOrigin);
    expect(foreignIpcResult).toContain("Unauthorized IPC caller");
  });
});
