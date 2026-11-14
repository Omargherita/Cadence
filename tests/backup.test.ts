import { afterEach, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";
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
