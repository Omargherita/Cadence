import { afterEach, expect, it } from "vitest";
import { mkdtemp, writeFile, readFile, rm, access } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import sharp from "sharp";
import { z } from "zod";
import { CliProvider, extractJson } from "../server/providers/index.js";
import { runProcess } from "../server/providers/process.js";
const clean: (() => Promise<unknown>)[] = [];
afterEach(async () => {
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
