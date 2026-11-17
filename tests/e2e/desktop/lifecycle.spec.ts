import { execFile, spawn } from "node:child_process";
import { createServer } from "node:http";
import { access, readdir, readFile, readlink, realpath, rm, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { DesktopHarness, expect, fixtures, test } from "./electron-harness.js";

const execute = promisify(execFile);
const packagedExecutable = fileURLToPath(new URL("../../../release/linux-unpacked/cadence", import.meta.url));

async function canAcquireRuntimeLock(dataDir: string): Promise<boolean> {
  try {
    await execute("/usr/bin/flock", ["-n", join(dataDir, ".runtime.lock"), "true"]);
    return true;
  } catch {
    return false;
  }
}

async function findLockHolderPid(dataDir: string): Promise<number> {
  const lockPath = join(await realpath(dataDir), ".runtime.lock");
  const entries = await readdir("/proc");
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const fds = await readdir(`/proc/${entry}/fd`);
      for (const fd of fds) {
        const target = await readlink(`/proc/${entry}/fd/${fd}`).catch(() => "");
        if (target === lockPath) {
          const comm = (await readFile(`/proc/${entry}/comm`, "utf8").catch(() => "")).trim();
          if (comm === "cat") return Number(entry);
        }
      }
    } catch {
      // Process may have exited or belong to another user.
    }
  }
  throw new Error(`Could not find .runtime.lock holder process for ${lockPath}`);
}

