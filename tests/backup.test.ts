import { afterEach, expect, it } from "vitest";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import sharp from "sharp";
import { acquireDbRuntimeLock, now, openDb, type Db } from "../server/db/index.js";
import { acquireCoordinatorOwnership, restoreCoordinate, validateSnapshotData } from "../server/db/backup.js";
import { acquireRuntimeLock, RuntimeLockError } from "../server/runtime-lock.js";
import { APP_TABLES } from "../server/db/schema.js";
import { buildApp } from "../server/app.js";
import { config } from "../server/config.js";
import { provisionTestDatabase } from "./db-provision.js";

const exec = promisify(execFile);
const script = resolve("scripts/backup-db.sh");
const restoreScript = resolve("scripts/restore-db.sh");
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});
async function root() {
  const dir = await mkdtemp(join(tmpdir(), "cadence-backup-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
async function provisionDb() {
  const provisioned = await provisionTestDatabase();
  cleanup.push(() => provisioned.cleanup());
  return provisioned;
}
async function fixture(opts?: { initialized?: boolean }) {
  // Quotes and spaces exercise shell quoting in backup/restore scripts.
  const dir = join(await root(), "data ' quoted");
  await mkdir(dir, { recursive: true });
  const provisioned = await provisionDb();
  const db = await openDb(provisioned.dbConfig, { skipMigrations: opts?.initialized === false });
  cleanup.push(async () => { if (db.open) await db.close(); });
  return { dir, db, dbConfig: provisioned.dbConfig, database: provisioned.database };
}
async function run(dir: string, database: string, overrides: Record<string, string> = {}) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CADENCE_DATA_DIR: dir,
    CADENCE_DB_DATABASE: database,
    ...overrides,
  };
  if (!("CADENCE_BACKUP_DIR" in overrides)) delete env.CADENCE_BACKUP_DIR;
  try {
    const result = await exec("bash", [script], { env, timeout: 30_000 });
    return { ...result, code: 0 };
  } catch (error) {
    const result = error as { stdout: string; stderr: string; code: number };
    return { stdout: result.stdout, stderr: result.stderr, code: result.code };
  }
}
async function restore(dir: string, database: string, args: string[], overrides: Record<string, string> = {}) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CADENCE_DATA_DIR: dir,
    CADENCE_DB_DATABASE: database,
    ...overrides,
  };
  if (!("CADENCE_BACKUP_DIR" in overrides)) delete env.CADENCE_BACKUP_DIR;
  try {
    const result = await exec("bash", [restoreScript, ...args], { env, timeout: 30_000 });
    return { ...result, code: 0 };
  } catch (error) {
    const result = error as { stdout: string; stderr: string; code: number };
    return { stdout: result.stdout, stderr: result.stderr, code: result.code };
  }
}
async function entries(dir: string) {
  return (await readdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  })).filter((name) => name !== ".backup.lock");
}
async function bundle(dir: string) {
  const names = await entries(dir);
  expect(names).toHaveLength(1);
  expect(names[0]).toMatch(/^cadence-\d{8}T\d{6}Z-[A-Za-z0-9]{8}$/);
  return join(dir, names[0]!);
}
async function file(dir: string, rel: string, data = rel) {
  const path = join(dir, "media", rel);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, data);
  return path;
}
async function asset(db: Db, rel: string, state = "ready") {
  await db.execute(
    "INSERT INTO dbo.media_assets (id, relative_path, state, kind, created_at) VALUES (@p0, @p1, @p2, @p3, @p4);",
    [randomUUID(), rel, state, rel.startsWith("takes/") ? "take" : "sheet", "2026-01-01"],
  );
}
async function verifySnapshot(path: string) {
  const raw = JSON.parse(await readFile(path, "utf8")) as unknown;
  const { snapshot } = validateSnapshotData(raw);
  expect(snapshot.format).toBe("cadence-mssql-snapshot-v1");
  expect(snapshot.schemaVersion).toBeGreaterThanOrEqual(4);
  return snapshot;
}
async function holdBackupFlock(lockDir: string) {
  await mkdir(lockDir, { recursive: true });
  const lockPath = join(lockDir, ".backup.lock");
  const child = spawn(
    "/usr/bin/flock",
    ["-n", "--no-fork", lockPath, "/bin/sh", "-c", "printf 'LOCKED\\n'; exec /bin/cat >/dev/null"],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  await new Promise<void>((resolveReady, rejectReady) => {
    let out = "";
    let err = "";
    child.stdout.on("data", (d: Buffer) => {
      out += d.toString();
      if (out.includes("LOCKED\n")) resolveReady();
    });
    child.stderr.on("data", (d: Buffer) => { err += d.toString(); });
    child.once("close", (code) => rejectReady(new Error(`flock exited (${String(code)}): ${err}`)));
  });
  const release = () => new Promise<void>((resolveClose) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolveClose();
    child.once("close", () => resolveClose());
    child.stdin.end();
  });
  cleanup.push(release);
  return { release };
}

