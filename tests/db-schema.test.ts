import { createServer, Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import sql from "mssql";
import type { DbConfig } from "../server/config.js";
import {
  acquireDbRuntimeLock,
  now,
  openMssqlDb,
  RuntimeLockError,
  sanitizeDbError,
  type Db,
  type DbExecutor,
} from "../server/db/client.js";
import {
  APP_TABLES,
  migrations,
  runMigrations,
  TAKE_COLUMNS,
} from "../server/db/schema.js";
import {
  provisionTestDatabase,
  validateTestDbName,
  type ProvisionedTestDb,
} from "./db-provision.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

async function withTestDb(): Promise<ProvisionedTestDb> {
  const prov = await provisionTestDatabase();
  cleanups.push(() => prov.cleanup());
  return prov;
}

function makeTestDbConfig(password: string): DbConfig {
  return {
    server: "127.0.0.1",
    port: 1433,
    database: "cadence_test_unit",
    user: "sa",
    password,
    encrypt: false,
    trustServerCertificate: true,
    connectionTimeoutMs: 5000,
    requestTimeoutMs: 5000,
  };
}

function assertNoSecretInGraph(root: unknown, forbidden: string): void {
  const seen = new WeakSet<object>();
  const visit = (node: unknown): void => {
    if (node === null || node === undefined) return;
    if (typeof node === "string") {
      expect(node).not.toContain(forbidden);
      return;
    }
    if (typeof node !== "object") return;
    if (node instanceof URL) {
      expect(node.href).not.toContain(forbidden);
      return;
    }
    if (seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    const keys = new Set<string>(Object.keys(node));
    for (const k of ["message", "name", "stack", "cause", "originalError", "errors", "precedingErrors"]) {
      keys.add(k);
    }
    for (const k of keys) {
      visit((node as Record<string, unknown>)[k]);
    }
  };
  visit(root);
}

describe("SQL Server schema metadata & provisioning guards", () => {
  it("exports expected APP_TABLES, TAKE_COLUMNS, and migrations", () => {
    expect(APP_TABLES).toEqual([
      "tasks",
      "task_events",
      "week_baselines",
      "weekly_reports",
      "media_assets",
      "pieces",
      "piece_preview_jobs",
      "piece_preview_pages",
      "piece_score_measures",
      "takes",
      "improvement_points",
      "teacher_requests",
      "practice_days",
      "piece_progress",
      "practice_sessions",
      "point_coaching_state",
    ]);
    expect(APP_TABLES).not.toContain("schema_migrations");
    expect(APP_TABLES).not.toContain("restore_state");
    expect(TAKE_COLUMNS).toContain("passage_key");
    expect(TAKE_COLUMNS).not.toContain("passage_key_hash");
    expect(migrations.map((m) => m.version)).toEqual([1, 2, 3, 4]);
  });

  it("enforces strict test database name allowlist", () => {
    expect(validateTestDbName("cadence_test_abcd1234")).toBe("cadence_test_abcd1234");
    expect(validateTestDbName("cadence_test_a-b_c-1234")).toBe("cadence_test_a-b_c-1234");
    for (const bad of [
      "cadence",
      "master",
      "tempdb",
      "cadence_test_short",
      "cadence_test_UPPERCASE",
      "cadence_test_bad;DROP",
      "cadence_test_bad]name",
      `cadence_test_${"a".repeat(65)}`,
    ]) {
      expect(() => validateTestDbName(bad)).toThrow(/must match/);
    }
  });

  it("sanitizes whitespace passwords, short passwords, and credentials nested in err.cause / originalError", () => {
    // (a) Password with whitespace leaves zero suffix exposed in both password=... and raw text
    const spaceCfg = makeTestDbConfig("pass word 123");
    const spaceErr = sanitizeDbError(
      new Error(
        "Connect failed: password=pass word 123; pwd='pass word 123'; raw pass word 123; uri=pass%20word%20123",
      ),
      spaceCfg,
    );
    expect(spaceErr.message).not.toContain("pass word 123");
    expect(spaceErr.message).not.toContain("word 123");
    expect(spaceErr.message).not.toContain("123");
    expect(spaceErr.message).not.toContain("pass%20word%20123");
    expect(spaceErr.message).toContain("password=[REDACTED]");
    expect(spaceErr.message).toContain("pwd=[REDACTED]");
    expect(spaceErr.stack ?? "").not.toContain("word 123");

    // (b) Short password (< 4 chars) is scrubbed
    const shortCfg = makeTestDbConfig("ab!");
    const shortErr = sanitizeDbError(
      new Error("Login failed with raw ab! and password=ab!"),
      shortCfg,
    );
    expect(shortErr.message).not.toContain("ab!");
    expect(shortErr.message).toContain("[REDACTED]");

    const shortEncodedCfg = makeTestDbConfig("ab?");
    const shortEncodedErr = sanitizeDbError(
      new Error("Login failed with raw ab? and encoded ab%3F"),
      shortEncodedCfg,
    );
    expect(shortEncodedErr.message).not.toContain("ab?");
    expect(shortEncodedErr.message).not.toContain("ab%3F");
    expect(shortEncodedErr.message).toContain("[REDACTED]");

    // (c) Credential present ONLY in err.cause (outer err.message is clean)
    const innerDirty = new Error("Inner failure with password=pass word 123 and raw pass word 123");
    const outerClean = new Error("Outer failure without secrets", { cause: innerDirty });
    const sanitizedOuter = sanitizeDbError(outerClean, spaceCfg);
    expect(sanitizedOuter).not.toBe(outerClean);
    expect(sanitizedOuter.message).toBe("Outer failure without secrets");
    expect(sanitizedOuter.cause).toBeInstanceOf(Error);
    const sanitizedCause = sanitizedOuter.cause as Error;
    expect(sanitizedCause.message).not.toContain("pass word 123");
    expect(sanitizedCause.message).not.toContain("word 123");
    expect(sanitizedCause.message).toContain("[REDACTED]");
    expect(sanitizedCause.stack ?? "").not.toContain("word 123");

    // Also sanitizes originalError when outer message is clean, and guards against cycles
    const origDirty = new Error("tedious original ab!");
    const cyclicOuter = new Error("Clean wrapper") as Error & { originalError?: unknown };
    cyclicOuter.originalError = origDirty;
    (origDirty as Error & { originalError?: unknown }).originalError = cyclicOuter;
    const sanitizedCyclic = sanitizeDbError(cyclicOuter, shortCfg);
    expect(sanitizedCyclic).not.toBe(cyclicOuter);
    const sanitizedOrig = (sanitizedCyclic as Error & { originalError?: unknown }).originalError as Error;
    expect(sanitizedOrig).toBeInstanceOf(Error);
    expect(sanitizedOrig.message).not.toContain("ab!");
    expect(sanitizedOrig.message).toContain("[REDACTED]");
  });

  it("recursively sanitizes nested plain-object wrappers and cycles in cause/originalError while preserving clean cyclic errors", () => {
    const secret = "sUp3r!Secret#Pass";
    const cfg = makeTestDbConfig(secret);

    // 1. outer.cause = { originalError: new Error(password) }
    const outerWithCauseWrap = new Error("Clean outer", {
      cause: { originalError: new Error(`Failed auth with ${secret}`) },
    });
    const sanitized1 = sanitizeDbError(outerWithCauseWrap, cfg);
    expect(sanitized1).not.toBe(outerWithCauseWrap);
    expect(sanitized1.message).toBe("Clean outer");
    expect((sanitized1.cause as { originalError: Error }).originalError).toBeInstanceOf(Error);
    expect((sanitized1.cause as { originalError: Error }).originalError.message).toContain("[REDACTED]");
    assertNoSecretInGraph(sanitized1, secret);

    // 2. outer.originalError = { cause: new Error(password) }
    const outerWithOrigWrap = new Error("Clean outer") as Error & { originalError?: unknown };
    outerWithOrigWrap.originalError = { cause: new Error(`Connection error: ${secret}`) };
    const sanitized2 = sanitizeDbError(outerWithOrigWrap, cfg);
    expect(sanitized2).not.toBe(outerWithOrigWrap);
    const origWrap2 = (sanitized2 as Error & { originalError?: { cause: Error } }).originalError;
    expect(origWrap2?.cause).toBeInstanceOf(Error);
    expect(origWrap2?.cause.message).toContain("[REDACTED]");
    assertNoSecretInGraph(sanitized2, secret);

    // 3. Cyclic plain-object wrapper inside cause AND inside originalError
    const causeWrap: Record<string, unknown> = { originalError: new Error(`Cause leak ${secret}`) };
    causeWrap.self = causeWrap;
    const origWrap: Record<string, unknown> = { cause: new Error(`Orig leak ${secret}`) };
    origWrap.self = origWrap;
    const outerBothCyclic = new Error("Clean outer", { cause: causeWrap }) as Error & {
      originalError?: unknown;
    };
    outerBothCyclic.originalError = origWrap;

    const sanitized3 = sanitizeDbError(outerBothCyclic, cfg);
    expect(sanitized3).not.toBe(outerBothCyclic);
    const sanCause3 = sanitized3.cause as Record<string, unknown>;
    expect(sanCause3).not.toBe(causeWrap);
    expect(sanCause3.self).toBe("[Circular]");
    expect((sanCause3.originalError as Error).message).toContain("[REDACTED]");
    const sanOrig3 = (sanitized3 as Error & { originalError?: Record<string, unknown> }).originalError!;
    expect(sanOrig3).not.toBe(origWrap);
    expect(sanOrig3.self).toBe("[Circular]");
    expect((sanOrig3.cause as Error).message).toContain("[REDACTED]");
    assertNoSecretInGraph(sanitized3, secret);

    // 4. Clean cyclic object / error (without credentials) -> returns original Error unchanged
    const cleanWrap: Record<string, unknown> = { detail: "harmless", nested: new Error("clean inner") };
    cleanWrap.self = cleanWrap;
    const cleanCyclicErr = new Error("Clean cyclic", { cause: cleanWrap }) as Error & {
      originalError?: unknown;
    };
    cleanCyclicErr.originalError = cleanCyclicErr;
    expect(sanitizeDbError(cleanCyclicErr, cfg)).toBe(cleanCyclicErr);
  });

  it("truncates deep error and plain-object chains at MAX_SANITIZE_DEPTH without retaining deep credentials", () => {
    const secret = "d33p!Secret#Pass99";
    const cfg = makeTestDbConfig(secret);

    // (a1) deep-only Error.cause chain (> MAX_SANITIZE_DEPTH = 16, e.g. 20 levels)
    let deepErr: Error = new Error(`Deep cause leak ${secret}`);
    for (let i = 0; i < 20; i++) {
      deepErr = new Error(`Clean layer ${i}`, { cause: deepErr });
    }
    const sanitizedDeepErr = sanitizeDbError(deepErr, cfg);
    expect(sanitizedDeepErr).not.toBe(deepErr);
    assertNoSecretInGraph(sanitizedDeepErr, secret);

    let errCursor: unknown = sanitizedDeepErr;
    let errHops = 0;
    while (errCursor instanceof Error && errCursor.cause !== undefined && errHops < 25) {
      errCursor = errCursor.cause;
      errHops++;
    }
    expect(errCursor).toBe("[MaxDepth]");
    expect(errHops).toBe(16);

    // (a2) deep-only plain-object nesting inside outer.cause (> 16 levels)
    let deepObj: Record<string, unknown> = { secretHolder: new Error(`Deep obj leak ${secret}`) };
    for (let i = 0; i < 20; i++) {
      deepObj = { nested: deepObj };
    }
    const outerDeepObj = new Error("Clean outer", { cause: deepObj });
    const sanitizedDeepObj = sanitizeDbError(outerDeepObj, cfg);
    expect(sanitizedDeepObj).not.toBe(outerDeepObj);
    assertNoSecretInGraph(sanitizedDeepObj, secret);

    let objCursor: unknown = sanitizedDeepObj.cause;
    let objHops = 1;
    while (
      objCursor !== null &&
      typeof objCursor === "object" &&
      "nested" in objCursor &&
      objHops < 25
    ) {
      objCursor = (objCursor as Record<string, unknown>).nested;
      objHops++;
    }
    expect(objCursor).toBe("[MaxDepth]");
    expect(objHops).toBe(16);

    // (b) direct-wrapper-with-deep-sibling: outer.cause = { originalError: new Error(password), other: deepChainWithPassword }
    let deepChainWithPassword: Record<string, unknown> = {
      leaked: `Nested sibling secret ${secret}`,
      err: new Error(`Sibling err ${secret}`),
    };
    for (let i = 0; i < 20; i++) {
      deepChainWithPassword = { next: deepChainWithPassword };
    }
    const outerWithSibling = new Error("Clean outer", {
      cause: {
        originalError: new Error(`Direct failure with ${secret}`),
        other: deepChainWithPassword,
      },
    });
    const sanitizedSibling = sanitizeDbError(outerWithSibling, cfg);
    expect(sanitizedSibling).not.toBe(outerWithSibling);
    const sanCause = sanitizedSibling.cause as { originalError: Error; other: unknown };
    expect(sanCause.originalError).toBeInstanceOf(Error);
    expect(sanCause.originalError.message).toContain("[REDACTED]");

    let sibCursor: unknown = sanCause.other;
    let sibDepth = 2; // outer (0) -> cause (1) -> other (2)
    while (
      sibCursor !== null &&
      typeof sibCursor === "object" &&
      "next" in sibCursor &&
      sibDepth < 25
    ) {
      sibCursor = (sibCursor as Record<string, unknown>).next;
      sibDepth++;
    }
    expect(sibCursor).toBe("[MaxDepth]");
    expect(sibDepth).toBe(16);
    assertNoSecretInGraph(sanitizedSibling, secret);

    // (c) cyclic graph that also exceeds MAX_SANITIZE_DEPTH fails closed in containsCredentialsInGraph
    let deepCycleHead: Record<string, unknown> = {};
    let tail = deepCycleHead;
    for (let i = 0; i < 18; i++) {
      const next: Record<string, unknown> = {};
      tail.next = next;
      tail = next;
    }
    tail.secret = secret;
    tail.back = deepCycleHead;
    const outerDeepCycle = new Error("Clean outer", { cause: deepCycleHead });
    const sanitizedDeepCycle = sanitizeDbError(outerDeepCycle, cfg);
    expect(sanitizedDeepCycle).not.toBe(outerDeepCycle);
    assertNoSecretInGraph(sanitizedDeepCycle, secret);
  });
});

describe("SQL Server client, migrations, transactions & runtime lock (live)", () => {
  it("serializes concurrent empty-DB openMssqlDb migrations via sp_getapplock and is idempotent", async () => {
    const prov = await withTestDb();

    const dbs = await Promise.all(
      Array.from({ length: 5 }, () => openMssqlDb(prov.dbConfig)),
    );
    cleanups.push(async () => {
      await Promise.all(dbs.map((db) => db.close()));
    });

    const db = dbs[0]!;
    expect(db.open).toBe(true);
    expect(db.target).toEqual({
      server: prov.dbConfig.server,
      port: prov.dbConfig.port,
      database: prov.database,
    });

    const applied = await db.query<{ version: number }>(
      "SELECT version FROM dbo.schema_migrations ORDER BY version;",
    );
    expect(applied.map((r) => r.version)).toEqual([1, 2, 3, 4]);

    // Idempotent re-run
    await runMigrations(db);
    const appliedAfter = await db.query<{ version: number }>(
      "SELECT version FROM dbo.schema_migrations ORDER BY version;",
    );
    expect(appliedAfter.map((r) => r.version)).toEqual([1, 2, 3, 4]);

    // Verify all tables + dbo.restore_state singleton seed
    const tables = await db.query<{ name: string }>(
      "SELECT name FROM sys.tables WHERE schema_id = SCHEMA_ID(N'dbo') ORDER BY name;",
    );
    const tableNames = tables.map((t) => t.name);
    for (const tbl of [...APP_TABLES, "schema_migrations", "restore_state"]) {
      expect(tableNames).toContain(tbl);
    }

    const restoreRow = await db.queryOne<{
      id: number;
      generation: string | null;
      committed_at: string | null;
      pending_generation: string | null;
      pending_started_at: string | null;
    }>("SELECT * FROM dbo.restore_state WHERE id = 1;");
    expect(restoreRow).toEqual({
      id: 1,
      generation: null,
      committed_at: null,
      pending_generation: null,
      pending_started_at: null,
    });

    await expect(
      db.execute("INSERT INTO dbo.restore_state (id) VALUES (2);"),
    ).rejects.toThrow();
  }, 30000);

  it("upgrades a populated v3 database and enforces continuity constraints and cascades", async () => {
    const prov = await withTestDb();
    const db = await openMssqlDb(prov.dbConfig, { skipMigrations: true });
    cleanups.push(() => db.close());
    await db.execute("CREATE TABLE dbo.schema_migrations (version INT PRIMARY KEY, applied_at NVARCHAR(64) NOT NULL);");
    for (const migration of migrations.filter((m) => m.version <= 3)) {
      for (const batch of migration.batches) await db.execute(batch);
      await db.execute("INSERT INTO dbo.schema_migrations VALUES (@p0, @p1);", [migration.version, now()]);
    }
    await db.execute(`
      INSERT INTO dbo.pieces (id, title, file_type, created_at) VALUES ('p', 'Piece', 'none', 'now');
      INSERT INTO dbo.improvement_points (id, piece_id, category, facet, text, status, created_at, updated_at)
        VALUES ('i', 'p', 'Phrasing', 'timing', 'Even', 'open', 'now', 'now');
    `);
    await runMigrations(db);
    await db.execute(`
      INSERT INTO dbo.practice_days VALUES ('2026-01-01', 'p', 'manual', NULL, 'now');
      INSERT INTO dbo.piece_progress (piece_id, updated_at) VALUES ('p', 'now');
      INSERT INTO dbo.practice_sessions (id, piece_id, selected_point_id, created_at) VALUES ('s', 'p', 'i', 'now');
      INSERT INTO dbo.point_coaching_state (point_id, updated_at) VALUES ('i', 'now');
    `);
    for (const update of [
      "practice_days SET source = 'other'",
      "piece_progress SET current_measure_start = 1",
      "piece_progress SET current_measure_start = 3, current_measure_end = 2",
      "piece_progress SET current_page = 0",
      "piece_progress SET learned_sections_json = 'bad'",
      "piece_progress SET tips_json = 'bad'",
      "practice_sessions SET suggestion_json = 'bad'",
      "practice_sessions SET disposition = 'other'",
      "point_coaching_state SET passage_json = 'bad'",
      "point_coaching_state SET cached_coaching_json = 'bad'",
    ]) {
      await expect(db.execute(`UPDATE dbo.${update};`)).rejects.toThrow(/CHECK/i);
    }
    await db.execute("DELETE FROM dbo.pieces WHERE id = 'p';");
    for (const table of ["piece_progress", "practice_sessions", "improvement_points", "point_coaching_state"]) {
      expect(await db.query(`SELECT * FROM dbo.${table};`)).toEqual([]);
    }
    expect(await db.query("SELECT piece_id FROM dbo.practice_days;")).toEqual([{ piece_id: null }]);
  }, 30000);

  it("upgrades v1 -> v2 -> v3 -> v4 preserving board_status backfill and schema constraints", async () => {
    const prov = await withTestDb();
    const db = await openMssqlDb(prov.dbConfig, { skipMigrations: true });
    cleanups.push(() => db.close());

    // Manually apply only v1 inside a transaction
    const v1 = migrations.find((m) => m.version === 1)!;
    await db.transaction(async (tx) => {
      await tx.execute(
        "CREATE TABLE dbo.schema_migrations (version INT NOT NULL PRIMARY KEY, applied_at NVARCHAR(64) NOT NULL);",
      );
      for (const batch of v1.batches) {
        await tx.execute(batch);
      }
      await tx.execute("INSERT INTO dbo.schema_migrations VALUES (1, @p0);", [now()]);
    });

    const ts = now();
    await db.execute(
      "INSERT INTO dbo.tasks (id, title, finished, completed_at, created_at, updated_at) VALUES (@p0, @p1, 1, @p2, @p3, @p4);",
      ["t1", "Done task", ts, ts, ts],
    );
    await db.execute(
      "INSERT INTO dbo.tasks (id, title, finished, created_at, updated_at) VALUES (@p0, @p1, 0, @p2, @p3);",
      ["t2", "Open task", ts, ts],
    );

    // Now run remaining migrations (v2 through v4)
    await runMigrations(db);

    const tasks = await db.query<{ id: string; board_status: string }>(
      "SELECT id, board_status FROM dbo.tasks ORDER BY id;",
    );
    expect(tasks).toEqual([
      { id: "t1", board_status: "finished" },
      { id: "t2", board_status: "todo" },
    ]);

    // Check constraints: whitespace title rejected, finished=1 with null completed_at rejected
    await expect(
      db.execute(
        "INSERT INTO dbo.tasks (id, title, finished, created_at, updated_at) VALUES ('bad1', '   ', 0, @p0, @p1);",
        [ts, ts],
      ),
    ).rejects.toThrow();
    await expect(
      db.execute(
        "INSERT INTO dbo.tasks (id, title, finished, created_at, updated_at) VALUES ('bad2', 'Bad', 1, @p0, @p1);",
        [ts, ts],
      ),
    ).rejects.toThrow();

    // Filtered unique index one_scheduled_report
    await db.execute(
      "INSERT INTO dbo.weekly_reports (id, week_start, trigger_type, status, created_at, updated_at) VALUES ('r1', '2026-11-16', 'scheduled', 'failed', @p0, @p1);",
      [ts, ts],
    );
    await db.execute(
      "INSERT INTO dbo.weekly_reports (id, week_start, trigger_type, status, created_at, updated_at) VALUES ('r2', '2026-11-16', 'scheduled', 'failed', @p0, @p1);",
      [ts, ts],
    );
    await db.execute(
      "INSERT INTO dbo.weekly_reports (id, week_start, trigger_type, status, created_at, updated_at) VALUES ('r3', '2026-11-16', 'scheduled', 'pending', @p0, @p1);",
      [ts, ts],
    );
    await expect(
      db.execute(
        "INSERT INTO dbo.weekly_reports (id, week_start, trigger_type, status, created_at, updated_at) VALUES ('r4', '2026-11-16', 'scheduled', 'succeeded', @p0, @p1);",
        [ts, ts],
      ),
    ).rejects.toThrow();

    // takes.passage_key_hash computed column, TAKE_COLUMNS, non-unique open_point_facet, and ON DELETE NO ACTION
    await db.execute(
      "INSERT INTO dbo.media_assets (id, relative_path, state, kind, created_at) VALUES ('a1', 'takes/a1.mid', 'ready', 'take', @p0);",
      [ts],
    );
    await db.execute(
      "INSERT INTO dbo.pieces (id, title, file_type, created_at) VALUES ('p1', 'Etude', 'none', @p0);",
      [ts],
    );
    await db.execute(
      "INSERT INTO dbo.takes (id, piece_id, take_number, file_type, asset_id, passage_key, passage_json, analysis_status, created_at) VALUES ('tk1', 'p1', 1, 'midi', 'a1', 'm1-8', '{\"from\":1,\"to\":8}', 'queued', @p0);",
      [ts],
    );

    const takeRow = await db.queryOne<{ id: string; passage_key_hash?: Buffer }>(
      `SELECT ${TAKE_COLUMNS.join(", ")} FROM dbo.takes WHERE id = @p0;`,
      ["tk1"],
    );
    expect(takeRow?.id).toBe("tk1");
    expect("passage_key_hash" in (takeRow ?? {})).toBe(false);

    const hashRow = await db.queryOne<{ passage_key_hash: Buffer }>(
      "SELECT passage_key_hash FROM dbo.takes WHERE id = @p0;",
      ["tk1"],
    );
    expect(Buffer.isBuffer(hashRow?.passage_key_hash)).toBe(true);
    expect(hashRow?.passage_key_hash.length).toBe(32);

    // v2 made open_point_facet non-unique
    await db.execute(
      "INSERT INTO dbo.improvement_points (id, piece_id, category, facet, text, status, source_take_id, created_at, updated_at) VALUES ('ip1', 'p1', 'Timing & Rhythm', 'timing', 'First', 'open', 'tk1', @p0, @p1);",
      [ts, ts],
    );
    await db.execute(
      "INSERT INTO dbo.improvement_points (id, piece_id, category, facet, text, status, source_take_id, created_at, updated_at) VALUES ('ip2', 'p1', 'Timing & Rhythm', 'timing', 'Second', 'open', 'tk1', @p0, @p1);",
      [ts, ts],
    );
    // ON DELETE NO ACTION blocks deleting referenced take directly
    await expect(
      db.execute("DELETE FROM dbo.takes WHERE id = @p0;", ["tk1"]),
    ).rejects.toThrow();
    // Deleting piece cascades cleanly (remove improvement_points referencing take first or verify cascade on unreferenced)
    await db.execute("UPDATE dbo.improvement_points SET source_take_id = NULL WHERE piece_id = @p0;", ["p1"]);
    await db.execute("DELETE FROM dbo.pieces WHERE id = @p0;", ["p1"]);
    expect(await db.queryOne("SELECT id FROM dbo.takes WHERE id = 'tk1';")).toBeUndefined();
  });

  it("normalizes BigInt/Float/Bit/Buffer/null params, rowsAffected, and rejects unsafe or invalid values", async () => {
    const prov = await withTestDb();
    const db = await openMssqlDb(prov.dbConfig);
    cleanups.push(() => db.close());

    const ts = now();
    await db.execute(
      "INSERT INTO dbo.tasks (id, title, finished, created_at, updated_at) VALUES (@p0, @p1, @p2, @p3, @p4);",
      ["t1", "Task 1", 0, ts, ts],
    );

    const evt = await db.queryOne<{ id: number }>(
      "INSERT INTO dbo.task_events (task_id, event_type, occurred_at, snapshot_json) OUTPUT INSERTED.id VALUES (@p0, @p1, @p2, @p3);",
      ["t1", "created", ts, "{}"],
    );
    expect(typeof evt?.id).toBe("number");
    expect(evt?.id).toBe(1);

    const multi = await db.execute(
      `
      INSERT INTO dbo.tasks (id, title, finished, created_at, updated_at) VALUES (@p0, @p1, 0, @p2, @p3);
      INSERT INTO dbo.tasks (id, title, finished, created_at, updated_at) VALUES (@p4, @p5, 0, @p6, @p7);
      `,
      ["t2", "Task 2", ts, ts, "t3", "Task 3", ts, ts],
    );
    expect(multi.rowsAffected).toBe(2);

    const payload = Buffer.from("cadence-buffer");
    const row = await db.queryOne<{
      safeBigNum: number;
      safeBigInt: number;
      flt: number;
      bitVal: boolean;
      nullVal: string | null;
      bufVal: Buffer;
    }>(
      "SELECT @p0 AS safeBigNum, @p1 AS safeBigInt, @p2 AS flt, @p3 AS bitVal, @p4 AS nullVal, @p5 AS bufVal;",
      [
        Number.MAX_SAFE_INTEGER,
        1234567890123n,
        3.14159,
        true,
        null,
        payload,
      ],
    );
    expect(row).toEqual({
      safeBigNum: Number.MAX_SAFE_INTEGER,
      safeBigInt: 1234567890123,
      flt: 3.14159,
      bitVal: true,
      nullVal: null,
      bufVal: payload,
    });
    expect(typeof row?.safeBigNum).toBe("number");
    expect(typeof row?.safeBigInt).toBe("number");

    await expect(
      db.queryOne("SELECT CAST(9007199254740993 AS BIGINT) AS unsafeBig;"),
    ).rejects.toThrow(/safe integer/i);

    for (const badParam of [undefined, NaN, Infinity, -Infinity, {}, new Date()]) {
      await expect(db.query("SELECT @p0 AS v;", [badParam])).rejects.toThrow();
    }
  });

  it("closes partial pool on migration failure, attaches sanitized pool error handler, and scrubs credentials", async () => {
    const prov = await withTestDb();

    // Seed incompatible table so v1 migration fails inside openMssqlDb
    const adminSeedPool = new sql.ConnectionPool({
      server: prov.adminDbConfig.server,
      port: prov.adminDbConfig.port,
      database: prov.database,
      user: prov.adminDbConfig.user,
      password: prov.adminDbConfig.password,
      options: {
        encrypt: prov.adminDbConfig.encrypt,
        trustServerCertificate: prov.adminDbConfig.trustServerCertificate,
      },
    });
    await adminSeedPool.connect();
    try {
      await adminSeedPool.request().query("CREATE TABLE dbo.tasks (broken INT);");
    } finally {
      await adminSeedPool.close();
    }

    const closeSpy = vi.spyOn(sql.ConnectionPool.prototype, "close");
    await expect(openMssqlDb(prov.dbConfig)).rejects.toThrow();
    expect(closeSpy).toHaveBeenCalled();
    closeSpy.mockRestore();

    // Verify pool.on("error", ...) is attached before connect and sanitizes credentials
    const prov2 = await withTestDb();
    const poolErrors: Error[] = [];
    let listenerCountAtConnect = 0;
    const origConnect = sql.ConnectionPool.prototype.connect;
    const connectSpy = vi.spyOn(sql.ConnectionPool.prototype, "connect").mockImplementation(function (
      this: sql.ConnectionPool,
      ...args: unknown[]
    ) {
      listenerCountAtConnect = this.listenerCount("error");
      this.emit(
        "error",
        new Error(`Pre-connect socket failure with password=${prov2.dbConfig.password} and raw ${prov2.dbConfig.password}`),
      );
      return (origConnect as (...a: unknown[]) => Promise<sql.ConnectionPool>).apply(this, args);
    });

    const db2 = await openMssqlDb(prov2.dbConfig, {
      onPoolError: (err) => poolErrors.push(err),
    });
    connectSpy.mockRestore();
    cleanups.push(() => db2.close());

    expect(listenerCountAtConnect).toBeGreaterThanOrEqual(1);
    expect(poolErrors.length).toBe(1);
    expect(poolErrors[0]!.message).not.toContain(prov2.dbConfig.password);
    expect(poolErrors[0]!.message).toContain("[REDACTED]");

    // Credential scrubbing on failed connect
    const secret = "SuperSecretWrongPass_98765!";
    await expect(
      openMssqlDb({
        ...prov.dbConfig,
        password: secret,
        connectionTimeoutMs: 2000,
      }),
    ).rejects.toSatisfy((err: Error) => !err.message.includes(secret));
  });

  it("sets db.open = false synchronously on Db.close() and rejects new operations", async () => {
    const prov = await withTestDb();
    const db = await openMssqlDb(prov.dbConfig);

    expect(db.open).toBe(true);
    const closePromise = db.close();
    expect(db.open).toBe(false);

    await expect(db.query("SELECT 1 AS ok;")).rejects.toThrow(/closed/i);
    await expect(db.queryOne("SELECT 1 AS ok;")).rejects.toThrow(/closed/i);
    await expect(db.execute("SELECT 1 AS ok;")).rejects.toThrow(/closed/i);
    await expect(db.transaction(async () => 1)).rejects.toThrow(/closed/i);

    await closePromise;
    await db.close(); // idempotent
    expect(db.open).toBe(false);
  });

  it("enforces DbExecutor transaction omission, sequential tx requests, beforeCommit failure rollback, and signal abort rollback", async () => {
    const prov = await withTestDb();
    const db = await openMssqlDb(prov.dbConfig);
    cleanups.push(() => db.close());

    const ts = now();

    // Compile-time & runtime omission of .transaction on DbExecutor
    await db.transaction(async (tx: DbExecutor) => {
      // @ts-expect-error DbExecutor must omit .transaction() so nested transactions fail at compile time
      const hasTxProp = typeof tx.transaction;
      expect(hasTxProp).toBe("undefined");
      expect("transaction" in tx).toBe(false);

      // Concurrent Promise.all on tx must serialize cleanly without EREQINPROG
      await Promise.all([
        tx.execute(
          "INSERT INTO dbo.tasks (id, title, finished, created_at, updated_at) VALUES (@p0, @p1, 0, @p2, @p3);",
          ["seq1", "Seq 1", ts, ts],
        ),
        tx.execute(
          "INSERT INTO dbo.tasks (id, title, finished, created_at, updated_at) VALUES (@p0, @p1, 0, @p2, @p3);",
          ["seq2", "Seq 2", ts, ts],
        ),
      ]);
    });
    expect(await db.query("SELECT id FROM dbo.tasks ORDER BY id;")).toEqual([
      { id: "seq1" },
      { id: "seq2" },
    ]);

    // beforeCommit failure rolls back transaction
    await expect(
      db.transaction(
        async (tx) => {
          await tx.execute(
            "INSERT INTO dbo.tasks (id, title, finished, created_at, updated_at) VALUES (@p0, @p1, 0, @p2, @p3);",
            ["bc1", "Should rollback", ts, ts],
          );
        },
        {
          beforeCommit: async () => {
            throw new Error("beforeCommit rejected");
          },
        },
      ),
    ).rejects.toThrow("beforeCommit rejected");
    expect(await db.queryOne("SELECT id FROM dbo.tasks WHERE id = 'bc1';")).toBeUndefined();

    // Pre-aborted signal rejects before executing
    const preAborted = new AbortController();
    preAborted.abort(new RuntimeLockError("lost before tx"));
    await expect(
      db.transaction(async () => 42, { signal: preAborted.signal }),
    ).rejects.toThrow(RuntimeLockError);

    // Mid-transaction signal abort rolls back
    const midAbort = new AbortController();
    await expect(
      db.transaction(
        async (tx) => {
          await tx.execute(
            "INSERT INTO dbo.tasks (id, title, finished, created_at, updated_at) VALUES (@p0, @p1, 0, @p2, @p3);",
            ["sig1", "Should rollback on abort", ts, ts],
          );
          midAbort.abort(new RuntimeLockError("lost mid tx"));
          await tx.query("SELECT 1 AS n;");
        },
        { signal: midAbort.signal },
      ),
    ).rejects.toThrow(RuntimeLockError);
    expect(await db.queryOne("SELECT id FROM dbo.tasks WHERE id = 'sig1';")).toBeUndefined();

    // Signal abort right before commit (inside beforeCommit) rolls back
    const preCommitAbort = new AbortController();
    await expect(
      db.transaction(
        async (tx) => {
          await tx.execute(
            "INSERT INTO dbo.tasks (id, title, finished, created_at, updated_at) VALUES (@p0, @p1, 0, @p2, @p3);",
            ["sig2", "Should rollback before commit", ts, ts],
          );
        },
        {
          signal: preCommitAbort.signal,
          beforeCommit: async () => {
            preCommitAbort.abort(new RuntimeLockError("lost before commit"));
          },
        },
      ),
    ).rejects.toThrow(RuntimeLockError);
    expect(await db.queryOne("SELECT id FROM dbo.tasks WHERE id = 'sig2';")).toBeUndefined();
  });

  it("handles pinned runtime lock contention, clean release without onLost, heartbeat stability, and disconnect lock-loss abort", async () => {
    const prov = await withTestDb();
    let lostCount = 0;

    const lock1 = await acquireDbRuntimeLock(prov.dbConfig, {
      resource: "cadence_test_owner",
      heartbeatMs: 50,
      onLost: () => {
        lostCount++;
      },
    });
    expect(lock1.held).toBe(true);
    expect(lock1.signal.aborted).toBe(false);

    // Contention while held
    await expect(
      acquireDbRuntimeLock(prov.dbConfig, {
        resource: "cadence_test_owner",
      }),
    ).rejects.toThrow(RuntimeLockError);

    // Survive multiple heartbeat intervals cleanly
    await new Promise((r) => setTimeout(r, 180));
    expect(lock1.held).toBe(true);
    expect(lock1.signal.aborted).toBe(false);
    expect(lostCount).toBe(0);

    // Clean release does not trigger onLost or abort signal
    await lock1.release();
    await lock1.release(); // idempotent
    expect(lock1.held).toBe(false);
    expect(lock1.signal.aborted).toBe(false);
    expect(lostCount).toBe(0);

    // Re-acquiring succeeds after clean release, and abrupt disconnect triggers lock-loss abort
    const createProxy = async () => {
      const clientSockets: Socket[] = [];
      const upstreamSockets: Socket[] = [];
      const server = createServer((clientSocket) => {
        clientSockets.push(clientSocket);
        const upstream = new Socket();
        upstreamSockets.push(upstream);
        upstream.connect(prov.dbConfig.port, prov.dbConfig.server);
        clientSocket.pipe(upstream);
        upstream.pipe(clientSocket);
        clientSocket.on("error", () => upstream.destroy());
        upstream.on("error", () => clientSocket.destroy());
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected TCP address");
      return {
        port: address.port,
        dropAll: () => {
          for (const s of [...clientSockets, ...upstreamSockets]) s.destroy();
        },
        blackholeAll: () => {
          for (const s of clientSockets) s.unpipe();
          for (const s of upstreamSockets) s.unpipe();
        },
        close: () =>
          new Promise<void>((resolve) => {
            for (const s of [...clientSockets, ...upstreamSockets]) s.destroy();
            server.close(() => resolve());
          }),
      };
    };

    const proxy1 = await createProxy();
    cleanups.push(() => proxy1.close());

    let lock2LostResolve!: () => void;
    const lock2LostPromise = new Promise<void>((resolve) => {
      lock2LostResolve = resolve;
    });
    let lock2LostCount = 0;
    const lock2 = await acquireDbRuntimeLock(
      { ...prov.dbConfig, server: "127.0.0.1", port: proxy1.port },
      {
        resource: "cadence_test_owner",
        heartbeatMs: 50,
        onLost: () => {
          lock2LostCount++;
          lock2LostResolve();
        },
      },
    );
    cleanups.push(() => lock2.release().catch(() => {}));

    // Drop the underlying TCP socket to simulate connection drop
    proxy1.dropAll();
    await lock2LostPromise;
    expect(lock2LostCount).toBe(1);
    expect(lock2.held).toBe(false);
    expect(lock2.signal.aborted).toBe(true);
    expect(lock2.signal.reason).toBeInstanceOf(RuntimeLockError);

    // Heartbeat failure/timeout also aborts lock and invokes onLost
    const proxy2 = await createProxy();
    cleanups.push(() => proxy2.close());

    let lock3LostResolve!: () => void;
    const lock3LostPromise = new Promise<void>((resolve) => {
      lock3LostResolve = resolve;
    });
    let lock3LostCount = 0;
    const lock3 = await acquireDbRuntimeLock(
      {
        ...prov.dbConfig,
        server: "127.0.0.1",
        port: proxy2.port,
        requestTimeoutMs: 250,
      },
      {
        resource: "cadence_test_owner_hb",
        heartbeatMs: 40,
        onLost: () => {
          lock3LostCount++;
          lock3LostResolve();
        },
      },
    );
    cleanups.push(() => lock3.release().catch(() => {}));

    proxy2.blackholeAll();
    await lock3LostPromise;
    expect(lock3LostCount).toBe(1);
    expect(lock3.held).toBe(false);
    expect(lock3.signal.aborted).toBe(true);
    expect(lock3.signal.reason).toBeInstanceOf(RuntimeLockError);
  });

  it("does not drop an existing database when provisionTestDatabase collides on CREATE DATABASE", async () => {
    const prov1 = await withTestDb();

    await expect(
      provisionTestDatabase({ database: prov1.database }),
    ).rejects.toThrow();

    const masterDb = await openMssqlDb(
      { ...prov1.adminDbConfig, database: "master" },
      { skipMigrations: true },
    );
    try {
      const row = await masterDb.queryOne<{ dbId: number | null }>(
        "SELECT DB_ID(@p0) AS dbId;",
        [prov1.database],
      );
      expect(typeof row?.dbId).toBe("number");
      expect(row!.dbId!).toBeGreaterThan(0);
    } finally {
      await masterDb.close();
    }

    await prov1.cleanup();
  });
});
