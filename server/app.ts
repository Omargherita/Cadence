import { ProactiveCoachingService, sessionIdentifier as sessionId } from "./features/piano/coaching.js";
import { ProgressService } from "./features/piano/progress.js";
import { StreakService } from "./features/piano/streak.js";
import { isIP } from "node:net";
import { classifyHttpError, HttpError } from "./errors.js";
import { randomUUID, timingSafeEqual } from "node:crypto";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import multipart from "@fastify/multipart";
import fastifyStatic from "@fastify/static";
import { existsSync, lstatSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, extname } from "node:path";
import { z } from "zod";
import { DateTime } from "luxon";
import { passageSchema, categories, pieceProgressInputSchema, type PieceProgressSummary } from "../shared/types.js";
import { config, loadDesktopRuntimeEnv, type Config } from "./config.js";
import {
  acquireDbRuntimeLock,
  openDb,
  runMigrations,
  TAKE_COLUMNS,
  type Db,
  type DbRuntimeLock,
} from "./db/index.js";
import {
  acquireRuntimeLock,
  assertSignalOwned,
  RuntimeLockError,
  type RuntimeLock,
} from "./runtime-lock.js";
import { createProviders } from "./providers/index.js";
import { taskInput, saveTask, type Task } from "./features/tasks/service.js";
import {
  editFutureBaseline,
  freezeBaseline,
  weekAt,
  weekBounds,
} from "./features/reports/calendar.js";
import { ReportService } from "./features/reports/service.js";
import { MediaStore, assertMediaRecoverySafe } from "./features/piano/media-store.js";
import { PreviewService } from "./features/piano/previews.js";
import { PianoService } from "./features/piano/service.js";
import { TeacherService } from "./features/teacher/service.js";
import { TakeService } from "./features/takes/service.js";
import { TakeWorker } from "./features/takes/worker.js";
export const retiringWorker = `self.addEventListener('install',event=>event.waitUntil(self.skipWaiting()));
self.addEventListener('activate',event=>event.waitUntil((async()=>{await Promise.all((await caches.keys()).map(key=>caches.delete(key)));await self.registration.unregister();await self.clients.claim();const clients=await self.clients.matchAll({type:'window',includeUncontrolled:true});await Promise.all(clients.map(client=>client.navigate(client.url)));})()));`;
const noStore = "no-store, no-cache, must-revalidate";
const idParam = z.object({ id: z.string().uuid() });
const takeColumnsSql = TAKE_COLUMNS.join(", ");
export interface BuildOptions {
  cfg?: Config;
  env?: NodeJS.ProcessEnv;
  db?: Db;
  /** Injected databases still require runtime ownership unless explicitly disabled. */
  runtimeLock?: boolean;
  workers?: boolean;
  probeProviders?: boolean;
  probeIntervalMs?: number;
  onLockLost?: () => void;
  onReportReady?: (reportId: string) => void;
  desktopToken?: string;
}

