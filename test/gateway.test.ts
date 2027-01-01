import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import { stringify as stringifyToml } from "smol-toml";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeCachedTools } from "../src/catalog/catalog.js";
import { isPidAlive } from "../src/runtime/sessions.js";

const run = promisify(execFile);
const root = fileURLToPath(new URL("..", import.meta.url));
const bin = join(root, "dist/cli/main.js");
const profileFixture = join(root, "test/fixtures/profile-server.ts");
const mathFixture = join(root, "test/fixtures/math-server.ts");

import { fixtureArgs } from "./fixtures/node-args.js";

let dir: string;
let configPath: string;
let env: Record<string, string>;
const clients: Client[] = [];

const cli = (...args: string[]) => run(process.execPath, [bin, ...args], { env });

async function connectGateway(clientName = "test-agent"): Promise<Client> {
  const client = new Client({ name: clientName, version: "1.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [bin, "serve", "--config", configPath],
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
  return { isError: Boolean(res.isError), text: res.content[0]?.text ?? "" };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "smcp-gw-"));
  await mkdir(join(dir, ".simple-mcp"), { recursive: true });
  configPath = join(dir, ".simple-mcp", "config.toml");
  env = {
    ...getDefaultEnvironment(),
    // Keep children on the isolated home from test/setup.ts, not the real ~/.simple-mcp.
    SIMPLE_MCP_HOME: process.env.SIMPLE_MCP_HOME as string,
    SIMPLE_MCP_RUNTIME_DIR: join(dir, "run"),
    SIMPLE_MCP_CACHE_DIR: join(dir, "cache"),
  };

  const config = {
    version: 1,
    servers: {
      fx: {
        default: "a",
        description: "Fixture identity server",
        usage: "Use fx.whoami to check the active profile.",
        profiles: {
          a: { command: process.execPath, args: fixtureArgs(profileFixture, "A") },
          b: {
            command: process.execPath,
            args: fixtureArgs(profileFixture, "B"),
            agentSelectable: false,
            description: "Restricted profile",
          },
          c: { command: process.execPath, args: fixtureArgs(profileFixture, "C") },
        },
      },
      math: {
        default: "v1",
        description: "Arithmetic helper",
        usage: "Pass numeric a and b to math.add.",
        profiles: {
          v1: { command: process.execPath, args: fixtureArgs(mathFixture, "v1") },
          v2: { command: process.execPath, args: fixtureArgs(mathFixture, "v2") },
        },
      },
    },
  };
  await writeFile(configPath, stringifyToml(config));
  await cli("index", "--config", dir);
});

afterEach(async () => {
  while (clients.length > 0) {
    const c = clients.pop();
    await c?.close().catch(() => {});
  }
  await rm(dir, { recursive: true, force: true });
});

