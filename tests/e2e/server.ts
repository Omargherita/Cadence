import { mkdtemp, rm, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "../../server/app.js";
import { config } from "../../server/config.js";
import { runProcess } from "../../server/providers/process.js";
import { xml, pdf, analysis } from "../helpers.js";
const dir = await mkdtemp(join(tmpdir(), "cadence-browser-"));
const cfg = { ...config({ CADENCE_DATA_DIR: dir }), port: 15976 };
const clientEntry = join(cfg.clientDir, "index.html");
if (!existsSync(clientEntry))
  throw new Error(
    `Built client entrypoint missing: ${clientEntry}. Run npm run build -w client before starting the E2E server.`,
  );
const system = await buildApp({
  cfg,
  workers: false,
  probeProviders: false,
});
const p = system.providers[0]!;
p.readiness = {
  installed: true,
  capable: true,
  configured: true,
  lastRun: null,
};
p.run = (async () => ({
  summary: "Practice in short sections.",
  observations: [
    {
      text: "Read each phrase before playing.",
      basis: "practice",
      metric: null,
    },
  ],
  references: [
    { id: "abrsm-hands-separate", claim: "Use separate hands" },
    { id: "mental-practice-lead", claim: "Lead" },
  ],
  mutations: [],
})) as any;
let legacy = false;
system.app.addHook("onRequest", async (req, reply) => {
  if (req.url === "/sw.js" && legacy)
    return reply
      .type("application/javascript")
      .header("Cache-Control", "no-store")
      .send(
        `self.addEventListener('install',e=>e.waitUntil(self.skipWaiting()));self.addEventListener('activate',e=>e.waitUntil(self.clients.claim()));self.addEventListener('fetch',e=>{if(e.request.mode==='navigate')e.respondWith(caches.open('cadence-v1').then(c=>c.match('/')).then(r=>r||fetch(e.request)));});`,
      );
});
system.app.post("/__test/legacy", async (req) => {
  legacy = !!(req.body as any).enabled;
  return { ok: true };
});
system.app.post("/__test/reset", async () => {
  for (const piece of system.db.prepare("SELECT id FROM pieces").all() as {
    id: string;
  }[])
    await system.piano.delete(piece.id);
  system.db.exec(
    "DELETE FROM task_events;DELETE FROM tasks;DELETE FROM weekly_reports;DELETE FROM week_baselines;",
  );
  return { ok: true };
});
system.app.post("/__test/finish-takes", async () => {
  for (const take of system.db
    .prepare("SELECT id FROM takes WHERE analysis_status='queued'")
    .all() as { id: string }[])
    system.takes.commit(take.id, analysis, "full_musicxml", []);
  return { ok: true };
});
system.app.get("/__test/audio.mp3", async (_req, reply) => {
  const path = join(dir, "test.mp3");
  await runProcess("ffmpeg", [
    "-y",
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:duration=2",
    path,
  ]);
  return reply.type("audio/mpeg").send(await readFile(path));
});
system.app.post("/__test/report", async () => {
  const id = crypto.randomUUID(),
    at = new Date().toISOString(),
    result = {
      breakdown: {
        expected: [{ id: "x", title: "Practice" }],
        completed: [{ id: "x", title: "Practice" }],
        missed: [],
      },
      synthesis: {
        summaries: [
          { provider: "codex", text: "A consistent week." },
          { provider: "antigravity", text: "Keep the routine." },
        ],
        nextWeek: ["Continue"],
      },
      reports: [
        {
          provider: "codex",
          report: {
            summary: "A consistent week.",
            completed: ["Practice"],
            concerns: [],
            nextWeek: ["Continue"],
          },
        },
      ],
      errors: [],
    };
  system.db
    .prepare(
      "INSERT INTO weekly_reports(id,week_start,trigger_type,status,result_json,created_at,updated_at) VALUES(?,'2026-11-07','manual','succeeded',?,?,?)",
    )
    .run(id, JSON.stringify(result), at, at);
  return { id };
});
system.app.get("/__test/score.pdf", async (_req, reply) =>
  reply.type("application/pdf").send(pdf(6)),
);
await system.app.listen({ port: 15976, host: "127.0.0.1" });
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(signal, async () => {
    await system.app.close();
    await rm(dir, { recursive: true, force: true });
    process.exit(0);
  });