async function unitSection(name: string, section: string) {
  const text = await readFile(resolve("deploy/systemd", name), "utf8");
  let current = "";
  return text.split(/\r?\n/).map((line) => line.trim()).filter((line) => {
    if (line.startsWith("[")) current = line;
    return current === `[${section}]` && !!line && !/^[#;\[]/.test(line);
  });
}
async function backupCommand() {
  const service = await unitSection("cadence-backup.service", "Service");
  const commands = service.filter((line) => line.startsWith("ExecStart="));
  expect(commands).toEqual(["ExecStart=/home/omar/Development/Projects/Cadence/scripts/backup-db.sh"]);
  return commands[0]!.slice("ExecStart=".length);
}

it("defines a oneshot online backup service with runtime environment overrides and no server lifecycle coupling", async () => {
  const service = await unitSection("cadence-backup.service", "Service");
  expect(service).toContain("Type=oneshot");
  expect(service).toContain("Environment=CADENCE_DATA_DIR=/home/omar/.local/share/cadence/v2");
  expect(service).toContain("EnvironmentFile=-/home/omar/.config/cadence/v2.env");
  const command = await backupCommand();
  expect(command).toMatch(/\/scripts\/backup-db\.sh$/);
  const info = await stat(script);
  expect(info.isFile()).toBe(true);
  expect(info.mode & 0o777).toBe(0o755);
  const active = [
    ...await unitSection("cadence-backup.service", "Unit"),
    ...service,
  ].join("\n");
  expect(active).not.toMatch(/^(?:Conflicts|PartOf|BindsTo)\s*=/m);
  expect(active).not.toMatch(/systemctl\b[^\n]*\b(?:stop|restart|try-restart|reload-or-restart|reload-or-try-restart)\b[^\n]*\bcadence\.service\b/);
  // All lifecycle commands must be absent; ExecStart invokes the online script directly.
  expect(service.filter((line) => /^Exec/.test(line))).toEqual([`ExecStart=${command}`]);
});

it("schedules persistent daily backups through the backup service", async () => {
  const timer = await unitSection("cadence-backup.timer", "Timer");
  expect(timer).toContain("OnCalendar=daily");
  expect(timer).toContain("Persistent=true");
  expect(timer).toContain("Unit=cadence-backup.service");
  expect(await unitSection("cadence-backup.timer", "Install")).toContain("WantedBy=timers.target");
});

it("executes the checkout-local backup script with zero downtime while the live server owns its runtime lock", async () => {
  const dir = await root();
  const backups = join(await root(), "scheduled backups");
  const provisioned = await provisionDb();
  const system = await buildApp({
    cfg: config(process.env, { dataDir: dir, db: provisioned.dbConfig }),
    workers: false,
    probeProviders: false,
  });
  cleanup.push(() => system.app.close());
  const address = await system.app.listen({ host: "127.0.0.1", port: 0 });
  const rel = "takes/scheduled.mid";
  await asset(system.db, rel);
  await file(dir, rel);
  const lockPath = join(dir, ".runtime.lock");
  const lockInode = (await stat(lockPath)).ino;
  const assertLive = async () => {
    const response = await fetch(`${address}/api/v2/pieces`);
    expect(response.status).toBe(200);
    await response.arrayBuffer();
    expect(await exec("flock", ["-n", lockPath, "true"]).then(() => 0, () => 1)).toBe(1);
    expect((await stat(lockPath)).ino).toBe(lockInode);
  };
  await assertLive();
  let finished = false;
  const execution = exec(script, [], {
    env: {
      ...process.env,
      CADENCE_DATA_DIR: dir,
      CADENCE_BACKUP_DIR: backups,
      CADENCE_DB_DATABASE: provisioned.database,
    },
    timeout: 30_000,
  }).finally(() => { finished = true; });
  let probes = 0;
  try {
    do {
      await assertLive();
      probes++;
    } while (!finished);
  } finally {
    // Always reap the command before cleanup closes the server or removes its data.
    await execution;
  }
  expect(probes).toBeGreaterThan(0);
  await assertLive();
  const dest = await bundle(backups);
  const snapshot = await verifySnapshot(join(dest, "db-snapshot.json"));
  expect(await readFile(join(dest, "media", rel), "utf8")).toBe(rel);
  expect(snapshot.tables.media_assets.filter((r) => r.state === "ready").map((r) => r.relative_path)).toEqual([rel]);
  expect(await entries(join(dir, "backups"))).toEqual([]);
});

it("publishes a complete snapshot bundle with only referenced durable media and preserved metadata", async () => {
  const { dir, db, database } = await fixture();
  for (const rel of ["sheets/score ' one.pdf", "takes/nested/take.mid"]) {
    await asset(db, rel);
    await file(dir, rel);
  }
  await db.execute("INSERT INTO dbo.pieces(id,title,file_type,created_at) VALUES('piece','Study','pdf','2026-01-01');");
  const preview = "sheet-previews/piece/page-1.png";
  await db.execute("INSERT INTO dbo.piece_preview_pages(piece_id,page_number,relative_path,state) VALUES('piece',1,@p0,'ready');", [preview]);
  await file(dir, preview);
  const source = join(dir, "media", preview);
  await chmod(source, 0o640);
  await utimes(source, 1_700_000_000, 1_700_000_000);
  for (const rel of ["sheets/.staging-interrupted", "takes/.staging-dir/file", ".orphans/old/sheets/score.pdf", "sheets/unreferenced.pdf", "takes/not-ready.mid"]) await file(dir, rel);
  await asset(db, "takes/not-ready.mid", "staging");
  expect((await run(dir, database)).code).toBe(0);
  const dest = await bundle(join(dir, "backups"));
  expect((await readdir(dest)).sort()).toEqual(["db-snapshot.json", "media"]);
  expect((await readdir(join(dest, "media"))).sort()).toEqual(["sheet-previews", "sheets", "takes"]);
  expect(await readdir(join(dest, "media/sheets"))).toEqual(["score ' one.pdf"]);
  expect(await readdir(join(dest, "media/takes"))).toEqual(["nested"]);
  for (const rel of ["sheets/score ' one.pdf", "takes/nested/take.mid", preview]) {
    expect(await readFile(join(dest, "media", rel), "utf8")).toBe(rel);
    expect((await lstat(join(dest, "media", rel))).isSymbolicLink()).toBe(false);
  }
  expect((await stat(join(dest, "media", preview))).mode & 0o777).toBe(0o640);
  expect((await stat(join(dest, "media", preview))).mtimeMs).toBe(1_700_000_000_000);
  expect((await stat(dest)).mode & 0o777).toBe(0o700);
  await verifySnapshot(join(dest, "db-snapshot.json"));
});

it("backs up online while buildApp holds the runtime lock and concurrent SQL Server writes occur", async () => {
  const dir = await root();
  const provisioned = await provisionDb();
  const system = await buildApp({
    cfg: config(process.env, { dataDir: dir, db: provisioned.dbConfig }),
    workers: false,
    probeProviders: false,
  });
  cleanup.push(() => system.app.close());
  await system.app.ready();
  const rel = "takes/live.mid";
  await asset(system.db, rel);
  await file(dir, rel);
  const lock = await exec("flock", ["-n", join(dir, ".runtime.lock"), "true"]).then(() => 0, () => 1);
  expect(lock).toBe(1);
  await system.db.execute("CREATE TABLE dbo.backup_writes (n INT PRIMARY KEY);");
  let writes = 0;
  let stopWrites = false;
  const writer = (async () => {
    while (!stopWrites && system.db.open) {
      await system.db.execute("INSERT INTO dbo.backup_writes (n) VALUES (@p0);", [++writes]);
      await new Promise((r) => setTimeout(r, 15));
    }
  })();
  let result;
  try {
    result = await run(dir, provisioned.database);
  } finally {
    stopWrites = true;
    await writer;
  }
  expect(result.code, result.stderr).toBe(0);
  expect(writes).toBeGreaterThan(0);
  const dest = await bundle(join(dir, "backups"));
  await verifySnapshot(join(dest, "db-snapshot.json"));
  expect(await readFile(join(dest, "media", rel), "utf8")).toBe(rel);
  expect((await system.app.inject({ method: "GET", url: "/api/v2/pieces" })).statusCode).toBe(200);
  expect(await exec("flock", ["-n", join(dir, ".runtime.lock"), "true"]).then(() => 0, () => 1)).toBe(1);
});

it("retries missing ready media three times and publishes nothing", async () => {
  const { dir, db, database } = await fixture();
  await asset(db, "takes/missing.mid");
  const result = await run(dir, database);
  expect(result.code).not.toBe(0);
  expect(result.stderr).toContain("attempt 1");
  expect(result.stderr).toContain("attempt 2");
  expect(result.stderr).toContain("attempt 3");
  expect(result.stderr).toContain("no bundle published");
  expect(await entries(join(dir, "backups"))).toEqual([]);
});

it("takes a fresh snapshot on retry after a concurrent media deletion", async () => {
  const { dir, db, database } = await fixture();
  const rel = "takes/deleted.mid";
  await asset(db, rel);
  await file(dir, rel);
  const bin = join(await root(), "bin");
  await mkdir(bin);
  const realNode = process.execPath;
  const marker = join(bin, "once");
  // Shim node to deterministically delete the committed asset right after attempt 1's export finishes.
  await writeFile(join(bin, "node"), `#!/usr/bin/env bash
set -eu
"$REAL_NODE" "$@"
if [[ "$*" == *" export "* && ! -e "$RACE_MARKER" ]]; then
  touch "$RACE_MARKER"
  "$REAL_NODE" --input-type=module -e '
    import sql from "mssql";
    const pool = await new sql.ConnectionPool({
      server: process.env.CADENCE_DB_SERVER || "127.0.0.1",
      port: Number(process.env.CADENCE_DB_PORT || "1433"),
      database: process.env.CADENCE_DB_DATABASE,
      user: process.env.CADENCE_DB_USER,
      password: process.env.CADENCE_DB_PASSWORD ?? "",
      options: {
        encrypt: (process.env.CADENCE_DB_ENCRYPT ?? "true").toLowerCase() === "true",
        trustServerCertificate: (process.env.CADENCE_DB_TRUST_SERVER_CERTIFICATE ?? "false").toLowerCase() === "true",
      },
    }).connect();
    await pool.request().input("p", sql.NVarChar, "takes/deleted.mid").query("DELETE FROM dbo.media_assets WHERE relative_path = @p;");
    await pool.close();
  '
  rm "$CADENCE_DATA_DIR/media/takes/deleted.mid"
fi
`, { mode: 0o700 });
  const result = await run(dir, database, {
    PATH: `${bin}:${process.env.PATH}`,
    REAL_NODE: realNode,
    RACE_MARKER: marker,
  });
  expect(result.code, result.stderr).toBe(0);
  expect(result.stderr).toContain("attempt 1");
  const dest = await bundle(join(dir, "backups"));
  expect(await readdir(join(dest, "media"))).toEqual([]);
  const snapshot = await verifySnapshot(join(dest, "db-snapshot.json"));
  expect(snapshot.tables.media_assets).toEqual([]);
});

it("retries a transient export failure on attempt 1 and succeeds on attempt 2, and fails cleanly after 3 export failures", async () => {
  const { dir, db, database } = await fixture();
  const rel = "takes/retry-export.mid";
  await asset(db, rel);
  await file(dir, rel);

  const bin = join(await root(), "bin");
  await mkdir(bin);
  const realNode = process.execPath;
  const onceMarker = join(bin, "export-once");
  await writeFile(join(bin, "node"), `#!/usr/bin/env bash
set -eu
if [[ "$*" == *" export "* ]]; then
  if [[ "$EXPORT_FAIL_MODE" = "always" ]]; then
    echo "simulated persistent export failure" >&2
    exit 1
  fi
  if [[ ! -e "$RACE_MARKER" ]]; then
    touch "$RACE_MARKER"
    echo "simulated transient export failure" >&2
    exit 1
  fi
fi
exec "$REAL_NODE" "$@"
`, { mode: 0o700 });

  const transientRes = await run(dir, database, {
    PATH: `${bin}:${process.env.PATH}`,
    REAL_NODE: realNode,
    RACE_MARKER: onceMarker,
    EXPORT_FAIL_MODE: "once",
  });
  expect(transientRes.code, transientRes.stderr).toBe(0);
  expect(transientRes.stderr).toContain("attempt 1");
  const dest = await bundle(join(dir, "backups"));
  expect(await readFile(join(dest, "media", rel), "utf8")).toBe(rel);
  const snapshot = await verifySnapshot(join(dest, "db-snapshot.json"));
  expect(snapshot.tables.media_assets.map((r) => r.relative_path)).toEqual([rel]);

  await rm(dest, { recursive: true, force: true });
  const failRes = await run(dir, database, {
    PATH: `${bin}:${process.env.PATH}`,
    REAL_NODE: realNode,
    RACE_MARKER: onceMarker,
    EXPORT_FAIL_MODE: "always",
  });
  expect(failRes.code).not.toBe(0);
  expect(failRes.stderr).toContain("attempt 1");
  expect(failRes.stderr).toContain("attempt 2");
  expect(failRes.stderr).toContain("attempt 3");
  expect(failRes.stderr).toContain("no bundle published");
  expect(await entries(join(dir, "backups"))).toEqual([]);
});

it("retries a staged media re-verification miss on attempt 1 and succeeds on attempt 2", async () => {
  const { dir, db, database } = await fixture();
  const relA = "takes/a.mid";
  const relB = "takes/b.mid";
  await asset(db, relA);
  await asset(db, relB);
  await file(dir, relA);
  await file(dir, relB);

  const realCp = (await exec("which", ["cp"])).stdout.trim();
  const bin = join(await root(), "bin");
  await mkdir(bin);
  const marker = join(bin, "reverify-once");
  // When copying the last manifest item (takes/b.mid) on attempt 1, unlink the already-copied
  // takes/a.mid from staging so the final re-verification loop detects Incomplete staged media.
  await writeFile(join(bin, "cp"), `#!/usr/bin/env bash
set -eu
dest="\${@: -1}"
if [[ "$dest" == */media/takes/b.mid && ! -e "$RACE_MARKER" ]]; then
  touch "$RACE_MARKER"
  rm -f -- "\${dest%/takes/b.mid}/takes/a.mid"
fi
exec "$REAL_CP" "$@"
`, { mode: 0o700 });

  const result = await run(dir, database, {
    PATH: `${bin}:${process.env.PATH}`,
    REAL_CP: realCp,
    RACE_MARKER: marker,
  });
  expect(result.code, result.stderr).toBe(0);
  expect(result.stderr).toContain("Incomplete staged media (attempt 1): takes/a.mid");
  const dest = await bundle(join(dir, "backups"));
  expect(await readFile(join(dest, "media", relA), "utf8")).toBe(relA);
  expect(await readFile(join(dest, "media", relB), "utf8")).toBe(relB);
  await verifySnapshot(join(dest, "db-snapshot.json"));
});

it.each(["absent", "empty", "staging"])("skips uninitialized database with %s media", async (mode) => {
  const { dir, database } = await fixture({ initialized: false });
  if (mode === "empty") await mkdir(join(dir, "media"), { recursive: true });
  if (mode === "staging") {
    await file(dir, "takes/.staging-incomplete");
    await file(dir, "sheets/.staging-dir/partial");
  }
  const result = await run(dir, database);
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout).toContain("nothing to back up");
  expect(await entries(join(dir, "backups"))).toEqual([]);
});

