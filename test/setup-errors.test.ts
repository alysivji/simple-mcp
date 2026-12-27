import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

const run = promisify(execFile);
const root = fileURLToPath(new URL("..", import.meta.url));
const bin = join(root, "dist/cli/main.js");
const profileFixture = join(root, "test/fixtures/profile-server.ts");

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

beforeAll(() => run("npm", ["run", "build"], { cwd: root }), 60_000);

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "smcp-err-"));
  env = {
    ...getDefaultEnvironment(),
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
args = [${JSON.stringify(profileFixture)}, "GOOD"]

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
});
