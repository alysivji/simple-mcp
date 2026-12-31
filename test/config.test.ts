import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { profileCacheKey } from "../src/catalog/catalog.js";
import {
  discoverConfigPath,
  globalConfigPath,
  loadConfig,
  loadConfigLenient,
  loadLayeredConfig,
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
    expect(text).toContain("env_vars");
    expect(text).toContain("simple-mcp install codex");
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

describe("loadLayeredConfig", () => {
  async function writeGlobal(home: string, content: string): Promise<string> {
    const p = join(home, ".simple-mcp", "config.toml");
    await mkdir(join(home, ".simple-mcp"), { recursive: true });
    await writeFile(p, content);
    return p;
  }

  async function writeRepo(repoDir: string, content: string): Promise<string> {
    const p = join(repoDir, ".simple-mcp", "config.toml");
    await mkdir(join(repoDir, ".simple-mcp"), { recursive: true });
    await writeFile(p, content);
    return p;
  }

  it("loads global only from a repo root, a subfolder, and a non-git folder", async () => {
    const home = join(dir, "home");
    const gPath = await writeGlobal(
      home,
      `version = 1
[servers.chrome]
default = "headless"
[servers.chrome.profiles.headless]
command = "chrome-global"
`,
    );
    const repo = join(dir, "repo");
    const sub = join(repo, "apps", "web");
    const nonGit = join(dir, "scratch");
    await mkdir(join(repo, ".git"), { recursive: true });
    await mkdir(sub, { recursive: true });
    await mkdir(nonGit, { recursive: true });

    for (const cwd of [repo, sub, nonGit]) {
      const loaded = await loadLayeredConfig(undefined, { cwd, homeDir: home, env: {} });
      expect(loaded.fileErrors).toEqual([]);
      expect(loaded.serverErrors).toEqual({});
      expect(loaded.globalFound).toBe(true);
      expect(loaded.repoFound).toBe(false);
      expect(loaded.repoPath).toBeUndefined();
      expect(Object.keys(loaded.config.servers)).toEqual(["chrome"]);
      expect(loaded.serverSources.chrome).toEqual({ scope: "global", configPath: gPath });
      expect(loaded.replacedServers).toEqual([]);
    }
  });

  it("loads repo only when no global config exists", async () => {
    const home = join(dir, "empty-home");
    const repo = join(dir, "repo");
    await mkdir(join(repo, ".git"), { recursive: true });
    const rPath = await writeRepo(
      repo,
      `version = 1
[servers.tilt]
default = "local"
[servers.tilt.profiles.local]
command = "tilt-mcp"
`,
    );

    const loaded = await loadLayeredConfig(undefined, { cwd: repo, homeDir: home, env: {} });
    expect(loaded.fileErrors).toEqual([]);
    expect(loaded.globalFound).toBe(false);
    expect(loaded.repoFound).toBe(true);
    expect(loaded.repoPath).toBe(rPath);
    expect(Object.keys(loaded.config.servers)).toEqual(["tilt"]);
    expect(loaded.serverSources.tilt).toEqual({ scope: "repo", configPath: rPath });
    expect(loaded.replacedServers).toEqual([]);
  });

  it("combines global and repo configs and replaces the whole global server on same name", async () => {
    const home = join(dir, "home");
    const gPath = await writeGlobal(
      home,
      `version = 1
[servers.chrome]
default = "headless"
description = "Global chrome"
[servers.chrome.profiles.headless]
command = "chrome-global"
[servers.chrome.profiles.desktop]
command = "chrome-desktop"

[servers.globalOnly]
default = "main"
[servers.globalOnly.profiles.main]
command = "g-only"
`,
    );
    const repo = join(dir, "repo");
    await mkdir(join(repo, ".git"), { recursive: true });
    const rPath = await writeRepo(
      repo,
      `version = 1
[servers.chrome]
default = "repoMode"
[servers.chrome.profiles.repoMode]
command = "chrome-repo"

[servers.repoOnly]
default = "main"
[servers.repoOnly.profiles.main]
command = "r-only"
`,
    );

    const loaded = await loadLayeredConfig(undefined, { cwd: repo, homeDir: home, env: {} });
    expect(loaded.fileErrors).toEqual([]);
    expect(Object.keys(loaded.config.servers).sort()).toEqual(["chrome", "globalOnly", "repoOnly"]);
    // Whole-server replacement: no description or profiles inherited from global.
    expect(loaded.config.servers.chrome?.description).toBeUndefined();
    expect(Object.keys(loaded.config.servers.chrome?.profiles ?? {})).toEqual(["repoMode"]);
    expect(loaded.serverSources.chrome).toEqual({ scope: "repo", configPath: rPath });
    expect(loaded.serverSources.globalOnly).toEqual({ scope: "global", configPath: gPath });
    expect(loaded.serverSources.repoOnly).toEqual({ scope: "repo", configPath: rPath });
    expect(loaded.replacedServers).toEqual([
      { name: "chrome", globalPath: gPath, repoPath: rPath },
    ]);
  });

  it("succeeds with empty servers when neither global nor repo config exists", async () => {
    const home = join(dir, "empty-home");
    const nonGit = join(dir, "empty-dir");
    await mkdir(nonGit, { recursive: true });

    const loaded = await loadLayeredConfig(undefined, { cwd: nonGit, homeDir: home, env: {} });
    expect(loaded.fileErrors).toEqual([]);
    expect(loaded.serverErrors).toEqual({});
    expect(loaded.globalFound).toBe(false);
    expect(loaded.repoFound).toBe(false);
    expect(loaded.config.servers).toEqual({});
  });

  it("treats explicit --config or SIMPLE_MCP_CONFIG as repo file while still adding global", async () => {
    const home = join(dir, "home");
    const gPath = await writeGlobal(
      home,
      `version = 1
[servers.globalSrv]
default = "a"
[servers.globalSrv.profiles.a]
command = "g"
`,
    );
    const customFile = join(dir, "custom.toml");
    await writeFile(
      customFile,
      `version = 1
[servers.customSrv]
default = "a"
[servers.customSrv.profiles.a]
command = "c"
`,
    );

    const byFlag = await loadLayeredConfig(customFile, { cwd: dir, homeDir: home, env: {} });
    expect(byFlag.fileErrors).toEqual([]);
    expect(Object.keys(byFlag.config.servers).sort()).toEqual(["customSrv", "globalSrv"]);
    expect(byFlag.serverSources.globalSrv).toEqual({ scope: "global", configPath: gPath });
    expect(byFlag.serverSources.customSrv).toEqual({ scope: "repo", configPath: customFile });

    const byEnv = await loadLayeredConfig(undefined, {
      cwd: dir,
      homeDir: home,
      env: { SIMPLE_MCP_CONFIG: customFile },
    });
    expect(byEnv.fileErrors).toEqual([]);
    expect(Object.keys(byEnv.config.servers).sort()).toEqual(["customSrv", "globalSrv"]);

    // Explicit missing path is still an error.
    const missing = await loadLayeredConfig(join(dir, "does-not-exist.toml"), {
      cwd: dir,
      homeDir: home,
      env: {},
    });
    expect(missing.fileErrors).toHaveLength(1);
    expect(missing.fileErrors[0]?.code).toBe("config_missing");
  });

  it("loads global config only once when starting in the home directory", async () => {
    const home = join(dir, "home");
    const gPath = await writeGlobal(
      home,
      `version = 1
[servers.chrome]
default = "a"
[servers.chrome.profiles.a]
command = "c"
`,
    );

    const loaded = await loadLayeredConfig(undefined, { cwd: home, homeDir: home, env: {} });
    expect(globalConfigPath({ homeDir: home })).toBe(gPath);
    expect(loaded.globalFound).toBe(true);
    expect(loaded.repoFound).toBe(false);
    expect(loaded.repoPath).toBeUndefined();
    expect(loaded.replacedServers).toEqual([]);
    expect(loaded.serverSources.chrome).toEqual({ scope: "global", configPath: gPath });
  });

  it("shows a broken repo server error instead of falling back to a global server with the same name", async () => {
    const home = join(dir, "home");
    const gPath = await writeGlobal(
      home,
      `version = 1
[servers.chrome]
default = "a"
[servers.chrome.profiles.a]
command = "global-chrome"
`,
    );
    const repo = join(dir, "repo");
    await mkdir(join(repo, ".git"), { recursive: true });
    const rPath = await writeRepo(
      repo,
      `version = 1
[servers.chrome]
default = "missing"
[servers.chrome.profiles.a]
command = "repo-chrome"
`,
    );

    const loaded = await loadLayeredConfig(undefined, { cwd: repo, homeDir: home, env: {} });
    expect(loaded.config.servers.chrome).toBeUndefined();
    expect(loaded.serverErrors.chrome).toHaveLength(1);
    expect(loaded.serverErrors.chrome?.[0]?.configPath).toBe(rPath);
    expect(loaded.serverSources.chrome).toEqual({ scope: "repo", configPath: rPath });
    expect(loaded.replacedServers).toEqual([
      { name: "chrome", globalPath: gPath, repoPath: rPath },
    ]);
  });

  it("keeps global servers working when the repo config file has a syntax error", async () => {
    const home = join(dir, "home");
    const gPath = await writeGlobal(
      home,
      `version = 1
[servers.chrome]
default = "a"
[servers.chrome.profiles.a]
command = "global-chrome"
`,
    );
    const repo = join(dir, "repo");
    await mkdir(join(repo, ".git"), { recursive: true });
    const rPath = await writeRepo(repo, "version = 1\n[servers.broken\n");

    const loaded = await loadLayeredConfig(undefined, { cwd: repo, homeDir: home, env: {} });
    expect(loaded.fileErrors).toHaveLength(1);
    expect(loaded.fileErrors[0]?.code).toBe("toml_syntax");
    expect(loaded.fileErrors[0]?.configPath).toBe(rPath);
    expect(loaded.useGlobal).toBe(true);
    expect(Object.keys(loaded.config.servers)).toEqual(["chrome"]);
    expect(loaded.serverSources.chrome).toEqual({ scope: "global", configPath: gPath });
  });

  it("loads only repo servers and ignores global errors when repo sets useGlobal = false", async () => {
    const home = join(dir, "home");
    await writeGlobal(home, "version = 1\n[servers.broken\n");
    const repo = join(dir, "repo");
    await mkdir(join(repo, ".git"), { recursive: true });
    const rPath = await writeRepo(
      repo,
      `version = 1
useGlobal = false

[servers.repoOnly]
default = "a"
[servers.repoOnly.profiles.a]
command = "r"
`,
    );

    const loaded = await loadLayeredConfig(undefined, { cwd: repo, homeDir: home, env: {} });
    expect(loaded.fileErrors).toEqual([]);
    expect(loaded.serverErrors).toEqual({});
    expect(loaded.useGlobal).toBe(false);
    expect(loaded.useGlobalSource).toBe(rPath);
    expect(loaded.globalFound).toBe(true);
    expect(Object.keys(loaded.config.servers)).toEqual(["repoOnly"]);
    expect(loaded.serverSources.repoOnly).toEqual({ scope: "repo", configPath: rPath });
  });

  it("rejects useGlobal in the global config, including when starting in the home directory", async () => {
    const home = join(dir, "home");
    const gPath = await writeGlobal(
      home,
      `version = 1
useGlobal = false

[servers.chrome]
default = "a"
[servers.chrome.profiles.a]
command = "c"
`,
    );
    const repo = join(dir, "repo");
    await mkdir(join(repo, ".git"), { recursive: true });

    const fromRepo = await loadLayeredConfig(undefined, { cwd: repo, homeDir: home, env: {} });
    expect(fromRepo.fileErrors).toHaveLength(1);
    expect(fromRepo.fileErrors[0]?.code).toBe("config_invalid");
    expect(fromRepo.fileErrors[0]?.field).toBe("useGlobal");
    expect(fromRepo.fileErrors[0]?.configPath).toBe(gPath);
    expect(fromRepo.useGlobal).toBe(true);

    const fromHome = await loadLayeredConfig(undefined, { cwd: home, homeDir: home, env: {} });
    expect(fromHome.fileErrors).toHaveLength(1);
    expect(fromHome.fileErrors[0]?.code).toBe("config_invalid");
    expect(fromHome.fileErrors[0]?.field).toBe("useGlobal");
    expect(fromHome.fileErrors[0]?.configPath).toBe(gPath);
    expect(fromHome.repoPath).toBeUndefined();
  });

  it("reports a clear error for non-boolean useGlobal in repo config", async () => {
    const home = join(dir, "home");
    await writeGlobal(
      home,
      `version = 1
[servers.chrome]
default = "a"
[servers.chrome.profiles.a]
command = "c"
`,
    );
    const repo = join(dir, "repo");
    await mkdir(join(repo, ".git"), { recursive: true });
    const rPath = await writeRepo(
      repo,
      `version = 1
useGlobal = "no"
[servers]
`,
    );

    const loaded = await loadLayeredConfig(undefined, { cwd: repo, homeDir: home, env: {} });
    expect(loaded.fileErrors).toHaveLength(1);
    expect(loaded.fileErrors[0]?.code).toBe("config_invalid");
    expect(loaded.fileErrors[0]?.field).toBe("useGlobal");
    expect(loaded.fileErrors[0]?.configPath).toBe(rPath);
    expect(loaded.useGlobal).toBe(true);
    expect(Object.keys(loaded.config.servers)).toEqual(["chrome"]);
  });
});

describe("remote profiles (url + headers)", () => {
  it("accepts a remote profile with url and optional headers, and a server mixing local and remote profiles", async () => {
    const file = join(dir, "config.toml");
    await writeFile(
      file,
      `version = 1

[servers.sentry]
default = "remote"

[servers.sentry.settings.token]
env = "SENTRY_TOKEN"
secret = true

[servers.sentry.settings.org]
default = "acme"

[servers.sentry.profiles.local]
command = "npx"
args = ["-y", "@sentry/mcp-server"]

[servers.sentry.profiles.remote]
url = "https://mcp.sentry.dev/mcp/\${settings.org}"
headers = { Authorization = "Sentry-Bearer \${settings.token}" }

[servers.sentry.profiles.noheaders]
url = "https://mcp.sentry.dev/mcp"
`,
    );

    const loaded = await loadConfigLenient(file);
    expect(loaded.fileErrors).toEqual([]);
    expect(loaded.serverErrors).toEqual({});
    const sentry = loaded.config.servers.sentry;
    expect(sentry?.profiles.local?.command).toBe("npx");
    expect(sentry?.profiles.remote?.url).toBe("https://mcp.sentry.dev/mcp/${settings.org}");
    expect(sentry?.profiles.remote?.headers).toEqual({
      Authorization: "Sentry-Bearer ${settings.token}",
    });
    expect(sentry?.profiles.noheaders?.url).toBe("https://mcp.sentry.dev/mcp");
  });

  it("rejects a profile with both command and url", async () => {
    const file = join(dir, "config.toml");
    await writeFile(
      file,
      `version = 1
[servers.s]
default = "p"
[servers.s.profiles.p]
command = "node"
url = "https://mcp.example.com/mcp"
`,
    );
    const loaded = await loadConfigLenient(file);
    expect(loaded.serverErrors.s?.some((e) => e.problem.includes('both "command" and "url"'))).toBe(
      true,
    );
  });

  it("rejects a profile with neither command nor url", async () => {
    const file = join(dir, "config.toml");
    await writeFile(
      file,
      `version = 1
[servers.s]
default = "p"
[servers.s.profiles.p]
description = "empty"
`,
    );
    const loaded = await loadConfigLenient(file);
    expect(
      loaded.serverErrors.s?.some((e) => e.problem.includes('either "command" or "url"')),
    ).toBe(true);
  });

  it("rejects local-only fields (args, env, shutdownGraceMs) on a remote profile and headers on a local profile", async () => {
    const file = join(dir, "config.toml");
    await writeFile(
      file,
      `version = 1
[servers.remoteBad]
default = "p"
[servers.remoteBad.profiles.p]
url = "https://mcp.example.com/mcp"
args = ["--foo"]
env = { A = "1" }
shutdownGraceMs = 1000

[servers.localBad]
default = "p"
[servers.localBad.profiles.p]
command = "node"
headers = { Authorization = "Bearer x" }
`,
    );
    const loaded = await loadConfigLenient(file);
    const remoteFields = loaded.serverErrors.remoteBad?.map((e) => e.field) ?? [];
    expect(remoteFields).toContain("args");
    expect(remoteFields).toContain("env");
    expect(remoteFields).toContain("shutdownGraceMs");

    const localFields = loaded.serverErrors.localBad?.map((e) => e.field) ?? [];
    expect(localFields).toContain("headers");
  });

  it("rejects undeclared settings referenced in url or headers", async () => {
    const file = join(dir, "config.toml");
    await writeFile(
      file,
      `version = 1
[servers.s]
default = "p"
[servers.s.profiles.p]
url = "https://mcp.example.com/\${settings.missing_org}"
headers = { Authorization = "Bearer \${settings.missing_tok}" }
`,
    );
    const loaded = await loadConfigLenient(file);
    const problems = loaded.serverErrors.s?.map((e) => e.problem) ?? [];
    expect(problems.some((p) => p.includes("missing_org"))).toBe(true);
    expect(problems.some((p) => p.includes("missing_tok"))).toBe(true);
  });

  it("enforces the agent-settable host rule: rejects host/port, accepts path/query", async () => {
    const file = join(dir, "config.toml");
    await writeFile(
      file,
      `version = 1

[servers.badHost]
default = "p"
[servers.badHost.settings.host]
default = "example.com"
[servers.badHost.profiles.p]
url = "https://\${settings.host}/mcp"

[servers.badPort]
default = "p"
[servers.badPort.settings.port]
type = "integer"
default = "8080"
[servers.badPort.profiles.p]
url = "https://example.com:\${settings.port}/mcp"

[servers.badAfterEnvHost]
default = "p"
[servers.badAfterEnvHost.settings.org]
default = "acme"
[servers.badAfterEnvHost.profiles.p]
url = "https://\${HOST}/\${settings.org}"

[servers.goodPathAndQuery]
default = "p"
[servers.goodPathAndQuery.settings.org]
default = "acme"
[servers.goodPathAndQuery.settings.mode]
default = "fast"
[servers.goodPathAndQuery.profiles.p]
url = "https://mcp.example.com/v1/\${settings.org}?mode=\${settings.mode}"

[servers.goodNonAgentSettableHost]
default = "p"
[servers.goodNonAgentSettableHost.settings.host]
agentSettable = false
default = "mcp.example.com"
[servers.goodNonAgentSettableHost.profiles.p]
url = "https://\${settings.host}/mcp"
`,
    );

    const loaded = await loadConfigLenient(file);
    expect(loaded.serverErrors.badHost?.some((e) => e.problem.includes("scheme://host/"))).toBe(
      true,
    );
    expect(loaded.serverErrors.badPort?.some((e) => e.problem.includes("scheme://host/"))).toBe(
      true,
    );
    expect(
      loaded.serverErrors.badAfterEnvHost?.some((e) => e.problem.includes("scheme://host/")),
    ).toBe(true);
    expect(loaded.serverErrors.goodPathAndQuery).toBeUndefined();
    expect(loaded.serverErrors.goodNonAgentSettableHost).toBeUndefined();
  });

  it("hashes unexpanded url and headers in profileCacheKey without changing stdio keys", () => {
    // Pinned stdio keys (must not change from pre-remote-profile hashing).
    expect(
      profileCacheKey({
        command: "npx",
        args: ["-y", "chrome-devtools-mcp"],
        env: { FOO: "bar" },
        agentSelectable: true,
      }),
    ).toBe("d9eba8db5f03b402");
    expect(
      profileCacheKey({
        command: "node",
        agentSelectable: true,
      }),
    ).toBe("b763807fea251cfa");

    const keyA = profileCacheKey({
      url: "https://mcp.sentry.dev/mcp",
      headers: { Authorization: "Bearer ${TOKEN}", "X-Org": "${ORG}" },
      agentSelectable: true,
    });
    const keyASameReordered = profileCacheKey({
      url: "https://mcp.sentry.dev/mcp",
      headers: { "X-Org": "${ORG}", Authorization: "Bearer ${TOKEN}" },
      agentSelectable: true,
    });
    const keyB = profileCacheKey({
      url: "https://mcp.github.com/mcp",
      headers: { Authorization: "Bearer ${TOKEN}", "X-Org": "${ORG}" },
      agentSelectable: true,
    });
    const keyDifferentHeaders = profileCacheKey({
      url: "https://mcp.sentry.dev/mcp",
      headers: { Authorization: "Sentry-Bearer ${TOKEN}", "X-Org": "${ORG}" },
      agentSelectable: true,
    });

    expect(keyA).toBe(keyASameReordered);
    expect(keyA).not.toBe(keyB);
    expect(keyA).not.toBe(keyDifferentHeaders);
  });
});
