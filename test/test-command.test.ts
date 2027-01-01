import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { stringify as stringifyToml } from "smol-toml";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fixtureArgs } from "./fixtures/node-args.js";

const run = promisify(execFile);
const root = fileURLToPath(new URL("..", import.meta.url));
const bin = join(root, "dist/cli/main.js");
const fixture = join(root, "test/fixtures/profile-server.ts");

const fixtureProfile = (...args: string[]) => ({
  command: process.execPath,
  args: fixtureArgs(fixture, ...args),
});

let dir: string;
let home: string;
let env: Record<string, string>;

type CliResult = { code: number; stdout: string; stderr: string };
const cli = async (...args: string[]): Promise<CliResult> => {
  try {
    const { stdout, stderr } = await run(process.execPath, [bin, ...args], { env, cwd: dir });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return { code: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
};

const writeGlobalConfig = async (servers: Record<string, unknown>) => {
  await mkdir(join(home, ".simple-mcp"), { recursive: true });
  await writeFile(
    join(home, ".simple-mcp", "config.toml"),
    stringifyToml({ version: 1, servers }),
    "utf8",
  );
};

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "smcp-test-"));
  home = join(dir, "home");
  env = {
    ...getDefaultEnvironment(),
    SIMPLE_MCP_HOME: home,
    SIMPLE_MCP_RUNTIME_DIR: join(dir, "run"),
    SIMPLE_MCP_CACHE_DIR: join(dir, "cache"),
  };
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("simple-mcp test", () => {
  it("starts every profile, reports tool counts, and refreshes the tool cache", async () => {
    await writeGlobalConfig({
      fx: {
        default: "a",
        profiles: { a: fixtureProfile("A"), b: fixtureProfile("B") },
      },
    });

    const res = await cli("test");
    expect(res.code, res.stderr).toBe(0);
    expect(res.stdout).toMatch(/^fx$/m);
    expect(res.stdout).toMatch(/✔ a \(default\) {2}\d+ tools? · [\d.]+s/);
    expect(res.stdout).toMatch(/✔ b {2}\d+ tools?/);
    expect(res.stdout).toContain("All 2 profiles started, listed tools, and stopped.");
    expect(res.stdout).not.toContain("\u001b[");
    expect(await readdir(join(dir, "cache"))).toHaveLength(2);
  }, 30_000);

  it("exits non-zero and explains which profile failed, while still testing the others", async () => {
    await writeGlobalConfig({
      fx: {
        default: "good",
        profiles: { good: fixtureProfile("A"), broken: fixtureProfile("B", "--fail") },
      },
    });

    const res = await cli("test", "fx");
    expect(res.code).toBe(1);
    expect(res.stdout).toMatch(/✔ good \(default\)/);
    expect(res.stdout).toMatch(/✘ broken {2}failed after/);
    expect(res.stdout).toContain("1 of 2 profiles failed.");
  }, 30_000);

  it("reports a missing command as a failure instead of crashing", async () => {
    await writeGlobalConfig({
      fx: { default: "x", profiles: { x: { command: "simple-mcp-no-such-command-xyz" } } },
    });

    const res = await cli("test", "fx", "--json");
    expect(res.code).toBe(1);
    const results = JSON.parse(res.stdout);
    expect(results).toEqual([
      expect.objectContaining({ server: "fx", profile: "x", default: true, ok: false }),
    ]);
    expect(results[0].error).toEqual(expect.any(String));
  }, 30_000);

  it("--profile tests only that profile and --json is machine-readable", async () => {
    await writeGlobalConfig({
      fx: {
        default: "a",
        profiles: { a: fixtureProfile("A"), b: fixtureProfile("B", "--fail") },
      },
    });

    const res = await cli("test", "fx", "--profile", "a", "--json");
    expect(res.code, res.stderr).toBe(0);
    expect(res.stdout).not.toContain("\u001b[");
    const results = JSON.parse(res.stdout);
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ server: "fx", profile: "a", ok: true });
    expect(results[0].toolCount).toBeGreaterThan(0);
  }, 30_000);

  it("rejects unknown servers and profiles with the available names", async () => {
    await writeGlobalConfig({ fx: { default: "a", profiles: { a: fixtureProfile("A") } } });

    const badServer = await cli("test", "nope");
    expect(badServer.code).not.toBe(0);
    expect(badServer.stderr).toContain('Unknown server "nope" (servers: fx)');
    // Plain message for people, not a Node stack trace.
    expect(badServer.stderr).not.toMatch(/\n\s+at /);

    const badProfile = await cli("test", "fx", "--profile", "zzz");
    expect(badProfile.code).not.toBe(0);
    expect(badProfile.stderr).toContain("profiles: a");
  }, 30_000);

  it("shows descriptions and where each setting's value came from, and nudges about missing docs", async () => {
    await writeGlobalConfig({
      fx: {
        default: "a",
        description: "Fixture server",
        settings: { port: { type: "integer", env: "FX_PORT", default: "10350" } },
        profiles: {
          a: { ...fixtureProfile("A"), description: "Profile A", env: { P: "${settings.port}" } },
          b: fixtureProfile("B"),
        },
      },
    });

    env.FX_PORT = "10351";
    const res = await cli("test", "--tools");
    expect(res.code, res.stderr).toBe(0);
    expect(res.stdout).toContain("fx — Fixture server");
    expect(res.stdout).toContain("settings: port=10351 from FX_PORT in the shell environment");
    expect(res.stdout).toContain("✔ a (default) — Profile A");
    expect(res.stdout).toMatch(/^ {6}whoami$/m);
    expect(res.stdout).toContain("Tip: add a description to fx/b.");
  }, 30_000);

  it("explains a bad setting value for a person: which variable, where it came from, what to run", async () => {
    await writeGlobalConfig({
      fx: {
        default: "a",
        settings: { port: { type: "integer", env: "FX_PORT", default: "10350" } },
        profiles: { a: { ...fixtureProfile("A"), env: { P: "${settings.port}" } } },
      },
    });

    env.FX_PORT = "abc";
    const res = await cli("test", "fx");
    expect(res.code).toBe(1);
    expect(res.stdout).toContain("The value comes from FX_PORT in the shell environment.");
    expect(res.stdout).toContain("(servers.fx.settings.port)");
    expect(res.stdout).toContain('"unset FX_PORT"');
    // The CLI talks to a person, so no agent-only guidance.
    expect(res.stdout).not.toContain("configure(");
    expect(res.stdout).not.toContain("ask the user");

    const json = JSON.parse((await cli("test", "fx", "--json")).stdout);
    expect(json[0]).toMatchObject({ ok: false, code: "invalid_setting" });
    expect(json[0].settings).toEqual([{ key: "port", secret: false, source: "env", value: "abc" }]);
  }, 30_000);
});
