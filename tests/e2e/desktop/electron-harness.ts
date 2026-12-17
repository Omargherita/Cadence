import { test as base, expect, _electron, type ElectronApplication, type Page } from "@playwright/test";
import { constants } from "node:fs";
import { access, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { homedir, tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import JSZip from "jszip";
import sharp from "sharp";
import { parseDesktopRuntimeEnv } from "../../../server/desktop-env.js";
import type { DbConfig } from "../../../server/config.js";
import { provisionTestDatabase, type ProvisionedTestDb } from "../../db-provision.js";
import { pdf, xml } from "../../helpers.js";

export { expect, pdf, xml };
const execute = promisify(execFile);
const packagedExecutable = fileURLToPath(new URL("../../../release/linux-unpacked/cadence", import.meta.url));

/** Read host configuration before creating an isolated environment. Never execute a shell/env file. */
export async function resolveHostPython(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const hostHome = env.HOME || homedir();
  let python = env.CADENCE_PYTHON_BIN;
  if (!python) {
    try {
      const source = await readFile(join(env.XDG_CONFIG_HOME || join(hostHome, ".config"), "cadence/v2.env"), "utf8");
      python = parseDesktopRuntimeEnv(source).CADENCE_PYTHON_BIN;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  python ||= join(hostHome, ".local/share/cadence/v2/analyzer-venv/bin/python");
  if (!isAbsolute(python) || python.includes("~"))
    throw new Error(`Host CADENCE_PYTHON_BIN must be an absolute executable path: ${python}`);
  try {
    await access(python, constants.X_OK);
    if (!(await stat(python)).isFile()) throw new Error("Not a file");
    await execute(python, ["-c", "import sys; assert sys.version_info.major == 3"], { timeout: 10_000 });
  } catch (cause) {
    throw new Error(`Host Python is unavailable: ${python}`, { cause });
  }
  return python;
}

export interface DesktopPaths {
  root: string;
  home: string;
  configHome: string;
  dataHome: string;
  cacheHome: string;
  dataDir: string;
  downloads: string;
  binDir: string;
  python: string;
  dbConfig: Readonly<DbConfig>;
}
export type ProviderMode = "disabled" | "deterministic";
export interface DesktopLaunchOptions {
  env?: NodeJS.ProcessEnv;
  providers?: ProviderMode;
  /** Recovery launches wait for the recovery document instead of the HTTP application. */
  screen?: "app" | "recovery";
  args?: string[];
  timeout?: number;
  /** Called before every launch, with no backend holding the database or media open. */
  beforeLaunch?: (paths: Readonly<DesktopPaths>, env: NodeJS.ProcessEnv) => Promise<void>;
}
export interface DesktopHarnessOptions extends DesktopLaunchOptions {
  /** Seed media, config files, or .restore-in-progress before the first launch. */
  prepare?: (paths: Readonly<DesktopPaths>) => Promise<void>;
  /** Custom deterministic provider responses, serialized into the temporary shims. */
  providerResponses?: { teacher?: unknown; report?: unknown; spotTips?: unknown; coaching?: unknown };
  autoLaunch?: boolean;
}

/** Disabled mode still shadows all three real CLIs, preventing ambient authenticated runs. */
async function installProviderShims(paths: DesktopPaths, responses: DesktopHarnessOptions["providerResponses"]) {
  const teacher = responses?.teacher ?? {
    summary: "Practice in short sections.",
    observations: [{ text: "Read each phrase before playing.", basis: "practice", metric: null }],
    references: [{ id: "abrsm-hands-separate", claim: "Use separate hands" }, { id: "mental-practice-lead", claim: "Lead" }],
    mutations: [],
  };
  const report = responses?.report ?? {
    summary: "A consistent week.", completed: ["Practice"], concerns: [], nextWeek: ["Continue"],
  };
  const spotTips = responses?.spotTips ?? {
    fingering: "Plan finger changes in measure 1.",
    timing: "Count measure 1 aloud.",
    pedal: "Try measure 1 without pedal.",
    handCoordination: "Rehearse each hand separately.",
  };
  const coaching = responses?.coaching ?? {
    relevanceReason: "Open practice goal",
    explanation: "Slow repetitions help you hear uneven attacks.",
    exercise: {
      title: "Pulse check",
      durationMinutes: 3,
      steps: ["Tap a steady beat.", "Play three times without losing the beat."],
    },
  };
  for (const command of ["codex", "opencode", "agy"]) {
    // Use the host Node executable directly: PATH is deliberately changed and Electron
    // must not be used as a Node interpreter for the provider child processes.
    await writeFile(join(paths.binDir, command), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (process.env.CADENCE_E2E_PROVIDER_MODE !== 'deterministic') process.exit(127);
if (args.includes('--help')) {
  console.log('--image --skip-git-repo-check --ephemeral --sandbox --add-dir --output-schema --output-last-message --output-format --json-schema --mode --disable-slash-commands --format --standalone --file');
} else if (args[0] === 'login' || args[0] === 'auth') {
  console.log('1 credential: logged in');
} else if (args[0] === 'models') {
  console.log('cadence/deterministic');
} else {
  const prompt = args.includes('--file') ? fs.readFileSync(args[args.indexOf('--file') + 1], 'utf8') : fs.readFileSync(0, 'utf8');
  const result = prompt.includes('Write a grounded weekly task report.') ? ${JSON.stringify(report)}
    : prompt.includes('Generate spot-specific practical piano tips.') ? ${JSON.stringify(spotTips)}
    : prompt.includes('Coach this single saved improvement point.') ? ${JSON.stringify(coaching)}
    : ${JSON.stringify(teacher)};
  if (${JSON.stringify(command)} === 'codex') fs.writeFileSync(args[args.indexOf('-o') + 1], JSON.stringify(result));
  else if (${JSON.stringify(command)} === 'opencode') console.log(JSON.stringify({type:'text',part:{type:'text',text:JSON.stringify(result)}}));
  else console.log(JSON.stringify({structured_output:result}));
}
`, { mode: 0o700 });
  }
}

export class DesktopHarness {
  private application?: ElectronApplication;
  private window?: Page;
  private disposed = false;
  readonly traces: string[] = [];
  private readonly ambient: NodeJS.ProcessEnv;
  private constructor(
    readonly paths: Readonly<DesktopPaths>,
    private options: DesktopHarnessOptions,
    private readonly provisionedDb: ProvisionedTestDb,
  ) {
    this.ambient = { ...process.env };
    // Runtime configuration and provider settings must not leak in from the host.
    for (const key of Object.keys(this.ambient))
      if (key.startsWith("CADENCE_") || key.startsWith("OPENCODE_") || key === "NODE_OPTIONS" || key === "ELECTRON_RUN_AS_NODE")
        delete this.ambient[key];
  }
  static async create(options: DesktopHarnessOptions = {}): Promise<DesktopHarness> {
    const python = await resolveHostPython();
    const provisionedDb = await provisionTestDatabase({ env: process.env });
    let root: string | undefined;
    let harness: DesktopHarness | undefined;
    const systemTmp = tmpdir();
    const tmpBase = systemTmp.length > 48 ? "/tmp" : systemTmp;
    try {
      root = await mkdtemp(join(tmpBase, "cadence-e2e-"));
      const paths: DesktopPaths = {
        root, python, home: join(root, "home"), configHome: join(root, "config"),
        dataHome: join(root, "data"), cacheHome: join(root, "cache"),
        dataDir: join(root, "data/cadence/v2"), downloads: join(root, "downloads"), binDir: join(root, "bin"),
        dbConfig: Object.freeze({ ...provisionedDb.dbConfig }),
      };
      harness = new DesktopHarness(Object.freeze(paths), options, provisionedDb);
      for (const path of [paths.home, paths.configHome, paths.dataHome, paths.cacheHome, paths.dataDir, paths.downloads, paths.binDir, join(root, "tmp"), join(root, "state")])
        await mkdir(path, { recursive: true });
      await writeFile(join(paths.configHome, "user-dirs.dirs"), `XDG_DOWNLOAD_DIR="${paths.downloads}"\n`);
      await installProviderShims(paths, options.providerResponses);
      await options.prepare?.(paths);
      if (options.autoLaunch !== false) await harness.launch();
      return harness;
    } catch (error) {
      if (harness) {
        await harness.dispose();
      } else {
        try {
          await provisionedDb.cleanup();
        } finally {
          if (root) await rm(root, { recursive: true, force: true });
        }
      }
      throw error;
    }
  }
  get electronApp(): ElectronApplication {
    if (!this.application) throw new Error("Electron is not running");
    return this.application;
  }
  get page(): Page {
    if (!this.window) throw new Error("Electron has no attached window");
    return this.window;
  }
  get dataDir() { return this.paths.dataDir; }
  get home() { return this.paths.home; }
  get downloads() { return this.paths.downloads; }
  get dbConfig() { return this.paths.dbConfig; }

  async launch(overrides: DesktopLaunchOptions = {}): Promise<Page> {
    if (this.disposed) throw new Error("Desktop harness is disposed");
    if (this.application) throw new Error("Close Electron before launching it again");
    const options = { ...this.options, ...overrides };
    const fixed = {
      HOME: this.paths.home, XDG_CONFIG_HOME: this.paths.configHome,
      XDG_DATA_HOME: this.paths.dataHome, XDG_CACHE_HOME: this.paths.cacheHome,
      XDG_STATE_HOME: join(this.paths.root, "state"), XDG_DOWNLOAD_DIR: this.paths.downloads,
      CADENCE_DATA_DIR: this.paths.dataDir, TMPDIR: join(this.paths.root, "tmp"),
    };
    const db = this.provisionedDb.dbConfig;
    const dbDefaults: NodeJS.ProcessEnv = {
      CADENCE_DB_SERVER: db.server,
      CADENCE_DB_PORT: String(db.port),
      CADENCE_DB_DATABASE: db.database,
      CADENCE_DB_USER: db.user,
      CADENCE_DB_PASSWORD: db.password,
      CADENCE_DB_ENCRYPT: String(db.encrypt),
      CADENCE_DB_TRUST_SERVER_CERTIFICATE: String(db.trustServerCertificate),
      CADENCE_DB_CONNECTION_TIMEOUT_MS: String(db.connectionTimeoutMs),
      CADENCE_DB_REQUEST_TIMEOUT_MS: String(db.requestTimeoutMs),
    };
    const env: NodeJS.ProcessEnv = {
      ...this.ambient, ...dbDefaults, CADENCE_PYTHON_BIN: this.paths.python, CADENCE_DISABLE_REPORTS: "1",
      ...this.options.env, ...overrides.env, ...fixed,
    };
    await options.beforeLaunch?.(this.paths, env);
    // Hooks may vary runtime settings, but cannot redirect profile/data writes.
    for (const [key, value] of Object.entries(fixed)) {
      if (env[key] !== value) throw new Error(`Launch hook changed isolated ${key}`);
    }
    env.PATH = `${this.paths.binDir}${delimiter}${env.PATH ?? "/usr/local/bin:/usr/bin:/bin"}`;
    env.CADENCE_OPENCODE_BIN = join(this.paths.binDir, "opencode");
    env.CADENCE_E2E_PROVIDER_MODE = options.providers ?? "disabled";
    env.CADENCE_CONFIGURED_PROVIDERS = options.providers === "deterministic" ? "codex,antigravity,opencode" : "";
    // Playwright requires defined string values in Electron launch environments.
    const launchEnv = Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined));
    try {
      await access(packagedExecutable, constants.X_OK);
      this.application = await _electron.launch({
        executablePath: packagedExecutable, cwd: "/tmp", env: launchEnv,
        args: options.args ?? [], timeout: options.timeout ?? 60_000,
      });
      await this.application.context().tracing.start({ screenshots: true, snapshots: true, sources: true });
      this.window = await this.application.firstWindow({ timeout: options.timeout ?? 60_000 });
      if (options.screen === "recovery")
        await this.window.waitForURL(/^data:text\/html/, { timeout: options.timeout ?? 60_000 });
      else
        await this.window.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\//, { timeout: options.timeout ?? 60_000 });
      await this.window.waitForLoadState("domcontentloaded");
      return this.window;
    } catch (error) {
      await this.close();
      throw error;
    }
  }
  async close(): Promise<void> {
    if (!this.application) return;
    const tracePath = join(this.paths.root, `trace-${this.traces.length + 1}.zip`);
    try {
      await this.application.context().tracing.stop({ path: tracePath });
      this.traces.push(tracePath);
    } catch {
      // A test may deliberately quit/crash Electron; its context is already gone.
    }
    await this.application.close();
    this.application = undefined;
    this.window = undefined;
  }
  /** Retain HOME, SQL Server database, media and Chromium storage; only replace the Electron process. */
  async restart(options: DesktopLaunchOptions = {}): Promise<Page> {
    await this.close();
    return this.launch(options);
  }
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    try {
      await this.close();
    } finally {
      try {
        await this.provisionedDb.cleanup();
      } finally {
        await rm(this.paths.root, { recursive: true, force: true });
      }
    }
  }
  apiUrl(path: string) { return apiUrl(this.page, path); }
  request(path: string, options: RendererRequestOptions = {}) { return rendererRequest(this.page, path, options); }
  json<T = unknown>(path: string, options: RendererRequestOptions = {}) { return apiJson<T>(this.page, path, options); }
  async seedPiece(title: string, file: UploadFixture = fixtures.musicxml(), fields: Record<string, string> = {}) {
    return this.json<{ id: string }>("/api/v2/pieces", { method: "POST", fields: { ...fields, title }, files: [{ ...file, field: "file" }] });
  }
}

export interface UploadFixture { name: string; mimeType: string; buffer: Buffer }
export interface RendererRequestOptions {
  method?: string;
  headers?: Record<string, string>;
  json?: unknown;
  fields?: Record<string, string>;
  files?: (UploadFixture & { field: string })[];
}
export interface RendererResponse { status: number; ok: boolean; headers: Record<string, string>; text: string }

export function apiUrl(page: Page, path: string): string {
  const url = new URL(path, page.url());
  if (url.origin !== new URL(page.url()).origin || !url.pathname.startsWith("/api/v2/"))
    throw new Error("Harness requests must target the current window's /api/v2/ API");
  return url.href;
}
/** Runs through Main's real session transport; never inject a token or use test-only routes. */
export async function rendererRequest(page: Page, path: string, options: RendererRequestOptions = {}): Promise<RendererResponse> {
  const url = apiUrl(page, path);
  return page.evaluate(async ({ url, options, files }) => {
    const method = (options.method ?? "GET").toUpperCase();
    const headers = new Headers(options.headers);
    if (!["GET", "HEAD", "OPTIONS"].includes(method)) headers.set("X-Cadence-Client-Version", "2");
    let body: BodyInit | undefined;
    if (files.length || options.fields) {
      const form = new FormData();
      for (const [key, value] of Object.entries(options.fields ?? {})) form.append(key, value);
      for (const file of files) {
        const bytes = Uint8Array.from(atob(file.base64), c => c.charCodeAt(0));
        form.append(file.field, new Blob([bytes], { type: file.mimeType }), file.name);
      }
      body = form;
    } else if (options.json !== undefined) {
      headers.set("Content-Type", "application/json");
      body = JSON.stringify(options.json);
    }
    const response = await fetch(url, { method, headers, body });
    return { status: response.status, ok: response.ok, headers: Object.fromEntries(response.headers), text: await response.text() };
  }, { url, options: { ...options, files: undefined }, files: (options.files ?? []).map(({ buffer, ...file }) => ({ ...file, base64: buffer.toString("base64") })) });
}
export async function apiJson<T = unknown>(page: Page, path: string, options: RendererRequestOptions = {}): Promise<T> {
  const response = await rendererRequest(page, path, options);
  if (!response.ok) throw new Error(`${options.method ?? "GET"} ${path}: ${response.status} ${response.text}`);
  return (response.text ? JSON.parse(response.text) : undefined) as T;
}

export const fixtures = {
  pdf: (pages = 6): UploadFixture => ({ name: "score.pdf", mimeType: "application/pdf", buffer: pdf(pages) }),
  musicxml: (): UploadFixture => ({ name: "score.musicxml", mimeType: "application/xml", buffer: Buffer.from(xml) }),
  midi: (): UploadFixture => ({ name: "take.mid", mimeType: "audio/midi", buffer: Buffer.from("4d546864000000060000000101e04d54726b0000000d00903c408760803c0000ff2f00", "hex") }),
  png: async (): Promise<UploadFixture> => ({ name: "score.png", mimeType: "image/png", buffer: await sharp({ create: { width: 100, height: 100, channels: 3, background: "#fff" } }).png().toBuffer() }),
  mxl: async (): Promise<UploadFixture> => {
    const zip = new JSZip();
    zip.file("META-INF/container.xml", '<container><rootfiles><rootfile full-path="score.musicxml" media-type="application/vnd.recordare.musicxml+xml"/></rootfiles></container>');
    zip.file("score.musicxml", xml);
    return { name: "score.mxl", mimeType: "application/zip", buffer: await zip.generateAsync({ type: "nodebuffer" }) };
  },
  mp3: async (directory: string): Promise<UploadFixture> => {
    const path = join(directory, "fixture.mp3");
    await execute("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=2", path], { timeout: 15_000 });
    return { name: "take.mp3", mimeType: "audio/mpeg", buffer: await readFile(path) };
  },
};

type DesktopFixtures = { desktop: DesktopHarness; electronApp: ElectronApplication };
type DesktopOptions = { desktopOptions: DesktopHarnessOptions };
export const test = base.extend<DesktopFixtures & DesktopOptions>({
  desktopOptions: [{}, { option: true }],
  desktop: async ({ desktopOptions }, use, testInfo) => {
    const desktop = await DesktopHarness.create(desktopOptions);
    try { await use(desktop); }
    finally {
      try {
        await desktop.close();
        if (testInfo.status !== testInfo.expectedStatus) {
          for (const [index, path] of desktop.traces.entries())
            await testInfo.attach(`electron-trace-${index + 1}`, { path, contentType: "application/zip" });
        }
      } finally { await desktop.dispose(); }
    }
  },
  electronApp: async ({ desktop }, use) => { await use(desktop.electronApp); },
  page: async ({ desktop }, use) => { await use(desktop.page); },
});
