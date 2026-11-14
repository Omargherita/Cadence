import { afterEach, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";
import sharp from "sharp";
import { openDb } from "../server/db/index.js";
import { buildApp } from "../server/app.js";
import { config } from "../server/config.js";

const exec = promisify(execFile);
const script = resolve("scripts/backup-db.sh");
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});
async function root() {
  const dir = await mkdtemp(join(tmpdir(), "cadence-backup-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
async function fixture() {
  // Quotes and spaces exercise SQL escaping of the VACUUM destination.
  const dir = join(await root(), "data ' quoted");
  const db = openDb(join(dir, "db/app.db"));
  cleanup.push(async () => { if (db.open) db.close(); });
  return { dir, db };
}
async function run(dir: string, overrides: Record<string, string> = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env, CADENCE_DATA_DIR: dir, ...overrides };
  if (!("CADENCE_BACKUP_DIR" in overrides)) delete env.CADENCE_BACKUP_DIR;
  try {
    const result = await exec("bash", [script], { env, timeout: 15_000 });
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
  expect(names[0]).not.toContain(".db.db");
  return join(dir, names[0]!);
}
async function file(dir: string, rel: string, data = rel) {
  const path = join(dir, "media", rel);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, data);
  return path;
}
function asset(db: Database.Database, rel: string, state = "ready") {
  db.prepare("INSERT INTO media_assets VALUES (?, ?, ?, ?, ?)").run(rel, rel, state, rel.startsWith("takes/") ? "take" : "sheet", "2026-01-01");
}
function verifyDb(path: string) {
  const db = new Database(path, { readonly: true });
  try {
    expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
    expect(db.pragma("foreign_key_check")).toEqual([]);
  } finally { db.close(); }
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
  expect(command).toBe(script);
  const info = await stat(command);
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

it("executes the scheduled service command with zero downtime while the live server owns its runtime lock", async () => {
  const command = await backupCommand();
  const dir = await root();
  const backups = join(await root(), "scheduled backups");
  const system = await buildApp({ cfg: config({ CADENCE_DATA_DIR: dir }), workers: false, probeProviders: false });
  cleanup.push(() => system.app.close());
  const address = await system.app.listen({ host: "127.0.0.1", port: 0 });
  expect(system.db.pragma("journal_mode", { simple: true })).toBe("wal");
  const rel = "takes/scheduled.mid";
  asset(system.db, rel);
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
  const execution = exec(command, [], {
    env: { ...process.env, CADENCE_DATA_DIR: dir, CADENCE_BACKUP_DIR: backups }, timeout: 15_000,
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
  verifyDb(join(dest, "app.db"));
  expect(await readFile(join(dest, "media", rel), "utf8")).toBe(rel);
  const snapshot = new Database(join(dest, "app.db"), { readonly: true });
  try {
    expect(snapshot.prepare("SELECT relative_path FROM media_assets WHERE state='ready'").all()).toEqual([{ relative_path: rel }]);
  } finally { snapshot.close(); }
  expect(await entries(join(dir, "backups"))).toEqual([]);
});

it("publishes a complete snapshot bundle with only referenced durable media and preserved metadata", async () => {
  const { dir, db } = await fixture();
  for (const rel of ["sheets/score ' one.pdf", "takes/nested/take.mid"]) {
    asset(db, rel);
    await file(dir, rel);
  }
  db.prepare("INSERT INTO pieces(id,title,file_type,created_at) VALUES('piece','Study','pdf','2026-01-01')").run();
  const preview = "sheet-previews/piece/page-1.png";
  db.prepare("INSERT INTO piece_preview_pages VALUES('piece',1,?,'ready')").run(preview);
  await file(dir, preview);
  const source = join(dir, "media", preview);
  await chmod(source, 0o640);
  await utimes(source, 1_700_000_000, 1_700_000_000);
  for (const rel of ["sheets/.staging-interrupted", "takes/.staging-dir/file", ".orphans/old/sheets/score.pdf", "sheets/unreferenced.pdf", "takes/not-ready.mid"]) await file(dir, rel);
  asset(db, "takes/not-ready.mid", "staging");
  expect((await run(dir)).code).toBe(0);
  const dest = await bundle(join(dir, "backups"));
  expect((await readdir(dest)).sort()).toEqual(["app.db", "media"]);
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
  verifyDb(join(dest, "app.db"));
});

it("backs up online while buildApp holds the runtime lock and writes in WAL mode", async () => {
  const dir = await root();
  const system = await buildApp({ cfg: config({ CADENCE_DATA_DIR: dir }), workers: false, probeProviders: false });
  cleanup.push(() => system.app.close());
  await system.app.ready();
  expect(system.db.pragma("journal_mode", { simple: true })).toBe("wal");
  const rel = "takes/live.mid";
  asset(system.db, rel);
  await file(dir, rel);
  const lock = await exec("flock", ["-n", join(dir, ".runtime.lock"), "true"]).then(() => 0, () => 1);
  expect(lock).toBe(1);
  system.db.exec("CREATE TABLE backup_writes (n INTEGER PRIMARY KEY)");
  let writes = 0;
  const timer = setInterval(() => system.db.prepare("INSERT INTO backup_writes VALUES (?)").run(++writes), 1);
  let result;
  try { result = await run(dir); } finally { clearInterval(timer); }
  expect(result.code, result.stderr).toBe(0);
  expect(writes).toBeGreaterThan(0);
  const dest = await bundle(join(dir, "backups"));
  verifyDb(join(dest, "app.db"));
  expect(await readFile(join(dest, "media", rel), "utf8")).toBe(rel);
  expect((await system.app.inject({ method: "GET", url: "/api/v2/pieces" })).statusCode).toBe(200);
  expect(await exec("flock", ["-n", join(dir, ".runtime.lock"), "true"]).then(() => 0, () => 1)).toBe(1);
});

it("retries missing ready media three times and publishes nothing", async () => {
  const { dir, db } = await fixture();
  asset(db, "takes/missing.mid");
  const result = await run(dir);
  expect(result.code).not.toBe(0);
  expect(result.stderr).toContain("attempt 1");
  expect(result.stderr).toContain("attempt 2");
  expect(result.stderr).toContain("attempt 3");
  expect(result.stderr).toContain("no bundle published");
  expect(await entries(join(dir, "backups"))).toEqual([]);
});

it("takes a fresh snapshot on retry after a concurrent media deletion", async () => {
  const { dir, db } = await fixture();
  const rel = "takes/deleted.mid";
  asset(db, rel);
  await file(dir, rel);
  const bin = join(await root(), "bin");
  await mkdir(bin);
  const sqlite = (await exec("which", ["sqlite3"])).stdout.trim();
  // Deterministically delete a committed asset just after the first snapshot.
  await writeFile(join(bin, "sqlite3"), `#!/usr/bin/env bash
set -eu
"$REAL_SQLITE" "$@"
if [[ "\${*: -1}" == *'VACUUM INTO'* && ! -e "$RACE_MARKER" ]]; then
  touch "$RACE_MARKER"
  "$REAL_SQLITE" "$CADENCE_DATA_DIR/db/app.db" "DELETE FROM media_assets WHERE relative_path='takes/deleted.mid';"
  rm "$CADENCE_DATA_DIR/media/takes/deleted.mid"
fi
`, { mode: 0o700 });
  const result = await run(dir, { PATH: `${bin}:${process.env.PATH}`, REAL_SQLITE: sqlite, RACE_MARKER: join(bin, "once") });
  expect(result.code, result.stderr).toBe(0);
  expect(result.stderr).toContain("attempt 1");
  const dest = await bundle(join(dir, "backups"));
  expect(await readdir(join(dest, "media"))).toEqual([]);
  const snapshot = new Database(join(dest, "app.db"), { readonly: true });
  try { expect(snapshot.prepare("SELECT * FROM media_assets").all()).toEqual([]); } finally { snapshot.close(); }
});

it.each(["absent", "empty", "staging"])("skips missing database with %s media", async (mode) => {
  const dir = await root();
  if (mode === "empty") await mkdir(join(dir, "media"));
  if (mode === "staging") {
    await file(dir, "takes/.staging-incomplete");
    await file(dir, "sheets/.staging-dir/partial");
  }
  const result = await run(dir);
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout).toContain("nothing to back up");
  expect(await entries(join(dir, "backups"))).toEqual([]);
});
it.each(["sheets/score.pdf", "takes/nested/take.mid", "sheet-previews/piece/page.png"])("rejects missing database with durable %s", async (rel) => {
  const dir = await root();
  await file(dir, rel);
  const result = await run(dir);
  expect(result.code).not.toBe(0);
  expect(result.stderr).toMatch(/Missing database.*durable media/);
  expect(await entries(join(dir, "backups"))).toEqual([]);
});
it.each(["absent", "empty"])("publishes uniform empty media layout when source media is %s, using an override", async (mode) => {
  const { dir } = await fixture();
  if (mode === "empty") await mkdir(join(dir, "media"));
  const override = join(await root(), "backups ' elsewhere");
  const result = await run(dir, { CADENCE_BACKUP_DIR: override });
  expect(result.code, result.stderr).toBe(0);
  const dest = await bundle(override);
  expect(await readdir(join(dest, "media"))).toEqual([]);
  verifyDb(join(dest, "app.db"));
  expect(await entries(join(dir, "backups"))).toEqual([]);
});
it.each(["", "relative/path", "/tmp/~backups"])("rejects invalid backup override %j", async (override) => {
  const { dir } = await fixture();
  const result = await run(dir, { CADENCE_BACKUP_DIR: override });
  expect(result.code).not.toBe(0);
  expect(result.stderr).toContain("CADENCE_BACKUP_DIR");
});
it.each(["", "relative/path", "/tmp/~data"])("rejects invalid data directory %j", async (dir) => {
  const result = await run(dir);
  expect(result.code).not.toBe(0);
  expect(result.stderr).toContain("CADENCE_DATA_DIR");
});
it.each(["", "takes/", "/etc/passwd", "../outside", "takes/../outside", "takes//file", "takes/./file", "takes/.staging-file", "takes/.staging-dir/file", "takes/.orphans/file", "other/file", "takes/file\nextra", "takes/file\0extra"])("rejects unsafe manifest path %j without publishing", async (rel) => {
  const { dir, db } = await fixture();
  asset(db, rel);
  const result = await run(dir);
  expect(result.code).not.toBe(0);
  expect(result.stderr).toMatch(/Unsafe/);
  expect(await entries(join(dir, "backups"))).toEqual([]);
});
it.each(["root", "parent", "file"])("rejects symlink at media %s", async (level) => {
  const { dir, db } = await fixture();
  const outside = await root();
  await writeFile(join(outside, "outside.mid"), "external");
  const rel = "takes/file.mid";
  asset(db, rel);
  if (level === "root") await symlink(outside, join(dir, "media"));
  else {
    await mkdir(join(dir, "media"));
    if (level === "parent") await symlink(outside, join(dir, "media/takes"));
    else {
      await mkdir(join(dir, "media/takes"));
      await symlink(join(outside, "outside.mid"), join(dir, "media", rel));
    }
  }
  const result = await run(dir);
  expect(result.code).not.toBe(0);
  expect(result.stderr).toMatch(/[Ss]ymlink/);
  expect(await entries(join(dir, "backups"))).toEqual([]);
});
it("rejects foreign key violations without publishing", async () => {
  const { dir, db } = await fixture();
  db.pragma("foreign_keys = OFF");
  db.prepare("INSERT INTO piece_preview_pages VALUES('missing-piece',1,'sheet-previews/page.png','ready')").run();
  const result = await run(dir);
  expect(result.code).not.toBe(0);
  expect(result.stderr).toContain("foreign_key_check failed");
  expect(await entries(join(dir, "backups"))).toEqual([]);
});

it("serializes concurrent backup executions and publishes separate complete bundles", async () => {
  const { dir, db } = await fixture();
  const rel = "sheets/score.pdf";
  asset(db, rel);
  await file(dir, rel);
  const results = await Promise.all([run(dir), run(dir)]);
  for (const result of results) expect(result.code, result.stderr).toBe(0);
  const names = await entries(join(dir, "backups"));
  expect(names).toHaveLength(2);
  for (const name of names) {
    expect(name).toMatch(/^cadence-\d{8}T\d{6}Z-[A-Za-z0-9]{8}$/);
    const dest = join(dir, "backups", name);
    verifyDb(join(dest, "app.db"));
    expect(await readFile(join(dest, "media", rel), "utf8")).toBe(rel);
  }
});

const restoreScript = resolve("scripts/restore-db.sh");
async function restore(dir: string, args: string[], overrides: Record<string, string> = {}) {
  try {
    const result = await exec("bash", [restoreScript, ...args], {
      env: { ...process.env, CADENCE_DATA_DIR: dir, ...overrides }, timeout: 15_000,
    });
    return { ...result, code: 0 };
  } catch (error) {
    const result = error as { stdout: string; stderr: string; code: number };
    return { stdout: result.stdout, stderr: result.stderr, code: result.code };
  }
}
const restoredPiece = "11111111-1111-4111-8111-111111111111";
const restoredAsset = "22222222-2222-4222-8222-222222222222";
async function restoreFixture() {
  const { dir, db } = await fixture();
  db.prepare("INSERT INTO media_assets VALUES(?, 'sheets/restored.pdf', 'ready', 'sheet', '2026-01-01')").run(restoredAsset);
  db.prepare("INSERT INTO pieces(id,title,file_type,sheet_asset_id,page_count,preview_status,created_at) VALUES(?,'Restored study','pdf',?,1,'initial_ready','2026-01-01')").run(restoredPiece, restoredAsset);
  db.prepare("INSERT INTO piece_preview_pages VALUES(?,1,?,'ready')").run(restoredPiece, `sheet-previews/${restoredPiece}/page-1.png`);
  await file(dir, "sheets/restored.pdf", "restored score");
  const previewPath = await file(dir, `sheet-previews/${restoredPiece}/page-1.png`);
  await sharp({ create: { width: 8, height: 8, channels: 3, background: "white" } }).png().toFile(previewPath);
  expect((await run(dir)).code).toBe(0);
  const source = await bundle(join(dir, "backups"));
  db.close();
  return { dir, source };
}
async function liveSnapshot(dir: string) {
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
  return { db: await tree(join(dir, "db")), media: await tree(join(dir, "media")) };
}

it("round-trips an offline bundle, archives the prior WAL/SHM and media, and serves restored routes", async () => {
  const { dir, source } = await restoreFixture();
  const live = new Database(join(dir, "db/app.db"));
  live.prepare("UPDATE pieces SET title='Mutated study'").run();
  live.close();
  await file(dir, "sheets/restored.pdf", "mutated score");
  await file(dir, "takes/new.mid", "new take");
  await writeFile(join(dir, "db/app.db-wal"), "stale WAL");
  await writeFile(join(dir, "db/app.db-shm"), "stale SHM");
  const before = await liveSnapshot(dir);
  await writeFile(join(dir, ".runtime.lock"), "");
  const lockInode = await stat(join(dir, ".runtime.lock"));
  const result = await restore(dir, [source]);
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout).toContain(`Restored bundle: ${source}`);
  expect(result.stdout).toContain(`Target data directory: ${dir}`);
  const archives = await readdir(join(dir, "restore-archives"));
  expect(archives).toHaveLength(1);
  expect(archives[0]).toMatch(/^pre-restore-\d{8}T\d{6}Z-[A-Za-z0-9]{8}$/);
  const archive = join(dir, "restore-archives", archives[0]!);
  expect(result.stdout).toContain(archive);
  expect(await liveSnapshot(archive)).toEqual(before);
  expect(await readdir(join(dir, "db"))).toEqual(["app.db"]);
  verifyDb(join(dir, "db/app.db"));
  const system = await buildApp({ cfg: config({ CADENCE_DATA_DIR: dir }), workers: false, probeProviders: false });
  cleanup.push(() => system.app.close());
  await system.app.ready();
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

it("refuses restore immediately while buildApp holds the canonical runtime lock", async () => {
  const { dir, source } = await restoreFixture();
  const system = await buildApp({ cfg: config({ CADENCE_DATA_DIR: dir }), workers: false, probeProviders: false });
  cleanup.push(() => system.app.close());
  await system.app.ready();
  const alias = join(await root(), "alias");
  await symlink(dir, alias);
  const before = await liveSnapshot(dir);
  const lock = await stat(join(dir, ".runtime.lock"));
  const result = await restore(alias, [source]);
  expect(result.code).not.toBe(0);
  expect(result.stderr).toContain("stop cadence.service");
  expect(await liveSnapshot(dir)).toEqual(before);
  expect((await stat(join(dir, ".runtime.lock"))).ino).toBe(lock.ino);
  expect(await entries(join(dir, "restore-archives"))).toEqual([]);
});

it.each(["missing", "corrupt", "foreign-key", "missing-media", "unsafe-path", "newline", "nul", "symlink-file", "symlink-parent", "symlink-media", "symlink-db", "symlink-bundle"])("rejects %s bundles without touching live DB or media", async (mode) => {
  const { dir, source } = await restoreFixture();
  let input = source;
  if (mode === "missing") input = join(source, "absent");
  if (mode === "corrupt") await writeFile(join(source, "app.db"), "not a database");
  if (["foreign-key", "unsafe-path", "newline", "nul"].includes(mode)) {
    const db = new Database(join(source, "app.db"));
    db.pragma("foreign_keys = OFF");
    if (mode === "foreign-key") db.prepare("INSERT INTO piece_preview_pages VALUES('absent',1,'sheet-previews/absent.png','ready')").run();
    else db.prepare("UPDATE media_assets SET relative_path=?").run(mode === "newline" ? "sheets/a\nb" : mode === "nul" ? "sheets/a\0b" : "sheets/../outside");
    db.close();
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
  if (mode === "symlink-db") {
    await rm(join(source, "app.db"));
    await symlink(join(dir, "db/app.db"), join(source, "app.db"));
  }
  if (mode === "symlink-bundle") {
    input = join(await root(), "linked-bundle");
    await symlink(source, input);
  }
  const before = await liveSnapshot(dir);
  const result = await restore(dir, [input]);
  expect(result.code, mode).not.toBe(0);
  expect(await liveSnapshot(dir)).toEqual(before);
  expect(await entries(join(dir, "restore-archives"))).toEqual([]);
  expect((await readdir(dir)).filter((name) => name.startsWith(".restore-staging-"))).toEqual([]);
});

it("restores into an empty data directory, preserves metadata, and excludes abandoned media", async () => {
  const { source } = await restoreFixture();
  await file(source, "takes/.staging-leftover", "partial");
  await file(source, "takes/.staging-dir/partial", "partial");
  await file(source, ".orphans/old/sheets/score.pdf", "old");
  await chmod(join(source, "media/sheets/restored.pdf"), 0o640);
  await utimes(join(source, "media/sheets/restored.pdf"), 1_700_000_000, 1_700_000_000);
  const dir = join(await root(), "new-data");
  const result = await restore(dir, [source]);
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout).not.toContain("Pre-restore archive:");
  expect((await readdir(join(dir, "media"))).sort()).toEqual(["sheet-previews", "sheets", "takes"]);
  expect(await readdir(join(dir, "media/takes"))).toEqual([]);
  expect(await readFile(join(dir, "media/sheets/restored.pdf"), "utf8")).toBe("restored score");
  expect((await stat(join(dir, "media/sheets/restored.pdf"))).mode & 0o777).toBe(0o640);
  expect((await stat(join(dir, "media/sheets/restored.pdf"))).mtimeMs).toBe(1_700_000_000_000);
  expect(await readdir(join(dir, "db"))).toEqual(["app.db"]);
  verifyDb(join(dir, "db/app.db"));
});

it.each([[], ["a", "b"]])("rejects invalid restore argument count %j", async (...args) => {
  const result = await restore(await root(), args);
  expect(result.code).not.toBe(0);
  expect(result.stderr).toContain("Usage:");
});
it.each(["", "relative/path", "/tmp/~data"])("rejects invalid restore data directory %j", async (dir) => {
  const { source } = await restoreFixture();
  const result = await restore(dir, [source]);
  expect(result.code).not.toBe(0);
  expect(result.stderr).toContain("CADENCE_DATA_DIR");
});

it("rolls back both live directories if installing staged media fails", async () => {
  const { dir, source } = await restoreFixture();
  await file(dir, "takes/live.mid", "prior media");
  await writeFile(join(dir, "db/app.db-wal"), "prior WAL");
  await writeFile(join(dir, "db/app.db-shm"), "prior SHM");
  const before = await liveSnapshot(dir);
  const bin = join(await root(), "bin");
  await mkdir(bin);
  const mv = (await exec("which", ["mv"])).stdout.trim();
  await writeFile(join(bin, "mv"), `#!/usr/bin/env bash
for arg in "$@"; do
  if [[ "$arg" == *'/.restore-staging-'*'/media' ]]; then
    echo 'Injected media install failure' >&2
    exit 1
  fi
done
exec "$REAL_MV" "$@"
`, { mode: 0o700 });
  const result = await restore(dir, [source], { PATH: `${bin}:${process.env.PATH}`, REAL_MV: mv });
  expect(result.code).not.toBe(0);
  expect(result.stderr).toContain("Injected media install failure");
  expect(await liveSnapshot(dir)).toEqual(before);
});

it.each(["", "takes/", "/etc/passwd", "../outside", "takes//file", "takes/./file", "takes/.staging-file", "takes/.staging-dir/file", "takes/.orphans/file", "other/file", "takes/file\rextra", "takes/file\textra", "takes/file\\extra"])("rejects unsafe restore manifest path %j", async (rel) => {
  const { dir, source } = await restoreFixture();
  const db = new Database(join(source, "app.db"));
  db.prepare("UPDATE media_assets SET relative_path=?").run(rel);
  db.close();
  const before = await liveSnapshot(dir);
  const result = await restore(dir, [source]);
  expect(result.code).not.toBe(0);
  expect(result.stderr).toContain("Unsafe");
  expect(await liveSnapshot(dir)).toEqual(before);
});

it.each(["db", "media"])("rejects a symlinked live %s directory", async (name) => {
  const { dir, source } = await restoreFixture();
  const target = await root();
  await rm(join(dir, name), { recursive: true });
  await symlink(target, join(dir, name));
  const result = await restore(dir, [source]);
  expect(result.code).not.toBe(0);
  expect(result.stderr).toContain(`Unsafe live ${name}: symlink`);
  expect((await lstat(join(dir, name))).isSymbolicLink()).toBe(true);
  expect(await readdir(target)).toEqual([]);
});

it("rejects a bundle symlink disguised with trailing slash and dot components", async () => {
  const { dir, source } = await restoreFixture();
  const linked = join(await root(), "bundle");
  await symlink(source, linked);
  const before = await liveSnapshot(dir);
  const result = await restore(dir, [`${linked}//./`]);
  expect(result.code).not.toBe(0);
  expect(result.stderr).toContain("not a symlink");
  expect(await liveSnapshot(dir)).toEqual(before);
});

it.each(["absent", "present"])("fences startup during an incomplete restore with %s database and no media", async (database) => {
  const dir = await root();
  if (database === "present") openDb(join(dir, "db/app.db")).close();
  await writeFile(join(dir, ".restore-in-progress"), "interrupted recovery");
  await expect(buildApp({ cfg: config({ CADENCE_DATA_DIR: dir }), workers: false, probeProviders: false }))
    .rejects.toThrow(/Incomplete restore.*\.restore-in-progress/);
  await expect(stat(join(dir, "media"))).rejects.toMatchObject({ code: "ENOENT" });
  await exec("flock", ["-n", join(dir, ".runtime.lock"), "true"]);
  expect(await readFile(join(dir, ".restore-in-progress"), "utf8")).toBe("interrupted recovery");
});

it("refuses startup with a dangling recovery guard symlink without creating database or media directories", async () => {
  const dir = await root();
  const marker = join(dir, ".restore-in-progress");
  await symlink(join(dir, "missing-recovery"), marker);
  await expect(buildApp({ cfg: config({ CADENCE_DATA_DIR: dir }), workers: false, probeProviders: false }))
    .rejects.toThrow(/Incomplete restore.*\.restore-in-progress/);
  await expect(lstat(join(dir, "db"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(lstat(join(dir, "media"))).rejects.toMatchObject({ code: "ENOENT" });
  await exec("flock", ["-n", join(dir, ".runtime.lock"), "true"]);
  expect((await lstat(marker)).isSymbolicLink()).toBe(true);
});

it("propagates non-ENOENT recovery guard stat errors during startup", async () => {
  const dir = join(await root(), "not-a-directory");
  await writeFile(dir, "file instead of data directory");
  await expect(buildApp({ cfg: config({ CADENCE_DATA_DIR: dir }), runtimeLock: false, workers: false, probeProviders: false }))
    .rejects.toMatchObject({ code: "ENOTDIR", syscall: "lstat", path: join(dir, ".restore-in-progress") });
  expect(await readFile(dir, "utf8")).toBe("file instead of data directory");
});

it.each(["file", "dangling-symlink"])("refuses another restore with an existing %s recovery guard", async (kind) => {
  const { dir, source } = await restoreFixture();
  const marker = join(dir, ".restore-in-progress");
  if (kind === "file") await writeFile(marker, "prior recovery");
  else await symlink(join(dir, "missing-recovery"), marker);
  const before = await liveSnapshot(dir);
  const result = await restore(dir, [source]);
  expect(result.code).not.toBe(0);
  expect(result.stderr).toContain(".restore-in-progress exists");
  expect(await liveSnapshot(dir)).toEqual(before);
  expect(await entries(join(dir, "restore-archives"))).toEqual([]);
  expect((await readdir(dir)).filter((name) => name.startsWith(".restore-staging-"))).toEqual([]);
  expect((await lstat(marker)).isSymbolicLink()).toBe(kind === "dangling-symlink");
});

async function signalAtSwap(boundary: number, failRollback = false) {
  const bin = join(await root(), "bin");
  await mkdir(bin);
  const mv = (await exec("which", ["mv"])).stdout.trim();
  // Signal the waiting restore shell after the real rename, before it can run
  // its next statement. The counter is outside the recovery directories.
  await writeFile(join(bin, "mv"), `#!/usr/bin/env bash
set -eu
src="\${@: -2:1}"
if [[ "$FAIL_ROLLBACK" == true && "$src" == *'/restore-archives/'*'/db' ]]; then
  echo 'Injected rollback failure' >&2
  exit 1
fi
[[ -f "$CADENCE_DATA_DIR/.restore-in-progress" ]] || exit 91
"$REAL_MV" "$@"
n=0
[[ ! -f "$MOVE_COUNT" ]] || read -r n < "$MOVE_COUNT"
n=$((n + 1))
printf '%s\\n' "$n" > "$MOVE_COUNT"
if [[ "$n" == "$SIGNAL_MOVE" ]]; then kill -TERM "$PPID"; fi
`, { mode: 0o700 });
  return {
    PATH: `${bin}:${process.env.PATH}`, REAL_MV: mv, MOVE_COUNT: join(bin, "count"),
    SIGNAL_MOVE: String(boundary), FAIL_ROLLBACK: String(failRollback),
  };
}

it.each([1, 2, 3, 4])("rolls back DB, sidecars, and media when SIGTERM arrives at swap move %i", async (boundary) => {
  const { dir, source } = await restoreFixture();
  await file(dir, "takes/prior.mid", "prior media");
  await writeFile(join(dir, "db/app.db-wal"), "prior WAL");
  await writeFile(join(dir, "db/app.db-shm"), "prior SHM");
  const before = await liveSnapshot(dir);
  const result = await restore(dir, [source], await signalAtSwap(boundary));
  expect(result.code, result.stderr).toBe(143);
  expect(await liveSnapshot(dir)).toEqual(before);
  await expect(lstat(join(dir, ".restore-in-progress"))).rejects.toMatchObject({ code: "ENOENT" });
  expect((await readdir(dir)).filter((name) => name.startsWith(".restore-staging-"))).toEqual([]);
  await exec("flock", ["-n", join(dir, ".runtime.lock"), "true"]);
});

it("retains all recovery artifacts after rollback failure and fences startup and another restore", async () => {
  const { dir, source } = await restoreFixture();
  await file(dir, "takes/prior.mid", "prior media");
  await writeFile(join(dir, "db/app.db-wal"), "prior WAL");
  await writeFile(join(dir, "db/app.db-shm"), "prior SHM");
  const before = await liveSnapshot(dir);
  const result = await restore(dir, [source], await signalAtSwap(3, true));
  expect(result.code).not.toBe(0);
  expect(result.stderr).toContain("Injected rollback failure");
  expect(result.stderr).toContain("Rollback failed; retained");
  const marker = await readFile(join(dir, ".restore-in-progress"), "utf8");
  const staging = join(dir, (await readdir(dir)).find((name) => name.startsWith(".restore-staging-"))!);
  const archive = join(dir, "restore-archives", (await readdir(join(dir, "restore-archives")))[0]!);
  expect(marker).toBe(`bundle=${source}\nstaging=${staging}\narchive=${archive}\n`);
  expect((await stat(staging)).isDirectory()).toBe(true);
  expect((await stat(archive)).isDirectory()).toBe(true);
  expect(await readFile(join(staging, "db/app.db"))).toEqual(await readFile(join(source, "app.db")));
  for (const name of ["app.db", "app.db-wal", "app.db-shm"]) {
    expect((await readFile(join(archive, "db", name))).toString("base64")).toBe(before.db[name]);
  }
  await expect(buildApp({ cfg: config({ CADENCE_DATA_DIR: dir }), workers: false, probeProviders: false }))
    .rejects.toThrow(/Incomplete restore.*\.restore-in-progress/);
  await exec("flock", ["-n", join(dir, ".runtime.lock"), "true"]);
  const retry = await restore(dir, [source]);
  expect(retry.code).not.toBe(0);
  expect(retry.stderr).toContain(".restore-in-progress exists");
  expect(await readFile(join(dir, ".restore-in-progress"), "utf8")).toBe(marker);
});
