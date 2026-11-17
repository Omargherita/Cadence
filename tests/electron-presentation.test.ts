import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { accessSync, constants, readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { createDesktopLifecycle, type StartOptions } from "../electron/lifecycle.js";
import { clampWindowState, desktopAppRoot, desktopPaths, presentStatus, recoveryDocumentUrl, recoveryHtml } from "../electron/presentation.js";

describe("desktop presentation", () => {
  it.each([
    ["Runtime lock already held for /secret", "lock"],
    ["Incomplete restore: .restore-in-progress exists", "restore"],
    ["Python is unavailable: /secret/python", "python"],
    ["mssql ConnectionError: Failed to connect to SQL Server", "database"],
    ["tedious ESOCKET: connection lost", "database"],
    ["ELOGIN: Login failed for user 'cadence'", "database"],
    ["db.password must be a non-empty string", "database"],
    ["Database unavailable", "database"],
    ["<script>token=super-secret</script>", "error"],
  ])("shows safe recovery copy for %s", (error, category) => {
    const status = presentStatus({ state: "error", generation: 1, error });
    expect(status.category).toBe(category);
    expect(status.canRetry).toBe(true);
    expect(JSON.stringify(status)).not.toContain(error);
  });
  it("clamps corrupt and disconnected monitor bounds, including small displays", () => {
    const areas = [{ x: 0, y: 0, width: 1280, height: 800 }, { x: -1000, y: 0, width: 1000, height: 700 }];
    expect(clampWindowState({ x: 9000, y: -2000, width: 99999, height: 99999, isMaximized: true }, areas))
      .toEqual({ x: 0, y: 0, width: 1280, height: 800, isMaximized: true });
    expect(clampWindowState({ x: -900, y: 20, width: 700, height: 500 }, areas))
      .toEqual({ x: -900, y: 20, width: 700, height: 500, isMaximized: false });
    expect(clampWindowState({ width: NaN, height: -1, x: Infinity }, [{ x: 0, y: 0, width: 400, height: 300 }]))
      .toEqual({ x: 0, y: 0, width: 400, height: 300, isMaximized: false });
  });
  it("resolves direct launch and builder resources", () => {
    expect(desktopAppRoot("file:///repo/dist-electron/electron/main.js", "/repo/dist-electron/electron", false)).toBe("/repo");
    expect(desktopAppRoot("file:///resources/app.asar/dist-electron/electron/main.js", "/resources/app.asar", true)).toBe("/resources/app.asar");
    expect(desktopPaths("/repo", "/electron", false)).toEqual({ analyzer: "/repo/analyzer/analyze.py", clientDir: "/repo/client/dist", icon: "/repo/dist-electron/cadence-256.png" });
    expect(desktopPaths("/resources/app.asar", "/resources", true)).toEqual({ analyzer: "/resources/analyzer/analyze.py", clientDir: "/resources/app.asar/client/dist", icon: "/resources/app.asar/dist-electron/cadence-256.png" });
  });
  it("ships a readable runtime PNG source without requiring a desktop build", () => {
    const icon = new URL("../deploy/desktop/cadence-256.png", import.meta.url);
    accessSync(icon, constants.R_OK);
    const png = readFileSync(icon);
    expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([256, 256]);
  });
  it.each(["error", "lock_lost"] as const)("presents %s and Retry loads a fresh origin", async failure => {
    let loseLock!: () => void;
    let attempts = 0;
    const recovery = vi.fn(async (_status: unknown) => {});
    const loadApp = vi.fn(async (_url: string) => {});
    const statuses: unknown[] = [];
    const lifecycle = createDesktopLifecycle({
      signals: new EventEmitter(), security: { setActiveBackend: vi.fn(), clearActiveBackend: vi.fn() },
      loadApp, loadRecovery: async status => recovery(presentStatus(status)),
      startServer: async (options: StartOptions) => {
        attempts++; loseLock = options.onLockLost;
        if (failure === "error" && attempts === 1) throw new Error("secret startup error");
        return { port: 43000 + attempts, close: async () => {} };
      },
    });
    lifecycle.subscribe(status => statuses.push(presentStatus(status)));
    try {
      await lifecycle.start();
      if (failure === "lock_lost") {
        loseLock();
        await vi.waitFor(() => expect(recovery).toHaveBeenCalled());
      }
      expect(recovery.mock.calls[0]![0]).toMatchObject({ state: failure, canRetry: true });
      await lifecycle.retry();
      expect(loadApp).toHaveBeenLastCalledWith("http://127.0.0.1:43002/");
      expect(statuses).toContainEqual(expect.objectContaining({ state: "starting", canRetry: false }));
      expect(lifecycle.getStatus().state).toBe("running");
    } finally { await lifecycle.shutdown(); }
  });
  it("renders status as text and routes Retry through the bridge", async () => {
    const elements = Object.fromEntries(["title", "message", "retry"].map(key => [key, { textContent: "", hidden: true, disabled: false, addEventListener: vi.fn() }]));
    let update!: (status: unknown) => void;
    const retryStartup = vi.fn(async () => {});
    const html = recoveryHtml();
    expect(decodeURIComponent(recoveryDocumentUrl.split(",")[1]!)).toBe(html);
    expect(html).toContain("default-src 'none'");
    runInNewContext(html.match(/<script>([\s\S]*)<\/script>/)![1]!, {
      document: { getElementById: (id: string) => elements[id] },
      window: { cadenceDesktop: { onStatusChange: (callback: typeof update) => { update = callback; }, retryStartup } },
    });
    update(presentStatus({ state: "lock_lost", generation: 2, error: "<script>secret</script>" }));
    expect(elements.title!.textContent).toBe("Cadence paused");
    expect(elements.retry!.hidden).toBe(false);
    await elements.retry!.addEventListener.mock.calls[0]![1]();
    expect(retryStartup).toHaveBeenCalledOnce();
    update(presentStatus({ state: "starting", generation: 3 }));
    expect(elements.retry!.hidden).toBe(true);
  });
  it("exposes frozen preload API and unsubscribes without leaking the IPC event", async () => {
    const ipc = Object.assign(new EventEmitter(), { invoke: vi.fn(async () => "ok") });
    const expose = vi.fn();
    const source = readFileSync(new URL("../electron/preload.cts", import.meta.url), "utf8");
    const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 } }).outputText;
    runInNewContext(code, { exports: {}, process: { argv: ["electron", "--cadence-app-version=2.0.0"] },
      require: (name: string) => { expect(name).toBe("electron"); return { contextBridge: { exposeInMainWorld: expose }, ipcRenderer: ipc }; } });
    const [name, api] = expose.mock.calls[0]!;
    expect(name).toBe("cadenceDesktop");
    expect(Object.isFrozen(api)).toBe(true);
    expect(Object.keys(api).sort()).toEqual(["isDesktop", "appVersion", "getStatus", "onStatusChange", "retryStartup", "openExternal"].sort());
    expect(api.isDesktop).toBe(true); expect(api.appVersion).toBe("2.0.0");
    const receive = vi.fn(); const unsubscribe = api.onStatusChange(receive);
    ipc.emit("cadence:status-changed", { secretEvent: true }, { state: "starting" });
    expect(receive).toHaveBeenCalledExactlyOnceWith({ state: "starting" });
    unsubscribe(); unsubscribe(); ipc.emit("cadence:status-changed", {}, {});
    expect(receive).toHaveBeenCalledOnce();
    await api.getStatus(); await api.retryStartup(); await api.openExternal("https://example.com");
    expect(ipc.invoke.mock.calls).toEqual([["cadence:get-status"], ["cadence:retry-startup"], ["cadence:open-external", "https://example.com"]]);
  });
});