it.each(["sheets/score.pdf", "takes/nested/take.mid", "sheet-previews/piece/page.png"])("rejects uninitialized database with durable %s", async (rel) => {
  const { dir, database } = await fixture({ initialized: false });
  await file(dir, rel);
  const result = await run(dir, database);
  expect(result.code).not.toBe(0);
  expect(result.stderr).toMatch(/Missing database schema.*durable media/);
  expect(await entries(join(dir, "backups"))).toEqual([]);
});

it.each(["absent", "empty"])("publishes uniform empty media layout when source media is %s, using an override", async (mode) => {
  const { dir, database } = await fixture();
  if (mode === "empty") await mkdir(join(dir, "media"));
  const override = join(await root(), "backups ' elsewhere");
  const result = await run(dir, database, { CADENCE_BACKUP_DIR: override });
  expect(result.code, result.stderr).toBe(0);
  const dest = await bundle(override);
  expect(await readdir(join(dest, "media"))).toEqual([]);
  await verifySnapshot(join(dest, "db-snapshot.json"));
  expect(await entries(join(dir, "backups"))).toEqual([]);
});

it.each(["", "relative/path", "/tmp/~backups"])("rejects invalid backup override %j", async (override) => {
  const { dir, database } = await fixture();
  const result = await run(dir, database, { CADENCE_BACKUP_DIR: override });
  expect(result.code).not.toBe(0);
  expect(result.stderr).toContain("CADENCE_BACKUP_DIR");
});

