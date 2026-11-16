import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";

const runtimeKeys = new Set([
  "CADENCE_DATA_DIR", "CADENCE_PYTHON_BIN", "CADENCE_TZ",
  "CADENCE_OPENCODE_BIN", "CADENCE_CONFIGURED_PROVIDERS", "PATH",
  "CADENCE_DB_SERVER", "CADENCE_DB_PORT", "CADENCE_DB_DATABASE",
  "CADENCE_DB_USER", "CADENCE_DB_PASSWORD", "CADENCE_DB_ENCRYPT",
  "CADENCE_DB_TRUST_SERVER_CERTIFICATE", "CADENCE_DB_CONNECTION_TIMEOUT_MS",
  "CADENCE_DB_REQUEST_TIMEOUT_MS",
]);

/** EnvironmentFile syntax, without shell expansion. Unknown keys are ignored.
 * Comments start on their own line; inline # and ; are literal values.
 * Like systemd, export directives are not assignments.
 */
export function parseDesktopRuntimeEnv(source: string): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  const text = source.replace(/\r\n/g, "\n");
  let i = 0;
  while (i < text.length) {
    while (text[i] === " " || text[i] === "\t" || text[i] === "\n") i++;
    const start = i;
    while (i < text.length && text[i] !== "=" && text[i] !== "\n") i++;
    const key = text.slice(start, i).trim();
    if (text[i] !== "=" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    i++;
    while (text[i] === " " || text[i] === "\t") i++;
    const quote = text[i] === "'" || text[i] === '"' ? text[i++] : undefined;
    let value = "", closed = !quote;
    while (i < text.length) {
      const c = text[i++];
      if (quote && c === quote) { closed = true; break; }
      if (!quote && c === "\n") break;
      if (c === "\\" && quote !== "'" && i < text.length) {
        const next = text[i]!;
        if (next === "\n") { i++; continue; }
        if (!quote || ['"', "\\", "$", "`"].includes(next)) {
          value += next; i++; continue;
        }
      }
      value += c;
    }
    if (!closed) throw new Error(`Unterminated quote in desktop environment: ${key}`);
    if (quote) while (i < text.length && text[i] !== "\n") i++;
    if (runtimeKeys.has(key)) result[key] = quote ? value : value.trimEnd();
  }
  return result;
}

/** Return a new environment; Main can apply it before constructing the backend.
 * File values can only set runtimeKeys, never desktop transport/native paths.
 */
export function loadDesktopRuntimeEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const home = env.HOME ?? homedir();
  const configHome = env.XDG_CONFIG_HOME || join(home, ".config");
  for (const path of [home, configHome])
    if (!isAbsolute(path) || path.includes("~"))
      throw new Error("Desktop home/config paths must be absolute with no ~");
  let fileEnv: NodeJS.ProcessEnv = {};
  try {
    fileEnv = parseDesktopRuntimeEnv(readFileSync(join(configHome, "cadence/v2.env"), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const merged: NodeJS.ProcessEnv = { ...fileEnv };
  for (const [key, value] of Object.entries(env))
    if (value !== undefined) merged[key] = value;
  merged.CADENCE_DATA_DIR ??= join(home, ".local/share/cadence/v2");
  merged.CADENCE_PYTHON_BIN ??= join(merged.CADENCE_DATA_DIR, "analyzer-venv/bin/python");
  merged.CADENCE_TZ ??= "Asia/Amman";
  merged.PATH = [...new Set([
    ...(merged.PATH ?? "/usr/local/bin:/usr/bin:/bin").split(delimiter).filter(Boolean),
    join(home, ".opencode/bin"), join(home, ".local/bin"),
  ])].join(delimiter);
  return merged;
}
