import { contextBridge, ipcRenderer } from "electron";

const versionArgument = process.argv.find(value => value.startsWith("--cadence-app-version="));
const api = Object.freeze({
  isDesktop: true as const,
  appVersion: versionArgument?.slice("--cadence-app-version=".length) ?? "unknown",
  getStatus: () => ipcRenderer.invoke("cadence:get-status"),
  onStatusChange(callback: (status: unknown) => void) {
    const listener = (_event: Electron.IpcRendererEvent, status: unknown) => callback(status);
    ipcRenderer.on("cadence:status-changed", listener);
    return () => { ipcRenderer.removeListener("cadence:status-changed", listener); };
  },
  retryStartup: () => ipcRenderer.invoke("cadence:retry-startup"),
  openExternal: (url: string) => ipcRenderer.invoke("cadence:open-external", url),
});
contextBridge.exposeInMainWorld("cadenceDesktop", api);
