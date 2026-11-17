import { watch } from "node:fs";
import sql from "mssql";
import { afterEach, expect, it, vi } from "vitest";
import { mkdir, writeFile, access, readFile, mkdtemp, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import sharp from "sharp";
import { buildApp } from "../server/app.js";
import { config } from "../server/config.js";
import { openDb } from "../server/db/index.js";
import { MediaStore } from "../server/features/piano/media-store.js";
import { PreviewService, validImage } from "../server/features/piano/previews.js";
import { PianoService } from "../server/features/piano/service.js";
import { runProcess } from "../server/providers/process.js";
import * as processModule from "../server/providers/process.js";
import { provisionTestDatabase } from "./db-provision.js";
import { fixture, pdf, midi, passage } from "./helpers.js";
const clean: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const fn of clean.splice(0).reverse()) await fn();
});
const png = () =>
  sharp({ create: { width: 8, height: 8, channels: 3, background: "#ffffff" } })
    .png()
    .toBuffer();
const appOptions = (dataDir: string, dbConfig: Awaited<ReturnType<typeof provisionTestDatabase>>["dbConfig"]) => ({
  cfg: config(process.env, { dataDir, db: dbConfig }),
  workers: false,
  probeProviders: false,
});
it.each(["png", "jpeg", "webp"] as const)("validates still %s images", async (format) => {
  const dir = await mkdtemp(join(tmpdir(), "cadence-image-"));
  clean.push(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "image.png");
  const bytes = await sharp(await png()).toFormat(format).toBuffer();
  await writeFile(path, bytes);
  expect(await validImage(path)).toBe(true);
  expect(await validImage(path, true)).toBe(format === "png");
  await writeFile(path, bytes.subarray(0, Math.floor(bytes.length / 2)));
  expect(await validImage(path)).toBe(false);
});
it("rejects empty, non-image, corrupt and oversized image data", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cadence-invalid-image-"));
  clean.push(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "image.png");
  const corrupt = await png();
  corrupt.fill(0, 45, corrupt.length - 12);
  // A tiny PNG with a valid oversized IHDR avoids allocating a huge fixture.
  const oversized = await png();
  oversized.writeUInt32BE(40_000_001, 16);
  let crc = 0xffffffff;
  for (const byte of oversized.subarray(12, 29)) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  oversized.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 29);
  for (const bytes of [Buffer.alloc(0), Buffer.from("not an image"), corrupt, oversized]) {
    await writeFile(path, bytes);
    expect(await validImage(path)).toBe(false);
  }
});
it("propagates ownership aborts during image validation", async () => {
  const controller = new AbortController();
  const reason = new Error("ownership lost");
  controller.abort(reason);
  await expect(validImage("unused.png", false, controller.signal)).rejects.toThrow(reason);
});
it.each(["jpeg", "webp"] as const)("converts %s sheet images to PNG previews", async (format) => {
  const f = await fixture();
  clean.push(f.close);
  const piece = await f.piano.create("Image sheet", {
    filename: `score.${format}`,
    data: await sharp(await png()).toFormat(format).toBuffer(),
  });
  await f.previews.runNext();
  expect((await f.piano.get(piece.id))!.preview_status).toBe("initial_ready");
  const path = await f.media.path(f.previews.target(piece.id, 1));
  expect(path.endsWith("page-1.png")).toBe(true);
  expect(await validImage(path, true)).toBe(true);
  const probe = await runProcess("ffprobe", ["-v", "error", "-show_entries",
    "stream=codec_name,width,height", "-of", "json", path]);
  expect(JSON.parse(probe.stdout).streams).toEqual([
    { codec_name: "png", width: 8, height: 8 },
  ]);
});
it("initializes a fresh install without a database or media", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cadence-fresh-"));
  clean.push(() => rm(dir, { recursive: true, force: true }));
  const provisioned = await provisionTestDatabase();
  clean.push(() => provisioned.cleanup());
  const f = await buildApp(appOptions(dir, provisioned.dbConfig));
  clean.push(() => f.app.close());
  expect(
    await f.db.queryOne<{ obj: number | null }>(
      "SELECT OBJECT_ID(N'dbo.schema_migrations', N'U') AS obj;",
    ),
  ).toEqual({ obj: expect.any(Number) });
  expect(await f.db.queryOne("SELECT COUNT(*) AS n FROM dbo.pieces;")).toEqual({ n: 0 });
});
it.each(["sheets/score.pdf", "takes/nested/take.mid", "sheet-previews/piece/page-1.png"])(
  "refuses an uninitialized database with durable %s without migrating or touching media",
  async (rel) => {
    const dir = await mkdtemp(join(tmpdir(), "cadence-missing-db-"));
    clean.push(() => rm(dir, { recursive: true, force: true }));
    const provisioned = await provisionTestDatabase();
    clean.push(() => provisioned.cleanup());
    const file = join(dir, "media", rel);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, "durable media");
    const staging = join(dirname(file), ".staging-keep");
    await writeFile(staging, "staging");
    await expect(buildApp(appOptions(dir, provisioned.dbConfig))).rejects.toThrow(/Media recovery refused: missing database/);
    const checkDb = await openDb(provisioned.dbConfig, { skipMigrations: true });
    try {
      expect(
        await checkDb.queryOne<{ obj: number | null }>(
          "SELECT OBJECT_ID(N'dbo.schema_migrations', N'U') AS obj;",
        ),
      ).toEqual({ obj: null });
    } finally {
      await checkDb.close();
    }
    expect(await readFile(file, "utf8")).toBe("durable media");
    expect(await readFile(staging, "utf8")).toBe("staging");
    await expect(access(join(dir, "media/.orphans"))).rejects.toThrow();
  },
);
it("refuses to reconcile an empty database and preserves durable and staging media", async () => {
  const f = await fixture();
  clean.push(f.close);
  const files = ["sheets/score.pdf", "takes/take.mid", "sheet-previews/piece/page-1.png", "takes/.staging-keep"];
  for (const rel of files) {
    const file = await f.media.path(rel);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, rel);
  }
  const snapshotBefore = {
    pieces: await f.db.query("SELECT * FROM dbo.pieces;"),
    assets: await f.db.query("SELECT * FROM dbo.media_assets;"),
    pages: await f.db.query("SELECT * FROM dbo.piece_preview_pages;"),
    jobs: await f.db.query("SELECT * FROM dbo.piece_preview_jobs;"),
  };
  await expect(f.previews.reconcile()).rejects.toThrow(/empty database/);
  expect({
    pieces: await f.db.query("SELECT * FROM dbo.pieces;"),
    assets: await f.db.query("SELECT * FROM dbo.media_assets;"),
    pages: await f.db.query("SELECT * FROM dbo.piece_preview_pages;"),
    jobs: await f.db.query("SELECT * FROM dbo.piece_preview_jobs;"),
  }).toEqual(snapshotBefore);
  for (const rel of files)
    expect(await readFile(await f.media.path(rel), "utf8")).toBe(rel);
  await expect(access(join(f.media.root, ".orphans"))).rejects.toThrow();
});
it("allows an empty database with only staging files to recover", async () => {
  const f = await fixture();
  clean.push(f.close);
  const staging = await f.media.path("takes/.staging-interrupted");
  await writeFile(staging, "incomplete");
  await f.previews.reconcile();
  await expect(access(staging)).rejects.toThrow();
});
it.each([1, 4])(
  "recovers crash after %i of the initial page moves before DB commit",
  async (moved) => {
    const f = await fixture();
    clean.push(f.close);
    const piece = await f.piano.create("Five pages", {
      filename: "score.pdf",
      data: pdf(5),
    });
    await f.db.execute(
      "UPDATE dbo.piece_preview_jobs SET status = N'running', attempts = 1 WHERE piece_id = @p0;",
      [piece.id],
    );
    for (let n = 1; n <= moved; n++) {
      const path = await f.media.path(f.previews.target(piece.id, n));
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, await png());
    }
    await f.previews.reconcile();
    expect((await f.piano.get(piece.id))!.preview_status).toBe(
      moved === 4 ? "initial_ready" : "pending",
    );
    expect(
      await f.db.queryOne(
        "SELECT COUNT(*) AS n FROM dbo.piece_preview_pages WHERE piece_id = @p0 AND state = N'ready';",
        [piece.id],
      ),
    ).toEqual({ n: moved });
    if (moved === 1) {
      await f.previews.runNext();
      expect((await f.piano.get(piece.id))!.preview_status).toBe("initial_ready");
    }
    const page = await f.media.path(f.previews.target(piece.id, 1));
    expect((await readFile(page)).subarray(0, 8)).toEqual(
      (await png()).subarray(0, 8),
    );
  },
);
it("serializes overlapping later-page jobs and preserves initial readiness on later-page failure", async () => {
  const f = await fixture();
  clean.push(f.close);
  const piece = await f.piano.create("Six pages", {
    filename: "score.pdf",
    data: pdf(6),
  });
  await f.previews.runNext();
  expect(
    await Promise.all([
      f.previews.ensurePages((await f.piano.get(piece.id))!, [5]),
      f.previews.ensurePages((await f.piano.get(piece.id))!, [5, 6]),
    ]),
  ).toEqual([true, true]);
  const asset = (await f.db.queryOne(
    "SELECT relative_path FROM dbo.media_assets WHERE id = @p0;",
    [piece.sheet_asset_id],
  )) as any;
  await writeFile(await f.media.path(asset.relative_path), "bad pdf");
  await rm(await f.media.path(f.previews.target(piece.id, 6)));
  await f.db.execute(
    "DELETE FROM dbo.piece_preview_pages WHERE piece_id = @p0 AND page_number = 6;",
    [piece.id],
  );
  const job = await f.previews.enqueue((await f.piano.get(piece.id))!, [6]);
  await f.db.execute("UPDATE dbo.piece_preview_jobs SET attempts = 2 WHERE id = @p0;", [job]);
  await f.previews.runNext();
  expect((await f.piano.get(piece.id))!.preview_status).toBe("initial_ready");
  expect(
    (
      (await f.db.queryOne(
        "SELECT status FROM dbo.piece_preview_jobs WHERE id = @p0;",
        [job],
      )) as any
    ).status,
  ).toBe("failed");
});
it("rolls back failed media publication; sweep excludes active uploads and committed/adopted rows", async () => {
  const f = await fixture();
  clean.push(f.close);
  await expect(
    f.media.put("sheet", "png", await png(), () => {
      throw new Error("simulated DB failure");
    }),
  ).rejects.toThrow("DB failure");
  expect(await f.db.queryOne("SELECT COUNT(*) AS n FROM dbo.media_assets;")).toEqual({
    n: 0,
  });
  const piece = await f.piano.create("Image", {
    filename: "score.png",
    data: await png(),
  });
  const active = "takes/.staging-active",
    orphan = "takes/orphan.mid";
  f.media.activeUploads.add(active);
  await writeFile(await f.media.path(active), "active");
  await writeFile(await f.media.path(orphan), "orphan");
  await writeFile(await f.media.path("sheets/orphan.pdf"), "orphan score");
  const target = await f.media.path(f.previews.target(piece.id, 1));
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, await png());
  await f.previews.reconcile();
  await expect(access(target)).resolves.toBeUndefined();
  await expect(access(await f.media.path(active))).resolves.toBeUndefined();
  await expect(access(await f.media.path(orphan))).rejects.toThrow();
  await expect(access(await f.media.path("sheets/orphan.pdf"))).rejects.toThrow();
  const quarantineRoot = join(f.media.root, ".orphans");
  const batches = await readdir(quarantineRoot);
  expect(batches).toHaveLength(1);
  const quarantined = join(quarantineRoot, batches[0]!);
  expect(await readFile(join(quarantined, orphan), "utf8")).toBe("orphan");
  expect(await readFile(join(quarantined, "sheets/orphan.pdf"), "utf8")).toBe("orphan score");
  await f.previews.reconcile();
  expect(await readdir(quarantineRoot)).toEqual(batches);
  expect(await readFile(join(quarantined, orphan), "utf8")).toBe("orphan");
  expect(await readFile(join(quarantined, "sheets/orphan.pdf"), "utf8")).toBe("orphan score");
  await expect(access(target)).resolves.toBeUndefined();
  await expect(access(await f.media.path(active))).resolves.toBeUndefined();
  expect((await f.piano.get(piece.id))!.preview_status).toBe("initial_ready");
});

