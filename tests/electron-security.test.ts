import { afterEach, describe, expect, it, vi } from "vitest";
import type { BrowserWindow, IpcMainInvokeEvent, Session } from "electron";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDesktopSecurity, parseAllowedExternalUrl, reserveDownloadPath, sanitizeDownloadFilename, secureWebPreferences } from "../electron/security.js";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "cadence-electron-security-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const session = {
    webRequest: { onBeforeSendHeaders: vi.fn() },
    setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn(), on: vi.fn(),
  };
  const frame = { url: "http://127.0.0.1:43123/" };
  const contents = { mainFrame: frame, session, on: vi.fn(), setWindowOpenHandler: vi.fn() };
  const mainWindow = { webContents: contents } as unknown as BrowserWindow;
  const shell = { openExternal: vi.fn().mockResolvedValue(undefined) };
  const security = createDesktopSecurity({ mainWindow, recoveryDocumentUrl: "data:text/html,recovery", app: { getPath: () => directory }, shell });
  security.setActiveBackend({ port: 43123, token: "secret" });
  const event = { sender: contents, senderFrame: frame } as unknown as IpcMainInvokeEvent;
  return { security, event, frame, contents, session, shell, directory };
}

describe("desktop security", () => {
  it("specifies required BrowserWindow preferences and compiled preload", () => {
    expect(secureWebPreferences("/opt/cadence")).toEqual({
      sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true,
      allowRunningInsecureContent: false, preload: "/opt/cadence/dist-electron/electron/preload.cjs",
    });
  });
  it("injects only on exact live API URLs and strips every token casing elsewhere", () => {
    const { security } = fixture();
    const headers = { Accept: "application/json", "x-cadence-desktop-token": "forged", "X-CADENCE-DESKTOP-TOKEN": "duplicate" };
    for (const path of ["/api", "/api/", "/api/v2/health?x=1"]) {
      expect(security.headersForUrl(`http://127.0.0.1:43123${path}`, headers)).toEqual({ Accept: "application/json", "X-Cadence-Desktop-Token": "secret" });
    }
    for (const url of [
      "http://127.0.0.1:43123/", "http://127.0.0.1:43123/apiary", "http://127.0.0.1:43123/API/x",
      "http://127.0.0.1:43124/api", "http://localhost:43123/api", "https://127.0.0.1:43123/api",
      "https://example.com/api", "file:///api", "blob:http://127.0.0.1:43123/id", "invalid",
    ]) expect(security.headersForUrl(url, headers), url).toEqual({ Accept: "application/json" });
    expect(headers["x-cadence-desktop-token"]).toBe("forged");
  });
  it("refreshes installed callbacks and strips stale ports after retry or clearing", () => {
    const { security, session } = fixture();
    security.installGuards(session as unknown as Session);
    const [filter, listener] = session.webRequest.onBeforeSendHeaders.mock.calls[0]!;
    expect(filter).toEqual({ urls: ["<all_urls>"] });
    const request = (port: number) => {
      const callback = vi.fn();
      listener({ url: `http://127.0.0.1:${port}/api`, requestHeaders: { "x-cadence-desktop-token": "stale" } }, callback);
      return callback.mock.calls[0]![0].requestHeaders;
    };
    expect(request(43123)).toEqual({ "X-Cadence-Desktop-Token": "secret" });
    const binding = { port: 43124, token: "new-secret" };
    security.setActiveBackend(binding);
    binding.token = "mutated";
    expect(request(43123)).toEqual({});
    expect(request(43124)).toEqual({ "X-Cadence-Desktop-Token": "new-secret" });
    expect(() => security.setActiveBackend({ port: 0, token: "" })).toThrow();
    expect(request(43124)).toEqual({ "X-Cadence-Desktop-Token": "new-secret" });
    security.clearActiveBackend();
    expect(request(43124)).toEqual({});
  });
  it("validates identity, top frame, live document and every IPC argument tuple", () => {
    const { security, event, frame } = fixture();
    expect(security.assertAuthorizedIpcCaller(event, "cadence:get-status", [])).toEqual([]);
    expect(security.assertAuthorizedIpcCaller(event, "cadence:open-external", ["https://example.com"])).toEqual(["https://example.com"]);
    for (const altered of [
      { ...event, sender: {} }, { ...event, senderFrame: { url: frame.url } }, { ...event, senderFrame: null },
    ]) expect(() => security.assertAuthorizedIpcCaller(altered as IpcMainInvokeEvent, "cadence:get-status", [])).toThrow();
    for (const url of ["https://example.com", "http://localhost:43123", "http://127.0.0.1:43124", "file:///tmp/app", "http://user@127.0.0.1:43123"]) {
      frame.url = url;
      expect(() => security.assertAuthorizedIpcCaller(event, "cadence:get-status", [])).toThrow();
    }
    frame.url = "http://127.0.0.1:43123/tasks";
    for (const args of [[{}], [null], ["unexpected"]]) expect(() => security.assertAuthorizedIpcCaller(event, "cadence:get-status", args)).toThrow();
    for (const args of [[], [{}], [null], ["http://example.com"], ["https://example.com", "extra"]]) {
      expect(() => security.assertAuthorizedIpcCaller(event, "cadence:open-external", args)).toThrow();
    }
    security.setActiveBackend({ port: 43124, token: "new" });
    expect(() => security.assertAuthorizedIpcCaller(event, "cadence:get-status", [])).toThrow();
    frame.url = "http://127.0.0.1:43124/";
    expect(() => security.assertAuthorizedIpcCaller(event, "cadence:get-status", [])).not.toThrow();
    security.clearActiveBackend();
    expect(() => security.assertAuthorizedIpcCaller(event, "cadence:get-status", [])).toThrow();
  });
  it("isolates recovery and app channels even without a backend", () => {
    const { security, event, frame } = fixture();
    expect(() => security.assertAuthorizedIpcCaller(event, "cadence:retry-startup", [])).toThrow();
    frame.url = "data:text/html,recovery";
    for (const clear of [false, true]) {
      if (clear) security.clearActiveBackend();
      expect(() => security.assertAuthorizedIpcCaller(event, "cadence:retry-startup", [])).not.toThrow();
      expect(() => security.assertAuthorizedIpcCaller(event, "cadence:retry-startup", [{}])).toThrow();
      expect(() => security.assertAuthorizedIpcCaller(event, "cadence:get-status", [])).toThrow();
      expect(() => security.assertAuthorizedIpcCaller(event, "cadence:open-external", ["https://example.com"])).toThrow();
    }
    frame.url += "#forged";
    expect(() => security.assertAuthorizedIpcCaller(event, "cadence:retry-startup", [])).toThrow();
  });
  it.each(["http://example.com", "javascript:alert(1)", "file:///tmp/x", "https://user:pass@example.com", "https://user@example.com", " https://example.com", "https://example.com/a b", "https://exam\tple.com", "https://example.com/\u0000", "not a URL", null, {}])("rejects unsafe external URL %j", (url) => {
    expect(parseAllowedExternalUrl(url)).toBeNull();
  });
  it("accepts HTTPS URLs", () => {
    expect(parseAllowedExternalUrl("https://example.com/path?q=1#x")?.href).toBe("https://example.com/path?q=1#x");
  });
  it("blocks navigation, denies popups and permissions, opens validated external URLs", () => {
    const { security, session, contents, shell } = fixture();
    security.installGuards();
    for (const [, listener] of contents.on.mock.calls) {
      const event = { preventDefault: vi.fn() };
      listener(event, "http://127.0.0.1:43123/tasks");
      expect(event.preventDefault).not.toHaveBeenCalled();
      listener(event, "https://example.com");
      expect(event.preventDefault).toHaveBeenCalledOnce();
      security.setActiveBackend({ port: 43124, token: "new" });
      listener(event, "http://127.0.0.1:43123/tasks");
      expect(event.preventDefault).toHaveBeenCalledTimes(2);
      security.setActiveBackend({ port: 43123, token: "secret" });
    }
    const popup = contents.setWindowOpenHandler.mock.calls[0]![0];
    expect(popup({ url: "javascript:alert(1)" })).toEqual({ action: "deny" });
    expect(shell.openExternal).not.toHaveBeenCalled();
    expect(popup({ url: "https://example.com" })).toEqual({ action: "deny" });
    expect(shell.openExternal).toHaveBeenCalledWith("https://example.com/");
    const callback = vi.fn();
    session.setPermissionRequestHandler.mock.calls[0]![0]({}, "camera", callback);
    expect(callback).toHaveBeenCalledWith(false);
    expect(session.setPermissionCheckHandler.mock.calls[0]![0]()).toBe(false);
  });
  it("restricts downloads to current app blobs and saves collision-safe names", () => {
    const { security, session, contents, directory } = fixture();
    security.installGuards();
    const download = session.on.mock.calls[0]![1];
    const item = (url: string) => ({ getURL: () => url, getFilename: () => "../../score.pdf", setSavePath: vi.fn(), once: vi.fn() });
    for (const url of ["https://example.com/a", "http://127.0.0.1:43123/a", "blob:http://127.0.0.1:43124/id", "blob:http://localhost:43123/id", "blob:http://127.0.0.1:43123.evil/id"]) {
      const event = { preventDefault: vi.fn() };
      download(event, item(url), contents);
      expect(event.preventDefault).toHaveBeenCalledOnce();
    }
    const event = { preventDefault: vi.fn() };
    const accepted = item("blob:http://127.0.0.1:43123/id");
    download(event, accepted, {});
    expect(event.preventDefault).toHaveBeenCalledOnce();
    writeFileSync(join(directory, "score.pdf"), "existing");
    download({ preventDefault: vi.fn() }, accepted, contents);
    expect(accepted.setSavePath).toHaveBeenCalledWith(join(directory, "score (1).pdf"));
    expect(readFileSync(join(directory, "score.pdf"), "utf8")).toBe("existing");
    accepted.once.mock.calls[0]![1]({}, "cancelled");
    expect(reserveDownloadPath(directory, "score.pdf")).toBe(join(directory, "score (1).pdf"));
    security.setActiveBackend({ port: 43124, token: "new" });
    expect(security.isAllowedDownload(accepted.getURL())).toBe(false);
    expect(security.isAllowedDownload("blob:http://127.0.0.1:43124/id")).toBe(true);
    security.clearActiveBackend();
    expect(security.isAllowedDownload("blob:http://127.0.0.1:43124/id")).toBe(false);
  });
  it.each([
    ["../../score.pdf", "score.pdf"], ["..\\..\\score.pdf", "score.pdf"],
    ["...", "download"], ["CON.txt", "_CON.txt"], ["a:b?.pdf", "a_b_.pdf"],
    [" score.pdf. ", "score.pdf"], ["\u0000a.pdf", "_a.pdf"],
  ])("sanitizes %j", (input, expected) => expect(sanitizeDownloadFilename(input)).toBe(expected));
  it("bounds Unicode filenames and reserves distinct paths", () => {
    const { directory } = fixture();
    expect(Buffer.byteLength(sanitizeDownloadFilename("音".repeat(200)))).toBeLessThanOrEqual(180);
    expect(reserveDownloadPath(directory, "x.pdf")).not.toBe(reserveDownloadPath(directory, "x.pdf"));
  });
});
