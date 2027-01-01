import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkConfig } from "../src/config/check.js";
import { connectUpstream } from "../src/proxy/upstream.js";

const run = promisify(execFile);
const root = fileURLToPath(new URL("..", import.meta.url));
const bin = join(root, "dist/cli/main.js");
const profileFixture = join(root, "test/fixtures/profile-server.ts");

import { fixtureArgs } from "./fixtures/node-args.js";

let dir: string;
let env: Record<string, string>;
const clients: Client[] = [];

async function connectGateway(configArg: string, extraEnv?: Record<string, string>) {
  const client = new Client({ name: "test-agent", version: "1.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [bin, "serve", "--config", configArg],
      env: { ...env, ...extraEnv },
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
  return { isError: Boolean(res.isError), text: res.content[0]?.text ?? "" };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "smcp-err-"));
  env = {
    ...getDefaultEnvironment(),
    // Keep children on the isolated home from test/setup.ts, not the real ~/.simple-mcp.
    SIMPLE_MCP_HOME: process.env.SIMPLE_MCP_HOME as string,
    SIMPLE_MCP_RUNTIME_DIR: join(dir, "run"),
    SIMPLE_MCP_CACHE_DIR: join(dir, "cache"),
  };
});

afterEach(async () => {
  while (clients.length > 0) {
    const c = clients.pop();
    await c?.close().catch(() => {});
  }
  await rm(dir, { recursive: true, force: true });
});

