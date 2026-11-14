import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, writeFile, mkdir, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CliProvider, resolveOpenCode } from "../server/providers/index.js";
import { runProcess } from "../server/providers/process.js";
import { z } from "zod";
const dirs: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});
it("resolves OpenCode override, home fallback and PATH, probes configured credentials and honors explicit empty override", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cadence-opencode-"));
  dirs.push(dir);
  await mkdir(join(dir, ".opencode/bin"), { recursive: true });
  const command = join(dir, ".opencode/bin/opencode");
  expect(resolveOpenCode({}, dir)).toBe("opencode");
  await writeFile(
    command,
    '#!/bin/sh\nif [ "$1" = "run" ] && [ "$2" = "--help" ]; then echo "--format --standalone --file"; elif [ "$1" = "auth" ]; then echo "1 credential: oauth connected"; else echo \'{"type":"text","part":{"type":"text","text":"{\\"ok\\":true}"}}\'; fi\n',
    { mode: 0o700 },
  );
  expect(resolveOpenCode({}, dir)).toBe(command);
  expect(
    resolveOpenCode({ CADENCE_OPENCODE_BIN: "/custom/opencode" }, dir),
  ).toBe("/custom/opencode");
  vi.stubEnv("CADENCE_CONFIGURED_PROVIDERS", undefined);
  const provider = new CliProvider("opencode", command);
  expect(await provider.probe()).toMatchObject({
    installed: true,
    capable: true,
    configured: true,
  });
  expect(await provider.run("Test", z.object({ ok: z.boolean() }))).toEqual({
    ok: true,
  });
  vi.stubEnv("CADENCE_CONFIGURED_PROVIDERS", "");
  expect((await provider.probe()).configured).toBe(false);
});
it("detects logged-in Codex and available agy models with supported flags", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cadence-login-"));
  dirs.push(dir);
  vi.stubEnv("CADENCE_CONFIGURED_PROVIDERS", undefined);
  for (const name of ["codex", "antigravity"] as const) {
    const command = join(dir, name);
    await writeFile(
      command,
      `#!/bin/sh\nif [ "$1" = "login" ]; then echo "Logged in"; elif [ "$1" = "models" ]; then echo "Available model: teacher"; else echo "--image --skip-git-repo-check --ephemeral --sandbox --add-dir --output-schema --output-last-message --output-format --json-schema --mode --disable-slash-commands"; fi\n`,
      { mode: 0o700 },
    );
    expect(await new CliProvider(name, command).probe()).toMatchObject({
      installed: true,
      configured: true,
      capable: true,
    });
  }
});
it("runs Antigravity with structured output in plan sandbox mode and records failures", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cadence-agy-"));
  dirs.push(dir);
  const command = join(dir, "agy"),
    log = join(dir, "args");
  await writeFile(
    command,
    `#!/usr/bin/node\nconst fs=require('fs');fs.writeFileSync(${JSON.stringify(log)},JSON.stringify(process.argv.slice(2)));console.log(JSON.stringify({structured_output:{ok:true}}));`,
    { mode: 0o700 },
  );
  const p = new CliProvider("antigravity", command);
  p.readiness = {
    installed: true,
    capable: true,
    configured: true,
    lastRun: null,
  };
  expect(await p.run("Practice", z.object({ ok: z.boolean() }))).toEqual({
    ok: true,
  });
  const args = JSON.parse(await readFile(log, "utf8"));
  for (const flag of [
    "--mode",
    "plan",
    "--sandbox",
    "--json-schema",
    "--disable-slash-commands",
  ])
    expect(args).toContain(flag);
  p.command = "/nonexistent/cadence-provider";
  await expect(p.run("fail", z.object({ ok: z.boolean() }))).rejects.toThrow();
  expect(p.readiness.lastRun?.ok).toBe(false);
});
it("kills a SIGTERM-resistant detached process group after stdin closes and timeout expires", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cadence-group-"));
  dirs.push(dir);
  const file = join(dir, "pid");
  await expect(
    runProcess(
      process.execPath,
      [
        "-e",
        `const {spawn}=require('child_process');const fs=require('fs');fs.closeSync(0);process.on('SIGTERM',()=>{});const c=spawn(process.execPath,['-e',"process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"],{stdio:'ignore'});fs.writeFileSync(${JSON.stringify(file)},JSON.stringify([process.pid,c.pid]));setInterval(()=>{},1000);`,
      ],
      { timeoutMs: 300, input: "x".repeat(8_000_000) },
    ),
  ).rejects.toThrow("timed out");
  const pids: number[] = JSON.parse(await readFile(file, "utf8"));
  for (const pid of pids) {
    try {
      const stat = await readFile(`/proc/${pid}/stat`, "utf8");
      expect(stat.split(" ")[2]).toBe("Z");
    } catch (e) {
      expect((e as NodeJS.ErrnoException).code).toBe("ENOENT");
    }
  }
});
it.each([
  ["No authenticated integrations", "opencode/beam-free", true],
  ["No authenticated integrations", "", false],
  ["No authenticated integrations", "No models available", false],
  ["No authenticated integrations", "Error: models unavailable", false],
  ["1 credential: oauth connected", "", true],
])("detects OpenCode readiness from auth %s and models %s", async (auth, models, configured) => {
  const dir = await mkdtemp(join(tmpdir(), "cadence-opencode-models-"));
  dirs.push(dir);
  vi.stubEnv("CADENCE_CONFIGURED_PROVIDERS", undefined);
  const command = join(dir, "opencode");
  await writeFile(command,
    `#!/usr/bin/node
const args = process.argv.slice(2);
if (args[0] === "run") console.log("--format --standalone --file");
else if (args[0] === "auth") console.log(${JSON.stringify(auth)});
else if (args[0] === "models") console.log(${JSON.stringify(models)});
`, { mode: 0o700 });
  expect(await new CliProvider("opencode", command).probe()).toMatchObject({
    installed: true, capable: true, configured,
  });
});

