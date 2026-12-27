import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  discoverConfigPath,
  loadConfig,
  loadConfigLenient,
  resolveConfigPath,
} from "../src/config/config.js";
import { formatSetupError, missingEnvVarError } from "../src/config/errors.js";
import { generateConfigJsonSchema } from "../src/config/schema.js";

const root = fileURLToPath(new URL("..", import.meta.url));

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

  it("defaults to .simple-mcp/config.toml in the starting folder when not in a git repo", () => {
    const resolved = resolveConfigPath(undefined, { cwd: dir, env: {} });
    expect(resolved).toBe(join(dir, ".simple-mcp", "config.toml"));
  });

  it("finds .simple-mcp/config.toml at the repo root from the root and from a subfolder", async () => {
    const repo = join(dir, "repo");
    const sub = join(repo, "packages", "app", "src");
    await mkdir(join(repo, ".git"), { recursive: true });
    await mkdir(join(repo, ".simple-mcp"), { recursive: true });
    await mkdir(sub, { recursive: true });
    const rootCfg = join(repo, ".simple-mcp", "config.toml");
    await writeFile(rootCfg, "version = 1\n[servers]\n");

    expect(resolveConfigPath(undefined, { cwd: repo, env: {} })).toBe(rootCfg);
    const subDiscovery = discoverConfigPath(undefined, { cwd: sub, env: {} });
    expect(subDiscovery.found).toBe(true);
    expect(subDiscovery.configPath).toBe(rootCfg);
    expect(subDiscovery.repoRoot).toBe(repo);
    expect(subDiscovery.searchedDirs).toEqual([
      sub,
      join(repo, "packages", "app"),
      join(repo, "packages"),
      repo,
    ]);
  });

  it("uses the closest .simple-mcp/config.toml in a monorepo package without merging", async () => {
    const repo = join(dir, "repo");
    const pkg = join(repo, "packages", "web");
    const nested = join(pkg, "src");
    await mkdir(join(repo, ".git"), { recursive: true });
    await mkdir(join(repo, ".simple-mcp"), { recursive: true });
    await mkdir(join(pkg, ".simple-mcp"), { recursive: true });
    await mkdir(nested, { recursive: true });
    const rootCfg = join(repo, ".simple-mcp", "config.toml");
    const pkgCfg = join(pkg, ".simple-mcp", "config.toml");
    await writeFile(
      rootCfg,
      'version = 1\n[servers.rootOnly]\ndefault = "a"\n[servers.rootOnly.profiles.a]\ncommand = "echo"\n',
    );
    await writeFile(
      pkgCfg,
      'version = 1\n[servers.pkgOnly]\ndefault = "a"\n[servers.pkgOnly.profiles.a]\ncommand = "echo"\n',
    );

    const found = resolveConfigPath(undefined, { cwd: nested, env: {} });
    expect(found).toBe(pkgCfg);
    const loaded = await loadConfig(found);
    expect(Object.keys(loaded.servers)).toEqual(["pkgOnly"]);
  });

  it("stops at the repo root and ignores a config file above the repo", async () => {
    const outer = join(dir, "outer");
    const repo = join(outer, "repo");
    const sub = join(repo, "sub");
    await mkdir(join(outer, ".simple-mcp"), { recursive: true });
    await writeFile(join(outer, ".simple-mcp", "config.toml"), "version = 1\n[servers]\n");
    await mkdir(join(repo, ".git"), { recursive: true });
    await mkdir(sub, { recursive: true });

    const discovery = discoverConfigPath(undefined, { cwd: sub, env: {} });
    expect(discovery.found).toBe(false);
    expect(discovery.repoRoot).toBe(repo);
    expect(discovery.searchedDirs).toEqual([sub, repo]);
    expect(discovery.configPath).toBe(join(repo, ".simple-mcp", "config.toml"));
  });

  it("handles a git worktree where .git is a file", async () => {
    const worktree = join(dir, "wt");
    const sub = join(worktree, "src", "lib");
    await mkdir(join(worktree, ".simple-mcp"), { recursive: true });
    await mkdir(sub, { recursive: true });
    await writeFile(join(worktree, ".git"), "gitdir: /some/main/.git/worktrees/wt\n");
    const wtCfg = join(worktree, ".simple-mcp", "config.toml");
    await writeFile(wtCfg, "version = 1\n[servers]\n");

    const discovery = discoverConfigPath(undefined, { cwd: sub, env: {} });
    expect(discovery.found).toBe(true);
    expect(discovery.repoRoot).toBe(worktree);
    expect(discovery.configPath).toBe(wtCfg);
  });

  it("searches only the starting folder when not inside a git repo", async () => {
    const outer = join(dir, "no-git");
    const sub = join(outer, "sub");
    await mkdir(join(outer, ".simple-mcp"), { recursive: true });
    await writeFile(join(outer, ".simple-mcp", "config.toml"), "version = 1\n[servers]\n");
    await mkdir(sub, { recursive: true });

    const discovery = discoverConfigPath(undefined, { cwd: sub, env: {} });
    expect(discovery.found).toBe(false);
    expect(discovery.repoRoot).toBeUndefined();
    expect(discovery.searchedDirs).toEqual([sub]);
    expect(discovery.configPath).toBe(join(sub, ".simple-mcp", "config.toml"));
  });

  it("still lets --config and SIMPLE_MCP_CONFIG override parent search", async () => {
    const repo = join(dir, "repo");
    const sub = join(repo, "sub");
    await mkdir(join(repo, ".git"), { recursive: true });
    await mkdir(join(repo, ".simple-mcp"), { recursive: true });
    await mkdir(sub, { recursive: true });
    await writeFile(join(repo, ".simple-mcp", "config.toml"), "version = 1\n[servers]\n");
    const explicitFile = join(dir, "explicit.toml");
    await writeFile(explicitFile, "version = 1\n[servers]\n");

    expect(resolveConfigPath(explicitFile, { cwd: sub, env: {} })).toBe(explicitFile);
    expect(
      resolveConfigPath(undefined, { cwd: sub, env: { SIMPLE_MCP_CONFIG: explicitFile } }),
    ).toBe(explicitFile);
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

describe("loadConfigLenient and setup error formatting", () => {
  it("formats setup errors with problem, where, fix, and no-retry notice", () => {
    const text = formatSetupError(
      missingEnvVarError({
        configPath: "/repo/.simple-mcp/config.toml",
        line: 24,
        server: "chrome",
        profile: "remote",
        field: "args",
        variable: "CHROME_BROWSER_URL",
      }),
    );
    expect(text).toContain('SIMPLE-MCP SETUP ERROR: "chrome" is not set up correctly.');
    expect(text).toContain("Problem:");
    expect(text).toContain("CHROME_BROWSER_URL");
    expect(text).toContain(
      "Where:   /repo/.simple-mcp/config.toml:24 (servers.chrome.profiles.remote.args)",
    );
    expect(text).toContain("Fix:");
    expect(text).toContain("make sure your agent passes it on");
    expect(text).toContain("Retrying will not help.");
    expect(text).toContain(
      "Tell the user what is wrong and how to fix it before changing anything",
    );
    expect(text).toContain("do not work around it by switching profile or using another tool");
  });

  it("validates server by server so one broken server does not affect valid servers", async () => {
    const file = join(dir, "mixed.toml");
    await writeFile(
      file,
      `
version = 1

[servers.good]
default = "a"
[servers.good.profiles.a]
command = "echo"
args = ["ok"]

[servers.bad]
default = "missing_profile"
[servers.bad.profiles.a]
command = "echo"
`,
    );

    const loaded = await loadConfigLenient(file);
    expect(loaded.fileErrors).toEqual([]);
    expect(Object.keys(loaded.config.servers)).toEqual(["good"]);
    expect(loaded.serverErrors.bad).toHaveLength(1);
    const err = loaded.serverErrors.bad?.[0];
    expect(err?.server).toBe("bad");
    expect(err?.field).toBe("default");
    expect(err?.line).toBeGreaterThan(0);
    expect(formatSetupError(err!)).toContain("default must name one of the profiles");
  });

  it("reports missing file and TOML syntax errors with line numbers", async () => {
    const missing = await loadConfigLenient(join(dir, "nope.toml"), {
      searchedDirs: [join(dir, "sub"), dir],
      repoRoot: dir,
    });
    expect(missing.fileErrors).toHaveLength(1);
    expect(missing.fileErrors[0]?.code).toBe("config_missing");
    const missingText = formatSetupError(missing.fileErrors[0]!);
    expect(missingText).toContain("simple-mcp init");
    expect(missingText).toContain(join(dir, "sub"));
    expect(missingText).toContain(dir);

    const badToml = join(dir, "bad.toml");
    await writeFile(badToml, "version = 1\n[servers.broken\n");
    const syntax = await loadConfigLenient(badToml);
    expect(syntax.fileErrors).toHaveLength(1);
    expect(syntax.fileErrors[0]?.code).toBe("toml_syntax");
    expect(syntax.fileErrors[0]?.line).toBe(2);
  });
});

describe("schema/v1.json", () => {
  it("matches the generated schema from code and describes every field", async () => {
    const committed = await readFile(join(root, "schema/v1.json"), "utf8");
    const parsed = JSON.parse(committed) as Record<string, unknown>;
    expect(parsed).toEqual(generateConfigJsonSchema());
    function assertPropertiesDescribed(node: unknown, path = "root"): void {
      if (!node || typeof node !== "object") return;
      const obj = node as Record<string, unknown>;
      if (obj.properties && typeof obj.properties === "object") {
        for (const [key, val] of Object.entries(obj.properties as Record<string, unknown>)) {
          const prop = val as Record<string, unknown>;
          expect(typeof prop.description, `${path}.${key} missing description`).toBe("string");
          expect(
            (prop.description as string).length,
            `${path}.${key} empty description`,
          ).toBeGreaterThan(0);
          assertPropertiesDescribed(prop, `${path}.${key}`);
        }
      }
      if (obj.additionalProperties && typeof obj.additionalProperties === "object") {
        assertPropertiesDescribed(obj.additionalProperties, `${path}.*`);
      }
    }
    assertPropertiesDescribed(parsed);
  });
});