it.each(["", "relative/path", "/tmp/~data"])("rejects invalid data directory %j", async (dir) => {
  const provisioned = await provisionDb();
  const result = await run(dir, provisioned.database);
  expect(result.code).not.toBe(0);
  expect(result.stderr).toContain("CADENCE_DATA_DIR");
});

it.each(["", "takes/", "/etc/passwd", "../outside", "takes/../outside", "takes//file", "takes/./file", "takes/.staging-file", "takes/.staging-dir/file", "takes/.orphans/file", "other/file", "takes/file\nextra", "takes/file\0extra"])("rejects unsafe manifest path %j without publishing", async (rel) => {
  const { dir, db, database } = await fixture();
  await asset(db, rel);
  const result = await run(dir, database);
  expect(result.code).not.toBe(0);
  expect(result.stderr).toMatch(/Unsafe|non-empty/);
  expect(await entries(join(dir, "backups"))).toEqual([]);
});

it.each(["root", "parent", "file"])("rejects symlink at media %s", async (level) => {
  const { dir, db, database } = await fixture();
  const outside = await root();
  await writeFile(join(outside, "outside.mid"), "external");
  const rel = "takes/file.mid";
  await asset(db, rel);
  if (level === "root") await symlink(outside, join(dir, "media"));
  else {
    await mkdir(join(dir, "media"));
    if (level === "parent") await symlink(outside, join(dir, "media/takes"));
    else {
      await mkdir(join(dir, "media/takes"));
      await symlink(join(outside, "outside.mid"), join(dir, "media", rel));
    }
  }
  const result = await run(dir, database);
  expect(result.code).not.toBe(0);
  expect(result.stderr).toMatch(/[Ss]ymlink/);
  expect(await entries(join(dir, "backups"))).toEqual([]);
});

