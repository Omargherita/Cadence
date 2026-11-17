import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConnection } from "node:net";
import { randomUUID } from "node:crypto";
import { buildApp } from "../server/app.js";
import { config } from "../server/config.js";
import { HttpError } from "../server/errors.js";

import { provisionTestDatabase } from "./db-provision.js";

const clean: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const fn of clean.splice(0).reverse()) await fn();
});
async function fixture(
  env: NodeJS.ProcessEnv = {},
  portOverride?: number,
  options: { desktopToken?: string; cfgDesktopToken?: string } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), "cadence-security-"));
  clean.push(() => rm(dir, { recursive: true, force: true }));
  const provisioned = await provisionTestDatabase();
  clean.push(() => provisioned.cleanup());
  const cfg = config(
    { ...process.env, CADENCE_DATA_DIR: dir, ...env },
    { db: provisioned.dbConfig, desktopToken: options.cfgDesktopToken },
  );
  if (portOverride !== undefined) cfg.port = portOverride;
  const system = await buildApp({ cfg, desktopToken: options.desktopToken, workers: false, probeProviders: false });
  clean.push(() => system.app.close());
  return system;
}
const version = { "x-cadence-client-version": "2" };
const score = Buffer.from('<score-partwise><part id="P1"><measure number="1"><note><rest/><duration>1</duration></note></measure></part></score-partwise>');

