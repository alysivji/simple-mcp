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
    expect(res.stdout).toMatch(/✔ fx\/a \(default\): connected, \d+ tools? in [\d.]+s \(stopped\)/);
    expect(res.stdout).toMatch(/✔ fx\/b: connected/);
    expect(res.stdout).toContain("All 2 profiles connected.");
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
    expect(res.stdout).toMatch(/✔ fx\/good \(default\): connected/);
    expect(res.stdout).toMatch(/✘ fx\/broken: failed after/);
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
    expect(badServer.stderr).toContain('Unknown server "nope"');

    const badProfile = await cli("test", "fx", "--profile", "zzz");
    expect(badProfile.code).not.toBe(0);
    expect(badProfile.stderr).toContain("profiles: a");
  }, 30_000);
});
