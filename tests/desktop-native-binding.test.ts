import { afterEach, beforeEach, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { copyFileSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { config, type Config } from "../server/config.js";
import * as database from "../server/db/index.js";
import { migrations } from "../server/db/migrations.js";
import { buildApp } from "../server/app.js";

vi.mock("better-sqlite3", async (importOriginal) => {
  const actual = await importOriginal<{ default: typeof Database }>();
  return {
    default: vi.fn(function (path: string, options?: Database.Options) {
      return new actual.default(path, options);
    }),
  };
});

let dir: string;
const cleanup: (() => unknown)[] = [];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cadence-native-binding-"));
  vi.mocked(Database).mockClear();
});
afterEach(async () => {
  try {
    for (const close of cleanup.splice(0).reverse()) await close();
  } finally {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  }
});

function binding() {
  const path = join(dir, "custom-sqlite.node");
  copyFileSync(resolve("node_modules/better-sqlite3/build/Release/better_sqlite3.node"), path);
  return path;
}

it("forwards nativeBinding to SQLite and preserves migrations across reopen", () => {
  const nativeBinding = binding();
  const path = join(dir, "db/app.db");
  const db = database.openDb(path, { nativeBinding });
  cleanup.push(() => { if (db.open) db.close(); });
  expect(Database).toHaveBeenLastCalledWith(path, { nativeBinding });
  const versions = db.prepare("SELECT version FROM schema_migrations ORDER BY version").all();
  expect(versions).toEqual(migrations.map(({ version }) => ({ version })));
  expect(db.pragma("journal_mode", { simple: true })).toBe("wal");
  expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
  expect(db.pragma("busy_timeout", { simple: true })).toBe(5000);
  expect(db.prepare("SELECT COUNT(*) AS count FROM tasks").get()).toEqual({ count: 0 });
  db.close();
  const reopened = database.openDb(path, { nativeBinding });
  cleanup.push(() => reopened.close());
  expect(reopened.prepare("SELECT version FROM schema_migrations ORDER BY version").all()).toEqual(versions);
});

it("leaves default SQLite binding discovery unchanged", () => {
  const path = join(dir, "db/app.db");
  const db = database.openDb(path);
  cleanup.push(() => db.close());
  expect(Database).toHaveBeenCalledExactlyOnceWith(path);
});

it.each(["", " ", "relative.node", "~/binding.node", "/tmp/~/binding.node"])(
  "rejects invalid nativeBinding %j before constructing SQLite", (nativeBinding) => {
    expect(() => database.openDb(join(dir, "db/app.db"), { nativeBinding })).toThrow(/nativeBinding/);
    expect(Database).not.toHaveBeenCalled();
  },
);

it.each(["missing", "directory", "symlink", "dangling symlink"])(
  "rejects a %s nativeBinding before constructing SQLite", (kind) => {
    let nativeBinding = join(dir, "missing.node");
    if (kind === "directory") nativeBinding = dir;
    if (kind.includes("symlink")) {
      const target = kind === "symlink" ? binding() : join(dir, "absent.node");
      nativeBinding = join(dir, "linked.node");
      symlinkSync(target, nativeBinding);
    }
    expect(() => database.openDb(join(dir, "db/app.db"), { nativeBinding })).toThrow(/nativeBinding/);
    expect(Database).not.toHaveBeenCalled();
  },
);

it("accepts an explicit config binding override and ignores ambient binding variables", () => {
  const sqliteBindingPath = binding();
  expect(config({ CADENCE_DATA_DIR: dir }, { sqliteBindingPath }).sqliteBindingPath).toBe(sqliteBindingPath);
  expect(config({ CADENCE_DATA_DIR: dir, CADENCE_SQLITE_BINDING_PATH: sqliteBindingPath,
    SQLITE_BINDING_PATH: sqliteBindingPath }).sqliteBindingPath).toBeUndefined();
});

it.each(["", " ", "relative.node", "~/binding.node", "/tmp/~/binding.node"])(
  "validates sqliteBindingPath %j in overrides and supplied app config", async (sqliteBindingPath) => {
    expect(() => config({ CADENCE_DATA_DIR: dir }, { sqliteBindingPath })).toThrow(/sqliteBindingPath/);
    const cfg: Config = { ...config({ CADENCE_DATA_DIR: dir }), sqliteBindingPath };
    await expect(buildApp({ cfg, workers: false, probeProviders: false })).rejects.toThrow(/sqliteBindingPath/);
    expect(Database).not.toHaveBeenCalled();
  },
);

it.each([true, false])("buildApp forwards the explicit binding when supplied: %s", async (explicit) => {
  const sqliteBindingPath = explicit ? binding() : undefined;
  const cfg = config({ CADENCE_DATA_DIR: dir }, { sqliteBindingPath });
  const open = vi.spyOn(database, "openDb");
  const { app } = await buildApp({ cfg, workers: false, probeProviders: false });
  cleanup.push(() => app.close());
  const path = join(dir, "db/app.db");
  expect(open).toHaveBeenCalledExactlyOnceWith(path, explicit ? { nativeBinding: sqliteBindingPath } : undefined);
  if (explicit) expect(Database).toHaveBeenCalledExactlyOnceWith(path, { nativeBinding: sqliteBindingPath });
  else expect(Database).toHaveBeenCalledExactlyOnceWith(path);
  expect((await app.inject({ method: "GET", url: "/api/v2/health" })).statusCode).toBe(200);
});
