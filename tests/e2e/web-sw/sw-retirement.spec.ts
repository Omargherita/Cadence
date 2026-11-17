import { test as base, expect } from "@playwright/test";
import { constants } from "node:fs";
import { access, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { buildApp } from "../../../server/app.js";
import { config } from "../../../server/config.js";
import { openDb } from "../../../server/db/index.js";
import { provisionTestDatabase, type ProvisionedTestDb } from "../../db-provision.js";

interface WebFixture {
  url: string;
  retireWorker: () => void;
}

const test = base.extend<{ webApp: WebFixture }>({
  webApp: async ({}, use) => {
    // Resolve Python before constructing the isolated runtime environment.
    const python = process.env.CADENCE_PYTHON_BIN ??
      "/home/omar/.local/share/cadence/v2/analyzer-venv/bin/python";
    if (!isAbsolute(python) || python.includes("~"))
      throw new Error("CADENCE_PYTHON_BIN must be an absolute executable path");
    await access(python, constants.X_OK);
    const root = await mkdtemp(join(tmpdir(), "cadence-web-sw-"));
    let provisioned: ProvisionedTestDb | undefined;
    let system: Awaited<ReturnType<typeof buildApp>> | undefined;
    try {
      provisioned = await provisionTestDatabase();
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        PATH: process.env.PATH,
        HOME: join(root, "home"),
        XDG_CONFIG_HOME: join(root, "config"),
        XDG_DATA_HOME: join(root, "data"),
        XDG_CACHE_HOME: join(root, "cache"),
        CADENCE_DATA_DIR: join(root, "data/cadence/v2"),
        CADENCE_PYTHON_BIN: python,
        CADENCE_CONFIGURED_PROVIDERS: "",
      };
      for (const path of [env.HOME!, env.XDG_CONFIG_HOME!, env.XDG_DATA_HOME!,
        env.XDG_CACHE_HOME!, env.CADENCE_DATA_DIR!])
        await mkdir(path, { recursive: true });
      const cfg = config(env, { host: "127.0.0.1", port: 0, db: provisioned.dbConfig });
      try {
        await access(join(cfg.clientDir, "index.html"));
      } catch (cause) {
        throw new Error("Built client missing. Run npm run build -w client first.", { cause });
      }
      // Seed an empty migrated database before buildApp performs media recovery.
      const db = await openDb(cfg.db);
      await db.close();
      system = await buildApp({ cfg, env, workers: false, probeProviders: false });
      let legacy = true;
      system.app.addHook("onRequest", async (request, reply) => {
        if (request.url === "/sw.js" && legacy)
          return reply
            .type("application/javascript")
            .header("Cache-Control", "no-store")
            .send(
              `self.addEventListener('install',e=>e.waitUntil(self.skipWaiting()));self.addEventListener('activate',e=>e.waitUntil(self.clients.claim()));self.addEventListener('fetch',e=>{if(e.request.mode==='navigate')e.respondWith(caches.open('cadence-v1').then(c=>c.match('/')).then(r=>r||fetch(e.request)));});`,
            );
      });
      const url = await system.app.listen({ host: "127.0.0.1", port: 0 });
      await use({ url, retireWorker: () => { legacy = false; } });
    } finally {
      try {
        await system?.app.close();
      } finally {
        await provisioned?.cleanup();
        await rm(root, { recursive: true, force: true });
      }
    }
  },
});

test("retirement worker replaces old cached PWA, purges caches, unregisters and reloads the tab", async ({
  page,
  webApp,
}) => {
  await page.goto(webApp.url);
  await expect(page).toHaveTitle("Cadence");
  await page.evaluate(async () => {
    await caches.open("cadence-v1").then((cache) =>
      cache.put(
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
  webApp.retireWorker();
  const navigation = page.waitForNavigation();
  await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.getRegistration("/");
    await registration!.update();
  });
  await navigation;
  await expect(page).toHaveTitle("Cadence");
  await expect.poll(() =>
    page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length),
  ).toBe(0);
  expect(await page.evaluate(() => caches.keys())).toEqual([]);
});