export async function buildApp(options: BuildOptions = {}) {
  const env = loadDesktopRuntimeEnv(options.env);
  const cfg = options.cfg ?? config(env);
  const desktopToken = options.desktopToken ?? cfg.desktopToken;
  if (desktopToken !== undefined && desktopToken.length === 0)
    throw new Error("desktopToken must be non-empty");
  const expectedBuf = desktopToken === undefined
    ? undefined : Buffer.from(desktopToken, "utf8");

  let ownedDb: Db | undefined;
  let initializedApp: FastifyInstance | undefined;
  let lock: RuntimeLock | undefined;
  let dbLock: DbRuntimeLock | undefined;
  let lockLost = false;
  let shuttingDown = false;
  const timers: NodeJS.Timeout[] = [];
  const inFlight = new Set<Promise<unknown>>();
  const activeRequests = new Set<FastifyRequest>();
  let cleanupPromise: Promise<void> | undefined;
  let socketReaper: NodeJS.Timeout | undefined;
  let socketForceTimer: NodeJS.Timeout | undefined;
  const ownershipController = new AbortController();
  const ownershipSignal = ownershipController.signal;

  const handleLockLost = (reason = "Runtime lock lost") => {
    if (lockLost) return;
    lockLost = true;
    timers.forEach(clearInterval);
    if (!ownershipController.signal.aborted) {
      ownershipController.abort(new RuntimeLockError(reason));
    }
    try {
      if (ownedDb?.open) void ownedDb.close().catch(() => {});
    } finally {
      try {
        options.onLockLost?.();
      } finally {
        if (initializedApp) void initializedApp.close().catch(() => {});
      }
    }
  };

  const cleanup = () => {
    shuttingDown = true;
    if (socketReaper) clearInterval(socketReaper);
    if (socketForceTimer) clearInterval(socketForceTimer);
    return cleanupPromise ??= (async () => {
      timers.forEach(clearInterval);
      while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
      try {
        if (ownedDb) await ownedDb.close().catch(() => {});
      } finally {
        await Promise.allSettled([
          dbLock?.release(),
          lock?.release(),
        ]);
      }
    })();
  };

  const isOwned = () =>
    !lockLost &&
    !ownershipSignal.aborted &&
    (lock === undefined || lock.held) &&
    (dbLock === undefined || dbLock.held);
  const assertOwned = () => {
    assertSignalOwned(ownershipSignal);
    if (!isOwned()) throw new RuntimeLockError("Runtime lock lost");
  };

  try {
    if (options.runtimeLock !== false) {
      lock = await acquireRuntimeLock(cfg.dataDir, {
        onLost: () => handleLockLost(`Runtime lock lost for ${cfg.dataDir}`),
      });
    }

    if (lstatSync(join(cfg.dataDir, ".restore-in-progress"), { throwIfNoEntry: false }))
      throw new Error("Incomplete restore: .restore-in-progress exists; recover prior state before starting Cadence");

    if (options.runtimeLock !== false) {
      dbLock = await acquireDbRuntimeLock(cfg.db, {
        onLost: () => handleLockLost(`SQL Server runtime lock lost for ${cfg.db.database}`),
      });
    }
    if (!isOwned()) throw new RuntimeLockError("Runtime lock lost during startup");

    let db: Db;
    if (options.db) {
      db = options.db;
      const restoreObj = await db.queryOne<{ restoreObj: number | null }>(
        "SELECT OBJECT_ID(N'dbo.restore_state', N'U') AS restoreObj;",
        [],
        ownershipSignal,
      );
      if (restoreObj?.restoreObj != null) {
        const restoreRow = await db.queryOne<{ pending_generation: string | null }>(
          "SELECT pending_generation FROM dbo.restore_state WHERE id = 1;",
          [],
          ownershipSignal,
        );
        if (restoreRow?.pending_generation !== null && restoreRow?.pending_generation !== undefined) {
          throw new Error(
            `Database restore fence active (pending_generation=${restoreRow.pending_generation})`,
          );
        }
      }
    } else {
      ownedDb = await openDb(cfg.db, {
        skipMigrations: true,
        onPoolError: (err) => {
          initializedApp?.log.error(err);
        },
      });
      const objCheck = await ownedDb.queryOne<{
        migObj: number | null;
        restoreObj: number | null;
      }>(
        "SELECT OBJECT_ID(N'dbo.schema_migrations', N'U') AS migObj, OBJECT_ID(N'dbo.restore_state', N'U') AS restoreObj;",
        [],
        ownershipSignal,
      );
      if (!objCheck || objCheck.migObj == null) {
        await assertMediaRecoverySafe(cfg.dataDir, undefined, ownershipSignal);
      }
      if (objCheck?.restoreObj != null) {
        const preMigRestore = await ownedDb.queryOne<{ pending_generation: string | null }>(
          "SELECT pending_generation FROM dbo.restore_state WHERE id = 1;",
          [],
          ownershipSignal,
        );
        if (
          preMigRestore?.pending_generation !== null &&
          preMigRestore?.pending_generation !== undefined
        ) {
          throw new Error(
            `Database restore fence active (pending_generation=${preMigRestore.pending_generation})`,
          );
        }
      }
      assertOwned();
      await runMigrations(ownedDb, { signal: ownershipSignal });
      const postMigRestore = await ownedDb.queryOne<{ pending_generation: string | null }>(
        "SELECT pending_generation FROM dbo.restore_state WHERE id = 1;",
        [],
        ownershipSignal,
      );
      if (
        postMigRestore?.pending_generation !== null &&
        postMigRestore?.pending_generation !== undefined
      ) {
        throw new Error(
          `Database restore fence active (pending_generation=${postMigRestore.pending_generation})`,
        );
      }
      db = ownedDb;
    }

    assertOwned();
    const app = Fastify({ logger: true, bodyLimit: 30_000_000 });
    initializedApp = app;
    app.addHook("preClose", async () => {
      shuttingDown = true;
      timers.forEach(clearInterval);
      app.server.closeIdleConnections();
      socketReaper ??= setInterval(() => app.server.closeIdleConnections(), 25).unref();
      socketForceTimer ??= setInterval(() => {
        if (inFlight.size === 0 && activeRequests.size === 0) app.server.closeAllConnections();
      }, 1_000).unref();
    });
    app.addHook("onRoute", (routeOptions) => {
      const handler = routeOptions.handler;
      routeOptions.handler = function (request, reply) {
        if (shuttingDown) return reply.code(503).send({ error: "Server shutting down" });
        const result = handler.call(this, request, reply);
        if (result && typeof (result as PromiseLike<unknown>).then === "function") {
          const tracked = Promise.resolve(result);
          inFlight.add(tracked);
          void tracked.then(
            () => { inFlight.delete(tracked); },
            () => { inFlight.delete(tracked); },
          );
          return tracked;
        }
        return result;
      };
    });
    app.addHook("onSend", async (_request, reply, payload) => {
      if (shuttingDown) reply.header("Connection", "close");
      return payload;
    });
    app.addHook("onResponse", async (request) => {
      activeRequests.delete(request);
    });
    app.addHook("onRequestAbort", async (request) => {
      activeRequests.delete(request);
    });
    app.addHook("onClose", cleanup);
    // Runs before parsing, multipart consumption, static dispatch, or any handler.
    app.addHook("onRequest", async (request, reply) => {
      if (!isOwned())
        return reply.code(503).send({ error: "Runtime lock lost" });
      if (shuttingDown)
        return reply.code(503).send({ error: "Server shutting down" });
      activeRequests.add(request);
      const host = parseHost(request.headers.host);
      const address = app.server.address();
      const listeningPort = address && typeof address === "object"
        ? String(address.port) : undefined;
      if (!host || !trustedHost(host, cfg, listeningPort) ||
          hasDuplicateHeader(request, "host"))
        return reply.code(403).send({ error: "Untrusted Host" });
      if (!["GET", "HEAD", "OPTIONS"].includes(request.method)) {
        const site = request.headers["sec-fetch-site"];
        if (hasDuplicateHeader(request, "sec-fetch-site") ||
            (site !== undefined && site !== "same-origin" && site !== "none"))
          return reply.code(403).send({ error: "Cross-origin mutation forbidden" });
        const origin = request.headers.origin;
        if (hasDuplicateHeader(request, "origin") ||
            (origin !== undefined && !sameOrigin(origin, host)))
          return reply.code(403).send({ error: "Cross-origin mutation forbidden" });
      }
      let path: string;
      try {
        path = decodeURIComponent((request.raw.url ?? "").split("?")[0]!);
      } catch {
        return reply.code(400).send({ error: "Malformed path" });
      }
      path = path.replace(/\/+/g, "/");
      if (expectedBuf && /^\/api(?:\/|$)/i.test(path)) {
        const token = request.headers["x-cadence-desktop-token"];
        const tokenBuf = typeof token === "string" ? Buffer.from(token, "utf8") : undefined;
        if (hasDuplicateHeader(request, "x-cadence-desktop-token") ||
            !tokenBuf || tokenBuf.length === 0 ||
            tokenBuf.length !== expectedBuf.length ||
            !timingSafeEqual(tokenBuf, expectedBuf))
          return reply.code(401).send({ error: "Unauthorized" });
      }
      if (
        ["POST", "PUT", "PATCH", "DELETE"].includes(request.method) &&
        /^\/api(?:\/|$)/i.test(path)
      ) {
        if (
          !path.startsWith("/api/v2/") ||
          request.headers["x-cadence-client-version"] !== "2"
        )
          return reply
            .code(410)
            .send({ error: "This client is retired. Reload Cadence v2." });
      }
    });
    app.addHook("preHandler", async (_request, reply) => {
      if (!isOwned())
        return reply.code(503).send({ error: "Runtime lock lost" });
    });
    app.addHook("onSend", async (request, reply, payload) => {
      if (request.url.split("?")[0] === "/sw.js")
        reply.header("Cache-Control", noStore);
      if (reply.getHeader("content-type")?.toString().includes("text/html"))
        reply.header("Cache-Control", "no-store");
      return payload;
    });
    await app.register(multipart, {
      limits: {
        files: 1,
        fileSize: 25_000_000,
        fields: 12,
        fieldSize: 10000,
        parts: 13,
      },
    });
    const media = new MediaStore(db, cfg.dataDir, ownershipSignal);
    await media.init();
    const previews = new PreviewService(db, media, ownershipSignal);
    // Reconcile and sweep fully before HTTP readiness or take worker recovery.
    await previews.reconcile();
    const providers = createProviders(env);
    if (options.probeProviders !== false)
      await Promise.all(providers.map((p) => p.probe(ownershipSignal)));
    const reports = new ReportService(db, providers, cfg.tz, ownershipSignal, options.onReportReady),
      piano = new PianoService(db, media, previews, ownershipSignal),
      streak = new StreakService(db, cfg.tz, ownershipSignal),
      takes = new TakeService(db, media, ownershipSignal, streak),
      teacher = new TeacherService(db, media, previews, providers, ownershipSignal);
    const progress = new ProgressService(db, media, previews, teacher, ownershipSignal);
    const coaching = new ProactiveCoachingService(db, teacher, streak, cfg.tz, ownershipSignal);
    await teacher.init();
    const takeWorker = new TakeWorker(db, cfg, media, previews, takes, teacher, ownershipSignal);
    await takeWorker.recover();
    app.setErrorHandler((error, request, reply) => {
      if (!isOwned() || error instanceof RuntimeLockError)
        return reply.code(503).send({ error: "Runtime lock lost" });
      const { statusCode, message } = classifyHttpError(error);
      request.log.error(error);
      reply.code(statusCode).send({ error: message });
    });
    app.get("/sw.js", async (_req, reply) =>
      reply
        .type("application/javascript")
        .header("Service-Worker-Allowed", "/")
        .header("Cache-Control", noStore)
        .send(retiringWorker),
    );
    app.get("/api/v2/health", async () => ({ ok: true, version: 2 }));
    app.get("/api/v2/providers", async () =>
      providers.map((p) => ({ name: p.name, ...p.readiness })),
    );
    app.get("/api/v2/tasks", async () =>
      db.query("SELECT * FROM dbo.tasks ORDER BY created_at;", [], ownershipSignal),
    );
    app.post("/api/v2/tasks", async (req, reply) => {
      const task = taskInput.parse(req.body);
      assertOwned();
      return reply.code(201).send(await saveTask(db, task, undefined, cfg.tz, ownershipSignal));
    });
    app.put("/api/v2/tasks/:id", async (req, reply) => {
      const { id } = idParam.parse(req.params);
      if (!(await db.queryOne("SELECT 1 AS present FROM dbo.tasks WHERE id = @p0;", [id], ownershipSignal)))
        return reply.code(404).send({ error: "Task not found" });
      const task = taskInput.parse(req.body);
      assertOwned();
      return saveTask(db, task, id, cfg.tz, ownershipSignal);
    });
    app.get("/api/v2/weeks/current", async () => {
      const week = weekAt(DateTime.utc(), cfg.tz);
      assertOwned();
      return {
        weekStart: week.weekStart,
        baseline: await freezeBaseline(db, week.weekStart, cfg.tz, undefined, ownershipSignal),
      };
    });
    app.put("/api/v2/weeks/:week/baseline", async (req) => {
      const { week } = z.object({ week: z.string() }).parse(req.params);
      const { taskIds } = z
        .object({ taskIds: z.array(z.string().uuid()).max(500) })
        .parse(req.body);
      const selected = await Promise.all(
        taskIds.map((id) =>
          db.queryOne<Task>(
            "SELECT * FROM dbo.tasks WHERE id = @p0 AND finished = 0 AND canceled_at IS NULL;",
            [id],
            ownershipSignal,
          ),
        ),
      );
      if (selected.some((t) => !t))
        throw new HttpError(400, "Baseline contains missing or ineligible task");
      assertOwned();
      await editFutureBaseline(db, week, selected as Task[], cfg.tz, undefined, ownershipSignal);
      return { ok: true };
    });
    app.get("/api/v2/reports", async () => reports.inbox());
    app.post("/api/v2/reports", async (req, reply) => {
      const { weekStart } = z.object({ weekStart: z.string() }).parse(req.body);
      const bounds = weekBounds(weekStart, cfg.tz);
      if (bounds.start > DateTime.utc())
        throw new HttpError(400, "Cannot report a future week");
      assertOwned();
      return reply.code(202).send({ id: await reports.enqueue(weekStart, "manual") });
    });
    app.post("/api/v2/reports/:id/read", async (req) => {
      const { id } = idParam.parse(req.params);
      assertOwned();
      return { updated: await reports.read(id) };
    });
    app.get("/api/v2/studio/streak", async () => streak.getSummary());
    app.post("/api/v2/studio/practice-log", async (req, reply) => {
      assertOwned();
      const input = z.object({
        pieceId: z.string().uuid().nullish(),
        note: z.string().trim().max(500).nullish(),
      }).parse(req.body);
      return reply.code(201).send(await streak.logPractice({ ...input, source: "manual" }));
    });
    app.get("/api/v2/pieces", async () => {
      const rows = await db.query<{ summary: string | null }>(
        `SELECT p.*, (SELECT g.piece_id AS pieceId, g.current_section AS currentSection,
           g.current_measure_start AS currentMeasureStart, g.current_measure_end AS currentMeasureEnd,
           g.current_page AS currentPage, g.version, g.updated_at AS updatedAt,
           (SELECT COUNT(*) FROM OPENJSON(g.learned_sections_json)) AS learnedCount
           WHERE g.piece_id IS NOT NULL FOR JSON PATH, INCLUDE_NULL_VALUES, WITHOUT_ARRAY_WRAPPER) AS summary
         FROM dbo.pieces p LEFT JOIN dbo.piece_progress g ON g.piece_id = p.id ORDER BY p.created_at;`,
        [], ownershipSignal,
      );
      return rows.map(({ summary, ...piece }) => ({
        ...piece, progress_summary: summary ? JSON.parse(summary) as PieceProgressSummary : null,
      }));
    });
    async function progressPiece(params: unknown) {
      const piece = await piano.get(idParam.parse(params).id);
      if (!piece) throw new HttpError(404, "Piece not found");
      return piece;
    }
    app.post("/api/v2/pieces/:id/practice-sessions", async (req) => {
      assertOwned();
      const input = z.object({ sessionId }).parse(req.body);
      return coaching.startSession(await progressPiece(req.params), input.sessionId);
    });
    app.post("/api/v2/practice-sessions/:id/respond", async (req) => {
      assertOwned();
      const { id } = z.object({ id: sessionId }).parse(req.params);
      const { action, days } = z.object({
        action: z.enum(["dismiss", "snooze"]),
        days: z.union([z.literal(1), z.literal(3), z.literal(7)]).optional(),
      }).parse(req.body);
      return { session: await coaching.respond(id, action, days) };
    });
    app.post("/api/v2/points/:id/coaching/complete", async (req) => {
      assertOwned();
      const { id } = idParam.parse(req.params);
      const input = z.object({ sessionId: sessionId.optional() }).parse(req.body ?? {});
      return { streak: await coaching.completeExercise(id, input.sessionId) };
    });
    app.get("/api/v2/pieces/:id/progress", async (req) =>
      progress.get(await progressPiece(req.params)),
    );
    app.put("/api/v2/pieces/:id/progress", async (req) => {
      const piece = await progressPiece(req.params);
      const input = pieceProgressInputSchema.parse(req.body);
      assertOwned();
      return progress.upsert(piece, input);
    });
    app.post("/api/v2/pieces/:id/progress/tips", async (req) => {
      const piece = await progressPiece(req.params);
      assertOwned();
      return progress.generateTips(piece, true);
    });
    app.get(
      "/api/v2/pieces/:id",
      async (req, reply) =>
        (await piano.get(idParam.parse(req.params).id)) ??
        reply.code(404).send({ error: "Piece not found" }),
    );
    app.post("/api/v2/pieces", async (req, reply) => {
      const { fields, file } = await parseUpload(req);
      assertOwned();
      const { title } = z
        .object({ title: z.string().trim().min(1).max(500) })
        .parse(fields);
      const metadata = z
        .object({
          composer: z.string().trim().max(300).default(""),
          genre: z.string().trim().max(300).default(""),
        })
        .parse(fields);
      assertOwned();
      const piece = await piano.create(title, file, metadata);
      return reply.code(201).send(piece);
    });
    app.get("/api/v2/pieces/:id/previews", async (req) =>
      db.query(
        "SELECT * FROM dbo.piece_preview_pages WHERE piece_id = @p0 ORDER BY page_number;",
        [idParam.parse(req.params).id],
        ownershipSignal,
      ),
    );
    app.post("/api/v2/pieces/:id/previews", async (req, reply) => {
      const piece = await piano.get(idParam.parse(req.params).id);
      if (!piece) return reply.code(404).send({ error: "Piece not found" });
      const { pages } = z
        .object({ pages: z.array(z.number().int().positive()).min(1).max(500) })
        .parse(req.body);
      assertOwned();
      return { id: await previews.enqueue(piece, pages, false) };
    });
    app.post("/api/v2/pieces/:id/teacher", async (req, reply) => {
      const piece = await piano.get(idParam.parse(req.params).id);
      if (!piece) return reply.code(404).send({ error: "Piece not found" });
      return teacher.ask(piece, passageSchema.parse(req.body));
    });
    app.get("/api/v2/pieces/:id/points", async (req) =>
      db.query(
        "SELECT * FROM dbo.improvement_points WHERE piece_id = @p0 ORDER BY created_at;",
        [idParam.parse(req.params).id],
        ownershipSignal,
      ),
    );
    const pointInput = z.object({
      text: z.string().trim().min(1).max(4000),
      category: z.enum(categories),
      facet: z.enum(["timing", "dynamics", "hand_balance", "pitch"]),
      status: z.enum(["open", "resolved"]).default("open"),
      version: z.number().int().positive().optional(),
    });
    app.post("/api/v2/pieces/:id/points", async (req, reply) => {
      const { id } = idParam.parse(req.params);
      if (!(await piano.get(id)))
        return reply.code(404).send({ error: "Piece not found" });
      const point = pointInput.parse(req.body),
        pointId = randomUUID(),
        at = new Date().toISOString();
      assertOwned();
      await db.execute(
        `INSERT INTO dbo.improvement_points (id, piece_id, category, facet, text, status, version, source_take_id, created_at, updated_at)
         VALUES (@p0, @p1, @p2, @p3, @p4, @p5, 1, NULL, @p6, @p7);`,
        [
          pointId,
          id,
          point.category,
          point.facet,
          point.text,
          point.status,
          at,
          at,
        ],
        ownershipSignal,
      );
      return reply.code(201).send({ id: pointId });
    });
    app.put("/api/v2/points/:id", async (req, reply) => {
      const { id } = idParam.parse(req.params),
        point = pointInput.parse(req.body);
      if (!point.version)
        return reply.code(400).send({ error: "Point version required" });
      assertOwned();
      const result = await db.execute(
        `UPDATE dbo.improvement_points
         SET text = @p0, category = @p1, facet = @p2, status = @p3, version = version + 1, updated_at = @p4
         WHERE id = @p5 AND version = @p6;`,
        [
          point.text,
          point.category,
          point.facet,
          point.status,
          new Date().toISOString(),
          id,
          point.version,
        ],
        ownershipSignal,
      );
      return result.rowsAffected
        ? { ok: true }
        : reply.code(409).send({ error: "Point changed; reload before editing" });
    });
    app.get("/api/v2/pieces/:id/practice", async (req) => {
      const { id } = idParam.parse(req.params);
      const [takesRows, consultations] = await Promise.all([
        db.query(
          `SELECT ${takeColumnsSql} FROM dbo.takes WHERE piece_id = @p0 ORDER BY created_at DESC, take_number DESC;`,
          [id],
          ownershipSignal,
        ),
        db.query(
          "SELECT * FROM dbo.teacher_requests WHERE piece_id = @p0 ORDER BY created_at DESC;",
          [id],
          ownershipSignal,
        ),
      ]);
      return { takes: takesRows, consultations };
    });
    app.delete("/api/v2/pieces/:id", async (req, reply) => {
      assertOwned();
      await piano.delete(idParam.parse(req.params).id);
      return reply.code(204).send();
    });
    app.get("/api/v2/pieces/:id/takes", async (req) =>
      db.query(
        `SELECT ${takeColumnsSql} FROM dbo.takes WHERE piece_id = @p0 ORDER BY take_number DESC;`,
        [idParam.parse(req.params).id],
        ownershipSignal,
      ),
    );
    app.post("/api/v2/pieces/:id/takes", async (req, reply) => {
      const { id } = idParam.parse(req.params);
      if (!(await piano.get(id)))
        return reply.code(404).send({ error: "Piece not found" });
      const { fields, file } = await parseUpload(req);
      assertOwned();
      if (!file) throw new HttpError(400, "Take file required");
      const ext = extname(file.filename).toLowerCase();
      const type =
        ext === ".mid" || ext === ".midi"
          ? "midi"
          : ext === ".mp3"
            ? "mp3"
            : null;
      if (!type)
        return reply
          .code(422)
          .send({ error: "Only MIDI and MP3 takes supported" });
      const parseMeasure = (value: string | undefined) => {
        if (value === undefined) return null;
        const trimmed = value.trim();
        return /^\d+$/.test(trimmed) ? Number(trimmed) : trimmed;
      };
      const passage = passageSchema.parse({
        passageLabel: fields.passageLabel,
        measureStart: parseMeasure(fields.measureStart),
        measureEnd: parseMeasure(fields.measureEnd),
        scorePages: fields.scorePages,
      });
      assertOwned();
      return reply
        .code(202)
        .send(await takes.upload(id, type, file.data, passage));
    });
    app.get(
      "/api/v2/takes/:id",
      async (req, reply) =>
        (await takes.get(idParam.parse(req.params).id)) ??
        reply.code(404).send({ error: "Take not found" }),
    );
    app.delete("/api/v2/takes/:id", async (req, reply) => {
      assertOwned();
      await takes.delete(idParam.parse(req.params).id);
      return reply.code(204).send();
    });
    app.get("/api/v2/media/:id", async (req, reply) => {
      const row = await db.queryOne<{ relative_path: string }>(
        "SELECT relative_path FROM dbo.media_assets WHERE id = @p0 AND state = N'ready';",
        [idParam.parse(req.params).id],
        ownershipSignal,
      );
      if (!row) return reply.code(404).send({ error: "Media not found" });
      const ext = extname(row.relative_path);
      reply.type(
        (
          {
            ".pdf": "application/pdf",
            ".png": "image/png",
            ".jpg": "image/jpeg",
            ".jpeg": "image/jpeg",
            ".webp": "image/webp",
            ".mid": "audio/midi",
            ".mp3": "audio/mpeg",
          } as Record<string, string>
        )[ext] ?? "application/octet-stream",
      );
      return reply.send(await readFile(await media.path(row.relative_path)));
    });
    app.get("/api/v2/pieces/:id/previews/:page", async (req, reply) => {
      const { id, page } = z
        .object({
          id: z.string().uuid(),
          page: z.coerce.number().int().positive(),
        })
        .parse(req.params);
      if (!(await previews.validPage(id, page)))
        return reply.code(404).send({ error: "Preview unavailable" });
      return reply
        .type("image/png")
        .send(await readFile(await media.path(previews.target(id, page))));
    });
    if (existsSync(cfg.clientDir))
      await app.register(fastifyStatic, {
        root: cfg.clientDir,
        prefix: "/",
        setHeaders(reply, path) {
          if (path.endsWith("index.html"))
            reply.header("Cache-Control", "no-store");
        },
      });
    else
      app.get("/", async (_req, reply) =>
        reply
          .type("text/html")
          .send(
            '<!doctype html><html lang="en"><meta charset="utf-8"><title>Cadence v2</title><p>Cadence v2 server is staged. The frontend will be added in Phase 2.</p></html>',
          ),
      );
    let previewBusy = false,
      reportBusy = false,
      probeBusy = false;
    const track = (fn: () => Promise<unknown>) => {
      if (!isOwned() || shuttingDown) return;
      const promise = fn()
        .catch((e) => app.log.error(e))
        .finally(() => inFlight.delete(promise));
      inFlight.add(promise);
    };
    if (options.workers !== false && isOwned() && !shuttingDown) {
      await reports.schedule();
      if (options.probeProviders !== false)
        timers.push(
          setInterval(() => {
            if (!probeBusy) {
              probeBusy = true;
              track(async () => {
                try {
                  await Promise.all(providers.map((p) => p.probe(ownershipSignal)));
                } finally {
                  probeBusy = false;
                }
              });
            }
          }, options.probeIntervalMs ?? 60_000),
        );
      timers.push(setInterval(() => track(() => takeWorker.tick()), 1000));
      timers.push(
        setInterval(() => {
          if (!previewBusy) {
            previewBusy = true;
            track(async () => {
              try {
                await previews.runNext();
              } finally {
                previewBusy = false;
              }
            });
          }
        }, 1000),
      );
      timers.push(
        setInterval(() => {
          if (!reportBusy) {
            reportBusy = true;
            track(async () => {
              try {
                await reports.schedule();
                await reports.tick();
              } finally {
                reportBusy = false;
              }
            });
          }
        }, 5000),
      );
    }
    if (!isOwned()) throw new RuntimeLockError("Runtime lock lost during startup");
    return {
      app,
      db,
      media,
      previews,
      providers,
      reports,
      piano,
      takes,
      streak,
      progress,
      coaching,
      teacher,
      takeWorker,
    };
  } catch (error) {
    await cleanup();
    if (lockLost) throw new RuntimeLockError("Runtime lock lost during startup", { cause: error });
    throw error;
  }
}
async function parseUpload(req: FastifyRequest) {
  const fields: Record<string, string> = {};
  let file: { filename: string; data: Buffer } | undefined;
  if (!req.isMultipart())
    return { fields: z.record(z.string(), z.string()).parse(req.body), file };
  for await (const part of req.parts()) {
    if (part.type === "file") {
      const data = await part.toBuffer();
      if (part.file.truncated) throw new HttpError(413, "Upload too large");
      file = { filename: part.filename, data };
    } else {
      if (typeof part.value !== "string")
        throw new HttpError(400, "Invalid upload field");
      fields[part.fieldname] = part.value;
    }
  }
  return { fields, file };
}