test.describe("Desktop lifecycle & recovery flows", () => {
  test("Scenario A: recovers from .restore-in-progress failure via Retry into active app", async () => {
    const desktop = await DesktopHarness.create({
      providers: "disabled",
      screen: "recovery",
      prepare: async (paths) => {
        await writeFile(join(paths.dataDir, ".restore-in-progress"), "pending\n");
      },
    });
    try {
      const page = desktop.page;
      await expect(page.locator("#title")).toHaveText("A restore needs attention");
      await expect(page.locator("#message")).toContainText("interrupted restore");
      const retry = page.getByRole("button", { name: "Retry" });
      await expect(retry).toBeVisible();
      await expect(retry).toBeEnabled();

      // Recovery document cannot run normal app channels, and backend must not hold lock on failed startup.
      await expect(page.evaluate(() => window.cadenceDesktop!.getStatus())).rejects.toThrow(
        /Unauthorized IPC document/,
      );
      expect(await canAcquireRuntimeLock(desktop.dataDir)).toBe(true);

      await rm(join(desktop.dataDir, ".restore-in-progress"));
      await Promise.all([
        page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\//, { timeout: 30_000 }),
        retry.click(),
      ]);

      await expect(page.getByRole("link", { name: "Cadence" })).toBeVisible();
      await expect(page.getByRole("heading", { name: "A week with intention" })).toBeVisible();
      const status = await page.evaluate(() => window.cadenceDesktop!.getStatus());
      expect(status.state).toBe("running");
      expect(status.canRetry).toBe(false);
      expect(await desktop.json("/api/v2/tasks")).toEqual([]);
      expect(await canAcquireRuntimeLock(desktop.dataDir)).toBe(false);
    } finally {
      await desktop.dispose();
    }
  });

  test("Scenario B & single-instance/quit: revokes credentials during pending teardown, rotates port after lock loss, strips stale-port token, rejects second instance, and releases lock on window close", async () => {
    let holdFlagPath = "";
    let startedFlagPath = "";
    const desktop = await DesktopHarness.create({
      providers: "disabled",
      beforeLaunch: async (paths, env) => {
        holdFlagPath = join(paths.root, "hold-teardown");
        startedFlagPath = join(paths.root, "analyzer-started");
        const pythonWrapper = join(paths.binDir, "python-teardown-wrapper");
        // When holdFlagPath exists, hold stdout/stderr open via a short-lived detached sleep (2s)
        // so TakeWorker's pipe wait keeps stopBackend() pending after SIGKILL aborts the wrapper.
        await writeFile(
          pythonWrapper,
          `#!/bin/sh
if [ -f "${holdFlagPath}" ]; then
  setsid /bin/sleep 2 </dev/null &
  : > "${startedFlagPath}"
  exec /bin/sleep 5
fi
exec "${paths.python}" "$@"
`,
          { mode: 0o700 },
        );
        env.CADENCE_PYTHON_BIN = pythonWrapper;
      },
    });
    try {
      const page = desktop.page;
      const url1 = new URL(page.url());
      const port1 = Number(url1.port);
      expect(port1).toBeGreaterThan(0);

      // Concurrent second instance using the same profile fails requestSingleInstanceLock() and exits cleanly.
      const baseAmbient = Object.fromEntries(
        Object.entries(process.env).filter(
          ([key]) =>
            !key.startsWith("CADENCE_") &&
            !key.startsWith("OPENCODE_") &&
            key !== "NODE_OPTIONS" &&
            key !== "ELECTRON_RUN_AS_NODE",
        ),
      );
      const secondEnv = Object.fromEntries(
        Object.entries({
          ...baseAmbient,
          HOME: desktop.paths.home,
          XDG_CONFIG_HOME: desktop.paths.configHome,
          XDG_DATA_HOME: desktop.paths.dataHome,
          XDG_CACHE_HOME: desktop.paths.cacheHome,
          XDG_STATE_HOME: join(desktop.paths.root, "state"),
          XDG_DOWNLOAD_DIR: desktop.paths.downloads,
          CADENCE_DATA_DIR: desktop.paths.dataDir,
          CADENCE_PYTHON_BIN: desktop.paths.python,
          CADENCE_DB_SERVER: desktop.dbConfig.server,
          CADENCE_DB_PORT: String(desktop.dbConfig.port),
          CADENCE_DB_DATABASE: desktop.dbConfig.database,
          CADENCE_DB_USER: desktop.dbConfig.user,
          CADENCE_DB_PASSWORD: desktop.dbConfig.password,
          CADENCE_DB_ENCRYPT: String(desktop.dbConfig.encrypt),
          CADENCE_DB_TRUST_SERVER_CERTIFICATE: String(desktop.dbConfig.trustServerCertificate),
          CADENCE_DB_CONNECTION_TIMEOUT_MS: String(desktop.dbConfig.connectionTimeoutMs),
          CADENCE_DB_REQUEST_TIMEOUT_MS: String(desktop.dbConfig.requestTimeoutMs),
          CADENCE_DISABLE_REPORTS: "1",
          CADENCE_CONFIGURED_PROVIDERS: "",
          TMPDIR: join(desktop.paths.root, "tmp"),
          PATH: `${desktop.paths.binDir}${delimiter}${process.env.PATH ?? "/usr/bin:/bin"}`,
        }).filter((entry): entry is [string, string] => entry[1] !== undefined),
      );
      const secondExit = await new Promise<number | null>((resolve, reject) => {
        const child = spawn(packagedExecutable, [], { cwd: "/tmp", env: secondEnv, stdio: "ignore" });
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error("Second Electron instance did not exit quickly"));
        }, 15_000);
        child.once("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
        child.once("exit", (code) => {
          clearTimeout(timer);
          resolve(code);
        });
      });
      expect(secondExit).toBe(0);

      // Baseline: credentials and IPC on P1 are active before lock loss.
      expect((await page.evaluate(() => window.cadenceDesktop!.getStatus())).state).toBe("running");

      // Locate the .runtime.lock holder before starting the held TakeWorker job so /proc scan adds no delay.
      const holderPid = await findLockHolderPid(desktop.dataDir);

      // Start an in-flight TakeWorker job so stopBackend() remains pending briefly after SIGKILL.
      await writeFile(holdFlagPath, "1\n");
      const piece = await desktop.seedPiece("Lock Loss Piece");
      await desktop.json(`/api/v2/pieces/${piece.id}/takes`, {
        method: "POST",
        fields: { passageLabel: "Bar 1" },
        files: [{ ...fixtures.midi(), field: "file" }],
      });
      await expect
        .poll(
          async () => {
            try {
              await access(startedFlagPath);
              return true;
            } catch {
              return false;
            }
          },
          { intervals: [20, 40] },
        )
        .toBe(true);
      await rm(holdFlagPath, { force: true });

      // Kill the runtime lock holder process mid-session to trigger onLockLost.
      process.kill(holderPid, "SIGKILL");

      // During pending teardown (before lock_lost recovery replaces the P1 app document),
      // Main must ALREADY have cleared activeBackend so app-document IPC is revoked immediately.
      await expect
        .poll(
          async () => {
            try {
              await page.evaluate(() => window.cadenceDesktop!.getStatus());
              return "still-authorized";
            } catch (error) {
              return error instanceof Error ? error.message : String(error);
            }
          },
          { timeout: 1_000, intervals: [20, 40] },
        )
        .toContain("Unauthorized IPC document");
      expect(new URL(page.url()).origin).toBe(`http://127.0.0.1:${port1}`);

      // Wait for pending teardown to finish and lock_lost recovery UI to render.
      await page.waitForURL(/^data:text\/html/, { timeout: 30_000 });
      await expect(page.locator("#title")).toHaveText("Cadence paused");
      await expect(page.locator("#message")).toContainText("Another process took ownership");
      const retry = page.getByRole("button", { name: "Retry" });
      await expect(retry).toBeVisible();
      await expect(retry).toBeEnabled();

      // Old backend on P1 must be closed after lock_lost teardown completes.
      await expect(fetch(`http://127.0.0.1:${port1}/api/v2/tasks`)).rejects.toThrow();

      // Retry activates backend on a guaranteed different ephemeral port P2 !== P1.
      await Promise.all([
        page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\//, { timeout: 30_000 }),
        retry.click(),
      ]);
      const url2 = new URL(page.url());
      const port2 = Number(url2.port);
      expect(port2).toBeGreaterThan(0);
      expect(port2).not.toBe(port1);

      await expect(page.getByRole("link", { name: "Cadence" })).toBeVisible();
      expect(await desktop.json("/api/v2/tasks")).toEqual([]);
      expect((await fetch(`http://127.0.0.1:${port2}/api/v2/tasks`)).status).toBe(401);

      // Bind a probe server onto the stale port P1 and confirm Main strips/withholds tokens from P1.
      let seenHeaders: Record<string, string | string[] | undefined> | undefined;
      const stalePortProbe = createServer((req, res) => {
        if (req.method === "GET" && req.url === "/api/v2/tasks") {
          seenHeaders = { ...req.headers };
        }
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.setHeader("Access-Control-Allow-Headers", "*");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("[]");
      });
      await new Promise<void>((resolve) => stalePortProbe.listen(port1, "127.0.0.1", () => resolve()));
      try {
        await page.evaluate(async (staleUrl) => {
          const response = await fetch(staleUrl);
          if (!response.ok) throw new Error(`Stale-port probe failed: ${response.status}`);
        }, `http://127.0.0.1:${port1}/api/v2/tasks`);
        expect(seenHeaders).toBeDefined();
        expect(seenHeaders!["x-cadence-desktop-token"]).toBeUndefined();
      } finally {
        await new Promise<void>((resolve) => stalePortProbe.close(() => resolve()));
      }

      // Clean window close must trigger graceful shutdown and release .runtime.lock.
      const closedPromise = desktop.electronApp.waitForEvent("close", { timeout: 30_000 });
      await desktop.electronApp.evaluate(({ BrowserWindow }) => {
        BrowserWindow.getAllWindows()[0]?.close();
      });
      await closedPromise;
      expect(await canAcquireRuntimeLock(desktop.dataDir)).toBe(true);
    } finally {
      await desktop.dispose();
    }
  });
});
