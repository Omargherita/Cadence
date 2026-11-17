import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config, type Config } from "../server/config.js";
import * as database from "../server/db/index.js";
import { migrations } from "../server/db/migrations.js";
import { buildApp } from "../server/app.js";
import { provisionTestDatabase } from "./db-provision.js";

let dir: string;
const cleanup: (() => unknown)[] = [];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cadence-db-config-"));
});
afterEach(async () => {
  try {
    for (const close of cleanup.splice(0).reverse()) await close();
  } finally {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("connects to SQL Server via openDb and preserves migrations across close and reopen", async () => {
  const provisioned = await provisionTestDatabase();
  cleanup.push(() => provisioned.cleanup());
  const db = await database.openDb(provisioned.dbConfig);
  cleanup.push(async () => {
    if (db.open) await db.close();
  });

  const versions = await db.query<{ version: number }>(
    "SELECT version FROM dbo.schema_migrations ORDER BY version;",
  );
  expect(versions).toEqual(migrations.map(({ version }) => ({ version })));
  expect(
    await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM dbo.tasks;"),
  ).toEqual({ count: 0 });
  await db.close();

  const reopened = await database.openDb(provisioned.dbConfig);
  cleanup.push(async () => {
    if (reopened.open) await reopened.close();
  });
  expect(
    await reopened.query<{ version: number }>(
      "SELECT version FROM dbo.schema_migrations ORDER BY version;",
    ),
  ).toEqual(versions);
});

it.each([
  ["CADENCE_DB_PORT", "0"],
  ["CADENCE_DB_PORT", "70000"],
  ["CADENCE_DB_ENCRYPT", "invalid"],
  ["CADENCE_DB_TRUST_SERVER_CERTIFICATE", "yes"],
  ["CADENCE_DB_REQUEST_TIMEOUT_MS", "0"],
])("rejects invalid %s=%j in config", (key, val) => {
  expect(() =>
    config({ HOME: dir, XDG_CONFIG_HOME: dir, CADENCE_DATA_DIR: dir, [key]: val }),
  ).toThrow();
});

it("rejects empty db password when opening SQL Server or starting buildApp", async () => {
  const base = config({ HOME: dir, XDG_CONFIG_HOME: dir, CADENCE_DATA_DIR: dir });
  const emptyPasswordCfg: Config = {
    ...base,
    db: { ...base.db, password: "   " },
  };
  await expect(database.openDb(emptyPasswordCfg.db)).rejects.toThrow(/password/i);
  await expect(
    buildApp({ cfg: emptyPasswordCfg, runtimeLock: false, workers: false, probeProviders: false }),
  ).rejects.toThrow(/password/i);
});

it("buildApp forwards explicit db config and serves /api/v2/health against isolated DB", async () => {
  const provisioned = await provisionTestDatabase();
  cleanup.push(() => provisioned.cleanup());
  const cfg = config(
    { HOME: dir, XDG_CONFIG_HOME: dir, CADENCE_DATA_DIR: dir },
    { db: provisioned.dbConfig },
  );
  const { app, db } = await buildApp({ cfg, workers: false, probeProviders: false });
  cleanup.push(() => app.close());

  expect(db.target).toEqual({
    server: provisioned.dbConfig.server,
    port: provisioned.dbConfig.port,
    database: provisioned.dbConfig.database,
  });
  expect((await app.inject({ method: "GET", url: "/api/v2/health" })).statusCode).toBe(200);
});
