import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, fixtures, test } from "./electron-harness.js";

const execute = promisify(execFile);

async function canAcquireRuntimeLock(dataDir: string): Promise<boolean> {
  try {
    await execute("/usr/bin/flock", ["-n", join(dataDir, ".runtime.lock"), "true"]);
    return true;
  } catch {
    return false;
  }
}

test.describe("Packaged desktop smoke launch", () => {
  test.use({ desktopOptions: { providers: "disabled" } });

  test("opens packaged window, runs packaged analyzer from /tmp, enforces desktop token, and releases runtime lock on quit", async ({
    desktop,
    electronApp,
    page,
  }) => {
    const mainInfo = await electronApp.evaluate(({ app }) => ({
      isPackaged: app.isPackaged,
      cwd: process.cwd(),
      resourcesPath: process.resourcesPath,
    }));
    expect(mainInfo.isPackaged).toBe(true);
    expect(mainInfo.cwd).toBe("/tmp");
    await access(join(mainInfo.resourcesPath, "analyzer/analyze.py"));

    await expect(page.getByRole("link", { name: "Cadence" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "A week with intention" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Planner", exact: true })).toBeVisible();

    const bridge = await page.evaluate(async () => {
      const api = window.cadenceDesktop;
      return {
        isDesktop: api?.isDesktop === true,
        status: await api?.getStatus(),
      };
    });
    expect(bridge.isDesktop).toBe(true);
    expect(bridge.status?.state).toBe("running");
    expect(bridge.status?.canRetry).toBe(false);

    // Unauthenticated Node requests to the active loopback origin must be rejected.
    const bareResponse = await fetch(new URL("/api/v2/tasks", page.url()));
    expect(bareResponse.status).toBe(401);

    // Runtime lock must be held while the packaged app is running.
    expect(await canAcquireRuntimeLock(desktop.dataDir)).toBe(false);

    // Seeding a piece and uploading a MIDI take exercises packaged resources/analyzer/analyze.py via TakeWorker.
    const piece = await desktop.seedPiece("Packaged Smoke Study");
    const take = await desktop.json<{ id: string; analysis_status: string }>(
      `/api/v2/pieces/${piece.id}/takes`,
      {
        method: "POST",
        fields: { passageLabel: "Opening bars", measureStart: "1", measureEnd: "4" },
        files: [{ ...fixtures.midi(), field: "file" }],
      },
    );
    expect(["queued", "running", "succeeded"]).toContain(take.analysis_status);

    let settled: { analysis_status: string; telemetry_json: string | null } | undefined;
    await expect
      .poll(
        async () => {
          settled = await desktop.json<{ analysis_status: string; telemetry_json: string | null }>(
            `/api/v2/takes/${take.id}`,
          );
          return settled.analysis_status;
        },
        { timeout: 30_000 },
      )
      .toBe("succeeded");
    expect(settled?.telemetry_json).toBeTruthy();

    // Clean quit must release .runtime.lock.
    await desktop.close();
    expect(await canAcquireRuntimeLock(desktop.dataDir)).toBe(true);
  });
});
