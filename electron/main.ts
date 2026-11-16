import { app, BrowserWindow, ipcMain, Notification, screen, shell } from "electron";
import { accessSync, constants, readFileSync, mkdirSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { config, loadDesktopRuntimeEnv } from "../server/config.js";
import { createDesktopLifecycle, startServer } from "./lifecycle.js";
import { createDesktopSecurity, secureWebPreferences } from "./security.js";
import { clampWindowState, desktopAppRoot, desktopPaths, presentStatus, recoveryDocumentUrl } from "./presentation.js";

let mainWindow: BrowserWindow | undefined;
let windowReady = false;
function focusWindow() {
  if (!windowReady || !mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", focusWindow);
  // Cover signals and quit requests even before Electron is ready.
  let earlyQuit = false;
  const quitEarly = () => { earlyQuit = true; app.quit(); };
  const beforeReadyQuit = () => { earlyQuit = true; };
  process.on("SIGINT", quitEarly);
  process.on("SIGTERM", quitEarly);
  app.on("before-quit", beforeReadyQuit);
  void app.whenReady().then(async () => {
    if (earlyQuit) return;
    const statePath = join(app.getPath("userData"), "window-state.json");
    let saved: unknown;
    try { saved = JSON.parse(readFileSync(statePath, "utf8")); } catch { /* First launch or invalid state. */ }
    const primary = screen.getPrimaryDisplay();
    const areas = [primary, ...screen.getAllDisplays().filter(display => display.id !== primary.id)].map(display => display.workArea);
    const bounds = clampWindowState(saved, areas);
    const appRoot = desktopAppRoot(import.meta.url, app.getAppPath(), app.isPackaged);
    const paths = desktopPaths(appRoot, process.resourcesPath, app.isPackaged);
    const window = mainWindow = new BrowserWindow({
      ...bounds, show: false, title: "Cadence", backgroundColor: "#edf1f5", icon: paths.icon,
      webPreferences: { ...secureWebPreferences(appRoot),
        additionalArguments: [`--cadence-app-version=${app.getVersion()}`] },
    });
    window.once("ready-to-show", () => {
      if (window.isDestroyed()) return;
      windowReady = true;
      if (bounds.isMaximized) window.maximize();
      window.show();
    });
    const persist = () => {
      if (window.isDestroyed() || window.isMinimized()) return;
      try {
        mkdirSync(app.getPath("userData"), { recursive: true });
        writeFileSync(`${statePath}.tmp`, JSON.stringify({ ...window.getNormalBounds(), isMaximized: window.isMaximized() }), { mode: 0o600 });
        renameSync(`${statePath}.tmp`, statePath);
      } catch { /* Window preferences must never prevent shutdown. */ }
    };
    window.on("close", persist);
    const security = createDesktopSecurity({ mainWindow: window, recoveryDocumentUrl, app, shell });
    security.installGuards();
    const lifecycle = createDesktopLifecycle({
      security, app, window,
      loadApp: url => window.loadURL(url),
      loadRecovery: async status => {
        await window.loadURL(recoveryDocumentUrl);
        if (!window.isDestroyed()) window.webContents.send("cadence:status-changed", presentStatus(status));
      },
      startServer: async options => {
        // Resolve on every attempt so Retry picks up repaired runtime configuration.
        const env = loadDesktopRuntimeEnv();
        const cfg = config(env, { ...paths, host: "127.0.0.1", port: 0, allowedHosts: [], desktopToken: options.token });
        try { accessSync(cfg.python, constants.X_OK); } catch { throw new Error("Python is unavailable"); }
        return startServer(options, { env, cfg, onReportReady(reportId) {
          if (!Notification.isSupported()) return;
          const notification = new Notification({ title: "Your Cadence report is ready", body: "Open Cadence to read your weekly report." });
          // Keep the report identifier in Main; no renderer-supplied navigation.
          notification.on("click", () => { void reportId; focusWindow(); });
          notification.show();
        } });
      },
    });
    process.removeListener("SIGINT", quitEarly);
    process.removeListener("SIGTERM", quitEarly);
    app.removeListener("before-quit", beforeReadyQuit);
    lifecycle.subscribe(status => {
      if (!window.isDestroyed()) window.webContents.send("cadence:status-changed", presentStatus(status));
    });
    window.webContents.on("did-finish-load", () => {
      if (!window.isDestroyed()) window.webContents.send("cadence:status-changed", presentStatus(lifecycle.getStatus()));
    });
    ipcMain.handle("cadence:get-status", (event, ...args) => {
      security.assertAuthorizedIpcCaller(event, "cadence:get-status", args);
      return presentStatus(lifecycle.getStatus());
    });
    ipcMain.handle("cadence:retry-startup", async (event, ...args) => {
      security.assertAuthorizedIpcCaller(event, "cadence:retry-startup", args);
      await lifecycle.retry();
    });
    ipcMain.handle("cadence:open-external", async (event, ...args) => {
      const [url] = security.assertAuthorizedIpcCaller(event, "cadence:open-external", args);
      await shell.openExternal(url as string);
    });
    app.on("window-all-closed", () => { void lifecycle.shutdown().then(() => app.quit()).catch(() => {}); });
    await lifecycle.start();
  }).catch(() => { app.quit(); });
}