it.each(["--format --file", "--format --standalone"])("rejects OpenCode installations with incomplete flags: %s", async (flags) => {
  const dir = await mkdtemp(join(tmpdir(), "cadence-opencode-legacy-"));
  dirs.push(dir);
  const command = join(dir, "opencode");
  await writeFile(command, `#!/bin/sh\necho "${flags}"\n`, { mode: 0o700 });
  vi.stubEnv("CADENCE_CONFIGURED_PROVIDERS", "opencode");
  const provider = new CliProvider("opencode", command);
  expect(await provider.probe()).toMatchObject({
    installed: true, configured: true, capable: false,
    error: "Installed CLI is missing required flags",
  });
  await expect(provider.run("Test", z.object({ ok: z.boolean() })))
    .rejects.toThrow("opencode unavailable or unconfigured");
});

it("overrides inherited OpenCode configuration for probing and standalone runs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cadence-opencode-policy-"));
  dirs.push(dir);
  const command = join(dir, "opencode"), log = join(dir, "calls.jsonl");
  vi.stubEnv("CADENCE_CONFIGURED_PROVIDERS", undefined);
  vi.stubEnv("OPENCODE_PERMISSION", '{"*":"allow"}');
  vi.stubEnv("OPENCODE_CONFIG", "/inherited/permissive.json");
  vi.stubEnv("OPENCODE_CONFIG_CONTENT", '{"permission":{"*":"allow"}}');
  vi.stubEnv("OPENCODE_CONFIG_DIR", "/inherited/config");
  vi.stubEnv("OPENCODE_DISABLE_PROJECT_CONFIG", "false");
  await writeFile(command, `#!/usr/bin/node
const fs = require('fs');
const args = process.argv.slice(2), env = process.env;
const config = env.OPENCODE_CONFIG ? JSON.parse(fs.readFileSync(env.OPENCODE_CONFIG, 'utf8')) : null;
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({args, env, config, cwd:process.cwd()}) + '\\n');
if (args.includes('--help')) console.log('--format --standalone --file');
else if (args[0] === 'auth') console.log('No authenticated integrations');
else if (args[0] === 'models') console.log('opencode/beam-free');
else {
  console.log(JSON.stringify({type:'text',part:{type:'text',text:JSON.stringify({ok:true})}}));
  console.log(JSON.stringify({type:'step_finish'}));
}
`, { mode: 0o700 });
  const provider = new CliProvider("opencode", command);
  expect(await provider.probe()).toMatchObject({ capable: true, configured: true });
  expect(await provider.run("Test", z.object({ ok: z.boolean() }))).toEqual({ ok: true });
  const calls = (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  expect(calls).toHaveLength(4);
  for (const call of calls) {
    expect(call.args).not.toContain("--auto");
    expect(JSON.parse(call.env.OPENCODE_PERMISSION)).toEqual({ "*": "deny" });
    expect(JSON.parse(call.env.OPENCODE_CONFIG_CONTENT)).toEqual({ permission: { "*": "deny" } });
    expect(call.env.OPENCODE_CONFIG_DIR).toBeUndefined();
    expect(call.env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe("true");
    expect(call.env.PATH).toBe(process.env.PATH);
    expect(call.env.HOME).toBe(process.env.HOME);
  }
  for (const call of calls.slice(0, -1)) expect(call.env.OPENCODE_CONFIG).toBeUndefined();
  const run = calls.at(-1);
  expect(run.args.slice(0, 4)).toEqual(["run", "--standalone", "--format", "json"]);
  expect(run.env.OPENCODE_CONFIG).toBe(join(run.cwd, "opencode.json"));
  expect(run.config).toEqual({ $schema: "https://opencode.ai/config.json", permission: { "*": "deny" } });
  expect(process.env.OPENCODE_PERMISSION).toBe('{"*":"allow"}');
  expect(process.env.OPENCODE_CONFIG).toBe("/inherited/permissive.json");
});
