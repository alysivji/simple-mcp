import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

const run = promisify(execFile);
const bin = fileURLToPath(new URL("../dist/cli/main.js", import.meta.url));

describe("simple-mcp CLI (built executable)", () => {
  let pkgVersion: string;
  let dir: string;

  beforeAll(async () => {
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

  it("prints usage with --help without leaking the script path", async () => {
    const { stdout } = await run(process.execPath, [bin, "--help"]);
    expect(stdout).toContain("simple-mcp");
    expect(stdout).toContain("version");
    expect(stdout).toContain("list");
    expect(stdout).toContain("shutdown");
    expect(stdout).not.toContain("main.js");

    const sub = await run(process.execPath, [bin, "add", "--help"]);
    expect(sub.stdout).toContain("simple-mcp add");
    expect(sub.stdout).not.toContain("main.js");

    const shutdownHelp = await run(process.execPath, [bin, "shutdown", "--help"]);
    expect(shutdownHelp.stdout).toContain("simple-mcp shutdown");
    expect(shutdownHelp.stdout).toContain("--session");
    expect(shutdownHelp.stdout).not.toContain("main.js");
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

  it("add preserves comments and ${VAR}, refuses duplicates, notes global replacement, and never runs the command", async () => {
    const home = join(dir, "home");
    const repo = join(dir, "repo");
    const subdir = join(repo, "packages", "app");
    await mkdir(join(home, ".simple-mcp"), { recursive: true });
    await mkdir(join(repo, ".git"), { recursive: true });
    await mkdir(join(repo, ".simple-mcp"), { recursive: true });
    await mkdir(subdir, { recursive: true });

    const globalPath = join(home, ".simple-mcp", "config.toml");
    const repoPath = join(repo, ".simple-mcp", "config.toml");
    const env = { ...process.env, SIMPLE_MCP_HOME: home, MY_TOKEN: "should-never-expand" };

    // Put a global server named "chrome"
    await writeFile(
      globalPath,
      `version = 1
[servers.chrome]
default = "headless"
[servers.chrome.profiles.headless]
command = "npx"
args = ["-y", "chrome-devtools-mcp"]
`,
    );

    // Put a repo config with comments and formatting we must preserve
    const initialRepo = `# Top repo comment\nversion = 1\n\n# Existing server comment\n[servers.existing]\ndefault = "main"\n[servers.existing.profiles.main]\ncommand = "echo"\n`;
    await writeFile(repoPath, initialRepo);

    // Without --yes in non-TTY, refuses and changes nothing
    await expect(
      run(
        process.execPath,
        [bin, "add", "chrome", "--", "never-run-binary", "--token", "${MY_TOKEN}"],
        { cwd: subdir, env },
      ),
    ).rejects.toThrow();
    expect(await readFile(repoPath, "utf8")).toBe(initialRepo);

    // With --yes from a subfolder, adds to closest repo config, notes global replacement, keeps comments and ${MY_TOKEN}
    const { stdout } = await run(
      process.execPath,
      [bin, "add", "chrome", "--yes", "--", "never-run-binary", "--token", "${MY_TOKEN}"],
      { cwd: subdir, env },
    );
    expect(stdout).toContain(repoPath);
    expect(stdout).toContain("replace the global");
    expect(stdout).not.toContain("should-never-expand");

    const updated = await readFile(repoPath, "utf8");
    expect(updated).toContain("# Top repo comment");
    expect(updated).toContain("# Existing server comment");
    expect(updated).toContain('command = "never-run-binary"');
    expect(updated).toContain('args = ["--token", "${MY_TOKEN}"]');
    expect(updated).not.toContain("should-never-expand");

    // Refuses to overwrite an existing server in the same file
    await expect(
      run(process.execPath, [bin, "add", "chrome", "--yes", "--", "other-cmd"], {
        cwd: subdir,
        env,
      }),
    ).rejects.toThrow(/already exists/);
  });

  it("add offers to create config at git root when missing, and asks for --global outside git", async () => {
    const home = join(dir, "home");
    const repo = join(dir, "repo");
    const subdir = join(repo, "sub");
    const nongit = join(dir, "nongit");
    await mkdir(join(repo, ".git"), { recursive: true });
    await mkdir(subdir, { recursive: true });
    await mkdir(nongit, { recursive: true });
    const env = { ...process.env, SIMPLE_MCP_HOME: home };

    // Inside git repo with no config -> creates at git root
    const { stdout: repoOut } = await run(
      process.execPath,
      [bin, "add", "tilt", "--yes", "--", "npx", "-y", "tilt-mcp"],
      { cwd: subdir, env },
    );
    const repoConfigPath = join(repo, ".simple-mcp", "config.toml");
    expect(repoOut).toContain(`Create repo config: ${repoConfigPath}`);
    const repoContent = await readFile(repoConfigPath, "utf8");
    expect(repoContent).toContain("[servers.tilt]");

    // Outside git repo without --global -> asks for --global
    await expect(
      run(process.execPath, [bin, "add", "tilt", "--yes", "--", "npx", "-y", "tilt-mcp"], {
        cwd: nongit,
        env,
      }),
    ).rejects.toThrow(/--global/);

    // Outside git repo with --global -> creates global config
    const { stdout: globalOut } = await run(
      process.execPath,
      [bin, "add", "tilt", "--global", "--yes", "--", "npx", "-y", "tilt-mcp"],
      { cwd: nongit, env },
    );
    const globalConfigPath = join(home, ".simple-mcp", "config.toml");
    expect(globalOut).toContain(globalConfigPath);
    const globalContent = await readFile(globalConfigPath, "utf8");
    expect(globalContent).toContain("[servers.tilt]");
  });

  it("add --url adds remote servers with repeatable --header and refuses literal secrets", async () => {
    const home = join(dir, "home");
    const repo = join(dir, "repo");
    await mkdir(join(repo, ".git"), { recursive: true });
    await mkdir(join(repo, ".simple-mcp"), { recursive: true });
    const repoCfg = join(repo, ".simple-mcp", "config.toml");
    await writeFile(repoCfg, "version = 1\n");
    const env = { ...process.env, SIMPLE_MCP_HOME: home };

    // URL only
    await run(
      process.execPath,
      [bin, "add", "deepwiki", "--url", "https://mcp.deepwiki.com/mcp", "--yes"],
      { cwd: repo, env },
    );
    let content = await readFile(repoCfg, "utf8");
    expect(content).toContain("[servers.deepwiki.profiles.default]");
    expect(content).toContain('url = "https://mcp.deepwiki.com/mcp"');

    // Repeatable --header flags including ${VAR} template
    await run(
      process.execPath,
      [
        bin,
        "add",
        "sentry",
        "--url",
        "https://mcp.sentry.dev/mcp",
        "--header",
        "Authorization: Sentry-Bearer ${SENTRY_TOKEN}",
        "--header",
        "X-Client: simple-mcp",
        "--yes",
      ],
      { cwd: repo, env },
    );
    content = await readFile(repoCfg, "utf8");
    expect(content).toContain('url = "https://mcp.sentry.dev/mcp"');
    expect(content).toContain(
      'headers = { Authorization = "Sentry-Bearer ${SENTRY_TOKEN}", X-Client = "simple-mcp" }',
    );

    // Malformed header
    await expect(
      run(
        process.execPath,
        [bin, "add", "badhdr", "--url", "https://example.com/mcp", "--header", "NoColon", "--yes"],
        { cwd: repo, env },
      ),
    ).rejects.toThrow(/Expected "Name: value"/);

    // Both --url and -- <command...>
    await expect(
      run(
        process.execPath,
        [bin, "add", "both", "--url", "https://example.com/mcp", "--yes", "--", "npx", "foo"],
        { cwd: repo, env },
      ),
    ).rejects.toThrow(/not both/i);

    // Neither --url nor -- <command...>
    await expect(
      run(process.execPath, [bin, "add", "neither", "--yes"], { cwd: repo, env }),
    ).rejects.toThrow(/Missing --url or command/i);

    // Literal Authorization value: refused, secret in neither output nor TOML
    const literalSecret = "sntryu_very_secret_cli_token_42";
    let caughtErr: { stdout?: string; stderr?: string; message?: string } | undefined;
    try {
      await run(
        process.execPath,
        [
          bin,
          "add",
          "leaked",
          "--url",
          "https://mcp.sentry.dev/mcp",
          "--header",
          `Authorization: Sentry-Bearer ${literalSecret}`,
          "--yes",
        ],
        { cwd: repo, env },
      );
    } catch (err) {
      caughtErr = err as { stdout?: string; stderr?: string; message?: string };
    }
    expect(caughtErr).toBeDefined();
    const combinedOut = `${caughtErr?.stdout ?? ""}\n${caughtErr?.stderr ?? ""}`;
    expect(combinedOut).toContain("simple-mcp env set LEAKED_TOKEN=<value>");
    expect(combinedOut).toContain("--header 'Authorization: Sentry-Bearer ${LEAKED_TOKEN}'");
    expect(combinedOut).toMatch(/single quotes/i);
    expect(combinedOut).not.toContain(literalSecret);
    const afterRefusal = await readFile(repoCfg, "utf8");
    expect(afterRefusal).not.toContain(literalSecret);
    expect(afterRefusal).not.toContain("[servers.leaked]");

    // Running the suggested --header flag through `sh -c` with LEAKED_TOKEN unset writes ${LEAKED_TOKEN}
    const suggestedMatch = /(`--header '[^']+'`)/.exec(combinedOut);
    expect(suggestedMatch).not.toBeNull();
    const suggestedFlag = (suggestedMatch?.[1] ?? "").slice(1, -1);
    const cleanEnv: NodeJS.ProcessEnv = { ...env };
    delete cleanEnv.LEAKED_TOKEN;
    await run(
      "sh",
      [
        "-c",
        `"${process.execPath}" "${bin}" add leaked --url https://mcp.sentry.dev/mcp ${suggestedFlag} --yes`,
      ],
      { cwd: repo, env: cleanEnv },
    );
    const afterSuggested = await readFile(repoCfg, "utf8");
    expect(afterSuggested).toContain(
      'headers = { Authorization = "Sentry-Bearer ${LEAKED_TOKEN}" }',
    );

    // Scheme-only credential header (e.g. shell expanded an unset variable) preserves the scheme
    let schemeOnlyErr: { stdout?: string; stderr?: string } | undefined;
    try {
      await run(
        process.execPath,
        [
          bin,
          "add",
          "schemeonly",
          "--url",
          "https://mcp.sentry.dev/mcp",
          "--header",
          "Authorization: Sentry-Bearer",
          "--yes",
        ],
        { cwd: repo, env },
      );
    } catch (err) {
      schemeOnlyErr = err as { stdout?: string; stderr?: string };
    }
    const schemeOnlyOut = `${schemeOnlyErr?.stdout ?? ""}\n${schemeOnlyErr?.stderr ?? ""}`;
    expect(schemeOnlyOut).toMatch(/shell probably expanded an unset variable/i);
    expect(schemeOnlyOut).toContain("--header 'Authorization: Sentry-Bearer ${SCHEMEONLY_TOKEN}'");
  });

  it("list and check show when global servers are turned off by useGlobal = false", async () => {
    const home = join(dir, "home");
    const repo = join(dir, "repo");
    await mkdir(join(home, ".simple-mcp"), { recursive: true });
    await mkdir(join(repo, ".git"), { recursive: true });
    await mkdir(join(repo, ".simple-mcp"), { recursive: true });

    // Intentionally broken global config: should be ignored when useGlobal = false.
    await writeFile(join(home, ".simple-mcp", "config.toml"), "version = 1\n[servers.broken\n");
    const repoCfg = join(repo, ".simple-mcp", "config.toml");
    await writeFile(
      repoCfg,
      `version = 1
useGlobal = false

[servers.repoOnly]
default = "a"
[servers.repoOnly.profiles.a]
command = ${JSON.stringify(process.execPath)}
`,
    );

    const env = { ...process.env, SIMPLE_MCP_HOME: home };

    const { stdout: listText } = await run(process.execPath, [bin, "list"], { cwd: repo, env });
    expect(listText).toContain("ignored: useGlobal = false");
    expect(listText).toContain("repo/.simple-mcp/config.toml");
    expect(listText).toContain("repoOnly");
    expect(listText).not.toContain("broken");

    const { stdout: listJsonRaw } = await run(process.execPath, [bin, "list", "--json"], {
      cwd: repo,
      env,
    });
    const listJson = JSON.parse(listJsonRaw) as {
      useGlobal: boolean;
      useGlobalSource?: string;
      servers: { name: string }[];
      errors: string[];
    };
    expect(listJson.useGlobal).toBe(false);
    expect(listJson.useGlobalSource).toContain("repo/.simple-mcp/config.toml");
    expect(listJson.servers.map((s) => s.name)).toEqual(["repoOnly"]);
    expect(listJson.errors).toEqual([]);

    const { stdout: checkText } = await run(process.execPath, [bin, "check"], { cwd: repo, env });
    expect(checkText).toContain("OK");
    expect(checkText).toContain("useGlobal = false");
    expect(checkText).toContain("repo/.simple-mcp/config.toml");

    const { stdout: checkJsonRaw } = await run(process.execPath, [bin, "check", "--json"], {
      cwd: repo,
      env,
    });
    const checkJson = JSON.parse(checkJsonRaw) as {
      ok: boolean;
      useGlobal: boolean;
      useGlobalSource?: string;
      errors: unknown[];
    };
    expect(checkJson.ok).toBe(true);
    expect(checkJson.useGlobal).toBe(false);
    expect(checkJson.useGlobalSource).toContain("repo/.simple-mcp/config.toml");
    expect(checkJson.errors).toEqual([]);
  });

  it("setup refuses without --yes in non-interactive mode, imports with --yes, redacts secrets, and is idempotent", async () => {
    const home = join(dir, "setup-home");
    const repo = join(dir, "setup-repo");
    await mkdir(home, { recursive: true });
    await mkdir(repo, { recursive: true });
    const fakeSecret = "sk-cli-test-secret-do-not-print-55555";

    const claudePath = join(home, ".claude.json");
    const originalClaude = JSON.stringify(
      {
        mcpServers: {
          "chrome-devtools": {
            type: "stdio",
            command: "npx",
            args: ["-y", "chrome-devtools-mcp@latest"],
          },
          "secret-srv": {
            type: "stdio",
            command: "my-mcp",
            env: { API_TOKEN: fakeSecret },
          },
        },
        projects: {
          [repo]: {
            mcpServers: {
              firefox: {
                type: "stdio",
                command: "npx",
                args: ["-y", "firefox-devtools-mcp"],
              },
            },
          },
        },
      },
      null,
      2,
    );
    await writeFile(claudePath, originalClaude);

    const env = { ...process.env, SIMPLE_MCP_HOME: home, HOME: home, PATH: "" };

    // Without --yes in non-interactive mode, refuses and writes nothing
    await expect(run(process.execPath, [bin, "setup"], { cwd: dir, env })).rejects.toThrow(
      /Re-run with --yes/,
    );
    expect(await readFile(claudePath, "utf8")).toBe(originalClaude);

    // With --yes, imports user servers, skips folder-specific servers, redacts secrets, shows backup path
    const { stdout, stderr } = await run(process.execPath, [bin, "setup", "--yes"], {
      cwd: dir,
      env,
    });
    expect(stdout).toContain("Backups saved to:");
    expect(stdout).toContain("API_TOKEN");
    expect(stdout).not.toContain(fakeSecret);
    expect(stderr).not.toContain(fakeSecret);

    const globalCfg = await readFile(join(home, ".simple-mcp", "config.toml"), "utf8");
    expect(globalCfg).toContain("chrome-devtools");
    expect(globalCfg).toContain("${API_TOKEN}");
    expect(globalCfg).not.toContain(fakeSecret);
    expect(globalCfg).not.toContain("firefox");

    // Running setup --yes a second time makes no further changes
    const { stdout: secondOut } = await run(process.execPath, [bin, "setup", "--yes"], {
      cwd: dir,
      env,
    });
    expect(secondOut).toContain("No changes needed");
  });
});