it("rejects foreign key violations without publishing", async () => {
  const { dir, db, database } = await fixture();
  await db.execute("ALTER TABLE dbo.piece_preview_pages NOCHECK CONSTRAINT ALL;");
  await db.execute("INSERT INTO dbo.piece_preview_pages (piece_id, page_number, relative_path, state) VALUES ('missing-piece', 1, 'sheet-previews/page.png', 'ready');");
  const result = await run(dir, database);
  expect(result.code).not.toBe(0);
  expect(result.stderr).toContain("FK violation");
  expect(await entries(join(dir, "backups"))).toEqual([]);
});

it("serializes concurrent backup executions and publishes separate complete bundles", async () => {
  const { dir, db, database } = await fixture();
  const rel = "sheets/score.pdf";
  await asset(db, rel);
  await file(dir, rel);
  const results = await Promise.all([run(dir, database), run(dir, database)]);
  for (const result of results) expect(result.code, result.stderr).toBe(0);
  const names = await entries(join(dir, "backups"));
  expect(names).toHaveLength(2);
  for (const name of names) {
    expect(name).toMatch(/^cadence-\d{8}T\d{6}Z-[A-Za-z0-9]{8}$/);
    const dest = join(dir, "backups", name);
    await verifySnapshot(join(dest, "db-snapshot.json"));
    expect(await readFile(join(dest, "media", rel), "utf8")).toBe(rel);
  }
});

it("contends on DATA/.backup.lock between backup-db.sh (even with external CADENCE_BACKUP_DIR) and restoreCoordinate", async () => {
  const { dir, db, dbConfig, database } = await fixture();
  const externalBackups = join(await root(), "external-backups");
  await asset(db, "sheets/lock-test.pdf");
  await file(dir, "sheets/lock-test.pdf");

  // 1. Hold DATA/.backup.lock and verify backup-db.sh targeting an EXTERNAL backup dir waits until released.
  await mkdir(dir, { recursive: true });
  const held = await holdBackupFlock(dir);
  let backupDone = false;
  const backupPromise = run(dir, database, { CADENCE_BACKUP_DIR: externalBackups }).finally(() => {
    backupDone = true;
  });
  await new Promise((r) => setTimeout(r, 350));
  expect(backupDone).toBe(false);
  expect(await entries(externalBackups)).toEqual([]);
  await held.release();
  const backupResult = await backupPromise;
  expect(backupResult.code, backupResult.stderr).toBe(0);
  const source = await bundle(externalBackups);

  // 2. Hold DATA/.backup.lock and verify restoreCoordinate rejects immediately (RuntimeLockError).
  const held2 = await holdBackupFlock(dir);
  await expect(
    restoreCoordinate({
      bundleDir: source,
      dataDir: dir,
      backupDir: externalBackups,
      dbConfig,
      installSignalHandlers: false,
    }),
  ).rejects.toBeInstanceOf(RuntimeLockError);
  await held2.release();

  // 3. Hold CoordinatorOwnership (as during restoreCoordinate) and verify backup-db.sh with external CADENCE_BACKUP_DIR also contends on DATA/.backup.lock.
  await db.close();
  const owner = await acquireCoordinatorOwnership(dir, dbConfig);
  cleanup.push(() => owner.release());
  let backupDone2 = false;
  const backupPromise2 = run(dir, database, { CADENCE_BACKUP_DIR: externalBackups }).finally(() => {
    backupDone2 = true;
  });
  await new Promise((r) => setTimeout(r, 350));
  expect(backupDone2).toBe(false);
  await owner.release();
  const backupResult2 = await backupPromise2;
  expect(backupResult2.code, backupResult2.stderr).toBe(0);
  expect(await entries(externalBackups)).toHaveLength(2);
});

async function restoreFixture(backupDir?: string) {
  const restoredPiece = "11111111-1111-4111-8111-111111111111";
  const restoredAsset = "22222222-2222-4222-8222-222222222222";
  const { dir, db, dbConfig, database } = await fixture();
  await db.execute(
    "INSERT INTO dbo.media_assets (id, relative_path, state, kind, created_at) VALUES (@p0, 'sheets/restored.pdf', 'ready', 'sheet', '2026-01-01');",
    [restoredAsset],
  );
  await db.execute(
    "INSERT INTO dbo.pieces (id, title, file_type, sheet_asset_id, page_count, preview_status, created_at) VALUES (@p0, 'Restored study', 'pdf', @p1, 1, 'initial_ready', '2026-01-01');",
    [restoredPiece, restoredAsset],
  );
  await db.execute(
    "INSERT INTO dbo.piece_preview_pages (piece_id, page_number, relative_path, state) VALUES (@p0, 1, @p1, 'ready');",
    [restoredPiece, `sheet-previews/${restoredPiece}/page-1.png`],
  );
  await file(dir, "sheets/restored.pdf", "restored score");
  const previewPath = await file(dir, `sheet-previews/${restoredPiece}/page-1.png`);
  await sharp({ create: { width: 8, height: 8, channels: 3, background: "white" } }).png().toFile(previewPath);
  expect((await run(dir, database, backupDir ? { CADENCE_BACKUP_DIR: backupDir } : {})).code).toBe(0);
  const source = await bundle(backupDir ?? join(dir, "backups"));
  return { dir, db, dbConfig, database, source, restoredPiece, restoredAsset };
}
async function mediaSnapshot(dir: string) {
  async function tree(path: string): Promise<Record<string, string>> {
    const result: Record<string, string> = {};
    for (const name of (await readdir(path)).sort()) {
      const full = join(path, name);
      const info = await lstat(full);
      if (info.isDirectory()) {
        result[`${name}/`] = "directory";
        for (const [key, value] of Object.entries(await tree(full))) result[`${name}/${key}`] = value;
      } else result[name] = (await readFile(full)).toString("base64");
    }
    return result;
  }
  return tree(join(dir, "media"));
}

