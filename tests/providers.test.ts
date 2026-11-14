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
it.each(["codex", "antigravity", "opencode"] as const)(
  "preserves a large UTF-8 prompt with bounded argv and structured output for %s",
  async (name) => {
    const dir = await mkdtemp(join(tmpdir(), "cadence-large-prompt-"));
    clean.push(() => rm(dir, { recursive: true, force: true }));
    const command = join(dir, name), log = join(dir, "payload.json");
    const prompt = "Score evidence: مرحبا بالعالم\n".repeat(12_000) + "END OF EVIDENCE";
    expect(Buffer.byteLength(prompt)).toBeGreaterThanOrEqual(200 * 1024);
    await writeFile(command, `#!/usr/bin/node
const fs = require('fs');
const args = process.argv.slice(2), name = ${JSON.stringify(name)};
const file = name === 'opencode' ? args[args.indexOf('--file') + 1] : undefined;
const payload = file ? fs.readFileSync(file, 'utf8') : fs.readFileSync(0, 'utf8');
const schemaFile = name === 'codex' ? args[args.indexOf('--output-schema') + 1] : args[args.indexOf('--json-schema') + 1];
const schema = file ? JSON.parse(payload.split('Return JSON matching this schema: ').at(-1)) : JSON.parse(fs.readFileSync(schemaFile, 'utf8'));
fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify({args, payload, file, mode: file ? fs.statSync(file).mode & 0o777 : null, schema, cwd: process.cwd()}));
const result = {summary:'نتيجة كاملة', score:7};
if (name === 'codex') fs.writeFileSync(args[args.indexOf('-o') + 1], JSON.stringify(result));
else if (name === 'antigravity') console.log(JSON.stringify({structured_output:result}));
else console.log(JSON.stringify({type:'text',part:{type:'text',text:JSON.stringify(result)}}));
`, { mode: 0o700 });
    const provider = new CliProvider(name, command);
    provider.readiness = { installed: true, configured: true, capable: true, lastRun: null };
    expect(await provider.run(prompt, z.object({ summary: z.string(), score: z.number() })))
      .toEqual({ summary: "نتيجة كاملة", score: 7 });
    const record = JSON.parse(await readFile(log, "utf8"));
    expect(record.args.every((arg: string) => Buffer.byteLength(arg) < 4096)).toBe(true);
    expect(Buffer.byteLength(record.args.join("\0"))).toBeLessThan(8192);
    expect(record.schema).toMatchObject({
      type: "object", required: ["summary", "score"], additionalProperties: false,
    });
    if (name === "opencode") {
      expect(record.payload).toBe(`${prompt}\nReturn JSON matching this schema: ${JSON.stringify(record.schema)}`);
      expect(record.file).toBe(join(record.cwd, "prompt.md"));
      expect(record.mode).toBe(0o600);
    } else {
      expect(record.payload).toBe(prompt);
      if (name === "codex") expect(record.args.slice(-2)).toEqual(["--", "-"]);
      else expect(record.args.slice(0, 2)).toEqual(["-p", "--output-format"]);
    }
    await expect(access(record.cwd)).rejects.toThrow();
    // Returning valid JSON is insufficient: the adapter must enforce the schema.
    await expect(provider.run(prompt, z.object({ score: z.string() }))).rejects.toThrow();
    expect(provider.readiness.lastRun?.ok).toBe(false);
  },
);

it("preserves Arabic UTF-8 split across stdout and stderr chunks at the exact byte limit", async () => {
  const stdout = JSON.stringify({ summary: "مرحبا بالعالم" });
  const stderr = "دليل التقييم";
  const script = `
const out = Buffer.from(${JSON.stringify(stdout)}), err = Buffer.from(${JSON.stringify(stderr)});
let i = 0;
function emit() {
  if (i < out.length) process.stdout.write(out.subarray(i, i + 1));
  if (i < err.length) process.stderr.write(err.subarray(i, i + 1));
  if (++i < Math.max(out.length, err.length)) setTimeout(emit, 10);
}
emit();`;
  const maxBytes = Buffer.byteLength(stdout) + Buffer.byteLength(stderr);
  const result = await runProcess(process.execPath, ["-e", script], { maxBytes });
  expect(result).toEqual({ stdout, stderr });
  expect(extractJson(result.stdout)).toEqual({ summary: "مرحبا بالعالم" });
  await expect(runProcess(process.execPath, ["-e", script], { maxBytes: maxBytes - 1 }))
    .rejects.toThrow("output limit exceeded");
});

it("flushes incomplete UTF-8 sequences when streams finish", async () => {
  const result = await runProcess(process.execPath, ["-e", `
process.stdout.write(Buffer.from([0xd9]));
process.stderr.write(Buffer.from([0xd8]));`]);
  expect(result).toEqual({ stdout: "\uFFFD", stderr: "\uFFFD" });
});

it.each(["stdout", "stderr"])("enforces the default byte limit on %s", async (stream) => {
  await expect(runProcess(process.execPath, ["-e", `
process.${stream}.write(Buffer.alloc(4_000_001, 'a'));
setInterval(() => {}, 1000);`]))
    .rejects.toThrow("output limit exceeded");
});

it("handles early stdin closure with a large pending input and a successful exit", async () => {
  const result = await runProcess(process.execPath, ["-e", `
require('fs').closeSync(0);
setTimeout(() => console.log('finished'), 50);`], { input: "x".repeat(8_000_000) });
  expect(result.stdout).toBe("finished\n");
});

it("preserves nonzero exit errors after early stdin closure", async () => {
  await expect(runProcess(process.execPath, ["-e", `
require('fs').closeSync(0);
setTimeout(() => { console.error('rejected input'); process.exit(3); }, 50);`], {
    input: "x".repeat(8_000_000),
  })).rejects.toThrow("exited 3: rejected input");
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