describe("gateway spike (0.3)", () => {
  it("exposes gateway tools, generated instructions, and searches without spawning upstreams", async () => {
    const client = await connectGateway();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual([
      "search_tools",
      "describe_tool",
      "call_tool",
      "use_profile",
      "configure",
      "status",
    ]);

    const instructions = client.getInstructions() ?? "";
    expect(instructions).toContain("fx: Fixture identity server");
    expect(instructions).toContain("math: Arithmetic helper");
    expect(instructions).not.toContain("whoami");

    const search = await callGateway(client, "search_tools", { query: "add" });
    expect(search.isError).toBe(false);
    const parsed = JSON.parse(search.text);
    expect(parsed.results).toHaveLength(1);
    expect(parsed.results[0]).toMatchObject({
      name: "math.add",
      server: "math",
      profile: "v1",
      usage: "Pass numeric a and b to math.add.",
    });

    const described = await callGateway(client, "describe_tool", { name: "math.add" });
    expect(described.isError).toBe(false);
    expect(JSON.parse(described.text).inputSchema.required).toEqual(["a", "b"]);

    // Neither upstream should have started.
    const st = JSON.parse((await callGateway(client, "status")).text);
    expect(st.configPath).toBe(configPath);
    expect(st.servers.fx.state).toBe("stopped");
    expect(st.servers.math.state).toBe("stopped");

    const sessions = JSON.parse((await cli("sessions")).stdout) as { configPath?: string }[];
    expect(sessions[0]?.configPath).toBe(configPath);
  });

  it("lazily starts an upstream once across concurrent first calls", async () => {
    const client = await connectGateway();
    const [r1, r2, r3] = await Promise.all([
      callGateway(client, "call_tool", { name: "fx.pid", arguments: {} }),
      callGateway(client, "call_tool", { name: "fx.pid", arguments: {} }),
      callGateway(client, "call_tool", { name: "fx.pid", arguments: {} }),
    ]);

    expect(r1.isError).toBe(false);
    expect(r1.text).toBe(r2.text);
    expect(r2.text).toBe(r3.text);
    expect(Number(r1.text)).toBeGreaterThan(0);

    const st = JSON.parse((await callGateway(client, "status")).text);
    expect(st.servers.fx.state).toBe("ready");
    expect(st.servers.math.state).toBe("stopped");
  });

  it("routes calls to the active profile and enforces agentSelectable", async () => {
    const client = await connectGateway();
    expect((await callGateway(client, "call_tool", { name: "fx.whoami" })).text).toBe("A");

    // Agent can switch to an agentSelectable profile (c).
    const okSwitch = await callGateway(client, "use_profile", { server: "fx", profile: "c" });
    expect(okSwitch.isError).toBe(false);
    expect((await callGateway(client, "call_tool", { name: "fx.whoami" })).text).toBe("C");

    // Agent cannot switch to a profile with agentSelectable: false (b).
    const denied = await callGateway(client, "use_profile", { server: "fx", profile: "b" });
    expect(denied.isError).toBe(true);
    expect(denied.text).toContain("not agent-selectable");
    expect((await callGateway(client, "call_tool", { name: "fx.whoami" })).text).toBe("C");

    // Humans can still switch to it via CLI.
    await cli("switch", "fx", "b");
    expect((await callGateway(client, "call_tool", { name: "fx.whoami" })).text).toBe("B");
  });

  it("validates call_tool arguments against the cached schema before starting the upstream", async () => {
    const client = await connectGateway();

    const missing = await callGateway(client, "call_tool", {
      name: "math.add",
      arguments: { a: 2 },
    });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain('Missing required argument "b"');

    const wrongType = await callGateway(client, "call_tool", {
      name: "math.add",
      arguments: { a: "two", b: 3 },
    });
    expect(wrongType.isError).toBe(true);
    expect(wrongType.text).toContain('Argument "a" expected number');

    // Validation failed before spawning math.
    const st = JSON.parse((await callGateway(client, "status")).text);
    expect(st.servers.math.state).toBe("stopped");

    // Valid call succeeds.
    const ok = await callGateway(client, "call_tool", {
      name: "math.add",
      arguments: { a: 2, b: 3 },
    });
    expect(ok.isError).toBe(false);
    expect(ok.text).toBe("v1:5");
  });

  it("switches two concurrent sessions independently via --session", async () => {
    const c1 = await connectGateway("agent-one");
    const c2 = await connectGateway("agent-two");

    await expect
      .poll(async () => {
        const list = JSON.parse((await cli("sessions")).stdout) as {
          id: string;
          clientName?: string;
        }[];
        return list.filter((s) => s.clientName).length;
      })
      .toBe(2);

    const sessions = JSON.parse((await cli("sessions")).stdout) as {
      id: string;
      clientName?: string;
    }[];
    const s1 = sessions.find((s) => s.clientName === "agent-one");
    const s2 = sessions.find((s) => s.clientName === "agent-two");
    expect(s1).toBeDefined();
    expect(s2).toBeDefined();

    // Ambiguous without --session when two sessions exist.
    await expect(cli("switch", "fx", "b")).rejects.toThrow(/Multiple sessions/);

    // Switch only session 1.
    await cli("switch", "fx", "b", "--session", s1?.id ?? "");
    expect((await callGateway(c1, "call_tool", { name: "fx.whoami" })).text).toBe("B");
    expect((await callGateway(c2, "call_tool", { name: "fx.whoami" })).text).toBe("A");
  });

  it("leaves no orphaned upstream processes or stale sessions after exit", async () => {
    const client = await connectGateway("ephemeral-agent");
    const fxPid = Number((await callGateway(client, "call_tool", { name: "fx.pid" })).text);
    const mathPid = Number((await callGateway(client, "call_tool", { name: "math.pid" })).text);

    expect(isPidAlive(fxPid)).toBe(true);
    expect(isPidAlive(mathPid)).toBe(true);

    await client.close();
    clients.pop();

    await expect.poll(() => isPidAlive(fxPid)).toBe(false);
    await expect.poll(() => isPidAlive(mathPid)).toBe(false);
    await expect.poll(async () => JSON.parse((await cli("sessions")).stdout).length).toBe(0);
  });

  it("indexes uncached servers in the background on first run without blocking handshake", async () => {
    // Wipe the cache directory to simulate a fresh first run.
    await rm(join(dir, "cache"), { recursive: true, force: true });

    const client = await connectGateway("first-run-agent");
    // Handshake succeeded immediately; search_tools either sees indexing in progress or already finished.
    const initial = JSON.parse((await callGateway(client, "search_tools", { query: "add" })).text);
    expect(initial.results.length === 1 || Array.isArray(initial.indexing)).toBe(true);

    // Wait for background indexing to finish populating the catalog.
    await expect
      .poll(
        async () => {
          const res = JSON.parse(
            (await callGateway(client, "search_tools", { query: "add" })).text,
          );
          return res.results.length;
        },
        { timeout: 5000 },
      )
      .toBe(1);
  });

  it("reaps a SIGKILLed session's leftovers but never processes it did not start", async () => {
    const gcFile = join(dir, "gc.pid");
    const killConfigPath = join(dir, "kill-config.toml");
    // Stands in for the user's own browser: running, but not started by simple-mcp.
    const external = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)"], {
      stdio: "ignore",
    });
    const externalPid = external.pid ?? 0;
    await writeFile(
      killConfigPath,
      stringifyToml({
        version: 1,
        servers: {
          srv: {
            default: "a",
            profiles: {
              a: {
                command: process.execPath,
                args: fixtureArgs(
                  profileFixture,
                  "A",
                  `--spawn-grandchild=${gcFile}`,
                  `--attach-pid=${externalPid}`,
                ),
              },
            },
          },
        },
      }),
    );

    // Index up front so serve doesn't background-index: indexing launches its own
    // fixture instance, which would overwrite the grandchild PID file below.
    await cli("index", "--config", killConfigPath);
    await rm(gcFile, { force: true });

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [bin, "serve", "--config", killConfigPath],
      env,
      stderr: "pipe",
    });
    const client = new Client({ name: "sigkill-agent", version: "1.0.0" });
    await client.connect(transport);
    const servePid = transport.pid;
    expect(servePid).toBeGreaterThan(0);

    const childPid = Number((await callGateway(client, "call_tool", { name: "srv.pid" })).text);
    const gcPid = Number((await readFile(gcFile, "utf8")).trim());

    const forceKill = (pid: number) => {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already exited.
      }
    };

    try {
      // Wait until the session record has persisted the grandchild (picked up by
      // the post-call refresh, which can land after the upstream entry itself).
      let lastTracked = "";
      await expect
        .poll(
          async () => {
            const sessions = JSON.parse((await cli("sessions")).stdout) as {
              trackedUpstreams?: Record<string, unknown>;
            }[];
            lastTracked = JSON.stringify(sessions[0]?.trackedUpstreams ?? {});
            return lastTracked.includes(`"pid":${gcPid}`);
          },
          { timeout: 10_000, interval: 100 },
        )
        .toBe(true)
        .catch((err: unknown) => {
          throw new Error(`grandchild never tracked; last record: ${lastTracked}`, { cause: err });
        });
      expect(lastTracked).not.toContain(`"pid":${externalPid}`);

      // Hard-kill serve.
      if (servePid) process.kill(servePid, "SIGKILL");
      await expect.poll(() => (servePid ? isPidAlive(servePid) : false)).toBe(false);

      // Running `sessions` prunes the dead session and reaps what it started.
      const remaining = JSON.parse((await cli("sessions")).stdout) as unknown[];
      expect(remaining).toEqual([]);
      expect(isPidAlive(childPid)).toBe(false);
      expect(isPidAlive(gcPid)).toBe(false);
      expect(isPidAlive(externalPid)).toBe(true);
    } finally {
      await client.close().catch(() => {});
      forceKill(childPid);
      forceKill(gcPid);
      external.kill("SIGKILL");
    }
  }, 20_000);

  it("caps search_tools results by default (5), caps at 20, and supports server filtering", async () => {
    const profile = {
      command: process.execPath,
      args: fixtureArgs(profileFixture, "many-tools"),
      agentSelectable: true,
    };
    const otherProfile = {
      command: process.execPath,
      args: fixtureArgs(mathFixture, "v1"),
      agentSelectable: true,
    };
    const prevCacheDir = process.env.SIMPLE_MCP_CACHE_DIR;
    process.env.SIMPLE_MCP_CACHE_DIR = env.SIMPLE_MCP_CACHE_DIR;
    try {
      await writeCachedTools(
        profile,
        Array.from({ length: 25 }, (_, i) => ({
          name: `tool_${String(i + 1).padStart(2, "0")}`,
          description: `Browser action number ${i + 1}`,
          inputSchema: { type: "object", properties: {} },
        })),
      );
      await writeCachedTools(otherProfile, [
        {
          name: "browser_math",
          description: "Browser math helper",
          inputSchema: { type: "object", properties: {} },
        },
      ]);
    } finally {
      if (prevCacheDir === undefined) delete process.env.SIMPLE_MCP_CACHE_DIR;
      else process.env.SIMPLE_MCP_CACHE_DIR = prevCacheDir;
    }

    await writeFile(
      configPath,
      `
version = 1

[servers.chrome]
default = "headless"

[servers.chrome.profiles.headless]
command = ${JSON.stringify(profile.command)}
args = ${JSON.stringify(profile.args)}

[servers.math]
default = "v1"

[servers.math.profiles.v1]
command = ${JSON.stringify(otherProfile.command)}
args = ${JSON.stringify(otherProfile.args)}
`,
    );

    const client = await connectGateway("limit-agent");
    const def = JSON.parse(
      (await callGateway(client, "search_tools", { query: "browser" })).text,
    ) as { results: { name: string }[]; totalMatches?: number; truncated?: boolean };
    expect(def.results).toHaveLength(5);
    expect(def.totalMatches).toBe(26);
    expect(def.truncated).toBe(true);

    const small = JSON.parse(
      (await callGateway(client, "search_tools", { query: "browser", limit: 3 })).text,
    ) as { results: { name: string }[]; totalMatches?: number; truncated?: boolean };
    expect(small.results).toHaveLength(3);
    expect(small.totalMatches).toBe(26);
    expect(small.truncated).toBe(true);

    const capped = JSON.parse(
      (await callGateway(client, "search_tools", { query: "browser", limit: 50 })).text,
    ) as { results: { name: string }[]; totalMatches?: number; truncated?: boolean };
    expect(capped.results).toHaveLength(20);
    expect(capped.totalMatches).toBe(26);
    expect(capped.truncated).toBe(true);

    const filtered = JSON.parse(
      (await callGateway(client, "search_tools", { query: "browser", server: "math" })).text,
    ) as { results: { name: string }[]; truncated?: boolean };
    expect(filtered.results.map((r) => r.name)).toEqual(["math.browser_math"]);
    expect(filtered.truncated).toBeUndefined();

    // Searching with filters must not start any upstream server.
    const st = JSON.parse((await callGateway(client, "status")).text);
    expect(st.servers.chrome.state).toBe("stopped");
    expect(st.servers.math.state).toBe("stopped");
  }, 20_000);
});
