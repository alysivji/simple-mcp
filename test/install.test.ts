import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseHeaderArg, planAddServer } from "../src/config/add.js";
import { buildServeEntry, releaseTarballUrl } from "../src/config/install.js";
import { version } from "../src/version.js";

const expectedServe = buildServeEntry();
const expectedUrl = releaseTarballUrl(version);

const run = promisify(execFile);
const bin = fileURLToPath(new URL("../dist/cli/main.js", import.meta.url));

describe("simple-mcp install", () => {
  let dir: string;
  let home: string;
  let repo: string;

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
      ...expectedServe,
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
    expect(updated).toContain('command = "npx"');
    expect(updated).toContain(`args = ["-y", "${expectedUrl}", "serve"]`);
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
    expect(updated.mcpServers["simple-mcp"]).toEqual(expectedServe);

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

  it("codex preserves startup_timeout_sec, inline comments, and multi-line env_vars, and refuses unsafe inline tables", async () => {
    const codexDir = join(home, ".codex");
    const codexPath = join(codexDir, "config.toml");
    await mkdir(codexDir, { recursive: true });
    await mkdir(join(home, ".simple-mcp"), { recursive: true });
    await writeFile(
      join(home, ".simple-mcp", "config.toml"),
      `version = 1
[servers.api]
default = "a"
[servers.api.profiles.a]
command = "npx"
env = { TOKEN = "\${NEW_VAR}" }
`,
    );

    const initial = `# Top comment
[mcp_servers.simple-mcp]
# Keep this comment
command = "simple-mcp"
args = ["serve"]
startup_timeout_sec = 60
env_vars = [
  "KEEP_ONE",
  "KEEP_TWO",
]
`;
    await writeFile(codexPath, initial);

    await run(process.execPath, [bin, "install", "codex", "--yes"], {
      cwd: repo,
      env: isolatedEnv(),
    });
    const updated = await readFile(codexPath, "utf8");
    expect(updated).toContain("# Keep this comment");
    expect(updated).toContain("startup_timeout_sec = 60");
    expect(updated).toContain('env_vars = ["KEEP_ONE", "KEEP_TWO", "NEW_VAR"]');

    // Second run makes no changes
    const { stdout: secondOut } = await run(process.execPath, [bin, "install", "codex", "--yes"], {
      cwd: repo,
      env: isolatedEnv(),
    });
    expect(secondOut).toContain("No changes needed");

    // Inline table cannot be edited safely -> leaves file untouched
    const inlineToml = 'mcp_servers.simple-mcp = { command = "old", args = [] }\n';
    await writeFile(codexPath, inlineToml);
    await expect(
      run(process.execPath, [bin, "install", "codex", "--yes"], {
        cwd: repo,
        env: isolatedEnv(),
      }),
    ).rejects.toThrow(/Cannot safely edit/);
    expect(await readFile(codexPath, "utf8")).toBe(inlineToml);
  });

  it("does not reformat unrelated JSON or leak secrets in compact, 4-space, tab-indented Claude Code or agy configs", async () => {
    const cases: { name: string; content: string; unrelatedSnippet: string; secret: string }[] = [
      {
        name: "compact",
        content:
          '{"theme":"dark","mcpServers":{"other":{"command":"x","env":{"S":"secret-compact-1"}}}}',
        unrelatedSnippet:
          '"theme":"dark","mcpServers":{"other":{"command":"x","env":{"S":"secret-compact-1"}}',
        secret: "secret-compact-1",
      },
      {
        name: "4-space",
        content: `{\n    "theme": "dark",\n    "mcpServers": {\n        "other": {\n            "command": "x",\n            "env": {\n                "S": "secret-4space-2"\n            }\n        }\n    }\n}\n`,
        unrelatedSnippet:
          '    "theme": "dark",\n    "mcpServers": {\n        "other": {\n            "command": "x",\n            "env": {\n                "S": "secret-4space-2"\n            }\n        }',
        secret: "secret-4space-2",
      },
      {
        name: "tab-indented",
        content: `{\n\t"theme": "dark",\n\t"mcpServers": {\n\t\t"other": {\n\t\t\t"command": "x",\n\t\t\t"env": {\n\t\t\t\t"S": "secret-tab-3"\n\t\t\t}\n\t\t}\n\t}\n}\n`,
        unrelatedSnippet:
          '\t"theme": "dark",\n\t"mcpServers": {\n\t\t"other": {\n\t\t\t"command": "x",\n\t\t\t"env": {\n\t\t\t\t"S": "secret-tab-3"\n\t\t\t}\n\t\t}',
        secret: "secret-tab-3",
      },
    ];

    const claudePath = join(home, ".claude.json");
    for (const c of cases) {
      await writeFile(claudePath, c.content);

      // Declined (non-interactive without --yes): no secret in output, file unchanged
      let declinedOut = "";
      try {
        await run(process.execPath, [bin, "install", "claude-code"], {
          cwd: repo,
          env: isolatedEnv(),
        });
      } catch (err) {
        const e = err as { stdout?: string; stderr?: string };
        declinedOut = `${e.stdout ?? ""}\n${e.stderr ?? ""}`;
      }
      expect(declinedOut).not.toContain(c.secret);
      expect(await readFile(claudePath, "utf8")).toBe(c.content);

      // Applied with --yes: no secret in output, unrelated text preserved byte-for-byte
      const { stdout } = await run(process.execPath, [bin, "install", "claude-code", "--yes"], {
        cwd: repo,
        env: isolatedEnv(),
      });
      expect(stdout).not.toContain(c.secret);
      const updated = await readFile(claudePath, "utf8");
      expect(updated).toContain(c.unrelatedSnippet);
      expect(JSON.parse(updated).mcpServers["simple-mcp"]).toEqual({
        type: "stdio",
        ...expectedServe,
      });
    }

    // agy case: replacing existing simple-mcp with env secret does not leak secret
    const agyDir = join(home, ".gemini", "config");
    const agyPath = join(agyDir, "mcp_config.json");
    await mkdir(agyDir, { recursive: true });
    await writeFile(
      agyPath,
      '{\n    "mcpServers": {\n        "other": { "command": "x", "env": { "K": "agy-secret-4" } },\n        "simple-mcp": { "command": "old", "env": { "OLD": "agy-old-secret-5" } }\n    }\n}\n',
    );
    const { stdout: agyOut } = await run(process.execPath, [bin, "install", "agy", "--yes"], {
      cwd: repo,
      env: isolatedEnv(),
    });
    expect(agyOut).not.toContain("agy-secret-4");
    expect(agyOut).not.toContain("agy-old-secret-5");
    const updatedAgy = await readFile(agyPath, "utf8");
    expect(updatedAgy).toContain('"other": { "command": "x", "env": { "K": "agy-secret-4" } }');
  });

  it("lists every Claude Code local project folder with -s local and shell-safe quoting", async () => {
    const claudePath = join(home, ".claude.json");
    await writeFile(
      claudePath,
      JSON.stringify(
        {
          projects: {
            "/tmp/repo-one": {
              mcpServers: { tilt: { command: "npx", args: ["tilt-mcp"] } },
            },
            "/tmp/my repo with spaces": {
              mcpServers: { tilt: { command: "npx", args: ["tilt-mcp"] } },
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
    expect(stdout).toContain("local: /tmp/repo-one");
    expect(stdout).toContain("cd /tmp/repo-one && claude mcp remove tilt -s local");
    expect(stdout).toContain("local: /tmp/my repo with spaces");
    expect(stdout).toContain("cd '/tmp/my repo with spaces' && claude mcp remove tilt -s local");
    expect(stdout).not.toContain("-s project");
  });
});

describe("planAddServer (remote servers)", () => {
  let dir: string;
  let home: string;
  let repo: string;

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "smcp-add-remote-")));
    home = join(dir, "home");
    repo = join(dir, "repo");
    await mkdir(home, { recursive: true });
    await mkdir(join(repo, ".git"), { recursive: true });
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("plans a URL-only remote server profile", async () => {
    const plan = await planAddServer({
      name: "deepwiki",
      url: "https://mcp.deepwiki.com/mcp",
      cwd: repo,
      env: { HOME: home },
    });
    expect(plan.change.after).toContain("[servers.deepwiki]");
    expect(plan.change.after).toContain("[servers.deepwiki.profiles.default]");
    expect(plan.change.after).toContain('url = "https://mcp.deepwiki.com/mcp"');
    expect(plan.change.after).not.toContain("\nheaders =");
    expect(plan.change.after).not.toContain("\ncommand =");
  });

  it("plans a remote server with multiple headers including ${VAR} templates", async () => {
    const plan = await planAddServer({
      name: "sentry",
      url: "https://mcp.sentry.dev/mcp",
      headers: {
        Authorization: "Sentry-Bearer ${SENTRY_TOKEN}",
        "X-Client": "simple-mcp",
      },
      cwd: repo,
      env: { HOME: home },
    });
    expect(plan.change.after).toContain('url = "https://mcp.sentry.dev/mcp"');
    expect(plan.change.after).toContain(
      'headers = { Authorization = "Sentry-Bearer ${SENTRY_TOKEN}", X-Client = "simple-mcp" }',
    );
  });

  it("rejects specifying both url and command, or neither, or headers without url", async () => {
    await expect(
      planAddServer({
        name: "bad",
        url: "https://mcp.sentry.dev/mcp",
        command: "npx",
        args: ["foo"],
        cwd: repo,
        env: { HOME: home },
      }),
    ).rejects.toThrow(/either --url or -- <command\.\.\.>, not both/i);

    await expect(
      planAddServer({
        name: "bad",
        cwd: repo,
        env: { HOME: home },
      }),
    ).rejects.toThrow(/either --url <url> or -- <command\.\.\.>/i);

    await expect(
      planAddServer({
        name: "bad",
        command: "npx",
        headers: { "X-Client": "simple-mcp" },
        cwd: repo,
        env: { HOME: home },
      }),
    ).rejects.toThrow(/--header can only be used with --url/i);
  });

  it("refuses literal secrets in Authorization header without repeating the secret", async () => {
    const secret = "sntryu_super_secret_token_987654";
    let errMsg = "";
    try {
      await planAddServer({
        name: "sentry",
        url: "https://mcp.sentry.dev/mcp",
        headers: { Authorization: `Sentry-Bearer ${secret}` },
        cwd: repo,
        env: { HOME: home },
      });
    } catch (err) {
      errMsg = err instanceof Error ? err.message : String(err);
    }
    expect(errMsg).toContain("simple-mcp env set SENTRY_TOKEN=<value>");
    expect(errMsg).toContain("${SENTRY_TOKEN}");
    expect(errMsg).not.toContain(secret);
  });

  it("refuses literal secrets in URL query parameters without repeating the secret", async () => {
    const secret = "api_secret_value_12345";
    let errMsg = "";
    try {
      await planAddServer({
        name: "myapi",
        url: `https://example.com/mcp?api_key=${secret}`,
        cwd: repo,
        env: { HOME: home },
      });
    } catch (err) {
      errMsg = err instanceof Error ? err.message : String(err);
    }
    expect(errMsg).toContain("simple-mcp env set MYAPI_API_KEY=<value>");
    expect(errMsg).toContain("${MYAPI_API_KEY}");
    expect(errMsg).not.toContain(secret);
  });

  it("parses valid headers and rejects malformed headers", () => {
    expect(parseHeaderArg("Authorization: Bearer ${MY_TOKEN}")).toEqual({
      name: "Authorization",
      value: "Bearer ${MY_TOKEN}",
    });
    expect(() => parseHeaderArg("MissingColon")).toThrow(/Expected "Name: value"/);
    expect(() => parseHeaderArg(": value")).toThrow(/cannot be empty/);
  });

  it("refuses template defaults, literals next to templates, and URL credentials with templates", async () => {
    const cases = [
      {
        secret: "LITSECRET2",
        opts: {
          name: "s1",
          url: "https://example.com/mcp",
          headers: { Authorization: "Bearer ${T:-LITSECRET2}" },
        },
      },
      {
        secret: "LITSECRET3",
        opts: {
          name: "s2",
          url: "https://example.com/mcp",
          headers: { Authorization: "Bearer LITSECRET3${T}" },
        },
      },
      {
        secret: "LITSECRET5",
        opts: {
          name: "s3",
          url: "https://u:LITSECRET5@a.com/${P}",
        },
      },
    ];

    for (const { secret, opts } of cases) {
      let errMsg = "";
      try {
        await planAddServer({ ...opts, cwd: repo, env: { HOME: home } });
      } catch (err) {
        errMsg = err instanceof Error ? err.message : String(err);
      }
      expect(errMsg).not.toBe("");
      expect(errMsg).not.toContain(secret);
    }
  });

  it("accepts Bearer ${T}, Sentry-Bearer ${T}, ${T}, Cookie templates, and harmless literals", async () => {
    const plan = await planAddServer({
      name: "good",
      url: "https://example.com/mcp?v=1",
      headers: {
        Authorization: "Bearer ${T}",
        "X-Alt-Auth": "Sentry-Bearer ${T}",
        "X-Api-Key": "${T}",
        Cookie: "sid=${SID}; theme=${THEME}",
        "X-Version": "1",
      },
      cwd: repo,
      env: { HOME: home },
    });
    expect(plan.change.after).toContain('url = "https://example.com/mcp?v=1"');
    expect(plan.change.after).toContain('Authorization = "Bearer ${T}"');
    expect(plan.change.after).toContain('X-Alt-Auth = "Sentry-Bearer ${T}"');
    expect(plan.change.after).toContain('X-Api-Key = "${T}"');
    expect(plan.change.after).toContain('Cookie = "sid=${SID}; theme=${THEME}"');
    expect(plan.change.after).toContain('X-Version = "1"');
  });

  it("suggests --global in env set when adding globally", async () => {
    let errMsg = "";
    try {
      await planAddServer({
        name: "sentry",
        url: "https://mcp.sentry.dev/mcp",
        headers: { Authorization: "Sentry-Bearer literal-secret-999" },
        global: true,
        cwd: repo,
        env: { HOME: home },
      });
    } catch (err) {
      errMsg = err instanceof Error ? err.message : String(err);
    }
    expect(errMsg).toContain("simple-mcp env set --global SENTRY_TOKEN=<value>");
    expect(errMsg).toContain("--header 'Authorization: Sentry-Bearer ${SENTRY_TOKEN}'");
    expect(errMsg).not.toContain("literal-secret-999");
  });

  it("refuses bare tokens and unknown scheme words without repeating the secret", async () => {
    const refusedValues = ["lin_api_LITSECRET", "LITSECRET ${T}", "LITSECRET other"];
    for (const value of refusedValues) {
      let errMsg = "";
      try {
        await planAddServer({
          name: "linear",
          url: "https://mcp.example.com/mcp",
          headers: { Authorization: value },
          cwd: repo,
          env: { HOME: home },
        });
      } catch (err) {
        errMsg = err instanceof Error ? err.message : String(err);
      }
      expect(errMsg).toContain("Refusing to write a literal secret");
      expect(errMsg).toContain("--header 'Authorization: ${LINEAR_TOKEN}'");
      expect(errMsg).not.toContain("LITSECRET");
    }
  });

  it("accepts known auth schemes (case-insensitive) and bare templates, and hints on scheme-only", async () => {
    const accepted = ["Bearer ${T}", "bearer ${T}", "Sentry-Bearer ${T}", "Token ${T}", "${T}"];
    for (const [idx, value] of accepted.entries()) {
      const plan = await planAddServer({
        name: `ok${idx}`,
        url: "https://mcp.example.com/mcp",
        headers: { Authorization: value },
        cwd: repo,
        env: { HOME: home },
      });
      expect(plan.change.after).toContain(`Authorization = "${value}"`);
    }

    let errMsg = "";
    try {
      await planAddServer({
        name: "sentry",
        url: "https://mcp.sentry.dev/mcp",
        headers: { Authorization: "Sentry-Bearer" },
        cwd: repo,
        env: { HOME: home },
      });
    } catch (err) {
      errMsg = err instanceof Error ? err.message : String(err);
    }
    expect(errMsg).toMatch(/shell probably expanded an unset variable/i);
    expect(errMsg).toContain("--header 'Authorization: Sentry-Bearer ${SENTRY_TOKEN}'");
  });
});