it("round-trips an offline bundle, archives the prior snapshot and media, and serves restored routes", async () => {
  const { dir, db, dbConfig, database, source, restoredPiece, restoredAsset } = await restoreFixture();
  await db.execute("UPDATE dbo.pieces SET title = 'Mutated study';");
  await file(dir, "sheets/restored.pdf", "mutated score");
  await file(dir, "takes/new.mid", "new take");
  const beforeMedia = await mediaSnapshot(dir);
  await db.close();
  await writeFile(join(dir, ".runtime.lock"), "");
  const lockInode = await stat(join(dir, ".runtime.lock"));
  const result = await restore(dir, database, [source]);
  expect(result.code, result.stderr).toBe(0);
  const parsed = JSON.parse(result.stdout.trim()) as {
    generation: string;
    bundle: string;
    dataDir: string;
    archive: string;
  };
  expect(parsed.bundle).toBe(await readFile(join(source, "db-snapshot.json")).then(() => source));
  expect(parsed.dataDir).toBe(await stat(dir).then(() => dir));
  const archives = await readdir(join(dir, "restore-archives"));
  expect(archives).toHaveLength(1);
  expect(archives[0]).toMatch(/^pre-restore-\d{8}T\d{6}Z-[A-Za-z0-9]{8}$/);
  const archive = join(dir, "restore-archives", archives[0]!);
  expect(parsed.archive).toBe(archive);
  const archivedSnap = await verifySnapshot(join(archive, "db-snapshot.json"));
  expect(archivedSnap.tables.pieces.map((p) => p.title)).toEqual(["Mutated study"]);
  expect(await mediaSnapshot(archive)).toEqual(beforeMedia);

  const system = await buildApp({
    cfg: config(process.env, { dataDir: dir, db: dbConfig }),
    workers: false,
    probeProviders: false,
  });
  cleanup.push(() => system.app.close());
  await system.app.ready();
  const stateRow = await system.db.queryOne<{ generation: string; pending_generation: string | null }>(
    "SELECT generation, pending_generation FROM dbo.restore_state WHERE id = 1;",
  );
  expect(stateRow).toEqual({ generation: parsed.generation, pending_generation: null });
  const piece = await system.app.inject({ method: "GET", url: `/api/v2/pieces/${restoredPiece}` });
  expect(piece.statusCode).toBe(200);
  expect(piece.json().title).toBe("Restored study");
  const media = await system.app.inject({ method: "GET", url: `/api/v2/media/${restoredAsset}` });
  expect(media.statusCode).toBe(200);
  expect(media.body).toBe("restored score");
  const preview = await system.app.inject({ method: "GET", url: `/api/v2/pieces/${restoredPiece}/previews/1` });
  expect(preview.statusCode).toBe(200);
  expect(preview.rawPayload).toEqual(await readFile(join(source, "media", `sheet-previews/${restoredPiece}/page-1.png`)));
  expect((await system.app.inject({ method: "GET", url: "/api/v2/pieces" })).statusCode).toBe(200);
  expect((await stat(join(dir, ".runtime.lock"))).ino).toBe(lockInode.ino);
});

it("refuses restore immediately while buildApp holds the runtime lock", async () => {
  const { dir, db, dbConfig, database, source } = await restoreFixture();
  await db.close();
  const system = await buildApp({
    cfg: config(process.env, { dataDir: dir, db: dbConfig }),
    workers: false,
    probeProviders: false,
  });
  cleanup.push(() => system.app.close());
  await system.app.ready();
  const alias = join(await root(), "alias");
  await symlink(dir, alias);
  const beforeMedia = await mediaSnapshot(dir);
  const lock = await stat(join(dir, ".runtime.lock"));
  const result = await restore(dir, database, [source]);
  expect(result.code).not.toBe(0);
  expect(result.stderr).toMatch(/Runtime lock|Could not acquire/);
  // Also reject symlinked dataDir immediately.
  const aliasResult = await restore(alias, database, [source]);
  expect(aliasResult.code).not.toBe(0);
  expect(await mediaSnapshot(dir)).toEqual(beforeMedia);
  expect((await stat(join(dir, ".runtime.lock"))).ino).toBe(lock.ino);
  expect(await entries(join(dir, "restore-archives"))).toEqual([]);
});

it.each(["missing", "corrupt", "foreign-key", "missing-media", "unsafe-path", "newline", "nul", "symlink-file", "symlink-parent", "symlink-media", "symlink-snapshot", "symlink-bundle"])("rejects %s bundles without touching live DB or media", async (mode) => {
  const { dir, db, database, source } = await restoreFixture();
  let input = source;
  if (mode === "missing") input = join(source, "absent");
  if (mode === "corrupt") await writeFile(join(source, "db-snapshot.json"), "not a snapshot");
  if (["foreign-key", "unsafe-path", "newline", "nul"].includes(mode)) {
    const snap = JSON.parse(await readFile(join(source, "db-snapshot.json"), "utf8")) as any;
    if (mode === "foreign-key") {
      snap.tables.piece_preview_pages.push({
        piece_id: "absent",
        page_number: 1,
        relative_path: "sheet-previews/absent.png",
        state: "ready",
      });
    } else {
      snap.tables.media_assets[0].relative_path =
        mode === "newline" ? "sheets/a\nb" : mode === "nul" ? "sheets/a\0b" : "sheets/../outside";
    }
    await writeFile(join(source, "db-snapshot.json"), JSON.stringify(snap));
  }
  if (mode === "missing-media") await rm(join(source, "media/sheets/restored.pdf"));
  if (mode === "symlink-file") {
    await rm(join(source, "media/sheets/restored.pdf"));
    await symlink(join(dir, "media/sheets/restored.pdf"), join(source, "media/sheets/restored.pdf"));
  }
  if (mode === "symlink-parent") {
    await rm(join(source, "media/sheets"), { recursive: true });
    await symlink(join(dir, "media/sheets"), join(source, "media/sheets"));
  }
  if (mode === "symlink-media") {
    await rm(join(source, "media"), { recursive: true });
    await symlink(join(dir, "media"), join(source, "media"));
  }
  if (mode === "symlink-snapshot") {
    const target = join(await root(), "outside-snap.json");
    await writeFile(target, await readFile(join(source, "db-snapshot.json")));
    await rm(join(source, "db-snapshot.json"));
    await symlink(target, join(source, "db-snapshot.json"));
  }
  if (mode === "symlink-bundle") {
    input = join(await root(), "linked-bundle");
    await symlink(source, input);
  }
  const beforePieces = await db.query("SELECT * FROM dbo.pieces ORDER BY id;");
  const beforeMedia = await mediaSnapshot(dir);
  await db.close();
  const result = await restore(dir, database, [input]);
  expect(result.code, mode).not.toBe(0);
  expect(await mediaSnapshot(dir)).toEqual(beforeMedia);
  expect(await entries(join(dir, "restore-archives"))).toEqual([]);
  expect((await readdir(dir)).filter((name) => name.startsWith(".restore-staging-"))).toEqual([]);
  const checkDb = await openDb(
    config(process.env, { dataDir: dir, db: { ...config(process.env).db, database } }).db,
    { skipMigrations: true },
  );
  cleanup.push(() => checkDb.close());
  expect(await checkDb.query("SELECT * FROM dbo.pieces ORDER BY id;")).toEqual(beforePieces);
});

