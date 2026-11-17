import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { config, resolvePackageRoot } from "../server/config.js";
import { loadDesktopRuntimeEnv, parseDesktopRuntimeEnv } from "../server/desktop-env.js";
import { createProviders } from "../server/providers/index.js";
import { runProcess } from "../server/providers/process.js";
import { buildApp } from "../server/app.js";
import { provisionTestDatabase } from "./db-provision.js";
const dirs: string[] = [];
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const fn of cleanups.splice(0).reverse()) await fn();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
function dbEnvLines(dbCfg: ReturnType<typeof config>["db"]) {
  const quote = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
  return [
    `CADENCE_DB_SERVER=${quote(dbCfg.server)}`,
    `CADENCE_DB_PORT=${dbCfg.port}`,
    `CADENCE_DB_DATABASE=${quote(dbCfg.database)}`,
    `CADENCE_DB_USER=${quote(dbCfg.user)}`,
    `CADENCE_DB_PASSWORD=${quote(dbCfg.password)}`,
    `CADENCE_DB_ENCRYPT=${dbCfg.encrypt}`,
    `CADENCE_DB_TRUST_SERVER_CERTIFICATE=${dbCfg.trustServerCertificate}`,
    `CADENCE_DB_CONNECTION_TIMEOUT_MS=${dbCfg.connectionTimeoutMs}`,
    `CADENCE_DB_REQUEST_TIMEOUT_MS=${dbCfg.requestTimeoutMs}`,
  ].join("\n");
}
async function fixture(content = "") {
  const home = await mkdtemp(join(tmpdir(), "cadence-desktop-config-"));
  dirs.push(home);
  const configHome = join(home, "config");
  await mkdir(join(configHome, "cadence"), { recursive: true });
  await writeFile(join(configHome, "cadence/v2.env"), content);
  return { home, env: { HOME: home, XDG_CONFIG_HOME: configHome } };
}
it("resolves source and both compiled layouts independently of cwd", async () => {
  const root = resolvePackageRoot();
  for (const layout of ["server/config.ts", "dist/server/config.js", "dist-electron/server/config.js"])
    expect(resolvePackageRoot(pathToFileURL(join(root, layout)).href)).toBe(root);
  // A separate process avoids mutating the Vitest worker's cwd.
  const result = await runProcess(process.execPath, ["--import", pathToFileURL(join(root, "node_modules/tsx/dist/loader.mjs")).href,
    "--input-type=module", "-e", `import {config} from ${JSON.stringify(pathToFileURL(join(root, "server/config.ts")).href)}; console.log(JSON.stringify(config()));`], { cwd: "/tmp" });
  expect(JSON.parse(result.stdout)).toMatchObject({
    analyzer: join(root, "analyzer/analyze.py"), clientDir: join(root, "client/dist"),
  });
});
it("parses EnvironmentFile quoting, continuation and literal shell syntax without execution", () => {
  expect(parseDesktopRuntimeEnv(`
# comment
; comment
CADENCE_TZ=  Europe/London  
CADENCE_DATA_DIR='/tmp/data with spaces'
CADENCE_PYTHON_BIN="/tmp/python\\\\bin"
CADENCE_OPENCODE_BIN=/tmp/open\\ code
CADENCE_CONFIGURED_PROVIDERS=opencode\\
,codex
PATH="/bin:$HOME:$(touch /never-execute)"
export CADENCE_TZ=ignored
CADENCE_HOST=0.0.0.0
CADENCE_PORT=9000
desktopToken=stolen
sqliteBindingPath=/bad
analyzer=/bad
clientDir=/bad
UNKNOWN=value
`)).toEqual({
    CADENCE_TZ: "Europe/London", CADENCE_DATA_DIR: "/tmp/data with spaces",
    CADENCE_PYTHON_BIN: "/tmp/python\\bin", CADENCE_OPENCODE_BIN: "/tmp/open code",
    CADENCE_CONFIGURED_PROVIDERS: "opencode,codex", PATH: "/bin:$HOME:$(touch /never-execute)",
  });
  expect(parseDesktopRuntimeEnv("CADENCE_TZ=zone #literal\nCADENCE_CONFIGURED_PROVIDERS=''"))
    .toEqual({ CADENCE_TZ: "zone #literal", CADENCE_CONFIGURED_PROVIDERS: "" });
  expect(() => parseDesktopRuntimeEnv('CADENCE_TZ="unterminated')).toThrow(/Unterminated/);
});
it("merges explicit environment over file over defaults and protects Main-only overrides", async () => {
  const { home, env } = await fixture('CADENCE_TZ="UTC"\nCADENCE_DATA_DIR=/tmp/from-file\nPATH=/usr/bin\nCADENCE_HOST=0.0.0.0\nCADENCE_PORT=1234');
  expect(config(env)).toMatchObject({ dataDir: "/tmp/from-file", python: "/tmp/from-file/analyzer-venv/bin/python", tz: "UTC", host: "127.0.0.1", port: 5006 });
  expect(config({ ...env, CADENCE_DATA_DIR: "/tmp/from-process", CADENCE_TZ: "Europe/Paris" })).toMatchObject({ dataDir: "/tmp/from-process", tz: "Europe/Paris" });
  vi.stubEnv("CADENCE_TZ", "Australia/Sydney");
  vi.stubEnv("XDG_CONFIG_HOME", env.XDG_CONFIG_HOME);
  expect(config().tz).toBe("Australia/Sydney");
  expect(config(env, { host: "127.0.0.1", port: 0, desktopToken: "secret", sqliteBindingPath: "/tmp/sqlite.node", analyzer: "/tmp/analyze.py", clientDir: "/tmp/client", dataDir: "/tmp/override", python: "/tmp/python" }))
    .toMatchObject({ host: "127.0.0.1", port: 0, desktopToken: "secret", dataDir: "/tmp/override", python: "/tmp/python", analyzer: "/tmp/analyze.py", clientDir: "/tmp/client", sqliteBindingPath: "/tmp/sqlite.node" });
  const merged = loadDesktopRuntimeEnv(env);
  expect(merged.PATH).toBe(`/usr/bin:${home}/.opencode/bin:${home}/.local/bin`);
  expect(loadDesktopRuntimeEnv(merged)).toEqual(merged);
  await rm(join(env.XDG_CONFIG_HOME, "cadence/v2.env"));
  expect(config(env)).toMatchObject({ dataDir: join(home, ".local/share/cadence/v2"), tz: "Asia/Amman" });
  expect(env).not.toHaveProperty("PATH");
});
it.each(["dataDir", "python", "analyzer", "clientDir", "sqliteBindingPath"] as const)("rejects invalid %s paths", async (key) => {
  const { env } = await fixture();
  for (const path of ["relative", "~/somewhere", "/tmp/~invalid", ""])
    expect(() => config(env, { [key]: path })).toThrow(/absolute/);
});
it("loads the default ~/.config path and augments menu PATH without duplicates or empty entries", async () => {
  const { home, env } = await fixture();
  await mkdir(join(home, ".config/cadence"), { recursive: true });
  await writeFile(join(home, ".config/cadence/v2.env"), "CADENCE_TZ=UTC");
  expect(config({ HOME: home }).tz).toBe("UTC");
  const merged = loadDesktopRuntimeEnv({ ...env, PATH: `:/bin:/bin:${home}/.local/bin:` });
  expect(merged.PATH).toBe(`/bin:${home}/.local/bin:${home}/.opencode/bin`);
});
it("uses the same data directory as the EnvironmentFile consumed by cadence-backup.service", async () => {
  const { home, env } = await fixture();
  const provisioned = await provisionTestDatabase();
  cleanups.push(() => provisioned.cleanup());
  const dataDir = join(home, "shared data");
  await writeFile(
    join(env.XDG_CONFIG_HOME, "cadence/v2.env"),
    `CADENCE_DATA_DIR='${dataDir}'\n${dbEnvLines(provisioned.dbConfig)}`,
  );
  const merged = loadDesktopRuntimeEnv(env);
  const service = await readFile(join(resolvePackageRoot(), "deploy/systemd/cadence-backup.service"), "utf8");
  expect(service).toMatch(/EnvironmentFile=-.*\/cadence\/v2.env/);
  const result = await runProcess("/bin/bash", [join(resolvePackageRoot(), "scripts/backup-db.sh")], { env: merged });
  expect(result.stdout).toContain(`No v2 database or durable media at ${config(env).dataDir}; nothing to back up`);
});
it("probes and runs executable providers with PATH and provider settings exclusively from v2.env, also through buildApp", async () => {
  const { home, env } = await fixture();
  const provisioned = await provisionTestDatabase();
  cleanups.push(() => provisioned.cleanup());
  const bin = join(home, "bin"), log = join(home, "calls.jsonl");
  await mkdir(bin);
  const shim = `#!${process.execPath}
const fs = require('fs'), args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({args, env:process.env})+'\\n');
if (args.includes('--help')) console.log('--format --standalone --file --image --skip-git-repo-check --ephemeral --sandbox --add-dir --output-schema --output-last-message');
else if (args.includes('-o')) fs.writeFileSync(args[args.indexOf('-o')+1], '{"ok":true}');
else console.log('{"ok":true}');
`;
  for (const name of ["file-only-opencode", "codex"]) await writeFile(join(bin, name), shim, { mode: 0o700 });
  await writeFile(
    join(env.XDG_CONFIG_HOME, "cadence/v2.env"),
    `PATH=${bin}\nCADENCE_OPENCODE_BIN=file-only-opencode\nCADENCE_CONFIGURED_PROVIDERS=opencode,codex\nCADENCE_DATA_DIR=${home}/data\n${dbEnvLines(provisioned.dbConfig)}`,
  );
  for (const key of ["PATH", "CADENCE_OPENCODE_BIN", "CADENCE_CONFIGURED_PROVIDERS"]) vi.stubEnv(key, undefined);
  const merged = loadDesktopRuntimeEnv(env);
  const providers = createProviders(merged);
  for (const provider of providers.filter(p => p.name !== "antigravity")) {
    expect(await provider.probe()).toMatchObject({ installed: true, capable: true, configured: true });
    expect(await provider.run("test", z.object({ ok: z.boolean() }))).toEqual({ ok: true });
  }
  const system = await buildApp({ env, workers: false, probeProviders: false });
  try {
    expect(system.db.target.database).toBe(provisioned.database);
    const provider = system.providers.find(p => p.name === "opencode")!;
    expect(await provider.probe()).toMatchObject({ installed: true, configured: true, capable: true });
    expect(await provider.run("test", z.object({ ok: z.boolean() }))).toEqual({ ok: true });
  } finally { await system.app.close(); }
  const calls = (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  expect(calls.length).toBeGreaterThanOrEqual(6);
  for (const call of calls) {
    expect(call.env.PATH).toBe(merged.PATH);
    expect(call.env.CADENCE_CONFIGURED_PROVIDERS).toBe("opencode,codex");
    expect(call.env.CADENCE_OPENCODE_BIN).toBe("file-only-opencode");
  }
});

it("supplies non-throwing SQL Server defaults with secure TLS when CADENCE_DB_* are omitted", async () => {
  const { env } = await fixture();
  expect(config(env).db).toEqual({
    server: "127.0.0.1",
    port: 1433,
    database: "cadence",
    user: "cadence",
    password: "",
    encrypt: true,
    trustServerCertificate: false,
    connectionTimeoutMs: 15000,
    requestTimeoutMs: 30000,
  });
  expect(config({ ...env, CADENCE_DB_PASSWORD: "" }).db.password).toBe("");
});

it("parses CADENCE_DB_* from v2.env, respects process env precedence, and blocks db= injection", async () => {
  expect(parseDesktopRuntimeEnv(`
CADENCE_DB_SERVER=db.internal
CADENCE_DB_PORT=14330
CADENCE_DB_DATABASE=cadence_prod
CADENCE_DB_USER=cadence_svc
CADENCE_DB_PASSWORD=s3cr3t#value
CADENCE_DB_ENCRYPT=false
CADENCE_DB_TRUST_SERVER_CERTIFICATE=true
CADENCE_DB_CONNECTION_TIMEOUT_MS=5000
CADENCE_DB_REQUEST_TIMEOUT_MS=60000
db={"server":"evil"}
`)).toEqual({
    CADENCE_DB_SERVER: "db.internal",
    CADENCE_DB_PORT: "14330",
    CADENCE_DB_DATABASE: "cadence_prod",
    CADENCE_DB_USER: "cadence_svc",
    CADENCE_DB_PASSWORD: "s3cr3t#value",
    CADENCE_DB_ENCRYPT: "false",
    CADENCE_DB_TRUST_SERVER_CERTIFICATE: "true",
    CADENCE_DB_CONNECTION_TIMEOUT_MS: "5000",
    CADENCE_DB_REQUEST_TIMEOUT_MS: "60000",
  });

  const { env } = await fixture(`
CADENCE_DB_SERVER=from-file.example
CADENCE_DB_PORT=1434
CADENCE_DB_DATABASE=from_file_db
CADENCE_DB_USER=file_user
CADENCE_DB_PASSWORD=file_pass
CADENCE_DB_ENCRYPT=FALSE
CADENCE_DB_TRUST_SERVER_CERTIFICATE= TRUE 
CADENCE_DB_CONNECTION_TIMEOUT_MS=10000
CADENCE_DB_REQUEST_TIMEOUT_MS=45000
db=injected
`);
  expect(loadDesktopRuntimeEnv(env)).not.toHaveProperty("db");
  expect(config(env).db).toEqual({
    server: "from-file.example",
    port: 1434,
    database: "from_file_db",
    user: "file_user",
    password: "file_pass",
    encrypt: false,
    trustServerCertificate: true,
    connectionTimeoutMs: 10000,
    requestTimeoutMs: 45000,
  });

  expect(config({
    ...env,
    CADENCE_DB_SERVER: "from-process.example",
    CADENCE_DB_PORT: "2433",
    CADENCE_DB_ENCRYPT: " True ",
    CADENCE_DB_TRUST_SERVER_CERTIFICATE: "FALSE",
    CADENCE_DB_PASSWORD: "",
  }).db).toEqual({
    server: "from-process.example",
    port: 2433,
    database: "from_file_db",
    user: "file_user",
    password: "",
    encrypt: true,
    trustServerCertificate: false,
    connectionTimeoutMs: 10000,
    requestTimeoutMs: 45000,
  });
});

it("strictly validates explicit CADENCE_DB_* values and db overrides", async () => {
  const { env } = await fixture();

  for (const key of ["CADENCE_DB_SERVER", "CADENCE_DB_DATABASE", "CADENCE_DB_USER"] as const) {
    for (const bad of ["", "   ", "\t"])
      expect(() => config({ ...env, [key]: bad })).toThrow(new RegExp(key));
  }

  for (const bad of ["0", "65536", "-1", "abc", "1.5", "", "   "])
    expect(() => config({ ...env, CADENCE_DB_PORT: bad })).toThrow(/CADENCE_DB_PORT/);

  for (const key of ["CADENCE_DB_ENCRYPT", "CADENCE_DB_TRUST_SERVER_CERTIFICATE"] as const) {
    for (const bad of ["yes", "no", "1", "0", "", "   "])
      expect(() => config({ ...env, [key]: bad })).toThrow(new RegExp(key));
  }

  for (const key of ["CADENCE_DB_CONNECTION_TIMEOUT_MS", "CADENCE_DB_REQUEST_TIMEOUT_MS"] as const) {
    for (const bad of ["0", "-1", "1.5", "abc", "", "   "])
      expect(() => config({ ...env, [key]: bad })).toThrow(new RegExp(key));
  }

  const baseDb = config(env).db;
  expect(() => config(env, { db: { ...baseDb, server: "   " } })).toThrow(/db\.server/);
  expect(() => config(env, { db: { ...baseDb, database: "" } })).toThrow(/db\.database/);
  expect(() => config(env, { db: { ...baseDb, user: "" } })).toThrow(/db\.user/);
  expect(() => config(env, { db: { ...baseDb, port: 0 } })).toThrow(/db\.port/);
  expect(() => config(env, { db: { ...baseDb, port: 65536 } })).toThrow(/db\.port/);
  expect(() => config(env, { db: { ...baseDb, connectionTimeoutMs: 0 } })).toThrow(/db\.connectionTimeoutMs/);
  expect(() => config(env, { db: { ...baseDb, requestTimeoutMs: 1.5 } })).toThrow(/db\.requestTimeoutMs/);
  expect(config(env, { db: { ...baseDb, server: "override.db", port: 1435 } }).db).toMatchObject({
    server: "override.db",
    port: 1435,
  });
});