it("rolls back PianoService.putValidated on DB transaction failure and removes published sheet media", async () => {
  const f = await fixture();
  clean.push(f.close);
  vi.spyOn(f.previews, "enqueueTx").mockRejectedValueOnce(
    new Error("simulated preview enqueue failure"),
  );
  await expect(
    f.piano.create("Rollback piece", { filename: "score.pdf", data: pdf(2) }),
  ).rejects.toThrow("simulated preview enqueue failure");
  expect(await f.db.queryOne("SELECT COUNT(*) AS n FROM dbo.pieces;")).toEqual({ n: 0 });
  expect(await f.db.queryOne("SELECT COUNT(*) AS n FROM dbo.piece_score_measures;")).toEqual({ n: 0 });
  expect(await f.db.queryOne("SELECT COUNT(*) AS n FROM dbo.piece_preview_jobs;")).toEqual({ n: 0 });
  expect(await f.db.queryOne("SELECT COUNT(*) AS n FROM dbo.media_assets;")).toEqual({ n: 0 });
  const sheetFiles = await readdir(join(f.media.root, "sheets"));
  expect(sheetFiles).toEqual([]);
});

async function rcsiFixture() {
  const dir = await mkdtemp(join(tmpdir(), "cadence-rcsi-"));
  const provisioned = await provisionTestDatabase();
  try {
    const quotedDb = `[${provisioned.database.replace(/\]/g, "]]")}]`;
    const adminPool = new sql.ConnectionPool({
      server: provisioned.adminDbConfig.server,
      port: provisioned.adminDbConfig.port,
      database: "master",
      user: provisioned.adminDbConfig.user,
      password: provisioned.adminDbConfig.password,
      connectionTimeout: provisioned.adminDbConfig.connectionTimeoutMs,
      requestTimeout: provisioned.adminDbConfig.requestTimeoutMs,
      options: {
        encrypt: provisioned.adminDbConfig.encrypt,
        trustServerCertificate: provisioned.adminDbConfig.trustServerCertificate,
        appName: "cadence-test-rcsi",
      },
    });
    adminPool.on("error", () => {});
    await adminPool.connect();
    try {
      await adminPool
        .request()
        .batch(`ALTER DATABASE ${quotedDb} SET READ_COMMITTED_SNAPSHOT ON WITH ROLLBACK IMMEDIATE;`);
    } finally {
      await adminPool.close().catch(() => {});
    }
    const db = await openDb(provisioned.dbConfig);
    const media = new MediaStore(db, dir);
    await media.init();
    return {
      dir,
      db,
      media,
      close: async () => {
        try {
          if (db.open) await db.close();
        } finally {
          await provisioned.cleanup();
          await rm(dir, { recursive: true, force: true });
        }
      },
    };
  } catch (err) {
    await provisioned.cleanup().catch(() => {});
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

it("preserves published media on MediaStore.put lost-COMMIT-ack when locking query sees state=ready", async () => {
  const f = await rcsiFixture();
  clean.push(f.close);
  const rcsi = await f.db.queryOne<{ is_read_committed_snapshot_on: boolean | number }>(
    "SELECT is_read_committed_snapshot_on FROM sys.databases WHERE name = DB_NAME();",
  );
  expect(Boolean(rcsi?.is_read_committed_snapshot_on)).toBe(true);

  const realTx = f.db.transaction.bind(f.db);
  vi.spyOn(f.db, "transaction").mockImplementationOnce(async (fn, opts) => {
    await realTx(fn, opts);
    throw new Error("simulated lost COMMIT ack");
  });
  await expect(
    f.media.put("sheet", "png", await png(), async (tx, id) => id),
  ).rejects.toThrow("simulated lost COMMIT ack");
  const rows = await f.db.query<{ relative_path: string; state: string }>(
    "SELECT relative_path, state FROM dbo.media_assets;",
  );
  expect(rows).toHaveLength(1);
  expect(rows[0]!.state).toBe("ready");
  await expect(access(await f.media.path(rows[0]!.relative_path))).resolves.toBeUndefined();
});

it("waits on in-flight commit under RCSI via WITH (UPDLOCK, HOLDLOCK) before MediaStore.put decides unlink vs preserve", async () => {
  const f = await rcsiFixture();
  clean.push(f.close);
  const rcsi = await f.db.queryOne<{ is_read_committed_snapshot_on: boolean | number }>(
    "SELECT is_read_committed_snapshot_on FROM sys.databases WHERE name = DB_NAME();",
  );
  expect(Boolean(rcsi?.is_read_committed_snapshot_on)).toBe(true);

  let markReadyUpdateDone!: () => void;
  const readyUpdateDone = new Promise<void>((resolve) => {
    markReadyUpdateDone = resolve;
  });
  let releaseAllowCommit!: () => void;
  const allowCommit = new Promise<void>((resolve) => {
    releaseAllowCommit = resolve;
  });
  clean.push(async () => { releaseAllowCommit(); });

  let markCommitFinished!: () => void;
  const commitFinished = new Promise<void>((resolve) => {
    markCommitFinished = resolve;
  });
  let markCatchTxStarted!: () => void;
  const catchTxStarted = new Promise<void>((resolve) => {
    markCatchTxStarted = resolve;
  });
  let catchTxResolved = false;

  const realTx = f.db.transaction.bind(f.db);
  const txSpy = vi.spyOn(f.db, "transaction");

  // 1st transaction: hold an uncommitted SQL Server tx open after UPDATE ... state='ready'
  // executes, wait for readyUpdateDone before throwing the simulated connection reset to
  // MediaStore.put's caller, and hold the uncommitted row lock until allowCommit resolves.
  txSpy.mockImplementationOnce(async (fn, opts) => {
    const inFlight = realTx(async (tx) => {
      const value = await fn(tx);
      markReadyUpdateDone();
      await allowCommit;
      return value;
    }, opts);
    inFlight.then(() => markCommitFinished(), () => markCommitFinished());
    await readyUpdateDone;
    throw new Error("simulated connection reset during COMMIT");
  });

  // 2nd transaction (MediaStore.put's catch locking query): observe start & resolution.
  txSpy.mockImplementationOnce(async (fn, opts) => {
    const res = await realTx(async (tx) => {
      markCatchTxStarted();
      return fn(tx);
    }, opts);
    catchTxResolved = true;
    return res;
  });

  const putAssertion = expect(
    f.media.put("sheet", "png", await png(), async (tx, id) => id),
  ).rejects.toThrow("simulated connection reset during COMMIT");

  await Promise.race([
    catchTxStarted,
    putAssertion.then(() => {
      throw new Error("MediaStore.put settled before catch locking transaction started");
    }),
  ]);
  // Prove WITH (UPDLOCK, HOLDLOCK) genuinely blocks under READ_COMMITTED_SNAPSHOT ON
  // while realTx still holds the uncommitted 'ready' row lock.
  await new Promise((r) => setTimeout(r, 50));
  expect(catchTxResolved).toBe(false);

  releaseAllowCommit();
  await putAssertion;
  await commitFinished;
  expect(catchTxResolved).toBe(true);

  const rows = await f.db.query<{ relative_path: string; state: string }>(
    "SELECT relative_path, state FROM dbo.media_assets;",
  );
  expect(rows).toHaveLength(1);
  expect(rows[0]!.state).toBe("ready");
  await expect(access(await f.media.path(rows[0]!.relative_path))).resolves.toBeUndefined();
});

it("aborts suspended filesystem/preview work immediately when DB runtime lock ownership signal aborts", async () => {
  const f = await fixture();
  clean.push(f.close);
  const ownershipController = new AbortController();
  const ownedMedia = new MediaStore(f.db, f.dir, ownershipController.signal);
  const ownedPreviews = new PreviewService(f.db, ownedMedia, ownershipController.signal);
  const ownedPiano = new PianoService(f.db, ownedMedia, ownedPreviews, ownershipController.signal);
  const piece = await ownedPiano.create("Owned piece", {
    filename: "score.pdf",
    data: pdf(1),
  });
  let releaseProc!: () => void;
  vi.spyOn(processModule, "runProcess").mockImplementationOnce(
    (_cmd, _args, opts) =>
      new Promise((_resolve, reject) => {
        opts?.signal?.addEventListener(
          "abort",
          () => reject(opts.signal?.reason ?? new Error("aborted")),
          { once: true },
        );
        releaseProc = () => reject(new Error("should have aborted"));
      }),
  );
  const rendering = ownedPreviews.runNext();
  await vi.waitFor(() => expect(releaseProc).toBeDefined(), { timeout: 3000 });
  ownershipController.abort(new Error("SQL Server runtime lock lost"));
  await expect(rendering).rejects.toThrow("SQL Server runtime lock lost");
  expect(
    await f.db.queryOne<{ status: string }>(
      "SELECT status FROM dbo.piece_preview_jobs WHERE piece_id = @p0;",
      [piece.id],
    ),
  ).toEqual({ status: "running" });
});

it("restricts media paths to valid media subtrees", async () => {
  const f = await fixture();
  clean.push(f.close);
  for (const rel of ["../outside", ".orphans/saved.mid", "other/file", "takes/../../outside"])
    await expect(f.media.path(rel)).rejects.toThrow("Unsafe media path");
});

async function expectPieceRemoved(f: Awaited<ReturnType<typeof fixture>>, id: string) {
  expect(await f.piano.get(id)).toBeUndefined();
  for (const table of ["piece_preview_pages", "piece_preview_jobs", "takes"])
    expect(
      await f.db.queryOne(
        `SELECT COUNT(*) AS n FROM dbo.${table} WHERE piece_id = @p0;`,
        [id],
      ),
    ).toEqual({ n: 0 });
  await expect(access(await f.media.path(`sheet-previews/${id}`)))
    .rejects.toMatchObject({ code: "ENOENT" });
}

it("deletes rendered previews, sheets and takes immediately without a restart sweep", async () => {
  const f = await fixture();
  clean.push(f.close);
  const piece = await f.piano.create("Delete image", {
    filename: "score.png", data: await png(),
  });
  await f.takes.upload(piece.id, "midi", midi, passage);
  await f.previews.runNext();
  await expect(access(await f.media.path(f.previews.target(piece.id, 1))))
    .resolves.toBeUndefined();
  const assets = await f.db.query<{ relative_path: string }>(
    "SELECT relative_path FROM dbo.media_assets;",
  );
  expect(assets).toHaveLength(2);
  await f.piano.delete(piece.id);
  await expectPieceRemoved(f, piece.id);
  expect(await f.db.queryOne("SELECT COUNT(*) AS n FROM dbo.media_assets;")).toEqual({ n: 0 });
  for (const asset of assets)
    await expect(access(await f.media.path(asset.relative_path)))
      .rejects.toMatchObject({ code: "ENOENT" });
});

it.each(["runNext", "ensurePages"] as const)(
  "%s tolerates deletion during rendering and publication with real filesystem events",
  async (method) => {
    for (const phase of ["staging", "publication"] as const) {
      const f = await fixture();
      clean.push(f.close);
      const piece = await f.piano.create(`Race ${method} ${phase}`, {
        filename: "score.pdf", data: pdf(1),
      });
      // Exercise the final-attempt catch path if deletion interrupts rendering.
      await f.db.execute(
        "UPDATE dbo.piece_preview_jobs SET attempts = 2 WHERE piece_id = @p0;",
        [piece.id],
      );
      const dir = await f.media.path(`sheet-previews/${piece.id}`);
      await mkdir(dir, { recursive: true });
      let closeWatcher: () => void = () => {};
      const deleted = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          closeWatcher();
          reject(new Error(`No ${phase} event observed`));
        }, 3000);
        const watcher = watch(dir, (_event, filename) => {
          const name = String(filename);
          if (phase === "staging" ? !name.startsWith(".staging-") : name !== "page-1.png") return;
          closeWatcher();
          f.piano.delete(piece.id).then(resolve, reject);
        });
        closeWatcher = () => { clearTimeout(timer); watcher.close(); };
      });
      const rendering = method === "runNext"
        ? f.previews.runNext()
        : f.previews.ensurePages(piece, [1]);
      try {
        const [result] = await Promise.all([rendering, deleted]);
        expect(result).toBe(method === "runNext");
        await expectPieceRemoved(f, piece.id);
      } finally {
        closeWatcher();
        await rendering;
      }
    }
  },
);

