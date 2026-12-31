import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkLayeredConfig } from "../src/config/check.js";
import { loadConfigLenient, loadLayeredConfig } from "../src/config/config.js";
import { parseEnvFile, planEnvFileUpdate, updateEnvFileContent } from "../src/config/env-file.js";
import { applySetupPlan, planSetup } from "../src/config/setup.js";
import {
  expandProfileTemplates,
  parseTemplate,
  resolveServerSettings,
} from "../src/config/templates.js";
import { connectUpstream } from "../src/proxy/upstream.js";
import { fixtureArgs } from "./fixtures/node-args.js";

const run = promisify(execFile);
const root = fileURLToPath(new URL("..", import.meta.url));
const bin = join(root, "dist/cli/main.js");
const profileFixture = join(root, "test/fixtures/profile-server.ts");

describe(".env file parsing and editing", () => {
  it("parses comments, export prefix, quoted/unquoted values, and reports malformed lines", () => {
    const raw = [
      "# comment",
      "PLAIN=hello",
      "export EXPORTED=world",
      'DOUBLE="line1\\nline2"',
      "SINGLE='literal # not comment'",
      "INLINE=value # trailing comment",
      "BAD_LINE_NO_EQUALS",
      "123BAD=val",
    ].join("\n");

    const parsed = parseEnvFile(raw, "/tmp/.env");
    expect(parsed.values).toEqual({
      PLAIN: "hello",
      EXPORTED: "world",
      DOUBLE: "line1\nline2",
      SINGLE: "literal # not comment",
      INLINE: "value",
    });
    expect(parsed.errors).toHaveLength(2);
    expect(parsed.errors[0]?.line).toBe(7);
    expect(parsed.errors[1]?.line).toBe(8);
  });

  it("updates and unsets keys while preserving comments and unrelated entries", () => {
    const before = "# My secrets\nKEEP=1\nCHANGE=old\nREMOVE=gone\n";
    const after = updateEnvFileContent(before, {
      CHANGE: "new val",
      REMOVE: null,
      ADDED: "fresh",
    });
    expect(after).toBe('# My secrets\nKEEP=1\nCHANGE="new val"\nADDED=fresh\n');
  });

  it("plans 0600 env file updates with redacted preview", async () => {
    const dir = await mkdtemp(join(tmpdir(), "smcp-env-"));
    try {
      const target = join(dir, ".env");
      const secret = "ghp_super_secret_token_999";
      const plan = await planEnvFileUpdate(target, { GITHUB_TOKEN: secret });
      expect(plan.newFileMode).toBe(0o600);
      expect(plan.preview).toContain("+ GITHUB_TOKEN=[REDACTED]");
      expect(plan.preview).not.toContain(secret);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("declared settings schema, validation, and precedence", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "smcp-settings-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("rejects secret = true with agentSettable = true, invalid defaults, and undeclared ${settings.*}", async () => {
    const cfgPath = join(dir, "config.toml");
    await writeFile(
      cfgPath,
      [
        "version = 1",
        "[servers.bad_secret]",
        'default = "p"',
        "[servers.bad_secret.settings.token]",
        "secret = true",
        "agentSettable = true",
        "[servers.bad_secret.profiles.p]",
        'command = "node"',
        "",
        "[servers.bad_default]",
        'default = "p"',
        "[servers.bad_default.settings.port]",
        'type = "integer"',
        'default = "not-a-number"',
        "[servers.bad_default.profiles.p]",
        'command = "node"',
        "",
        "[servers.undeclared_ref]",
        'default = "p"',
        "[servers.undeclared_ref.profiles.p]",
        'command = "node"',
        'args = ["${settings.missing_key}"]',
      ].join("\n"),
    );

    const loaded = await loadConfigLenient(cfgPath);
    expect(loaded.serverErrors.bad_secret?.some((e) => e.problem.includes("secret settings"))).toBe(
      true,
    );
    expect(
      loaded.serverErrors.bad_default?.some((e) => e.problem.includes("expected an integer")),
    ).toBe(true);
    expect(
      loaded.serverErrors.undeclared_ref?.some((e) => e.problem.includes("undeclared setting")),
    ).toBe(true);
  });

  it("enforces precedence: override > process env > repo .env > global .env > default", () => {
    const settings = {
      port: {
        type: "integer" as const,
        env: "TILT_PORT",
        default: "10350",
        secret: false,
      },
      token: {
        type: "string" as const,
        env: "API_TOKEN",
        secret: true,
      },
    };

    // Default only
    expect(resolveServerSettings(settings, { env: {} }).port).toMatchObject({
      value: "10350",
      source: "default",
    });

    // Global .env beats default
    expect(
      resolveServerSettings(settings, { env: {}, globalEnv: { TILT_PORT: "10351" } }).port,
    ).toMatchObject({ value: "10351", source: "global_env" });

    // Repo .env beats global .env
    expect(
      resolveServerSettings(settings, {
        env: {},
        globalEnv: { TILT_PORT: "10351" },
        repoEnv: { TILT_PORT: "10352" },
      }).port,
    ).toMatchObject({ value: "10352", source: "repo_env" });

    // Process env beats repo .env
    expect(
      resolveServerSettings(settings, {
        env: { TILT_PORT: "10353" },
        globalEnv: { TILT_PORT: "10351" },
        repoEnv: { TILT_PORT: "10352" },
      }).port,
    ).toMatchObject({ value: "10353", source: "env" });

    // Runtime override beats process env
    expect(
      resolveServerSettings(settings, {
        env: { TILT_PORT: "10353" },
        globalEnv: { TILT_PORT: "10351" },
        repoEnv: { TILT_PORT: "10352" },
        overrides: { port: "10354" },
      }).port,
    ).toMatchObject({ value: "10354", source: "override" });

    // Single-pass expansion prevents double-expansion of `${VAR}` inside setting values
    const expanded = expandProfileTemplates(
      {
        command: "node",
        args: ["--val", "${settings.token}"],
        agentSelectable: true,
      },
      {
        env: { OTHER: "leaked" },
        settings,
        overrides: { token: "literal-${OTHER}" },
      },
    );
    expect(expanded.ok).toBe(true);
    if (expanded.ok) {
      expect(expanded.args).toEqual(["--val", "literal-${OTHER}"]);
      expect(expanded.envValues).toContain("literal-${OTHER}");
    }
  });

  it("keeps ~/.simple-mcp/.env active when useGlobal = false and warns on unignored repo .env", async () => {
    const home = join(dir, "home");
    const repo = join(dir, "repo");
    await mkdir(join(home, ".simple-mcp"), { recursive: true });
    await mkdir(join(repo, ".simple-mcp"), { recursive: true });
    await run("git", ["init"], { cwd: repo });

    await writeFile(join(home, ".simple-mcp", ".env"), "SHARED_TOKEN=global-secret-123\n");
    await writeFile(join(repo, ".simple-mcp", ".env"), "LOCAL_PORT=2000\n");
    await writeFile(
      join(repo, ".simple-mcp", "config.toml"),
      [
        "version = 1",
        "useGlobal = false",
        "[servers.svc]",
        'default = "main"',
        "[servers.svc.settings.token]",
        'env = "SHARED_TOKEN"',
        "secret = true",
        "[servers.svc.settings.port]",
        'type = "integer"',
        'env = "LOCAL_PORT"',
        "[servers.svc.profiles.main]",
        `command = ${JSON.stringify(process.execPath)}`,
        'args = ["--port", "${settings.port}"]',
        'env = { TOKEN = "${settings.token}" }',
      ].join("\n"),
    );

    const loaded = await loadLayeredConfig(undefined, { cwd: repo, homeDir: home, env: {} });
    expect(loaded.useGlobal).toBe(false);
    expect(loaded.envFiles.globalValues.SHARED_TOKEN).toBe("global-secret-123");
    expect(loaded.envFiles.repoValues.LOCAL_PORT).toBe("2000");

    const checked = await checkLayeredConfig(undefined, { cwd: repo, homeDir: home, env: {} });
    expect(checked.ok).toBe(true);
    expect(checked.warnings.some((w) => w.includes(".gitignore"))).toBe(true);

    // Once gitignored, the warning clears.
    await writeFile(join(repo, ".gitignore"), ".simple-mcp/.env\n");
    const checkedIgnored = await checkLayeredConfig(undefined, {
      cwd: repo,
      homeDir: home,
      env: {},
    });
    expect(checkedIgnored.ok).toBe(true);
    expect(checkedIgnored.warnings).toHaveLength(0);
  });

  it("handles parseTemplate edge cases cleanly without regexes", () => {
    expect(parseTemplate("plain text")).toEqual([{ kind: "text", value: "plain text" }]);
    expect(parseTemplate("${A}${B}")).toEqual([
      { kind: "env", name: "A" },
      { kind: "env", name: "B" },
    ]);
    expect(parseTemplate("${URL:-http://127.0.0.1:9222}")).toEqual([
      { kind: "env", name: "URL", defaultValue: "http://127.0.0.1:9222" },
    ]);
    expect(parseTemplate("${settings.browser-url}")).toEqual([
      { kind: "setting", key: "browser-url" },
    ]);
    // Unclosed, invalid identifier, and empty setting key stay literal text.
    expect(parseTemplate("before ${UNCLOSED")).toEqual([
      { kind: "text", value: "before " },
      { kind: "text", value: "${UNCLOSED" },
    ]);
    expect(parseTemplate("${123} ${settings.} ${OK}")).toEqual([
      { kind: "text", value: "${" },
      { kind: "text", value: "123} " },
      { kind: "text", value: "${" },
      { kind: "text", value: "settings.} " },
      { kind: "env", name: "OK" },
    ]);
  });

  it("reports agent-actionable missing_setting and invalid_setting errors and redacts .env secrets from stderr", async () => {
    const home = join(dir, "home");
    const repo = join(dir, "repo");
    await mkdir(join(home, ".simple-mcp"), { recursive: true });
    await mkdir(join(repo, ".simple-mcp"), { recursive: true });

    await writeFile(
      join(repo, ".simple-mcp", ".env"),
      "BAD_PORT=not-an-int\nMY_SECRET=ultra_secret_98765\n",
    );
    await writeFile(
      join(repo, ".simple-mcp", "config.toml"),
      [
        "version = 1",
        "[servers.app]",
        'default = "main"',
        "[servers.app.settings.browser_url]",
        'description = "Remote browser URL"',
        'env = "BROWSER_URL"',
        "[servers.app.settings.port]",
        'type = "integer"',
        'env = "BAD_PORT"',
        "[servers.app.profiles.main]",
        `command = ${JSON.stringify(process.execPath)}`,
        'args = ["--url", "${settings.browser_url}", "--port", "${settings.port}"]',
      ].join("\n"),
    );

    const checked = await checkLayeredConfig(undefined, { cwd: repo, homeDir: home, env: {} });
    expect(checked.ok).toBe(false);
    const missingErr = checked.errors.find((e) => e.code === "missing_setting");
    expect(missingErr).toBeDefined();
    expect(missingErr?.agentActionable).toBe(true);
    expect(missingErr?.fix).toContain('configure(server="app", settings={ "browser_url":');
    const formattedMissing = checked.formatted.find((f) =>
      f.includes('needs setting "browser_url"'),
    );
    expect(formattedMissing).toContain("configure tool");
    expect(formattedMissing).not.toContain("Retrying will not help");

    const invalidErr = checked.errors.find((e) => e.code === "invalid_setting");
    expect(invalidErr).toBeDefined();
    expect(invalidErr?.problem).toContain("expected an integer");

    // Verify secret values from .env / secret settings are redacted if a failing process prints them to stderr.
    await expect(
      connectUpstream(
        "main",
        {
          command: process.execPath,
          args: ["-e", "console.error('boom ' + process.env.LEAKED); process.exit(2);"],
          env: { LEAKED: "${settings.secret_key}" },
          agentSelectable: true,
        },
        {
          serverName: "app",
          configPath: join(repo, ".simple-mcp", "config.toml"),
          settings: {
            secret_key: { type: "string", env: "MY_SECRET", secret: true },
          },
          repoEnv: { MY_SECRET: "ultra_secret_98765" },
          env: {},
        },
      ),
    ).rejects.toSatisfy((err: Error) => {
      expect(err.message).toContain("[REDACTED]");
      expect(err.message).not.toContain("ultra_secret_98765");
      return true;
    });
  });
});

describe("gateway runtime configure, use_profile with settings, .env live reload, and CLI", () => {
  let dir: string;
  let home: string;
  let repo: string;
  let configPath: string;
  let env: Record<string, string>;
  const clients: Client[] = [];

  const cli = (...args: string[]) => run(process.execPath, [bin, ...args], { cwd: repo, env });

  async function connectGateway(): Promise<Client> {
    const client = new Client({ name: "test-agent", version: "1.0.0" });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [bin, "serve"],
        cwd: repo,
        env,
        stderr: "ignore",
      }),
    );
    clients.push(client);
    return client;
  }

  async function callGateway(client: Client, name: string, args: Record<string, unknown> = {}) {
    const res = (await client.callTool({ name, arguments: args })) as {
      isError?: boolean;
      content: { type: string; text: string }[];
    };
    const text = res.content.map((c) => c.text).join("\n");
    return { isError: Boolean(res.isError), text };
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "smcp-rt-cfg-"));
    home = join(dir, "home");
    repo = join(dir, "repo");
    await mkdir(join(home, ".simple-mcp"), { recursive: true });
    await mkdir(join(repo, ".simple-mcp"), { recursive: true });
    await run("git", ["init"], { cwd: repo });
    await writeFile(join(repo, ".gitignore"), ".simple-mcp/.env\n");

    configPath = join(repo, ".simple-mcp", "config.toml");
    env = {
      ...getDefaultEnvironment(),
      HOME: home,
      SIMPLE_MCP_HOME: home,
      SIMPLE_MCP_RUNTIME_DIR: join(dir, "run"),
      SIMPLE_MCP_CACHE_DIR: join(dir, "cache"),
    };

    const pArgs = (idExpr: string) => JSON.stringify(fixtureArgs(profileFixture, idExpr));

    await writeFile(
      configPath,
      [
        "version = 1",
        "[servers.fx]",
        'default = "main"',
        'description = "Configurable fixture"',
        "[servers.fx.settings.label]",
        'description = "Label returned by whoami"',
        'env = "FX_LABEL"',
        'default = "default-label"',
        "[servers.fx.settings.port]",
        'description = "Port number"',
        'type = "integer"',
        'default = "3000"',
        "[servers.fx.settings.mode]",
        'allowed = ["fast", "safe"]',
        'default = "fast"',
        "[servers.fx.settings.extra_flag]",
        'description = "Optional extra flag passed to fixture"',
        'default = "--ok"',
        "[servers.fx.settings.unused_in_main]",
        'description = "Setting not referenced by main profile"',
        'default = "noop"',
        "[servers.fx.settings.api_key]",
        'description = "Secret API key"',
        'env = "FX_API_KEY"',
        "secret = true",
        "[servers.fx.settings.locked]",
        'default = "v1"',
        "agentSettable = false",
        "[servers.fx.profiles.main]",
        `command = ${JSON.stringify(process.execPath)}`,
        `args = ${JSON.stringify([...fixtureArgs(profileFixture, "${settings.label}:${settings.port}:${settings.mode}"), "${settings.extra_flag}"])}`,
        "[servers.fx.profiles.remote]",
        `command = ${JSON.stringify(process.execPath)}`,
        `args = ${pArgs("remote:${settings.label}")}`,
        'env = { SECRET_KEY = "${settings.api_key}" }',
      ].join("\n"),
    );
  });

  afterEach(async () => {
    while (clients.length > 0) {
      const c = clients.pop();
      await c?.close().catch(() => {});
    }
    await rm(dir, { recursive: true, force: true });
  });

  it("supports configure, validation, secret blocking, rollback, reset, CLI set, and .env live reload", async () => {
    const client = await connectGateway();

    // 1. Default value works on first call
    const first = await callGateway(client, "call_tool", { name: "fx.whoami" });
    expect(first.isError).toBe(false);
    expect(first.text).toBe("default-label:3000:fast");

    const pid1 = (await callGateway(client, "call_tool", { name: "fx.pid" })).text;

    // 2. Switching to `remote` before FX_API_KEY is set returns an actionable secret missing_setting error
    const missingSecret = await callGateway(client, "use_profile", {
      server: "fx",
      profile: "remote",
    });
    expect(missingSecret.isError).toBe(true);
    expect(missingSecret.text).toContain('needs setting "api_key"');
    expect(missingSecret.text).toContain("simple-mcp env set FX_API_KEY");
    expect(missingSecret.text).toContain("never pass secrets to the agent");

    // 3. status() lists settings and redacts secrets after `simple-mcp env set`
    await cli("env", "set", "FX_API_KEY=super-secret-xyz");
    const statusRes = await callGateway(client, "status");
    expect(statusRes.isError).toBe(false);
    expect(statusRes.text).not.toContain("super-secret-xyz");
    const statusJson = JSON.parse(statusRes.text.replace(/^\[simple-mcp\][^\n]*\n/, ""));
    expect(statusJson.servers.fx.settings.label).toMatchObject({
      value: "default-label",
      source: "default",
      agentSettable: true,
      secret: false,
    });
    expect(statusJson.servers.fx.settings.api_key).toMatchObject({
      value: "[REDACTED]",
      source: "repo_env",
      agentSettable: false,
      secret: true,
    });

    // 3. Agent cannot set secret or agentSettable = false settings, or invalid types/allowed values
    const badSecret = await callGateway(client, "configure", {
      server: "fx",
      settings: { api_key: "agent-injected" },
    });
    expect(badSecret.isError).toBe(true);
    expect(badSecret.text).toContain("secret");

    const badLocked = await callGateway(client, "configure", {
      server: "fx",
      settings: { locked: "v2" },
    });
    expect(badLocked.isError).toBe(true);
    expect(badLocked.text).toContain("not agent-settable");

    const badInt = await callGateway(client, "configure", {
      server: "fx",
      settings: { port: "abc" },
    });
    expect(badInt.isError).toBe(true);
    expect(badInt.text).toContain("expected an integer");

    const badEnum = await callGateway(client, "configure", {
      server: "fx",
      settings: { mode: "turbo" },
    });
    expect(badEnum.isError).toBe(true);
    expect(badEnum.text).toContain("fast, safe");

    // 4. Valid configure restarts running upstream immediately and updates output
    const cfgOk = await callGateway(client, "configure", {
      server: "fx",
      settings: { label: "custom", port: "4500", mode: "safe" },
    });
    expect(cfgOk.isError).toBe(false);
    expect(JSON.parse(cfgOk.text)).toMatchObject({ restarted: true });

    const afterCfg = await callGateway(client, "call_tool", { name: "fx.whoami" });
    expect(afterCfg.isError).toBe(false);
    expect(afterCfg.text).toBe("custom:4500:safe");
    const pid2 = (await callGateway(client, "call_tool", { name: "fx.pid" })).text;
    expect(pid2).not.toBe(pid1);

    // 5. CLI `simple-mcp set` can override and `--unset` clears back to default/env
    await cli("set", "fx", "port=5555");
    const afterCliSet = await callGateway(client, "call_tool", { name: "fx.whoami" });
    expect(afterCliSet.text).toBe("custom:5555:safe");

    await cli("set", "fx", "--unset", "label,port,mode");
    const afterUnset = await callGateway(client, "call_tool", { name: "fx.whoami" });
    expect(afterUnset.text).toBe("default-label:3000:fast");

    // 6. Live reload of `.simple-mcp/.env` picks up FX_LABEL without restarting the agent
    await cli("env", "set", "FX_LABEL=from-repo-dotenv");
    const afterDotenv = await callGateway(client, "call_tool", { name: "fx.whoami" });
    expect(afterDotenv.isError).toBe(false);
    expect(afterDotenv.text).toContain("from-repo-dotenv:3000:fast");

    // 7. `use_profile` with `settings` switches profile and applies settings in one call
    const swRes = await callGateway(client, "use_profile", {
      server: "fx",
      profile: "remote",
      settings: { label: "one-shot" },
    });
    expect(swRes.isError).toBe(false);
    const afterSw = await callGateway(client, "call_tool", { name: "fx.whoami" });
    expect(afterSw.text).toBe("remote:one-shot");
  }, 20_000);

  it("handles stopped-server lazy configure, no-op configure without restart, and rollback on failed configure", async () => {
    const client = await connectGateway();

    // 1. Configure while stopped: does NOT spawn the upstream
    const lazyCfg = await callGateway(client, "configure", {
      server: "fx",
      settings: { label: "pre-set" },
    });
    expect(lazyCfg.isError).toBe(false);
    expect(JSON.parse(lazyCfg.text)).toMatchObject({ restarted: false });
    const stBefore = JSON.parse((await callGateway(client, "status")).text);
    expect(stBefore.servers.fx.state).toBe("stopped");

    // First call_tool lazily starts with the pre-set override
    expect((await callGateway(client, "call_tool", { name: "fx.whoami" })).text).toBe(
      "pre-set:3000:fast",
    );
    const pid1 = (await callGateway(client, "call_tool", { name: "fx.pid" })).text;

    // 2. Configure a setting not referenced by the active profile: no restart, same PID
    const noopCfg = await callGateway(client, "configure", {
      server: "fx",
      settings: { unused_in_main: "changed" },
    });
    expect(noopCfg.isError).toBe(false);
    expect(JSON.parse(noopCfg.text)).toMatchObject({ restarted: false });
    const pidAfterNoop = (await callGateway(client, "call_tool", { name: "fx.pid" })).text;
    expect(pidAfterNoop).toBe(pid1);

    // 3. Configure with a flag (`--fail`) that crashes startup: rejects AND rolls back to old PID & override
    const failCfg = await callGateway(client, "configure", {
      server: "fx",
      settings: { label: "broken", extra_flag: "--fail" },
    });
    expect(failCfg.isError).toBe(true);

    const pidAfterFail = (await callGateway(client, "call_tool", { name: "fx.pid" })).text;
    expect(pidAfterFail).toBe(pid1);
    expect((await callGateway(client, "call_tool", { name: "fx.whoami" })).text).toBe(
      "pre-set:3000:fast",
    );
  }, 20_000);

  it("does not disclose human-set secret overrides in agent configuration responses", async () => {
    const client = await connectGateway();
    await cli("set", "fx", "api_key=human-secret-value");

    const configured = await callGateway(client, "configure", {
      server: "fx",
      settings: { label: "agent-label" },
    });
    expect(configured.isError).toBe(false);
    expect(JSON.parse(configured.text)).toEqual({
      from: "main",
      to: "main",
      restarted: false,
      changedSettings: ["label"],
    });
    expect(configured.text).not.toContain("human-secret-value");

    const switched = await callGateway(client, "use_profile", {
      server: "fx",
      profile: "remote",
      settings: { label: "other-label" },
    });
    expect(switched.isError).toBe(false);
    expect(JSON.parse(switched.text)).toEqual({
      from: "main",
      to: "remote",
      restarted: false,
      changedSettings: ["label"],
    });
    expect(switched.text).not.toContain("human-secret-value");
  }, 20_000);

  it("supports CLI env set --global, env unset, and warns when repo .env is not gitignored", async () => {
    // Global set + unset
    const gSet = await cli("env", "set", "--global", "GLOBAL_KEY=global_val");
    expect(gSet.stdout).toContain("GLOBAL_KEY");
    expect(gSet.stdout).not.toContain("global_val");
    const globalEnvFile = join(home, ".simple-mcp", ".env");
    expect(await readFile(globalEnvFile, "utf8")).toContain("GLOBAL_KEY=global_val");
    expect((await stat(globalEnvFile)).mode & 0o777).toBe(0o600);

    await cli("env", "unset", "--global", "GLOBAL_KEY");
    expect(await readFile(globalEnvFile, "utf8")).not.toContain("GLOBAL_KEY");

    // Repo set warns on stderr when .simple-mcp/.env is not in .gitignore
    await writeFile(join(repo, ".gitignore"), "");
    const rSet = await cli("env", "set", "REPO_KEY=repo_val");
    expect(rSet.stderr).toContain("not in .gitignore");

    await cli("env", "unset", "REPO_KEY");
    expect(await readFile(join(repo, ".simple-mcp", ".env"), "utf8")).not.toContain("REPO_KEY");
  }, 15_000);

  it("saves imported secrets to ~/.simple-mcp/.env (0600) when setup enables saveSecretsToEnv", async () => {
    const setupHome = join(dir, "setup-home");
    await mkdir(setupHome, { recursive: true });
    const fakeSecret = "ghp_real_imported_secret_12345";
    await writeFile(
      join(setupHome, ".claude.json"),
      JSON.stringify(
        {
          mcpServers: {
            github: {
              type: "stdio",
              command: "npx",
              args: ["-y", "@modelcontextprotocol/server-github"],
              env: { GITHUB_PERSONAL_ACCESS_TOKEN: fakeSecret },
            },
          },
        },
        null,
        2,
      ),
    );

    const plan = await planSetup({
      homeDir: setupHome,
      selectedAgents: ["claude-code"],
      saveSecretsToEnv: true,
    });
    expect(plan.envChange).toBeDefined();
    expect(plan.envChange?.preview).toContain("GITHUB_PERSONAL_ACCESS_TOKEN=[REDACTED]");
    expect(plan.envChange?.preview).not.toContain(fakeSecret);

    await applySetupPlan(plan);
    const envFilePath = join(setupHome, ".simple-mcp", ".env");
    const written = await readFile(envFilePath, "utf8");
    expect(written).toContain(`GITHUB_PERSONAL_ACCESS_TOKEN=${fakeSecret}`);
    const mode = (await stat(envFilePath)).mode & 0o777;
    expect(mode).toBe(0o600);
  });
});
