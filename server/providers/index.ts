import { assertSignalOwned } from "../runtime-lock.js";
import { mkdtemp, writeFile, readFile, rm, access } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { z } from "zod";
import { runProcess, ProcessError } from "./process.js";

function openCodeEnv(baseEnv: NodeJS.ProcessEnv, configFile?: string): NodeJS.ProcessEnv {
  const env = { ...baseEnv };
  for (const key of [
    "OPENCODE_CONFIG",
    "OPENCODE_CONFIG_CONTENT",
    "OPENCODE_CONFIG_DIR",
    "OPENCODE_PERMISSION",
    "OPENCODE_DISABLE_PROJECT_CONFIG",
  ]) delete env[key];
  if (configFile) env.OPENCODE_CONFIG = configFile;
  env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ permission: { "*": "deny" } });
  env.OPENCODE_PERMISSION = JSON.stringify({ "*": "deny" });
  env.OPENCODE_DISABLE_PROJECT_CONFIG = "true";
  return env;
}
export type ProviderName = "codex" | "antigravity" | "opencode";
export interface Readiness {
  installed: boolean;
  configured: boolean;
  lastRun: { at: string; ok: boolean; error?: string } | null;
  capable: boolean;
  error?: string;
}
export class CliProvider {
  readiness: Readiness = {
    installed: false,
    configured: false,
    lastRun: null,
    capable: false,
  };
  constructor(
    public name: ProviderName,
    public command: string,
    private env: NodeJS.ProcessEnv = process.env,
  ) {}
  private inFlightProbe?: Promise<Readiness>;
  probe(signal?: AbortSignal): Promise<Readiness> {
    assertSignalOwned(signal);
    if (!this.inFlightProbe)
      this.inFlightProbe = this.probeNext(signal).finally(() => {
        this.inFlightProbe = undefined;
      });
    return this.inFlightProbe;
  }
  private async probeNext(signal?: AbortSignal): Promise<Readiness> {
    const next: Omit<Readiness, "lastRun"> = {
      installed: false,
      configured: false,
      capable: false,
    };
    try {
      const { stdout, stderr } = await runProcess(
        this.command,
        this.name === "codex"
          ? ["exec", "--help"]
          : this.name === "opencode"
            ? ["run", "--help"]
            : ["--help"],
        {
          timeoutMs: 10000,
          signal,
          env: this.name === "opencode" ? openCodeEnv(this.env) : this.env,
        },
      );
      next.installed = true;
      const help = stdout + stderr;
      const required =
        this.name === "codex"
          ? [
              "--image",
              "--skip-git-repo-check",
              "--ephemeral",
              "--sandbox",
              "--add-dir",
              "--output-schema",
              "--output-last-message",
            ]
          : this.name === "antigravity"
            ? [
                "--output-format",
                "--json-schema",
                "--mode",
                "--sandbox",
                "--add-dir",
                "--disable-slash-commands",
              ]
            : ["--format", "--standalone", "--file"];
      next.capable = required.every((flag) => help.includes(flag));
      if (!next.capable)
        next.error = "Installed CLI is missing required flags";
    } catch (e) {
      next.error = String(e);
    }
    assertSignalOwned(signal);
    const explicit = this.env.CADENCE_CONFIGURED_PROVIDERS;
    next.configured =
      explicit !== undefined
        ? explicit
            .split(",")
            .map((s) => s.trim())
            .includes(this.name)
        : await this.detectConfigured(next, signal);
    assertSignalOwned(signal);
    this.readiness = { ...next, lastRun: this.readiness.lastRun };
    return this.readiness;
  }
  private async detectConfigured(next: Omit<Readiness, "lastRun">, signal?: AbortSignal) {
    if (!next.installed || !next.capable) return false;
    try {
      if (this.name === "codex") {
        await runProcess(this.command, ["login", "status"], {
          timeoutMs: 10000,
          signal,
          env: this.env,
        });
        return true;
      }
      if (this.name === "opencode") {
        const auth = await runProcess(this.command, ["auth", "list"], {
          timeoutMs: 10000,
          signal,
          env: openCodeEnv(this.env),
        }).catch(() => null);
        const credentials = auth ? auth.stdout + auth.stderr : "";
        if (
          !/no (?:saved |authenticated )?(?:credentials|accounts|integrations)|0 credentials/i.test(
            credentials,
          ) &&
          /credential|oauth|api.key|logged.in|connected/i.test(credentials)
        )
          return true;
        const models = await runProcess(this.command, ["models"], {
          timeoutMs: 10000,
          signal,
          env: openCodeEnv(this.env),
        });
        return /^[\w.-]+\/[^\s]+$/m.test(models.stdout.trim());
      }
      // agy uses its desktop session; no separate CLI login command exists.
      const result = await runProcess(this.command, ["models"], {
        timeoutMs: 10000,
        signal,
        env: this.env,
      });
      return (
        !!result.stdout.trim() &&
        !/not logged|unauthorized|no models|login required/i.test(
          result.stdout + result.stderr,
        )
      );
    } catch {
      assertSignalOwned(signal);
      return false;
    }
  }
  async run<T>(
    prompt: string,
    schema: z.ZodType<T>,
    images: string[] = [],
    readDirs: string[] = [],
    signal?: AbortSignal,
  ): Promise<T> {
    assertSignalOwned(signal);
    if (
      !this.readiness.installed ||
      !this.readiness.configured ||
      !this.readiness.capable
    )
      throw new ProcessError(`${this.name} unavailable or unconfigured`);
    if (images.length && this.name !== "codex")
      throw new ProcessError("Visual inspection requires Codex");
    assertSignalOwned(signal);
    const cwd = await mkdtemp(join(tmpdir(), "cadence-provider-"));
    const schemaFile = join(cwd, "schema.json"),
      output = join(cwd, "result.json");
    try {
      assertSignalOwned(signal);
      await writeFile(
        schemaFile,
        JSON.stringify(strictSchema(z.toJSONSchema(schema))),
      );
      const dirs = [
        ...new Set([...readDirs, ...images.map((p) => dirname(p))]),
      ];
      let args: string[];
      let env: NodeJS.ProcessEnv = this.env;
      if (this.name === "codex")
        args = [
          "exec",
          "--skip-git-repo-check",
          "--ephemeral",
          "--sandbox",
          "read-only",
          ...dirs.flatMap((d) => ["--add-dir", d]),
          "--output-schema",
          schemaFile,
          "-o",
          output,
          ...images.flatMap((i) => ["-i", i]),
          "--",
          "-",
        ];
      else if (this.name === "antigravity")
        args = [
          "-p",
          "--output-format",
          "json",
          "--json-schema",
          schemaFile,
          "--mode",
          "plan",
          "--disable-slash-commands",
          "--sandbox",
          ...dirs.flatMap((d) => ["--add-dir", d]),
        ];
      else {
        const configFile = join(cwd, "opencode.json");
        const promptFile = join(cwd, "prompt.md");
        assertSignalOwned(signal);
        await writeFile(
          promptFile,
          `${prompt}\nReturn JSON matching this schema: ${JSON.stringify(strictSchema(z.toJSONSchema(schema)))}`,
          { mode: 0o600 },
        );
        assertSignalOwned(signal);
        await writeFile(
          configFile,
          JSON.stringify({
            $schema: "https://opencode.ai/config.json",
            permission: { "*": "deny" },
          }),
          { mode: 0o600 },
        );
        env = openCodeEnv(this.env, configFile);
        args = [
          "run",
          "--standalone",
          "--format",
          "json",
          "--file",
          promptFile,
          "Follow the instructions in the attached prompt.md and return the requested JSON.",
        ];
      }
      const result = await runProcess(this.command, args, {
        cwd,
        timeoutMs: 180000,
        signal,
        env,
        input: this.name === "opencode" ? undefined : prompt,
      });
      assertSignalOwned(signal);
      let raw: unknown;
      if (this.name === "codex") {
        assertSignalOwned(signal);
        await access(output);
        assertSignalOwned(signal);
        raw = JSON.parse(await readFile(output, "utf8"));
      } else raw = extractJson(result.stdout);
      assertSignalOwned(signal);
      const parsed = schema.parse(raw);
      this.readiness.lastRun = { at: new Date().toISOString(), ok: true };
      return parsed;
    } catch (e) {
      this.readiness.lastRun = {
        at: new Date().toISOString(),
        ok: false,
        error: String(e),
      };
      throw e;
    } finally {
      if (!signal?.aborted) await rm(cwd, { recursive: true, force: true });
    }
  }
}
export function extractJson(text: string): unknown {
  try {
    const raw = JSON.parse(text);
    return unwrap(raw);
  } catch {}
  const lines = text.trim().split("\n");
  for (const line of lines.reverse()) {
    try {
      const value = unwrap(JSON.parse(line));
      if (value && typeof value === "object") return value;
      if (typeof value === "string") return JSON.parse(value);
    } catch {}
  }
  throw new ProcessError("CLI did not return valid structured JSON");
}
function unwrap(raw: any): any {
  if (raw?.type && raw?.part?.type !== "text")
    throw new ProcessError("Non-text provider event");
  if (typeof raw?.result === "string") return JSON.parse(raw.result);
  if (raw?.structured_output) return raw.structured_output;
  if (raw?.part?.type === "text") return JSON.parse(raw.part.text);
  if (typeof raw?.response === "string") return JSON.parse(raw.response);
  return raw;
}
export function resolveOpenCode(
  env: NodeJS.ProcessEnv = process.env,
  home = env.HOME ?? homedir(),
) {
  if (env.CADENCE_OPENCODE_BIN) return env.CADENCE_OPENCODE_BIN;
  const local = join(home, ".opencode/bin/opencode");
  return existsSync(local) ? local : "opencode";
}
export const createProviders = (env: NodeJS.ProcessEnv = process.env) => [
  new CliProvider("codex", "codex", env),
  new CliProvider("antigravity", "agy", env),
  new CliProvider("opencode", resolveOpenCode(env), env),
];
export async function transientRetry<T>(fn: () => Promise<T>) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (!(e instanceof ProcessError) || !e.transient || attempt >= 3) throw e;
      await new Promise((r) => setTimeout(r, 250 * 2 ** attempt));
    }
  }
}

function strictSchema(value: any): any {
  if (!value || typeof value !== "object") return value;
  if (value.type === "object" && value.properties) {
    const required = value.required ?? [];
    for (const [key, prop] of Object.entries(value.properties))
      if (!required.includes(key))
        value.properties[key] = { anyOf: [prop, { type: "null" }] };
    value.required = Object.keys(value.properties);
    value.additionalProperties = false;
  }
  for (const child of Object.values(value))
    if (Array.isArray(child)) child.forEach(strictSchema);
    else if (child && typeof child === "object") strictSchema(child);
  return value;
}