it("restores into an empty data directory and uninitialized database, preserves metadata, and excludes abandoned media", async () => {
  const { db, source } = await restoreFixture();
  await db.close();
  await file(source, "takes/.staging-leftover", "partial");
  await file(source, "takes/.staging-dir/partial", "partial");
  await file(source, ".orphans/old/sheets/score.pdf", "old");
  await chmod(join(source, "media/sheets/restored.pdf"), 0o640);
  await utimes(join(source, "media/sheets/restored.pdf"), 1_700_000_000, 1_700_000_000);
  const fresh = await provisionDb();
  const dir = join(await root(), "new-data");
  const result = await restore(dir, fresh.database, [source]);
  expect(result.code, result.stderr).toBe(0);
  expect((await readdir(join(dir, "media"))).sort()).toEqual(["sheet-previews", "sheets", "takes"]);
  expect(await readdir(join(dir, "media/takes"))).toEqual([]);
  expect(await readFile(join(dir, "media/sheets/restored.pdf"), "utf8")).toBe("restored score");
  expect((await stat(join(dir, "media/sheets/restored.pdf"))).mode & 0o777).toBe(0o640);
  expect((await stat(join(dir, "media/sheets/restored.pdf"))).mtimeMs).toBe(1_700_000_000_000);
  const restoredDb = await openDb(fresh.dbConfig, { skipMigrations: true });
  cleanup.push(() => restoredDb.close());
  expect(await restoredDb.query("SELECT title FROM dbo.pieces;")).toEqual([{ title: "Restored study" }]);
});

it.each([[], ["a", "b"]])("rejects invalid restore argument count %j", async (...args) => {
  const provisioned = await provisionDb();
  const result = await restore(await root(), provisioned.database, args);
  expect(result.code).not.toBe(0);
  expect(result.stderr).toContain("Usage:");
});

it.each(["", "relative/path", "/tmp/~data"])("rejects invalid restore data directory %j", async (dir) => {
  const { db, database, source } = await restoreFixture();
  await db.close();
  const result = await restore(dir, database, [source]);
  expect(result.code).not.toBe(0);
  expect(result.stderr).toContain("CADENCE_DATA_DIR");
});

it.each(["", "takes/", "/etc/passwd", "../outside", "takes//file", "takes/./file", "takes/.staging-file", "takes/.staging-dir/file", "takes/.orphans/file", "other/file", "takes/file\rextra", "takes/file\textra", "takes/file\\extra"])("rejects unsafe restore manifest path %j", async (rel) => {
  const { dir, db, database, source } = await restoreFixture();
  const snap = JSON.parse(await readFile(join(source, "db-snapshot.json"), "utf8")) as any;
  snap.tables.media_assets[0].relative_path = rel;
  await writeFile(join(source, "db-snapshot.json"), JSON.stringify(snap));
  const beforePieces = await db.query("SELECT * FROM dbo.pieces ORDER BY id;");
  const beforeMedia = await mediaSnapshot(dir);
  await db.close();
  const result = await restore(dir, database, [source]);
  expect(result.code).not.toBe(0);
  expect(result.stderr).toMatch(/Unsafe|non-empty/);
  expect(await mediaSnapshot(dir)).toEqual(beforeMedia);
  const checkDb = await openDb(
    config(process.env, { dataDir: dir, db: { ...config(process.env).db, database } }).db,
    { skipMigrations: true },
  );
  cleanup.push(() => checkDb.close());
  expect(await checkDb.query("SELECT * FROM dbo.pieces ORDER BY id;")).toEqual(beforePieces);
});

it.each(["media", "backups", "restore-archives"])("rejects a symlinked live %s directory", async (name) => {
  const externalBackupDir = name === "backups" ? await root() : undefined;
  const { dir, db, database, source } = await restoreFixture(externalBackupDir);
  await db.close();
  const target = await root();
  await rm(join(dir, name), { recursive: true, force: true });
  await symlink(target, join(dir, name));
  const result = await restore(dir, database, [source]);
  expect(result.code).not.toBe(0);
  if (name === "restore-archives") {
    expect(result.stderr).toMatch(/Protected root restore-archives must be a non-symlink directory|Symlink forbidden in archivePath path/);
  } else {
    expect(result.stderr).toContain(`Protected root ${name} must be a non-symlink directory`);
  }
  expect((await lstat(join(dir, name))).isSymbolicLink()).toBe(true);
  expect(await readdir(target)).toEqual([]);
});

it("rejects a bundle symlink disguised with trailing slash and dot components", async () => {
  const { dir, db, database, source } = await restoreFixture();
  await db.close();
  const linked = join(await root(), "bundle");
  await symlink(source, linked);
  const beforeMedia = await mediaSnapshot(dir);
  const result = await restore(dir, database, [`${linked}//./`]);
  expect(result.code).not.toBe(0);
  expect(result.stderr).toContain("not a symlink");
  expect(await mediaSnapshot(dir)).toEqual(beforeMedia);
});