describe("HTTP trust", () => {
  it("rejects untrusted, malformed and wrong-port hosts on reads and mutations", async () => {
    const { app, db } = await fixture();
    for (const host of [
      "evil.com", "evil.com:5006", "127.0.0.1:9999", "localhost:9999",
      "[::1]:9999", "localhost,evil.com", "localhost evil.com",
      "user@localhost", "localhost/path", "localhost?x", "localhost#x",
      "localhost\\evil", "localhost:", "localhost:0", "localhost:65536",
      "localhost:-1", "localhost:abc", "::1", "[nope]", "999.1.1.1",
      "-localhost", "local..host", "localhost:5006:80",
    ]) {
      for (const method of ["GET", "POST"] as const) {
        const response = await app.inject({ method, url: "/api/v2/tasks", headers: { host, ...version } });
        expect(response.statusCode, `${method} Host: ${host}`).toBe(403);
      }
    }
    expect(await db.queryOne("SELECT COUNT(*) AS n FROM dbo.tasks;")).toEqual({ n: 0 });
  });

  it("rejects an empty Host on the wire", async () => {
    const { app } = await fixture();
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    if (!address || typeof address === "string") throw new Error("Missing listening address");
    const status = await new Promise<number>((resolve, reject) => {
      const socket = createConnection({ host: "127.0.0.1", port: address.port }, () => {
        socket.write("GET /api/v2/health HTTP/1.1\r\nHost: \r\nConnection: close\r\n\r\n");
      });
      let response = "";
      socket.on("data", (chunk) => { response += chunk.toString(); });
      socket.on("error", reject);
      socket.on("end", () => resolve(Number(response.split(" ")[1])));
    });
    expect(status).toBe(403);
  });

  it("accepts loopback aliases, the configured port, and inject's default", async () => {
    const { app } = await fixture();
    for (const host of ["127.0.0.1", "localhost", "[::1]", "127.0.0.1:5006", "localhost:5006", "[::1]:5006", "LOCALHOST:80"])
      expect((await app.inject({ url: "/api/v2/health", headers: { host } })).statusCode, host).toBe(200);
    expect((await app.inject("/api/v2/health")).statusCode).toBe(200);
  });

  it("parses allowed hosts and respects hostname versus explicit port entries", async () => {
    expect(config({ CADENCE_ALLOWED_HOSTS: " , cadence.test , proxy.test:8443, [::2]:9443, " }).allowedHosts)
      .toEqual(["cadence.test", "proxy.test:8443", "[::2]:9443"]);
    const { app } = await fixture({
      CADENCE_HOST: "192.0.2.1", CADENCE_PORT: "8123",
      CADENCE_ALLOWED_HOSTS: "cadence.test, Proxy.test:8443, [::2]:9443",
    });
    for (const host of ["192.0.2.1", "192.0.2.1:8123", "cadence.test", "cadence.test:9999", "proxy.test:8443", "[::2]:9443"])
      expect((await app.inject({ url: "/api/v2/health", headers: { host } })).statusCode, host).toBe(200);
    for (const host of ["192.0.2.1:5006", "localhost:8123", "proxy.test", "proxy.test:8123", "[::2]:8123"])
      expect((await app.inject({ url: "/api/v2/health", headers: { host } })).statusCode, host).toBe(403);
  });

  it.each(["localhost", "::1", "[::1]"])("accepts loopback aliases when CADENCE_HOST is %s", async (host) => {
    const { app } = await fixture({ CADENCE_HOST: host, CADENCE_PORT: "8123" });
    for (const alias of ["localhost:8123", "127.0.0.1:8123", "[::1]:8123"])
      expect((await app.inject({ url: "/api/v2/health", headers: { host: alias } })).statusCode).toBe(200);
  });

  it("accepts Vite proxy hosts in development and requires matching mutation origins", async () => {
    const env = { NODE_ENV: "development" };
    const hosts = ["localhost:5173", "127.0.0.1:5173", "[::1]:5173"];
    expect(config(env).allowedHosts).toEqual(hosts);
    const { app, db } = await fixture(env);
    for (const host of hosts) {
      const headers = { host, origin: `http://${host}`, ...version };
      expect((await app.inject({ url: "/api/v2/tasks", headers })).statusCode, host).toBe(200);
      expect((await app.inject({ method: "POST", url: "/api/v2/tasks", headers, payload: { title: "Vite proxy" } })).statusCode, host).toBe(201);
      for (const origin of ["http://evil.com", "http://localhost:5006", ...hosts.filter((other) => other !== host).map((other) => `http://${other}`)]) {
        const response = await app.inject({ method: "POST", url: "/api/v2/tasks", headers: { ...headers, origin }, payload: { title: "forbidden" } });
        expect(response.statusCode, `${host} Origin: ${origin}`).toBe(403);
      }
    }
    expect(await db.queryOne("SELECT COUNT(*) AS n FROM dbo.tasks;")).toEqual({ n: hosts.length });
  });

  it.each([
    { NODE_ENV: undefined },
    { NODE_ENV: "production" },
    { NODE_ENV: "test" },
    { NODE_ENV: "development", CADENCE_ALLOWED_HOSTS: "" },
  ])("keeps Vite proxy hosts untrusted with %j", async (env) => {
    expect(config(env).allowedHosts).toEqual([]);
    const { app, db } = await fixture(env);
    for (const host of ["localhost:5173", "127.0.0.1:5173", "[::1]:5173"]) {
      for (const method of ["GET", "POST"] as const) {
        const response = await app.inject({ method, url: "/api/v2/tasks", headers: { host, origin: `http://${host}`, ...version } });
        expect(response.statusCode, `${method} Host: ${host}`).toBe(403);
      }
    }
    expect(await db.queryOne("SELECT COUNT(*) AS n FROM dbo.tasks;")).toEqual({ n: 0 });
  });

  it("preserves explicit allowed hosts in development instead of adding Vite defaults", async () => {
    const env = { NODE_ENV: "development", CADENCE_ALLOWED_HOSTS: " proxy.test:8443, " };
    expect(config(env).allowedHosts).toEqual(["proxy.test:8443"]);
    const { app } = await fixture(env);
    expect((await app.inject({ url: "/api/v2/health", headers: { host: "proxy.test:8443" } })).statusCode).toBe(200);
    expect((await app.inject({ url: "/api/v2/health", headers: { host: "localhost:5173" } })).statusCode).toBe(403);
  });

  it("accepts a configured non-loopback IPv6 host", async () => {
    const { app } = await fixture({ CADENCE_HOST: "2001:db8::1", CADENCE_PORT: "8123" });
    expect((await app.inject({ url: "/api/v2/health", headers: { host: "[2001:db8::1]:8123" } })).statusCode).toBe(200);
    expect((await app.inject({ url: "/api/v2/health", headers: { host: "[2001:db8::1]:9999" } })).statusCode).toBe(403);
  });

  it("uses port overrides after config() and the actual listening port", async () => {
    const overridden = await fixture({}, 15976);
    expect((await overridden.app.inject({ url: "/api/v2/health", headers: { host: "127.0.0.1:15976" } })).statusCode).toBe(200);
    expect((await overridden.app.inject({ url: "/api/v2/health", headers: { host: "127.0.0.1:5006" } })).statusCode).toBe(403);
    const { app } = await fixture();
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    if (!address || typeof address === "string") throw new Error("Missing listening address");
    const host = `127.0.0.1:${address.port}`;
    expect((await app.inject({ url: "/api/v2/health", headers: { host } })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: "/api/v2/tasks", headers: { host, origin: `http://${host}`, ...version }, payload: { title: "bound port" } })).statusCode).toBe(201);
  });

  it("rejects bad origins and fetch metadata before parsing or any side effects", async () => {
    const { app, db } = await fixture();
    const headers: Record<string, string | string[]>[] = [
      ...["null", "http://evil.com", "http://127.0.0.1:9999", "garbage", "file://127.0.0.1", "http://127.0.0.1:5006/path", "http://user@127.0.0.1:5006", "http://127.0.0.1:5006?x", "http://127.0.0.1:5006#x", "http://127.0.0.1:5006\\@evil.com"].map((origin) => ({ origin })),
      { origin: ["http://127.0.0.1:5006", "http://evil.com"] },
      ...["cross-site", "same-site", "Same-Origin", "", "same-origin,none"].map((site) => ({ "sec-fetch-site": site })),
      { "sec-fetch-site": ["same-origin", "none"] },
      { origin: "http://evil.com", "sec-fetch-site": "same-origin" },
    ];
    for (const extra of headers) {
      const response = await app.inject({ method: "POST", url: "/api/v2/tasks", headers: { host: "127.0.0.1:5006", ...version, ...extra }, payload: { title: "forbidden" } });
      expect(response.statusCode, JSON.stringify(extra)).toBe(403);
      // Unversioned retired routes and invalid multipart must also fail at the trust hook.
      expect((await app.inject({ method: "POST", url: "/api/pieces", headers: { host: "127.0.0.1:5006", "content-type": "multipart/form-data", ...extra }, payload: "invalid multipart" })).statusCode).toBe(403);
    }
    for (const method of ["PUT", "PATCH", "DELETE", "TRACE"] as const)
      expect((await app.inject({ method, url: "/api/v2/tasks", headers: { ...version, "sec-fetch-site": "cross-site" } })).statusCode).toBe(403);
    expect(await db.queryOne("SELECT COUNT(*) AS n FROM dbo.tasks;")).toEqual({ n: 0 });
    expect(await db.queryOne("SELECT COUNT(*) AS n FROM dbo.task_events;")).toEqual({ n: 0 });
    expect(await db.queryOne("SELECT COUNT(*) AS n FROM dbo.pieces;")).toEqual({ n: 0 });
    expect(await db.queryOne("SELECT COUNT(*) AS n FROM dbo.media_assets;")).toEqual({ n: 0 });
  });

  it("accepts same-origin and non-browser mutations, including default ports", async () => {
    const { app } = await fixture();
    const headers = [
      { host: "127.0.0.1:5006" },
      { host: "127.0.0.1:5006", origin: "http://127.0.0.1:5006", "sec-fetch-site": "same-origin" },
      { host: "LOCALHOST:5006", origin: "http://localhost:5006", "sec-fetch-site": "none" },
      { host: "localhost", origin: "http://localhost:80" },
      { host: "localhost:80", origin: "http://localhost" },
      { host: "localhost", origin: "https://localhost:443" },
      { host: "[::1]:5006", origin: "http://[::1]:5006" },
    ];
    for (const extra of headers)
      expect((await app.inject({ method: "POST", url: "/api/v2/tasks", headers: { ...version, ...extra }, payload: { title: "accepted" } })).statusCode, JSON.stringify(extra)).toBe(201);
    expect((await app.inject({ method: "POST", url: "/api/v2/tasks", headers: { ...version, host: "localhost", origin: "http://localhost:5006" }, payload: { title: "wrong port" } })).statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: "/api/v2/health", headers: { origin: "null", "sec-fetch-site": "cross-site" } })).statusCode).toBe(200);
  });
});

