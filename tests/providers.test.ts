import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, writeFile, readFile, rm, access } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import sharp from "sharp";
import { z } from "zod";
import { CliProvider, extractJson } from "../server/providers/index.js";
import { runProcess } from "../server/providers/process.js";
const clean: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const fn of clean.splice(0).reverse()) await fn();
});
it("passes images and strict output files to Codex in an isolated cwd", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cadence-cli-test-"));
  clean.push(() => rm(dir, { recursive: true, force: true }));
  const command = join(dir, "fake-codex"),
    log = join(dir, "args.json"),
    image = join(dir, "page.png");
  await writeFile(
    image,
    await sharp({
      create: { width: 2, height: 2, channels: 3, background: "#ffffff" },
    })
      .png()
      .toBuffer(),
  );
  await writeFile(
    command,
    `#!/usr/bin/node\nconst fs=require('fs');const args=process.argv.slice(2);fs.writeFileSync(${JSON.stringify(log)},JSON.stringify({args,cwd:process.cwd()}));fs.writeFileSync(args[args.indexOf('-o')+1],JSON.stringify({seen:true}));\n`,
    { mode: 0o700 },
  );
  const provider = new CliProvider("codex", command);
  provider.readiness = {
    installed: true,
    configured: true,
    capable: true,
    lastRun: null,
  };
  expect(
    await provider.run("Inspect the page", z.object({ seen: z.boolean() }), [
      image,
    ]),
  ).toEqual({ seen: true });
  const record = JSON.parse(await readFile(log, "utf8"));
  for (const flag of [
    "--skip-git-repo-check",
    "--ephemeral",
    "--sandbox",
    "--add-dir",
    "--output-schema",
    "-o",
    "-i",
  ])
    expect(record.args).toContain(flag);
  expect(record.args).toContain("read-only");
  expect(record.cwd).not.toBe(process.cwd());
  await expect(access(record.cwd)).rejects.toThrow();
  expect(provider.readiness.lastRun?.ok).toBe(true);
});
it("extracts structured text from OpenCode JSONL while ignoring terminal events", () => {
  expect(
    extractJson(
      '{"type":"text","part":{"type":"text","text":"{\\"summary\\":\\"ok\\"}"}}\n{"type":"step_finish"}',
    ),
  ).toEqual({ summary: "ok" });
});
it("terminates a timed-out detached process group", async () => {
  await expect(
    runProcess("/usr/bin/node", ["-e", "setInterval(()=>{},1000)"], {
      timeoutMs: 30,
    }),
  ).rejects.toThrow("timed out");
});
it.skipIf(process.env.CADENCE_RUN_CLI_INTEGRATION !== "1")(
  "performs live Codex image inspection with a strict schema",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "cadence-live-cli-"));
    clean.push(() => rm(dir, { recursive: true, force: true }));
    const image = join(dir, "page.png");
    await writeFile(
      image,
      await sharp({
        create: { width: 64, height: 64, channels: 3, background: "#ff0000" },
      })
        .png()
        .toBuffer(),
    );
    const provider = new CliProvider("codex", "codex");
    await provider.probe();
    provider.readiness.configured = true;
    const output = await provider.run(
      "Inspect the attached image. Return its dominant basic English color name, lowercase.",
      z.object({ color: z.string() }),
      [image],
    );
    expect(output.color).toContain("red");
  },
  210000,
);

const realOpenCode = "/home/omar/.opencode/bin/opencode";
it.skipIf(!existsSync(realOpenCode))(
  "enforces deny-all in real OpenCode agents using the provider's exact config and environment",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "cadence-opencode-effective-"));
    clean.push(() => rm(dir, { recursive: true, force: true }));
    const command = join(dir, "opencode-wrapper"), log = join(dir, "agents.json");
    const permissive = join(dir, "permissive.json");
    await writeFile(permissive, JSON.stringify({ permission: { "*": "allow" } }));
    vi.stubEnv("OPENCODE_CONFIG", permissive);
    vi.stubEnv("OPENCODE_CONFIG_CONTENT", '{"permission":{"*":"allow"}}');
    vi.stubEnv("OPENCODE_PERMISSION", '{"*":"allow"}');
    vi.stubEnv("OPENCODE_CONFIG_DIR", dir);
    vi.stubEnv("OPENCODE_DISABLE_PROJECT_CONFIG", "false");
    // Replace only the LLM request with an offline inspection, preserving the
    // exact cwd, config file and child environment that CliProvider supplies.
    await writeFile(command, `#!/usr/bin/node
const fs = require('fs'), {spawnSync} = require('child_process');
const args = process.argv.slice(2);
if (args[0] !== 'run' || !args.includes('--standalone') || args.includes('--auto')) process.exit(2);
const result = spawnSync(${JSON.stringify(realOpenCode)}, ['--standalone', 'debug', 'agents'], {
  cwd: process.cwd(), env: process.env, encoding: 'utf8', timeout: 20000, maxBuffer: 4000000,
});
if (result.error || result.status !== 0) {
  console.error(result.error || result.stderr);
  process.exit(1);
}
fs.writeFileSync(${JSON.stringify(log)}, result.stdout);
console.log(JSON.stringify({type:'text',part:{type:'text',text:JSON.stringify({ok:true})}}));
`, { mode: 0o700 });
    const provider = new CliProvider("opencode", command);
    provider.readiness = { installed: true, configured: true, capable: true, lastRun: null };
    expect(await provider.run("Test", z.object({ ok: z.boolean() }))).toEqual({ ok: true });
    const agents = JSON.parse(await readFile(log, "utf8"));
    expect(Array.isArray(agents)).toBe(true);
    expect(agents.length).toBeGreaterThan(0);
    for (const agent of agents) {
      const permissions = agent.permissions as { action: string; resource: string; effect: string }[];
      const lastWildcard = permissions.map(rule => rule.action === "*" && rule.resource === "*").lastIndexOf(true);
      expect(lastWildcard).toBeGreaterThanOrEqual(0);
      expect(permissions[lastWildcard]).toEqual({ action: "*", resource: "*", effect: "deny" });
      expect(permissions.slice(lastWildcard).every(rule => rule.effect === "deny")).toBe(true);
    }
  },
  30000,
);
