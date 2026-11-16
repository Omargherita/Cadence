import type { BrowserWindow, IpcMainInvokeEvent, Session, WebPreferences } from "electron";
import { closeSync, openSync, unlinkSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { z } from "zod";

const tokenHeader = "X-Cadence-Desktop-Token";
const bindingSchema = z.object({ port: z.number().int().min(1).max(65535), token: z.string().min(1) }).strict();
export type BackendBinding = z.infer<typeof bindingSchema>;
export type DesktopChannel = "cadence:get-status" | "cadence:open-external" | "cadence:retry-startup";

export function secureWebPreferences(appPath: string): WebPreferences {
  return {
    sandbox: true, contextIsolation: true, nodeIntegration: false,
    webSecurity: true, allowRunningInsecureContent: false,
    preload: resolve(appPath, "dist-electron/electron/preload.cjs"),
  };
}

export function parseAllowedExternalUrl(value: unknown): URL | null {
  if (typeof value !== "string" || /[\s\p{Cc}]/u.test(value)) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password ? url : null;
  } catch { return null; }
}
const externalUrlSchema = z.string().refine((url) => parseAllowedExternalUrl(url) !== null, "Invalid external URL");
const payloadSchemas = {
  "cadence:get-status": z.tuple([]),
  "cadence:open-external": z.tuple([externalUrlSchema]),
  "cadence:retry-startup": z.tuple([]),
};

export function sanitizeDownloadFilename(filename: string): string {
  // Treat both platform separators as separators, regardless of the host OS.
  let name = basename(filename.replaceAll("\\", "/"))
    .replace(/[<>:"/\\|?*\p{Cc}\p{Cf}]/gu, "_").replace(/^[.\s]+|[.\s]+$/gu, "");
  if (!name) name = "download";
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) name = `_${name}`;
  // Bound UTF-8 size as well as character count for common filesystem limits.
  while (Buffer.byteLength(name) > 180) name = name.slice(0, -1);
  return name;
}

/** Reserve atomically, so existing files and simultaneous downloads are never overwritten. */
export function reserveDownloadPath(directory: string, filename: string): string {
  const name = sanitizeDownloadFilename(filename);
  const extension = extname(name);
  const stem = name.slice(0, name.length - extension.length);
  for (let suffix = 0; ; suffix++) {
    const path = join(directory, suffix === 0 ? name : `${stem} (${suffix})${extension}`);
    try {
      closeSync(openSync(path, "wx", 0o600));
      return path;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
}

export interface SecurityOptions {
  mainWindow: BrowserWindow;
  /** The exact URL of the dedicated document created by Main, never renderer input. */
  recoveryDocumentUrl: string;
  app: { getPath(name: "downloads"): string };
  shell: { openExternal(url: string): Promise<void> };
}

/** One instance per desktop session; callbacks always read the current binding. */
export function createDesktopSecurity(options: SecurityOptions) {
  let activeBackend: Readonly<BackendBinding> | undefined;
  const { mainWindow, recoveryDocumentUrl, app, shell } = options;
  const origin = () => activeBackend ? `http://127.0.0.1:${activeBackend.port}` : undefined;
  function isAppDocument(value: string): boolean {
    if (!activeBackend) return false;
    try {
      const url = new URL(value);
      return url.protocol === "http:" && url.hostname === "127.0.0.1"
        && Number(url.port || "80") === activeBackend.port && !url.username && !url.password;
    } catch { return false; }
  }
  function headersForUrl(urlValue: string, input: Record<string, string>): Record<string, string> {
    const headers = { ...input };
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === tokenHeader.toLowerCase()) delete headers[key];
    }
    try {
      const url = new URL(urlValue);
      if (activeBackend && url.protocol === "http:" && url.hostname === "127.0.0.1"
        && url.port === String(activeBackend.port) && (url.pathname === "/api" || url.pathname.startsWith("/api/"))) {
        headers[tokenHeader] = activeBackend.token;
      }
    } catch { /* Invalid URLs never receive credentials. */ }
    return headers;
  }
  function assertAuthorizedIpcCaller(event: IpcMainInvokeEvent, channel: DesktopChannel, args: unknown[]) {
    if (!Object.hasOwn(payloadSchemas, channel)
      || event.sender !== mainWindow.webContents
      || !event.senderFrame || event.senderFrame !== mainWindow.webContents.mainFrame) {
      throw new Error("Unauthorized IPC caller");
    }
    const url = event.senderFrame.url;
    if (channel === "cadence:retry-startup" ? url !== recoveryDocumentUrl : !isAppDocument(url)) {
      throw new Error("Unauthorized IPC document");
    }
    return payloadSchemas[channel].parse(args);
  }
  function isAllowedDownload(urlValue: string): boolean {
    const base = origin();
    if (!base || !urlValue.startsWith(`blob:${base}/`)) return false;
    try { return new URL(urlValue).origin === base; } catch { return false; }
  }
  function installGuards(session: Session = mainWindow.webContents.session): void {
    session.webRequest.onBeforeSendHeaders({ urls: ["<all_urls>"] }, (details, callback) => {
      callback({ requestHeaders: headersForUrl(details.url, details.requestHeaders) });
    });
    const guardNavigation = (event: { preventDefault(): void }, url: string) => {
      if (!isAppDocument(url)) event.preventDefault();
    };
    mainWindow.webContents.on("will-navigate", guardNavigation);
    mainWindow.webContents.on("will-redirect", guardNavigation);
    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
      const allowed = parseAllowedExternalUrl(url);
      if (allowed) void shell.openExternal(allowed.href).catch(() => {});
      return { action: "deny" };
    });
    session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    session.setPermissionCheckHandler(() => false);
    session.on("will-download", (event, item, contents) => {
      if (contents !== mainWindow.webContents || !isAllowedDownload(item.getURL())) {
        event.preventDefault();
        return;
      }
      let path: string;
      try {
        path = reserveDownloadPath(app.getPath("downloads"), item.getFilename());
        item.setSavePath(path);
      } catch {
        event.preventDefault();
        return;
      }
      item.once("done", (_event, state) => {
        if (state !== "completed") {
          try { unlinkSync(path); } catch { /* Already removed by Electron. */ }
        }
      });
    });
  }
  return {
    setActiveBackend(binding: BackendBinding) { activeBackend = Object.freeze(bindingSchema.parse(binding)); },
    clearActiveBackend() { activeBackend = undefined; },
    headersForUrl, assertAuthorizedIpcCaller, isAllowedDownload, installGuards,
  };
}