describe("desktop token authentication", () => {
  const desktopToken = "desktop-secret-token";
  const authenticated = { "x-cadence-desktop-token": desktopToken };

  it("rejects missing, invalid and duplicate tokens on all normalized API paths before retirement or parsing", async () => {
    const { app, db } = await fixture({}, undefined, { desktopToken });
    const invalidTokens = [
      undefined, "", "short", `${desktopToken}-long`, "x".repeat(desktopToken.length),
      // Same JS character count, different UTF-8 byte count.
      "é".repeat(desktopToken.length),
      [desktopToken, desktopToken],
    ];
    for (const url of ["/api/v2/health", "/api/v2/tasks", "/api/legacy", "/api/v2/%74asks", "/API/v2/tasks", "/api//v2/tasks", "/api%2fv2/tasks", "/api"]) {
      for (const method of ["GET", "POST"] as const) {
        for (const token of invalidTokens) {
          const response = await app.inject({
            method, url,
            headers: { ...version, ...(token === undefined ? {} : { "x-cadence-desktop-token": token }) },
          });
          expect(response.statusCode, `${method} ${url} token=${JSON.stringify(token)}`).toBe(401);
          expect(response.json()).toEqual({ error: "Unauthorized" });
        }
      }
    }
    // Authentication precedes both retirement and body parsing.
    for (const headers of [{}, authenticated]) {
      const response = await app.inject({
        method: "POST", url: "/api/v2/tasks",
        headers: { ...headers, "content-type": "application/json" }, payload: "invalid JSON",
      });
      expect(response.statusCode).toBe("x-cadence-desktop-token" in headers ? 410 : 401);
    }
    expect(await db.queryOne("SELECT COUNT(*) AS n FROM dbo.tasks;")).toEqual({ n: 0 });
    expect(await db.queryOne("SELECT COUNT(*) AS n FROM dbo.task_events;")).toEqual({ n: 0 });
    expect((await app.inject("/")).statusCode).toBe(200);
    expect((await app.inject("/apiary")).statusCode).not.toBe(401);
  });

  it("keeps host, fetch metadata, origin and malformed-path checks before token authentication", async () => {
    const { app } = await fixture({}, undefined, { desktopToken });
    for (const headers of [
      { host: "evil.com" }, { "sec-fetch-site": "cross-site" }, { origin: "http://evil.com" },
    ]) {
      expect((await app.inject({ method: "POST", url: "/api/v2/tasks", headers })).statusCode).toBe(403);
    }
    expect((await app.inject("/api/v2/%ZZ")).statusCode).toBe(400);
  });

  it("honors cfg.desktopToken and explicit token overrides", async () => {
    const configured = await fixture({}, undefined, { cfgDesktopToken: desktopToken });
    expect((await configured.app.inject("/api/v2/health")).statusCode).toBe(401);
    expect((await configured.app.inject({ url: "/api/v2/health", headers: authenticated })).statusCode).toBe(200);
    const overridden = await fixture({}, undefined, { cfgDesktopToken: "old-token", desktopToken });
    expect((await overridden.app.inject({ url: "/api/v2/health", headers: { "x-cadence-desktop-token": "old-token" } })).statusCode).toBe(401);
    expect((await overridden.app.inject({ url: "/api/v2/health", headers: authenticated })).statusCode).toBe(200);
  });

  it("rejects empty configured or explicit tokens at startup", async () => {
    await expect(fixture({}, undefined, { desktopToken: "" })).rejects.toThrow("desktopToken must be non-empty");
    await expect(fixture({}, undefined, { cfgDesktopToken: "" })).rejects.toThrow("desktopToken must be non-empty");
    await expect(fixture({}, undefined, { cfgDesktopToken: desktopToken, desktopToken: "" })).rejects.toThrow("desktopToken must be non-empty");
  });

  it("accepts authenticated desktop reads and writes on an ephemeral port and rejects duplicate wire headers", async () => {
    const { app } = await fixture({}, 0, { desktopToken });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    if (!address || typeof address === "string") throw new Error("Missing listening address");
    const base = `http://127.0.0.1:${address.port}`;
    const health = await fetch(`${base}/api/v2/health`, { headers: authenticated });
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true, version: 2 });
    const created = await fetch(`${base}/api/v2/tasks`, {
      method: "POST",
      headers: { ...authenticated, ...version, origin: base, "sec-fetch-site": "same-origin", "content-type": "application/json" },
      body: JSON.stringify({ title: "desktop task" }),
    });
    expect(created.status).toBe(201);
    const task = await created.json();
    const tasks = await fetch(`${base}/api/v2/tasks`, { headers: authenticated });
    expect(tasks.status).toBe(200);
    expect(await tasks.json()).toEqual([task]);
    const status = await new Promise<number>((resolve, reject) => {
      const socket = createConnection({ host: "127.0.0.1", port: address.port }, () => {
        socket.write(`GET /api/v2/health HTTP/1.1\r\nHost: 127.0.0.1:${address.port}\r\nX-Cadence-Desktop-Token: ${desktopToken}\r\nx-cadence-desktop-token: ${desktopToken}\r\nConnection: close\r\n\r\n`);
      });
      let response = "";
      socket.on("data", (chunk) => { response += chunk.toString(); });
      socket.on("error", reject);
      socket.on("end", () => resolve(Number(response.split(" ")[1])));
    });
    expect(status).toBe(401);
  });
});