it.each([false, true])("fences startup during an incomplete restore (.restore-in-progress) with initialized=%s DB", async (initialized) => {
  const { dir, db, dbConfig } = await fixture({ initialized });
  await db.close();
  await writeFile(join(dir, ".restore-in-progress"), "interrupted recovery");
  await expect(buildApp({
    cfg: config(process.env, { dataDir: dir, db: dbConfig }),
    workers: false,
    probeProviders: false,
  })).rejects.toThrow(/Incomplete restore.*\.restore-in-progress/);
  await expect(stat(join(dir, "media"))).rejects.toMatchObject({ code: "ENOENT" });
  const fileLock = await acquireRuntimeLock(dir);
  await fileLock.release();
  const dbLock = await acquireDbRuntimeLock(dbConfig);
  await dbLock.release();
  expect(await readFile(join(dir, ".restore-in-progress"), "utf8")).toBe("interrupted recovery");
});

it("refuses startup and backup when dbo.restore_state.pending_generation is set", async () => {
  const { dir, db, dbConfig, database } = await fixture();
  await db.execute(
    "UPDATE dbo.restore_state SET pending_generation = @p0, pending_started_at = @p1 WHERE id = 1;",
    ["gen-fence-active", now()],
  );

  // 1. Injected DB startup check refuses pending_generation and releases locks.
  await expect(buildApp({
    cfg: config(process.env, { dataDir: dir, db: dbConfig }),
    db,
    workers: false,
    probeProviders: false,
  })).rejects.toThrow(/Database restore fence active \(pending_generation=gen-fence-active\)/);
  await db.close();

  // 2. Internally opened DB startup check refuses pending_generation BEFORE migrations/media/server and releases locks.
  await expect(buildApp({
    cfg: config(process.env, { dataDir: dir, db: dbConfig }),
    workers: false,
    probeProviders: false,
  })).rejects.toThrow(/Database restore fence active \(pending_generation=gen-fence-active\)/);
  const fileLock = await acquireRuntimeLock(dir);
  await fileLock.release();
  const dbLock = await acquireDbRuntimeLock(dbConfig);
  await dbLock.release();

  // 3. backup-db.sh refuses to export while restore fence is active.
  const backupRes = await run(dir, database);
  expect(backupRes.code).not.toBe(0);
  expect(backupRes.stderr).toContain("pending_generation=gen-fence-active");
});

it("refuses startup with a dangling recovery guard symlink without creating media directory", async () => {
  const dir = await root();
  const provisioned = await provisionDb();
  const marker = join(dir, ".restore-in-progress");
  await symlink(join(dir, "missing-recovery"), marker);
  await expect(buildApp({
    cfg: config(process.env, { dataDir: dir, db: provisioned.dbConfig }),
    workers: false,
    probeProviders: false,
  })).rejects.toThrow(/Incomplete restore.*\.restore-in-progress/);
  await expect(lstat(join(dir, "media"))).rejects.toMatchObject({ code: "ENOENT" });
  const fileLock = await acquireRuntimeLock(dir);
  await fileLock.release();
  expect((await lstat(marker)).isSymbolicLink()).toBe(true);
});

it("propagates non-ENOENT recovery guard stat errors during startup", async () => {
  const dir = join(await root(), "not-a-directory");
  const provisioned = await provisionDb();
  await writeFile(dir, "file instead of data directory");
  await expect(buildApp({
    cfg: config(process.env, { dataDir: dir, db: provisioned.dbConfig }),
    runtimeLock: false,
    workers: false,
    probeProviders: false,
  })).rejects.toMatchObject({ code: "ENOTDIR", syscall: "lstat", path: join(dir, ".restore-in-progress") });
  expect(await readFile(dir, "utf8")).toBe("file instead of data directory");
});

it.each(["file", "dangling-symlink"])("refuses restore with an existing %s recovery guard", async (kind) => {
  const { dir, db, database, source } = await restoreFixture();
  await db.close();
  const marker = join(dir, ".restore-in-progress");
  if (kind === "file") await writeFile(marker, "prior recovery");
  else await symlink(join(dir, "missing-recovery"), marker);
  const beforeMedia = await mediaSnapshot(dir);
  const result = await restore(dir, database, [source]);
  expect(result.code).not.toBe(0);
  expect(result.stderr).toContain(".restore-in-progress exists");
  expect(await mediaSnapshot(dir)).toEqual(beforeMedia);
  expect(await entries(join(dir, "restore-archives"))).toEqual([]);
  expect((await readdir(dir)).filter((name) => name.startsWith(".restore-staging-"))).toEqual([]);
  expect((await lstat(marker)).isSymbolicLink()).toBe(kind === "dangling-symlink");
});

it("normalizes missing v3 tables and validates supplied continuity rows", () => {
  const tables = Object.fromEntries(APP_TABLES.slice(0, 12).map((name) => [name, []]));
  const legacy = { format: "cadence-mssql-snapshot-v1", schemaVersion: 3, tables };
  const normalized = validateSnapshotData(legacy).snapshot.tables;
  for (const table of APP_TABLES.slice(12)) expect(normalized[table]).toEqual([]);
  expect(() => validateSnapshotData({ ...legacy, schemaVersion: 4 })).toThrow(/practice_days/);

  const invalid = (table: string, row: Record<string, unknown>) =>
    () => validateSnapshotData({ ...legacy, tables: { ...tables, pieces: [{ id: "p" }], [table]: [row] } });
  expect(invalid("practice_days", { piece_id: null, source: "invalid" })).toThrow(/source/);
  expect(invalid("practice_days", { piece_id: "missing", source: "take" })).toThrow(/piece_id/);
  expect(invalid("piece_progress", { piece_id: "p", learned_sections_json: "bad" })).toThrow(/learned_sections_json/);
  expect(invalid("practice_sessions", { piece_id: "p", disposition: "bad" })).toThrow(/disposition/);
  expect(invalid("practice_sessions", { piece_id: "p", disposition: null, suggestion_json: "bad" })).toThrow(/suggestion_json/);
  expect(invalid("point_coaching_state", { point_id: "missing" })).toThrow(/point_id/);
});
