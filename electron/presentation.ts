import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { LifecycleStatus } from "./lifecycle.js";

export function desktopAppRoot(moduleUrl: string, appPath: string, packaged: boolean): string {
  return packaged ? appPath : resolve(dirname(fileURLToPath(moduleUrl)), "../..");
}

export function desktopPaths(appRoot: string, resources: string, packaged: boolean) {
  return {
    analyzer: resolve(packaged ? resources : appRoot, "analyzer/analyze.py"),
    sqliteBindingPath: resolve(packaged ? resources : resolve(appRoot, "dist-electron"), "native/better_sqlite3.node"),
    clientDir: resolve(appRoot, "client/dist"),
    icon: resolve(appRoot, "dist-electron/cadence-256.png"),
  };
}

const messages = {
  idle: ["Opening Cadence", "Preparing your workspace."],
  starting: ["Opening Cadence", "Preparing your workspace. This may take a moment."],
  running: ["Cadence is ready", "Opening your workspace."],
  lock_lost: ["Cadence paused", "Another process took ownership of your data. Close other Cadence instances, then retry."],
  lock: ["Your workspace is already open", "Close the other Cadence instance using this data folder, then retry."],
  restore: ["A restore needs attention", "Finish or recover the interrupted restore before retrying. Your data has been left in place."],
  python: ["Python is unavailable", "Check the configured Python installation, then retry."],
  database: ["Your database could not open", "Check that your data folder is accessible and the desktop installation is complete, then retry."],
  error: ["Cadence could not start", "Check your desktop installation and data folder, then retry."],
  shutting_down: ["Closing Cadence", "Waiting for your workspace to close safely."],
  stopped: ["Cadence is closed", "Your workspace has closed."],
} as const;

/** Only fixed copy crosses into the renderer; backend diagnostics may contain secrets. */
export function presentStatus(status: Readonly<LifecycleStatus>) {
  let category: keyof typeof messages = status.state;
  if (status.state === "error") {
    const error = status.error ?? "";
    if (/restore-in-progress|incomplete restore/i.test(error)) category = "restore";
    else if (/runtime lock|RuntimeLockError/i.test(error)) category = "lock";
    else if (/python/i.test(error)) category = "python";
    else if (/sqlite|database|SQLITE_|\.node\b/i.test(error)) category = "database";
  }
  const [title, message] = messages[category];
  return Object.freeze({ state: status.state, generation: status.generation, category, title, message,
    canRetry: status.state === "error" || status.state === "lock_lost" });
}

export interface Rectangle { x: number; y: number; width: number; height: number }
export interface WindowState extends Rectangle { isMaximized: boolean }
export function clampWindowState(value: unknown, areas: readonly Rectangle[]): WindowState {
  const input = value && typeof value === "object" ? value as Partial<WindowState> : {};
  const finite = (v: unknown, fallback: number) => typeof v === "number" && Number.isFinite(v) ? Math.round(v) : fallback;
  const primary = areas[0] ?? { x: 0, y: 0, width: 1280, height: 800 };
  const x = finite(input.x, primary.x), y = finite(input.y, primary.y);
  const area = areas.find(a => x >= a.x && x < a.x + a.width && y >= a.y && y < a.y + a.height) ?? primary;
  const width = Math.min(area.width, Math.max(640, finite(input.width, 1180)));
  const height = Math.min(area.height, Math.max(480, finite(input.height, 820)));
  return { x: Math.max(area.x, Math.min(x, area.x + area.width - width)),
    y: Math.max(area.y, Math.min(y, area.y + area.height - height)), width, height,
    isMaximized: input.isMaximized === true };
}

export function recoveryHtml(): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>Cadence</title><style>
*{box-sizing:border-box}body{margin:0;background:#edf1f5;color:#192b3c;font:15px/1.55 system-ui,sans-serif}
header{padding:24px 5vw;background:#fff;border-bottom:1px solid #cbd5df;font:32px Georgia,serif;color:#243c57}
main{max-width:640px;margin:12vh auto;padding:0 28px}h1{font:400 clamp(30px,5vw,46px)/1.17 Georgia,serif;letter-spacing:-.035em;margin:0 0 24px}
p{max-width:60ch;color:#52677b;margin:0 0 28px}button{font:550 15px system-ui,sans-serif;padding:12px 24px;border:1px solid #243c57;border-radius:5px;background:#243c57;color:white;cursor:pointer}
button:hover{background:#365471}button:focus-visible{outline:3px solid #607f9c;outline-offset:3px}button:disabled{opacity:.5;cursor:wait}
</style></head><body><header>Cadence</header><main aria-live="polite"><h1 id="title">Opening Cadence</h1><p id="message">Preparing your workspace.</p><button id="retry" hidden>Retry</button></main>
<script>
const button=document.getElementById('retry');
window.cadenceDesktop?.onStatusChange(status=>{
 document.getElementById('title').textContent=status.title;
 document.getElementById('message').textContent=status.message;
 button.hidden=!status.canRetry;button.disabled=false;
});
button.addEventListener('click',async()=>{button.disabled=true;try{await window.cadenceDesktop?.retryStartup()}catch{button.disabled=false}});
</script></body></html>`;
}
export const recoveryDocumentUrl = `data:text/html;charset=utf-8,${encodeURIComponent(recoveryHtml())}`;