describe("serve always starts and surfaces setup errors consistently", () => {
  it("starts with a missing config file and shows the same error in instructions, status, search, and call", async () => {
    const missingPath = join(dir, "missing.toml");
    const client = await connectGateway(missingPath);

    const instructions = client.getInstructions() ?? "";
    const st = JSON.parse((await callGateway(client, "status")).text) as {
      configPath: string;
      errors: string[];
    };
    const search = await callGateway(client, "search_tools", { query: "" });
    const call = await callGateway(client, "call_tool", { name: "fx.whoami", arguments: {} });

    expect(st.configPath).toBe(missingPath);
    expect(st.errors).toHaveLength(1);
    const expectedText = st.errors[0] ?? "";
    expect(expectedText).toContain("SIMPLE-MCP SETUP ERROR:");
    expect(expectedText).toContain(missingPath);
    expect(expectedText).toContain("Retrying will not help.");
    expect(instructions).toContain(expectedText);
    expect(search.isError).toBe(true);
    expect(search.text).toBe(expectedText);
    expect(call.isError).toBe(true);
    expect(call.text).toBe(expectedText);
  });

  it("starts with a TOML syntax error and shows the same error with line number everywhere", async () => {
    const badPath = join(dir, "syntax.toml");
    await writeFile(badPath, "version = 1\n[servers.broken\n");
    const client = await connectGateway(badPath);

    const instructions = client.getInstructions() ?? "";
    const st = JSON.parse((await callGateway(client, "status")).text) as { errors: string[] };
    const search = await callGateway(client, "search_tools", { query: "" });
    const call = await callGateway(client, "call_tool", { name: "broken.x", arguments: {} });

    const expectedText = st.errors[0] ?? "";
    expect(expectedText).toContain(`${badPath}:2`);
    expect(expectedText).toContain("TOML syntax error");
    expect(instructions).toContain(expectedText);
    expect(search.text).toBe(expectedText);
    expect(call.text).toBe(expectedText);
  });

  it("isolates a broken server while keeping valid servers working", async () => {
    const cfgPath = join(dir, "mixed.toml");
    await writeFile(
      cfgPath,
      `
version = 1

[servers.good]
default = "a"
[servers.good.profiles.a]
command = ${JSON.stringify(process.execPath)}
args = ${JSON.stringify(fixtureArgs(profileFixture, "GOOD"))}

[servers.bad]
default = "nonexistent"
[servers.bad.profiles.a]
command = "echo"
`,
    );

    const client = await connectGateway(cfgPath);
    const instructions = client.getInstructions() ?? "";
    const st = JSON.parse((await callGateway(client, "status")).text) as {
      servers: { bad: { state: string; errors: string[] }; good: { state: string } };
    };
    const search = JSON.parse((await callGateway(client, "search_tools", { query: "" })).text) as {
      errors: string[];
    };
    const badCall = await callGateway(client, "call_tool", { name: "bad.x", arguments: {} });
    const goodCall = await callGateway(client, "call_tool", { name: "good.whoami", arguments: {} });

    const expectedText = st.servers.bad.errors[0] ?? "";
    expect(st.servers.bad.state).toBe("error");
    expect(expectedText).toContain("default must name one of the profiles");
    expect(instructions).toContain(expectedText);
    expect(search.errors).toContain(expectedText);
    expect(badCall.isError).toBe(true);
    expect(badCall.text).toBe(expectedText);

    expect(goodCall.isError).toBe(false);
    expect(goodCall.text).toBe("GOOD");
  });

  it("explains command not found, startup exit with redacted stderr, and startup timeout", async () => {
    const cfgPath = join(dir, "launch.toml");
    const secret = "super-secret-env-token-98765";
    await writeFile(
      cfgPath,
      `
version = 1

[servers.nocmd]
default = "a"
[servers.nocmd.profiles.a]
command = "no-such-cmd-simple-mcp-test"

[servers.crashes]
default = "a"
[servers.crashes.profiles.a]
command = ${JSON.stringify(process.execPath)}
args = ["-e", "console.error('fatal: bad token ' + process.env.MY_SECRET); process.exit(1)"]
env = { MY_SECRET = "\${MY_SECRET}" }

[servers.hangs]
default = "a"
startTimeout = 200
[servers.hangs.profiles.a]
command = ${JSON.stringify(process.execPath)}
args = ["-e", "setInterval(() => {}, 10000)"]
`,
    );

    const client = await connectGateway(cfgPath, { MY_SECRET: secret });

    const nocmdRes = await callGateway(client, "call_tool", { name: "nocmd.x", arguments: {} });
    expect(nocmdRes.isError).toBe(true);
    expect(nocmdRes.text).toContain("SIMPLE-MCP SETUP ERROR:");
    expect(nocmdRes.text).toContain("no-such-cmd-simple-mcp-test");
    expect(nocmdRes.text).toContain("not found on PATH");
    expect(nocmdRes.text).not.toContain("Connection closed");

    const crashRes = await callGateway(client, "call_tool", { name: "crashes.x", arguments: {} });
    expect(crashRes.isError).toBe(true);
    expect(crashRes.text).toContain("SIMPLE-MCP SETUP ERROR:");
    expect(crashRes.text).toContain("fatal: bad token [REDACTED]");
    expect(crashRes.text).not.toContain(secret);

    const hangRes = await callGateway(client, "call_tool", { name: "hangs.x", arguments: {} });
    expect(hangRes.isError).toBe(true);
    expect(hangRes.text).toContain("SIMPLE-MCP SETUP ERROR:");
    expect(hangRes.text).toContain("timed out during startup");
  });

  it("annotates upstream tool errors with active profile and defaulted variables, redacting env secrets", async () => {
    const errServerPath = join(dir, "err-server.mjs");
    await writeFile(
      errServerPath,
      `
import { Server } from ${JSON.stringify(join(root, "node_modules/@modelcontextprotocol/sdk/dist/esm/server/index.js"))};
import { StdioServerTransport } from ${JSON.stringify(join(root, "node_modules/@modelcontextprotocol/sdk/dist/esm/server/stdio.js"))};
import { CallToolRequestSchema, ListToolsRequestSchema } from ${JSON.stringify(join(root, "node_modules/@modelcontextprotocol/sdk/dist/esm/types.js"))};
const server = new Server({ name: "err-fx", version: "0.0.0" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [{ name: "fail", description: "Always fails", inputSchema: { type: "object", properties: {} } }],
}));
server.setRequestHandler(CallToolRequestSchema, async () => ({
  isError: true,
  content: [{ type: "text", text: "No tilt apiserver found (token=" + process.env.API_SECRET + ")" }],
}));
await server.connect(new StdioServerTransport());
`,
    );

    const cfgPath = join(dir, "tilt-err.toml");
    const secret = "secret-api-token-54321";
    await writeFile(
      cfgPath,
      `
version = 1

[servers.tilt]
default = "local"
[servers.tilt.profiles.local]
command = ${JSON.stringify(process.execPath)}
args = [${JSON.stringify(errServerPath)}]
env = { TILT_PORT = "\${TILT_PORT:-10350}", API_SECRET = "\${API_SECRET}" }
`,
    );

    const client = await connectGateway(cfgPath, { API_SECRET: secret });
    const res = (await client.callTool({
      name: "call_tool",
      arguments: { name: "tilt.fail", arguments: {} },
    })) as { isError?: boolean; content: { text: string }[] };
    const fullText = res.content.map((c) => c.text).join("\n");

    expect(res.isError).toBe(true);
    expect(fullText).toContain("No tilt apiserver found");
    expect(fullText).toContain('profile "local"');
    expect(fullText).toContain("TILT_PORT=10350");
    expect(fullText).not.toContain(secret);
    expect(fullText).toContain("[REDACTED]");
  });

  it("attaches resolved non-secret settings and their sources to upstream tool errors without leaking secrets", async () => {
    const errServerPath = join(dir, "err-settings-server.mjs");
    await writeFile(
      errServerPath,
      `
import { Server } from ${JSON.stringify(join(root, "node_modules/@modelcontextprotocol/sdk/dist/esm/server/index.js"))};
import { StdioServerTransport } from ${JSON.stringify(join(root, "node_modules/@modelcontextprotocol/sdk/dist/esm/server/stdio.js"))};
import { CallToolRequestSchema, ListToolsRequestSchema } from ${JSON.stringify(join(root, "node_modules/@modelcontextprotocol/sdk/dist/esm/types.js"))};
const server = new Server({ name: "err-settings", version: "0.0.0" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [{ name: "fail", description: "Always fails", inputSchema: { type: "object", properties: {} } }],
}));
server.setRequestHandler(CallToolRequestSchema, async () => ({
  isError: true,
  content: [{ type: "text", text: "Connection refused on port " + process.env.TILT_PORT }],
}));
await server.connect(new StdioServerTransport());
`,
    );

    const cfgPath = join(dir, "tilt-settings-err.toml");
    const secret = "super-secret-setting-9999";
    await writeFile(
      cfgPath,
      `
version = 1

[servers.tilt]
default = "local"
[servers.tilt.settings.port]
type = "integer"
env = "TILT_PORT"
default = "10350"
[servers.tilt.settings.token]
type = "string"
env = "TILT_TOKEN"
secret = true
[servers.tilt.profiles.local]
command = ${JSON.stringify(process.execPath)}
args = [${JSON.stringify(errServerPath)}]
env = { TILT_PORT = "\${settings.port}", TILT_TOKEN = "\${settings.token}" }
`,
    );

    const client = await connectGateway(cfgPath, { TILT_TOKEN: secret });
    await client.callTool({
      name: "configure",
      arguments: { server: "tilt", settings: { port: "10399" } },
    });
    const res = (await client.callTool({
      name: "call_tool",
      arguments: { name: "tilt.fail", arguments: {} },
    })) as { isError?: boolean; content: { text: string }[] };
    const fullText = res.content.map((c) => c.text).join("\n");

    expect(res.isError).toBe(true);
    expect(fullText).toContain("Connection refused on port 10399");
    expect(fullText).toContain("port=10399 (from a runtime override");
    expect(fullText).not.toContain("token=");
    expect(fullText).not.toContain(secret);
  });

  it("init creates a valid config without overwriting, and serve uses it with no flags", async () => {
    const repoDir = join(dir, "empty-repo");
    const initRes = await run(process.execPath, [bin, "init", "--config", repoDir], { env });
    const createdPath = await realpath(join(repoDir, ".simple-mcp", "config.toml"));
    expect(initRes.stdout).toContain(".simple-mcp/config.toml");

    // Refuses to overwrite existing file
    await expect(
      run(process.execPath, [bin, "init", "--config", repoDir], { env }),
    ).rejects.toThrow(/Refusing to overwrite/);

    // check passes on the generated file
    const checkRes = await run(process.execPath, [bin, "check", "--json"], {
      cwd: repoDir,
      env,
    });
    const parsedCheck = JSON.parse(checkRes.stdout) as { ok: boolean; configPath: string };
    expect(parsedCheck.ok).toBe(true);
    expect(parsedCheck.configPath).toBe(createdPath);

    // serve started in repoDir with NO flags uses the created file
    const client = new Client({ name: "init-agent", version: "1.0.0" });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [bin, "serve"],
        cwd: repoDir,
        env,
        stderr: "ignore",
      }),
    );
    clients.push(client);
    const st = JSON.parse((await callGateway(client, "status")).text) as {
      configPath: string;
      errors?: string[];
    };
    expect(st.configPath).toBe(createdPath);
    expect(st.errors).toBeUndefined();
  });

  it("check reports all problems at once (with --json and non-zero exit) and matches gateway text", async () => {
    const cfgPath = join(dir, "multi-err.toml");
    await writeFile(
      cfgPath,
      `
version = 1

[servers.bad_schema]
default = "missing_prof"
[servers.bad_schema.profiles.a]
command = "echo"

[servers.needs_env_and_cmd]
default = "a"
[servers.needs_env_and_cmd.profiles.a]
command = "no-such-cmd-check-test"
args = ["--url", "\${MISSING_CHECK_VAR}"]
`,
    );

    let checkErr: { code?: number; stdout?: string } | undefined;
    try {
      await run(process.execPath, [bin, "check", "--config", cfgPath, "--json"], { env });
    } catch (e) {
      checkErr = e as { code?: number; stdout?: string };
    }
    expect(checkErr?.code).toBe(1);
    const checkJson = JSON.parse(checkErr?.stdout ?? "{}") as {
      ok: boolean;
      errors: { code: string }[];
      formatted: string[];
    };
    expect(checkJson.ok).toBe(false);
    const codes = checkJson.errors.map((e) => e.code);
    expect(codes).toContain("config_invalid");
    expect(codes).toContain("command_not_found");
    expect(codes).toContain("missing_env_var");

    // Verify gateway produces the exact same text for the config problem
    const client = await connectGateway(cfgPath);
    const st = JSON.parse((await callGateway(client, "status")).text) as {
      servers: { bad_schema: { errors: string[] } };
    };
    expect(checkJson.formatted).toContain(st.servers.bad_schema.errors[0]);
  });

  it("refuses switching to a profile with an unset variable (agent tool and CLI, stopped or running) and stays on current profile", async () => {
    const cfgPath = join(dir, "switch-err.toml");
    await writeFile(
      cfgPath,
      `
version = 1

[servers.chrome]
default = "headless"

[servers.chrome.profiles.headless]
command = "${process.execPath}"
args = ${JSON.stringify(fixtureArgs(profileFixture, "headless"))}

[servers.chrome.profiles.remote]
command = "${process.execPath}"
args = ${JSON.stringify(fixtureArgs(profileFixture, "${CHROME_BROWSER_URL}"))}
`,
    );

    const client = await connectGateway(cfgPath);

    // 1. Stopped: agent use_profile is refused with setup error and stays on headless.
    const agentStopped = await callGateway(client, "use_profile", {
      server: "chrome",
      profile: "remote",
    });
    expect(agentStopped.isError).toBe(true);
    expect(agentStopped.text).toContain("SIMPLE-MCP SETUP ERROR");
    expect(agentStopped.text).toContain("CHROME_BROWSER_URL");
    expect(agentStopped.text).toContain("env_vars");
    expect(agentStopped.text).toContain("simple-mcp install codex");

    let st = JSON.parse((await callGateway(client, "status")).text) as {
      servers: { chrome: { active: string; state: string } };
    };
    expect(st.servers.chrome.active).toBe("headless");
    expect(st.servers.chrome.state).toBe("stopped");

    // 2. Stopped: CLI switch is refused with the same setup error and stays on headless.
    let cliStoppedErr = "";
    try {
      await run(process.execPath, [bin, "switch", "chrome", "remote"], { env });
    } catch (e) {
      cliStoppedErr = (e as { stderr?: string }).stderr ?? String(e);
    }
    expect(cliStoppedErr).toContain("SIMPLE-MCP SETUP ERROR");
    expect(cliStoppedErr).toContain("CHROME_BROWSER_URL");

    // 3. Running: start headless, then try switching via agent and CLI.
    const started = await callGateway(client, "call_tool", {
      name: "chrome.whoami",
      arguments: {},
    });
    expect(started.isError).toBe(false);

    const agentRunning = await callGateway(client, "use_profile", {
      server: "chrome",
      profile: "remote",
    });
    expect(agentRunning.isError).toBe(true);
    expect(agentRunning.text).toContain("SIMPLE-MCP SETUP ERROR");
    expect(agentRunning.text).toContain("CHROME_BROWSER_URL");

    let cliRunningErr = "";
    try {
      await run(process.execPath, [bin, "switch", "chrome", "remote"], { env });
    } catch (e) {
      cliRunningErr = (e as { stderr?: string }).stderr ?? String(e);
    }
    expect(cliRunningErr).toContain("SIMPLE-MCP SETUP ERROR");
    expect(cliRunningErr).toContain("CHROME_BROWSER_URL");

    st = JSON.parse((await callGateway(client, "status")).text) as {
      servers: { chrome: { active: string; state: string } };
    };
    expect(st.servers.chrome.active).toBe("headless");
    expect(st.servers.chrome.state).toBe("ready");
  });

  it("check validates remote profiles offline without PATH lookup or network requests, and reports bad URLs/headers with file and line", async () => {
    const validCfg = join(dir, "remote-ok.toml");
    await writeFile(
      validCfg,
      `version = 1
[servers.sentry]
default = "remote"
[servers.sentry.profiles.remote]
url = "https://nonexistent.invalid/mcp"
headers = { Authorization = "Bearer \${SENTRY_TOKEN}" }
`,
    );

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      throw new Error("check must not make network requests");
    });
    try {
      const okRes = await checkConfig(validCfg, { SENTRY_TOKEN: "tok-123" });
      expect(okRes.ok).toBe(true);
      expect(okRes.errors).toEqual([]);
      expect(fetchSpy).not.toHaveBeenCalled();

      const badCfg = join(dir, "remote-bad.toml");
      await writeFile(
        badCfg,
        `version = 1

[servers.bad_url]
default = "p"
[servers.bad_url.profiles.p]
url = "http://mcp.example.com/mcp"

[servers.missing_tok]
default = "p"
[servers.missing_tok.profiles.p]
url = "https://mcp.example.com/mcp"
headers = { Authorization = "Bearer \${MISSING_REMOTE_TOK}" }

[servers.bad_header]
default = "p"
[servers.bad_header.profiles.p]
url = "https://mcp.example.com/mcp"
headers = { Authorization = "Bearer \${BAD_HEADER_TOK}" }
`,
      );

      const secret = "super-secret-header-value-999";
      const badRes = await checkConfig(badCfg, {
        BAD_HEADER_TOK: `${secret}\r\nX-Injected: yes`,
      });
      expect(badRes.ok).toBe(false);
      expect(fetchSpy).not.toHaveBeenCalled();

      const urlErr = badRes.errors.find((e) => e.server === "bad_url");
      expect(urlErr?.code).toBe("config_invalid");
      expect(urlErr?.field).toBe("url");
      expect(urlErr?.line).toBe(6);

      const missingErr = badRes.errors.find((e) => e.server === "missing_tok");
      expect(missingErr?.code).toBe("missing_env_var");
      expect(missingErr?.field).toBe("headers");
      expect(missingErr?.line).toBe(12);

      const headerErr = badRes.errors.find((e) => e.server === "bad_header");
      expect(headerErr?.code).toBe("config_invalid");
      expect(headerErr?.field).toBe("headers");
      expect(headerErr?.line).toBe(18);

      // Error messages must never contain the expanded value of a header.
      for (const msg of badRes.formatted) {
        expect(msg).not.toContain(secret);
      }
      expect(JSON.stringify(badRes.errors)).not.toContain(secret);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