type Host = { hostname: string; port?: string };

// Parse authorities without URL's permissive whitespace, credentials, and path normalization.
function parseHost(value: unknown): Host | undefined {
  if (typeof value !== "string" || !value || /[\s,@/\\?#]/.test(value)) return;
  const match = /^(\[[^\]]+\]|[^:]+)(?::([0-9]+))?$/.exec(value);
  if (!match) return;
  const hostname = match[1]!.toLowerCase();
  if (hostname.startsWith("[")) {
    if (isIP(hostname.slice(1, -1)) !== 6) return;
  } else if (!isIP(hostname)) {
    if (hostname.length > 253 || /^[0-9.]+$/.test(hostname) ||
        !hostname.split(".").every((label) =>
          /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return;
  }
  const port = match[2];
  if (port !== undefined && (Number(port) < 1 || Number(port) > 65535)) return;
  return { hostname, port: port === undefined ? undefined : String(Number(port)) };
}

function trustedHost(host: Host, cfg: Config, listeningPort?: string) {
  if (cfg.allowedHosts.some((entry) => {
    const allowed = parseHost(entry);
    return allowed && allowed.hostname === host.hostname &&
      (allowed.port === undefined || allowed.port === host.port);
  })) return true;
  const configured = parseHost(isIP(cfg.host) === 6 ? `[${cfg.host}]` : cfg.host)?.hostname;
  const loopbacks = ["127.0.0.1", "localhost", "[::1]"];
  return (host.hostname === configured ||
      (configured !== undefined && loopbacks.includes(configured) && loopbacks.includes(host.hostname))) &&
    (host.port === undefined || host.port === String(cfg.port) ||
      host.port === listeningPort || (host.hostname === "localhost" && host.port === "80"));
}

function sameOrigin(value: unknown, host: Host) {
  if (typeof value !== "string") return false;
  const match = /^https?:\/\/([^/\s?#]+)\/?$/i.exec(value);
  if (!match || !parseHost(match[1])) return false;
  try {
    const origin = new URL(value);
    if (origin.username || origin.password ||
        !["http:", "https:"].includes(origin.protocol)) return false;
    const authority = parseHost(origin.host);
    const defaultPort = origin.protocol === "https:" ? "443" : "80";
    return authority?.hostname === host.hostname &&
      (authority.port ?? defaultPort) === (host.port ?? defaultPort);
  } catch {
    return false;
  }
}

function hasDuplicateHeader(request: FastifyRequest, name: string) {
  let count = 0;
  for (let i = 0; i < request.raw.rawHeaders.length; i += 2)
    if (request.raw.rawHeaders[i]!.toLowerCase() === name) count++;
  return count > 1;
}
