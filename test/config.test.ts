import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig, resolveConfigPath } from "../src/config/config.js";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "smcp-cfg-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("resolveConfigPath", () => {
  it("resolves --config pointing at a repo folder to .simple-mcp/config.toml", () => {
    const resolved = resolveConfigPath(dir, { cwd: "/tmp", env: {} });
    expect(resolved).toBe(join(dir, ".simple-mcp", "config.toml"));
  });

  it("resolves --config pointing at a file directly", async () => {
    const file = join(dir, "custom.toml");
    await writeFile(file, "version = 1\n[servers]\n");
    const resolved = resolveConfigPath(file, { cwd: "/tmp", env: {} });
    expect(resolved).toBe(file);
  });

  it("falls back to SIMPLE_MCP_CONFIG (folder or file) when --config is omitted", async () => {
    expect(resolveConfigPath(undefined, { cwd: "/tmp", env: { SIMPLE_MCP_CONFIG: dir } })).toBe(
      join(dir, ".simple-mcp", "config.toml"),
    );

    const file = join(dir, "env.toml");
    await writeFile(file, "version = 1\n[servers]\n");
    expect(resolveConfigPath(undefined, { cwd: "/tmp", env: { SIMPLE_MCP_CONFIG: file } })).toBe(
      file,
    );
  });

  it("prefers --config over SIMPLE_MCP_CONFIG", async () => {
    const file = join(dir, "explicit.toml");
    await writeFile(file, "version = 1\n[servers]\n");
    const resolved = resolveConfigPath(file, {
      cwd: "/tmp",
      env: { SIMPLE_MCP_CONFIG: "/other/path" },
    });
    expect(resolved).toBe(file);
  });

  it("defaults to .simple-mcp/config.toml in the starting folder", () => {
    const resolved = resolveConfigPath(undefined, { cwd: dir, env: {} });
    expect(resolved).toBe(join(dir, ".simple-mcp", "config.toml"));
  });
});

describe("loadConfig", () => {
  it("loads a valid TOML config", async () => {
    await mkdir(join(dir, ".simple-mcp"), { recursive: true });
    const file = join(dir, ".simple-mcp", "config.toml");
    await writeFile(
      file,
      `
version = 1

[servers.demo]
default = "local"
description = "Demo server"

[servers.demo.profiles.local]
command = "echo"
args = ["hello"]
env = { FOO = "bar" }
`,
    );
    const cfg = await loadConfig(file);
    expect(cfg.version).toBe(1);
    expect(cfg.servers.demo?.default).toBe("local");
    expect(cfg.servers.demo?.profiles.local?.args).toEqual(["hello"]);
  });

  it("rejects unknown keys at top level, server level, and profile level", async () => {
    const topFile = join(dir, "top.toml");
    await writeFile(topFile, "version = 1\nextra = true\n[servers]\n");
    await expect(loadConfig(topFile)).rejects.toThrow(/extra|Unrecognized key/i);

    const srvFile = join(dir, "srv.toml");
    await writeFile(
      srvFile,
      `
version = 1
[servers.demo]
default = "a"
typo = 123
[servers.demo.profiles.a]
command = "echo"
`,
    );
    await expect(loadConfig(srvFile)).rejects.toThrow(/typo|Unrecognized key/i);

    const profFile = join(dir, "prof.toml");
    await writeFile(
      profFile,
      `
version = 1
[servers.demo]
default = "a"
[servers.demo.profiles.a]
command = "echo"
bogus = "x"
`,
    );
    await expect(loadConfig(profFile)).rejects.toThrow(/bogus|Unrecognized key/i);
  });
});
