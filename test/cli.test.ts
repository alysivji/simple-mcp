import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

const run = promisify(execFile);
const root = fileURLToPath(new URL("..", import.meta.url));
const bin = fileURLToPath(new URL("../dist/cli/main.js", import.meta.url));

describe("simple-mcp CLI (built executable)", () => {
  let pkgVersion: string;
  let dir: string;

  beforeAll(async () => {
    await run("npm", ["run", "build"], { cwd: root });
    const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
    pkgVersion = pkg.version;
  }, 60_000);

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "smcp-cli-")));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("prints the package version", async () => {
    const { stdout } = await run(process.execPath, [bin, "version"]);
    expect(stdout.trim()).toBe(pkgVersion);
  });

  it("prints usage with --help", async () => {
    const { stdout } = await run(process.execPath, [bin, "--help"]);
    expect(stdout).toContain("simple-mcp");
    expect(stdout).toContain("version");
    expect(stdout).toContain("list");
  });

  it("init --global creates ~/.simple-mcp/config.toml without overwriting", async () => {
    const home = join(dir, "home");
    const env = { ...process.env, SIMPLE_MCP_HOME: home };
    const { stdout } = await run(process.execPath, [bin, "init", "--global"], { cwd: dir, env });
    const expectedPath = join(home, ".simple-mcp", "config.toml");
    expect(stdout).toContain(expectedPath);

    const content = await readFile(expectedPath, "utf8");
    expect(content).toContain("version = 1");

    // Running again should fail and not overwrite.
    await expect(
      run(process.execPath, [bin, "init", "--global"], { cwd: dir, env }),
    ).rejects.toThrow();
  });

  it("list shows config files, server sources, replaced global servers, supports --json, and never prints env values", async () => {
    const home = join(dir, "home");
    const repo = join(dir, "repo");
    await mkdir(join(home, ".simple-mcp"), { recursive: true });
    await mkdir(join(repo, ".git"), { recursive: true });
    await mkdir(join(repo, ".simple-mcp"), { recursive: true });

    const globalPath = join(home, ".simple-mcp", "config.toml");
    const repoPath = join(repo, ".simple-mcp", "config.toml");

    await writeFile(
      globalPath,
      `version = 1
[servers.chrome]
default = "headless"
[servers.chrome.profiles.headless]
command = "${process.execPath}"
env = { SECRET_TOKEN = "super-secret-global-val" }

[servers.globalOnly]
default = "main"
[servers.globalOnly.profiles.main]
command = "${process.execPath}"
`,
    );
    await writeFile(
      repoPath,
      `version = 1
[servers.chrome]
default = "repoMode"
[servers.chrome.profiles.repoMode]
command = "${process.execPath}"
env = { REPO_SECRET = "super-secret-repo-val" }
`,
    );

    const env = { ...process.env, SIMPLE_MCP_HOME: home };
    const { stdout: textOut } = await run(process.execPath, [bin, "list"], { cwd: repo, env });
    expect(textOut).toContain(globalPath);
    expect(textOut).toContain(repoPath);
    expect(textOut).toContain("chrome (repo:");
    expect(textOut).toContain("replaces global:");
    expect(textOut).toContain("globalOnly (global:");
    expect(textOut).not.toContain("super-secret-global-val");
    expect(textOut).not.toContain("super-secret-repo-val");

    const { stdout: jsonOut } = await run(process.execPath, [bin, "list", "--json"], {
      cwd: repo,
      env,
    });
    expect(jsonOut).not.toContain("super-secret-global-val");
    expect(jsonOut).not.toContain("super-secret-repo-val");
    const parsed = JSON.parse(jsonOut) as {
      globalConfig: { path: string; exists: boolean };
      repoConfig: { path: string; exists: boolean };
      servers: { name: string; source: { scope: string; configPath: string } }[];
      replacedServers: { name: string }[];
    };
    expect(parsed.globalConfig).toEqual({ path: globalPath, exists: true });
    expect(parsed.repoConfig).toEqual({ path: repoPath, exists: true });
    expect(parsed.replacedServers.map((r) => r.name)).toEqual(["chrome"]);
    expect(parsed.servers.find((s) => s.name === "chrome")?.source.scope).toBe("repo");
    expect(parsed.servers.find((s) => s.name === "globalOnly")?.source.scope).toBe("global");
  });

  it("check covers both files, succeeds when neither exists, names the right file on errors, and supports --json", async () => {
    const home = join(dir, "home");
    const repo = join(dir, "repo");
    await mkdir(join(repo, ".git"), { recursive: true });
    const env = { ...process.env, SIMPLE_MCP_HOME: home };

    // Neither file exists -> OK (exit 0).
    const emptyRes = await run(process.execPath, [bin, "check"], { cwd: repo, env });
    expect(emptyRes.stdout).toContain("OK");

    // Create a global config with a missing command and a repo config with an unset env var.
    await mkdir(join(home, ".simple-mcp"), { recursive: true });
    await mkdir(join(repo, ".simple-mcp"), { recursive: true });
    const globalPath = join(home, ".simple-mcp", "config.toml");
    const repoPath = join(repo, ".simple-mcp", "config.toml");

    await writeFile(
      globalPath,
      `version = 1
[servers.gSrv]
default = "a"
[servers.gSrv.profiles.a]
command = "definitely-not-a-real-binary-xyz"
`,
    );
    await writeFile(
      repoPath,
      `version = 1
[servers.rSrv]
default = "a"
[servers.rSrv.profiles.a]
command = "${process.execPath}"
env = { TOKEN = "\${MISSING_CHECK_SECRET}" }
`,
    );

    let failedStdout = "";
    try {
      await run(process.execPath, [bin, "check", "--json"], { cwd: repo, env });
    } catch (err) {
      const e = err as { stdout?: string; code?: number };
      expect(e.code).toBe(1);
      failedStdout = e.stdout ?? "";
    }
    const parsed = JSON.parse(failedStdout) as {
      ok: boolean;
      errors: { configPath: string; server?: string }[];
    };
    expect(parsed.ok).toBe(false);
    expect(parsed.errors.find((e) => e.server === "gSrv")?.configPath).toBe(globalPath);
    expect(parsed.errors.find((e) => e.server === "rSrv")?.configPath).toBe(repoPath);
  });
});
