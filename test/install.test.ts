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

describe("simple-mcp install", () => {
  let dir: string;
  let home: string;
  let repo: string;

  beforeAll(async () => {
    await run("npm", ["run", "build"], { cwd: root });
  }, 60_000);

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "smcp-install-")));
    home = join(dir, "home");
    repo = join(dir, "repo");
    await mkdir(home, { recursive: true });
    await mkdir(join(repo, ".git"), { recursive: true });
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function isolatedEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
    return {
      ...process.env,
      HOME: home,
      SIMPLE_MCP_HOME: home,
      PATH: "",
      CODEX_HOME: "",
      ...extra,
    };
  }

  it("install --help lists valid harness names", async () => {
    const { stdout } = await run(process.execPath, [bin, "install", "--help"], {
      cwd: repo,
      env: isolatedEnv(),
    });
    expect(stdout).toContain("claude-code");
    expect(stdout).toContain("codex");
    expect(stdout).toContain("agy");
  });

  it("exits 1 and lists valid names for missing or unknown harness, even with --yes", async () => {
    for (const args of [
      [bin, "install", "--yes"],
      [bin, "install", "unknown-agent", "--yes"],
    ]) {
      let stderr = "";
      let code: number | undefined;
      try {
        await run(process.execPath, args, { cwd: repo, env: isolatedEnv() });
      } catch (err) {
        const e = err as { stderr?: string; code?: number };
        stderr = e.stderr ?? "";
        code = e.code;
      }
      expect(code).toBe(1);
      expect(stderr).toContain("claude-code");
      expect(stderr).toContain("codex");
      expect(stderr).toContain("agy");
    }
  });

  it("errors when the named harness is not installed", async () => {
    await expect(
      run(process.execPath, [bin, "install", "codex", "--yes"], {
        cwd: repo,
        env: isolatedEnv(),
      }),
    ).rejects.toThrow(/does not appear to be installed/);
  });

  it("installs claude-code, preserves unrelated settings, warns about existing servers without leaking secrets, and is idempotent", async () => {
    const claudePath = join(home, ".claude.json");
    await writeFile(
      claudePath,
      JSON.stringify(
        {
          theme: "dark",
          mcpServers: {
            "chrome-devtools": {
              command: "npx",
              args: ["-y", "chrome-devtools-mcp"],
              env: { API_KEY: "super-secret-claude-token" },
            },
          },
          projects: {
            "/tmp/proj": {
              mcpServers: {
                tilt: { command: "npx", args: ["tilt-mcp"] },
              },
            },
          },
        },
        null,
        2,
      ),
    );

    const { stdout } = await run(process.execPath, [bin, "install", "claude-code", "--yes"], {
      cwd: repo,
      env: isolatedEnv(),
    });
    expect(stdout).toContain("chrome-devtools");
    expect(stdout).toContain("claude mcp remove chrome-devtools -s user");
    expect(stdout).toContain("tilt");
    expect(stdout).not.toContain("super-secret-claude-token");

    const updated = JSON.parse(await readFile(claudePath, "utf8")) as {
      theme: string;
      mcpServers: Record<string, unknown>;
    };
    expect(updated.theme).toBe("dark");
    expect(updated.mcpServers["chrome-devtools"]).toBeDefined();
    expect(updated.mcpServers["simple-mcp"]).toEqual({
      type: "stdio",
      command: "simple-mcp",
      args: ["serve"],
    });

    // Starter global config was also created
    const globalCfg = await readFile(join(home, ".simple-mcp", "config.toml"), "utf8");
    expect(globalCfg).toContain("version = 1");

    // Second run makes no changes
    const { stdout: secondOut } = await run(
      process.execPath,
      [bin, "install", "claude-code", "--yes"],
      { cwd: repo, env: isolatedEnv() },
    );
    expect(secondOut).toContain("No changes needed");
  });

  it("installs codex, preserves comments, collects env_vars from global and repo configs (including defaults) without values, and keeps existing env_vars", async () => {
    const codexDir = join(home, ".codex");
    const codexPath = join(codexDir, "config.toml");
    await mkdir(codexDir, { recursive: true });
    await mkdir(join(home, ".simple-mcp"), { recursive: true });
    await mkdir(join(repo, ".simple-mcp"), { recursive: true });

    await writeFile(
      join(home, ".simple-mcp", "config.toml"),
      `version = 1
[servers.chrome]
default = "a"
[servers.chrome.profiles.a]
command = "npx"
args = ["--url", "\${CHROME_URL:-http://localhost:9222}"]
`,
    );
    await writeFile(
      join(repo, ".simple-mcp", "config.toml"),
      `version = 1
[servers.api]
default = "a"
[servers.api.profiles.a]
command = "npx"
env = { TOKEN = "\${API_SECRET}" }
`,
    );

    const initialCodex = `# User comment at top\nmodel = "o3"\n\n[mcp_servers.tilt]\ncommand = "npx"\nargs = ["tilt-mcp"]\nenv = { SECRET = "codex-secret-value" }\n\n[mcp_servers.simple-mcp]\ncommand = "simple-mcp"\nargs = ["serve"]\nenv_vars = ["EXISTING_VAR"]\n`;
    await writeFile(codexPath, initialCodex);

    const { stdout } = await run(process.execPath, [bin, "install", "codex", "--yes"], {
      cwd: repo,
      env: isolatedEnv({ API_SECRET: "real-secret-never-shown" }),
    });
    expect(stdout).toContain("tilt");
    expect(stdout).toContain("codex mcp remove tilt");
    expect(stdout).not.toContain("codex-secret-value");
    expect(stdout).not.toContain("real-secret-never-shown");

    const updated = await readFile(codexPath, "utf8");
    expect(updated).toContain("# User comment at top");
    expect(updated).toContain('model = "o3"');
    expect(updated).toContain("[mcp_servers.tilt]");
    expect(updated).toContain('env_vars = ["API_SECRET", "CHROME_URL", "EXISTING_VAR"]');
    expect(updated).not.toContain("real-secret-never-shown");

    // Second run makes no changes
    const { stdout: secondOut } = await run(process.execPath, [bin, "install", "codex", "--yes"], {
      cwd: repo,
      env: isolatedEnv(),
    });
    expect(secondOut).toContain("No changes needed");
  });

  it("installs agy on an empty 0-byte mcp_config.json and leaves invalid JSON untouched", async () => {
    const agyDir = join(home, ".gemini", "config");
    const agyPath = join(agyDir, "mcp_config.json");
    await mkdir(agyDir, { recursive: true });
    await writeFile(agyPath, ""); // 0-byte file

    await run(process.execPath, [bin, "install", "agy", "--yes"], {
      cwd: repo,
      env: isolatedEnv(),
    });
    const updated = JSON.parse(await readFile(agyPath, "utf8")) as {
      mcpServers: Record<string, unknown>;
    };
    expect(updated.mcpServers["simple-mcp"]).toEqual({
      command: "simple-mcp",
      args: ["serve"],
    });

    // Broken JSON is reported and left untouched
    await writeFile(agyPath, "{ broken json");
    await expect(
      run(process.execPath, [bin, "install", "agy", "--yes"], {
        cwd: repo,
        env: isolatedEnv(),
      }),
    ).rejects.toThrow(/not valid JSON/);
    expect(await readFile(agyPath, "utf8")).toBe("{ broken json");
  });
});