describe("HTTP error contracts", () => {
  it("hides unexpected errors and preserves explicit 4xx statuses/messages", async () => {
    const { app } = await fixture();
    const errors = [
      new Error("private crash detail"), new TypeError("private type detail"),
      new SyntaxError("private syntax detail"),
      Object.assign(new Error("private filesystem path"), { code: "ENOENT" }),
      new HttpError(503, "private backend detail"),
      ...[400, 404, 409, 410, 413, 415, 422].map((status) => new HttpError(status, `public ${status}`)),
      Object.assign(new Error("multipart size"), { statusCode: 413 }),
    ];
    errors.forEach((error, index) => app.get(`/error-${index}`, async () => { throw error; }));
    for (const [index, error] of errors.entries()) {
      const response = await app.inject(`/error-${index}`);
      const status = "statusCode" in error ? Number(error.statusCode) : 500;
      const expected = status < 500 ? status : 500;
      expect(response.statusCode).toBe(expected);
      expect(response.json()).toEqual({ error: expected === 500 ? "Internal server error" : error.message });
    }
  });

  it("hides real SQL Server failures and unexpected service failures", async () => {
    const { app, db, piano } = await fixture();
    vi.spyOn(piano, "create").mockRejectedValueOnce(new Error("secret storage path"));
    const response = await app.inject({ method: "POST", url: "/api/v2/pieces", headers: version, payload: { title: "valid" } });
    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ error: "Internal server error" });
    await db.execute("DROP TABLE dbo.task_events; DROP TABLE dbo.tasks;");
    const sqlErr = await app.inject("/api/v2/tasks");
    expect(sqlErr.statusCode).toBe(500);
    expect(sqlErr.json()).toEqual({ error: "Internal server error" });
  });

  it("preserves actual validation, domain, missing-resource, conflict and retirement contracts", async () => {
    const { app, piano } = await fixture();
    const post = (url: string, payload: object) => app.inject({ method: "POST", url, headers: version, payload });
    const invalid = await post("/api/v2/tasks", {});
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error).toContain("title");
    const past = await post("/api/v2/tasks", { title: "past", plannedDate: "2000-01-01" });
    expect(past.statusCode).toBe(400);
    expect(past.json()).toEqual({ error: "Past days cannot be edited" });
    const sheet = await post("/api/v2/pieces", { title: "no sheet" });
    expect(sheet.statusCode).toBe(400);
    expect(sheet.json()).toEqual({ error: "Attach PDF, MusicXML/MXL, or a score image before adding a piece" });
    const piece = await piano.create("score", { filename: "score.musicxml", data: score });
    const preview = await post(`/api/v2/pieces/${piece.id}/previews`, { pages: [1] });
    expect(preview.statusCode).toBe(400);
    expect(preview.json()).toEqual({ error: "Invalid preview pages" });
    const missing = await app.inject(`/api/v2/pieces/${randomUUID()}`);
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual({ error: "Piece not found" });
    const conflict = await app.inject({ method: "PUT", url: `/api/v2/points/${randomUUID()}`, headers: version, payload: { text: "point", category: "Timing & Rhythm", facet: "timing", version: 1 } });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json()).toEqual({ error: "Point changed; reload before editing" });
    const retired = await app.inject({ method: "POST", url: "/api/v2/tasks", payload: {} });
    expect(retired.statusCode).toBe(410);
    expect(retired.json()).toEqual({ error: "This client is retired. Reload Cadence v2." });
    const invalidTake = await app.inject({ method: "POST",
      url: `/api/v2/pieces/${piece.id}/takes`,
      headers: { ...version, "content-type": "multipart/form-data; boundary=take" },
      payload: Buffer.from('--take\r\nContent-Disposition: form-data; name="file"; filename="bad.mid"\r\nContent-Type: audio/midi\r\n\r\ninvalid MIDI\r\n--take--\r\n'),
    });
    expect(invalidTake.statusCode).toBe(422);
    expect(invalidTake.json()).toEqual({ error: "Invalid MIDI header" });
    const week = await post("/api/v2/reports", { weekStart: "invalid" });
    expect(week.statusCode).toBe(400);
    expect(week.json()).toEqual({ error: "Week must start on Saturday" });
  });
});