it.each(["ensurePages", "recompute", "reconcile"] as const)(
  "%s fences deletion while validating existing preview files",
  async (method) => {
    const f = await fixture();
    clean.push(f.close);
    const piece = await f.piano.create("Validation race", {
      filename: "score.png", data: await png(),
    });
    await f.previews.runNext();
    // A ready row forces validation to await real filesystem reads. A missing
    // second page also makes ensurePages/recompute try to enqueue new work.
    await f.db.execute("UPDATE dbo.pieces SET page_count = 2 WHERE id = @p0;", [
      piece.id,
    ]);
    const current = (await f.piano.get(piece.id))!;
    await f.db.execute(
      "UPDATE dbo.piece_preview_jobs SET status = N'running' WHERE piece_id = @p0;",
      [piece.id],
    );
    let deletion: Promise<void> | undefined;
    const origPath = f.media.path.bind(f.media);
    vi.spyOn(f.media, "path").mockImplementationOnce(async (rel) => {
      const resolved = await origPath(rel);
      deletion = f.piano.delete(piece.id);
      return resolved;
    });
    const work = method === "ensurePages" ? f.previews.ensurePages(current, [1, 2])
      : method === "recompute" ? f.previews.recompute(current)
      : f.previews.reconcile();
    const [result] = await Promise.all([work, vi.waitFor(() => deletion ?? Promise.reject())]);
    if (method === "ensurePages") expect(result).toBe(false);
    await expectPieceRemoved(f, piece.id);
    expect(await f.previews.enqueue(current, [1])).toBeUndefined();
  },
);
