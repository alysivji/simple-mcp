import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import { stringify as stringifyToml } from "smol-toml";
import { afterEach, describe, expect, it } from "vitest";
import type { ServerConfig } from "../src/config/config.js";
import { createServerSupervisor, type ServerSupervisor } from "../src/proxy/supervisor.js";
import { connectUpstream, terminateUpstream } from "../src/proxy/upstream.js";
import { type HttpMcpFixture, startHttpMcpFixture } from "./fixtures/http-mcp-server.js";
import { fixtureArgs } from "./fixtures/node-args.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const bin = join(root, "dist/cli/main.js");
const profileFixture = join(root, "test/fixtures/profile-server.ts");

const fixtures: HttpMcpFixture[] = [];
const supervisors: ServerSupervisor[] = [];
const clients: Client[] = [];
const tempDirs: string[] = [];

async function startFixture(opts?: Parameters<typeof startHttpMcpFixture>[0]) {
  const f = await startHttpMcpFixture(opts);
  fixtures.push(f);
  return f;
}

function trackSupervisor(sup: ServerSupervisor) {
  supervisors.push(sup);
  return sup;
}

async function textOf(
  sup: ServerSupervisor,
  tool: string,
  args: Record<string, unknown> = {},
): Promise<string> {
  const res = (await sup.callTool(tool, args)) as { content: { type: string; text: string }[] };
  return res.content[0]?.text ?? "";
}

afterEach(async () => {
  for (const c of clients.splice(0)) {
    await c.close().catch(() => {});
  }
  for (const s of supervisors.splice(0)) {
    await s.close().catch(() => {});
  }
  for (const f of fixtures.splice(0)) {
    await f.close().catch(() => {});
  }
  for (const d of tempDirs.splice(0)) {
    await rm(d, { recursive: true, force: true });
  }
});

describe("remote Streamable HTTP upstreams", () => {
  it("connects, lists tools, calls tools with headers, and never tracks PIDs", async () => {
    const fixture = await startFixture({ profileId: "remote-a" });
    const trackedEvents: unknown[] = [];

    const config: ServerConfig = {
      default: "main",
      profiles: {
        main: {
          url: fixture.url,
          headers: {
            "X-Custom-Header": "hello-remote",
          },
          agentSelectable: true,
        },
      },
    };

    const sup = trackSupervisor(
      createServerSupervisor("rem", config, {
        onTrackedProcessesChange: (tracked) => trackedEvents.push(tracked),
      }),
    );

    expect(await textOf(sup, "whoami")).toBe("remote-a");
    expect(await textOf(sup, "add", { a: 2, b: 3 })).toBe("5");

    const headersJson = await textOf(sup, "echo_headers");
    const headers = JSON.parse(headersJson) as Record<string, string>;
    expect(headers["x-custom-header"]).toBe("hello-remote");

    // Remote upstreams have no PID and never report tracked processes.
    expect(trackedEvents.every((e) => e === null)).toBe(true);
  });

  it("sends DELETE terminateSession on disconnect and finishes within shutdownGraceMs when DELETE hangs", async () => {
    const fixture = await startFixture({ profileId: "remote-grace" });

    // Normal disconnect sends DELETE.
    const up1 = await connectUpstream("main", {
      url: fixture.url,
      agentSelectable: true,
    });
    expect(up1.kind).toBe("remote");
    await terminateUpstream(up1, 200);
    expect(fixture.requests.some((r) => r.method === "DELETE")).toBe(true);

    // Hanging DELETE is bounded by shutdownGraceMs.
    fixture.clearRequests();
    const up2 = await connectUpstream("main", {
      url: fixture.url,
      agentSelectable: true,
      shutdownGraceMs: 120,
    });
    fixture.setFault({
      kind: "hang",
      match: (r) => r.method === "DELETE",
    });

    const start = Date.now();
    await terminateUpstream(up2);
    const elapsed = Date.now() - start;

    expect(fixture.requests.some((r) => r.method === "DELETE")).toBe(true);
    expect(elapsed).toBeLessThan(600);
  });

  it("supports search, describe, and call through the gateway against a remote fixture", async () => {
    const fixture = await startFixture({ profileId: "gw-remote" });
    const dir = await mkdtemp(join(tmpdir(), "smcp-remote-gw-"));
    tempDirs.push(dir);
    await mkdir(join(dir, ".simple-mcp"), { recursive: true });
    const configPath = join(dir, ".simple-mcp", "config.toml");

    const config = {
      version: 1,
      servers: {
        rem: {
          default: "main",
          description: "Remote HTTP fixture",
          profiles: {
            main: {
              url: fixture.url,
              headers: { "X-Client": "gateway-test" },
            },
          },
        },
      },
    };
    await writeFile(configPath, stringifyToml(config), "utf8");

    const env = {
      ...getDefaultEnvironment(),
      // Keep children on the isolated home from test/setup.ts, not the real ~/.simple-mcp.
      SIMPLE_MCP_HOME: process.env.SIMPLE_MCP_HOME as string,
      SIMPLE_MCP_RUNTIME_DIR: join(dir, "run"),
      SIMPLE_MCP_CACHE_DIR: join(dir, "cache"),
    };

    const client = new Client({ name: "remote-gw-test", version: "1.0.0" });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [bin, "serve", "--config", configPath],
        env,
        stderr: "ignore",
      }),
    );
    clients.push(client);

    const callGw = async (name: string, args: Record<string, unknown> = {}) => {
      const res = (await client.callTool({ name, arguments: args })) as {
        isError?: boolean;
        content: { type: string; text: string }[];
      };
      return { isError: Boolean(res.isError), text: res.content[0]?.text ?? "" };
    };

    let search = await callGw("search_tools", { query: "add" });
    const deadline = Date.now() + 5_000;
    while (!search.text.includes("rem.add") && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
      search = await callGw("search_tools", { query: "add" });
    }
    expect(search.isError).toBe(false);
    expect(search.text).toContain("rem.add");

    const desc = await callGw("describe_tool", { name: "rem.add" });
    expect(desc.isError).toBe(false);
    expect(desc.text).toContain("Add two numbers");

    const res = await callGw("call_tool", { name: "rem.add", arguments: { a: 7, b: 8 } });
    expect(res.isError).toBe(false);
    expect(res.text).toBe("15");
  });

  it("turns 401 into a clear error mentioning headers and OAuth, and recovers once healthy", async () => {
    const fixture = await startFixture({ profileId: "auth-ok" });
    fixture.setFault({ kind: "status", status: 401, body: "Unauthorized" });

    let now = 10_000;
    const sup = trackSupervisor(
      createServerSupervisor(
        "rem",
        {
          default: "main",
          profiles: { main: { url: fixture.url, agentSelectable: true } },
        },
        { now: () => now },
      ),
    );

    let errMsg = "";
    try {
      await sup.callTool("whoami", {});
    } catch (err) {
      errMsg = err instanceof Error ? err.message : String(err);
    }
    expect(errMsg).toContain("401");
    expect(errMsg.toLowerCase()).toContain("header");
    expect(errMsg.toLowerCase()).toContain("oauth");
    expect(errMsg.toLowerCase()).toContain("not supported yet");

    // Fixture becomes healthy; after backoff, the next call succeeds.
    fixture.setFault(null);
    now += 1_000;
    expect(await textOf(sup, "whoami")).toBe("auth-ok");
  });

  it("turns 403 into a clear error and recovers once healthy", async () => {
    const fixture = await startFixture({ profileId: "perm-ok" });
    fixture.setFault({ kind: "status", status: 403, body: "Forbidden" });

    let now = 10_000;
    const sup = trackSupervisor(
      createServerSupervisor(
        "rem",
        {
          default: "main",
          profiles: { main: { url: fixture.url, agentSelectable: true } },
        },
        { now: () => now },
      ),
    );

    await expect(sup.callTool("whoami", {})).rejects.toThrow(/403/);

    fixture.setFault(null);
    now += 1_000;
    expect(await textOf(sup, "whoami")).toBe("perm-ok");
  });

  it("enforces startTimeout when the remote server hangs and recovers once healthy", async () => {
    const fixture = await startFixture({ profileId: "timeout-ok" });
    fixture.setFault({ kind: "hang" });

    let now = 10_000;
    const sup = trackSupervisor(
      createServerSupervisor(
        "rem",
        {
          default: "main",
          startTimeout: 150,
          profiles: { main: { url: fixture.url, agentSelectable: true } },
        },
        { now: () => now },
      ),
    );

    await expect(sup.callTool("whoami", {})).rejects.toThrow(/timed out/i);

    fixture.setFault(null);
    now += 1_000;
    expect(await textOf(sup, "whoami")).toBe("timeout-ok");
  });

  it("turns a refused connection into a clear error and recovers when switched to a healthy server", async () => {
    const deadFixture = await startFixture({ profileId: "dead" });
    const deadUrl = deadFixture.url;
    await deadFixture.close();

    const healthyFixture = await startFixture({ profileId: "alive" });
    let now = 10_000;
    const sup = trackSupervisor(
      createServerSupervisor(
        "rem",
        {
          default: "dead",
          profiles: {
            dead: { url: deadUrl, agentSelectable: true },
            alive: { url: healthyFixture.url, agentSelectable: true },
          },
        },
        { now: () => now },
      ),
    );

    await expect(sup.callTool("whoami", {})).rejects.toThrow(/refused/i);

    await sup.switchProfile("alive");
    now += 1_000;
    expect(await textOf(sup, "whoami")).toBe("alive");
  });

  it("marks upstream down on dropped connection without retrying the tool call, then reconnects on next call", async () => {
    const fixture = await startFixture({ profileId: "drop-ok" });
    let now = 10_000;
    const sup = trackSupervisor(
      createServerSupervisor(
        "rem",
        {
          default: "main",
          profiles: { main: { url: fixture.url, agentSelectable: true } },
        },
        { now: () => now },
      ),
    );

    expect(await textOf(sup, "whoami")).toBe("drop-ok");
    fixture.clearRequests();

    // Drop the next tools/call connection.
    fixture.setFault({
      kind: "drop",
      match: (r) => r.mcpMethod === "tools/call",
      once: true,
    });

    await expect(sup.callTool("whoami", {})).rejects.toThrow(/dropped/i);

    // Crucial: the tool call was sent ONLY ONCE (never automatically retried).
    const toolCalls = fixture.requests.filter((r) => r.mcpMethod === "tools/call");
    expect(toolCalls).toHaveLength(1);
    expect(sup.status().state).toBe("failed");

    // Next call after backoff reconnects and succeeds.
    now += 1_000;
    expect(await textOf(sup, "whoami")).toBe("drop-ok");
    expect(sup.status().state).toBe("ready");
  });

  it("marks upstream down on 404 expired session and reconnects on the next call", async () => {
    const fixture = await startFixture({ profileId: "session-ok" });
    let now = 10_000;
    const sup = trackSupervisor(
      createServerSupervisor(
        "rem",
        {
          default: "main",
          profiles: { main: { url: fixture.url, agentSelectable: true } },
        },
        { now: () => now },
      ),
    );

    expect(await textOf(sup, "whoami")).toBe("session-ok");

    // Expire all sessions on the server so the next request returns 404.
    await fixture.expireSessions();

    await expect(sup.callTool("whoami", {})).rejects.toThrow(/404/);
    expect(sup.status().state).toBe("failed");

    // Next call after backoff establishes a new session and succeeds.
    now += 1_000;
    expect(await textOf(sup, "whoami")).toBe("session-ok");
    expect(sup.status().state).toBe("ready");
  });

  it("does not mark a working server as down when a background GET SSE stream fails", async () => {
    const fixture = await startFixture({ profileId: "sse-resilient" });
    // Fail all GET requests (standalone SSE stream) with 500.
    fixture.setFault({
      kind: "status",
      status: 500,
      body: "SSE unavailable",
      match: (r) => r.method === "GET",
    });

    const sup = trackSupervisor(
      createServerSupervisor("rem", {
        default: "main",
        profiles: { main: { url: fixture.url, agentSelectable: true } },
      }),
    );

    expect(await textOf(sup, "whoami")).toBe("sse-resilient");
    expect(sup.status().state).toBe("ready");

    // Subsequent call still works on the same session without reconnecting.
    const initCountBefore = fixture.requests.filter((r) => r.mcpMethod === "initialize").length;
    expect(await textOf(sup, "add", { a: 1, b: 2 })).toBe("3");
    const initCountAfter = fixture.requests.filter((r) => r.mcpMethod === "initialize").length;
    expect(initCountAfter).toBe(initCountBefore);
    expect(sup.status().state).toBe("ready");
  });

  it("disconnects an idle remote server after idleTimeout and reconnects on the next call", async () => {
    const fixture = await startFixture({ profileId: "idle-remote" });
    const sup = trackSupervisor(
      createServerSupervisor("rem", {
        default: "main",
        idleTimeout: 100,
        profiles: { main: { url: fixture.url, agentSelectable: true } },
      }),
    );

    expect(await textOf(sup, "whoami")).toBe("idle-remote");
    expect(sup.status().state).toBe("ready");

    // Wait for idle timeout + terminateSession.
    const deadline = Date.now() + 2_000;
    while (sup.status().state !== "stopped" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(sup.status().state).toBe("stopped");
    expect(fixture.requests.some((r) => r.method === "DELETE")).toBe(true);

    // Next call reconnects cleanly.
    const initBefore = fixture.requests.filter((r) => r.mcpMethod === "initialize").length;
    expect(await textOf(sup, "whoami")).toBe("idle-remote");
    expect(fixture.requests.filter((r) => r.mcpMethod === "initialize").length).toBeGreaterThan(
      initBefore,
    );
    expect(sup.status().state).toBe("ready");
  });

  it("reconnects on live reload of URL, headers, and settings", async () => {
    const fixture1 = await startFixture({ profileId: "remote-1" });
    const fixture2 = await startFixture({ profileId: "remote-2" });

    const baseConfig: ServerConfig = {
      default: "main",
      settings: {
        tag: { type: "string", default: "v1", secret: false },
      },
      profiles: {
        main: {
          url: fixture1.url,
          headers: { "X-Tag": "${settings.tag}", "X-Mode": "initial" },
          agentSelectable: true,
        },
      },
    };

    const sup = trackSupervisor(createServerSupervisor("rem", baseConfig));
    expect(await textOf(sup, "whoami")).toBe("remote-1");
    expect(JSON.parse(await textOf(sup, "echo_headers"))["x-tag"]).toBe("v1");
    expect(JSON.parse(await textOf(sup, "echo_headers"))["x-mode"]).toBe("initial");

    // 1. Live reload headers.
    const headerReload = await sup.updateConfig({
      ...baseConfig,
      profiles: {
        main: {
          url: fixture1.url,
          headers: { "X-Tag": "${settings.tag}", "X-Mode": "updated" },
          agentSelectable: true,
        },
      },
    });
    expect(headerReload.restarted).toBe(true);
    expect(JSON.parse(await textOf(sup, "echo_headers"))["x-mode"]).toBe("updated");

    // 2. Live reload URL to fixture2.
    const urlReload = await sup.updateConfig({
      ...baseConfig,
      profiles: {
        main: {
          url: fixture2.url,
          headers: { "X-Tag": "${settings.tag}", "X-Mode": "updated" },
          agentSelectable: true,
        },
      },
    });
    expect(urlReload.restarted).toBe(true);
    expect(await textOf(sup, "whoami")).toBe("remote-2");

    // 3. Runtime setting change via configure().
    const cfgRes = await sup.configure({ tag: "v2" }, { fromAgent: true });
    expect(cfgRes.restarted).toBe(true);
    expect(JSON.parse(await textOf(sup, "echo_headers"))["x-tag"]).toBe("v2");
  });

  it("switches between local and remote profiles in both directions and rolls back on failure", async () => {
    const remoteFixture = await startFixture({ profileId: "remote-p" });
    const badRemoteFixture = await startFixture({ profileId: "bad-remote" });
    badRemoteFixture.setFault({ kind: "status", status: 401, body: "Unauthorized" });

    const config: ServerConfig = {
      default: "local",
      profiles: {
        local: {
          command: process.execPath,
          args: fixtureArgs(profileFixture, "local-p"),
          agentSelectable: true,
        },
        remote: {
          url: remoteFixture.url,
          agentSelectable: true,
        },
        badRemote: {
          url: badRemoteFixture.url,
          agentSelectable: true,
        },
        badLocal: {
          command: process.execPath,
          args: fixtureArgs(profileFixture, "bad-local", "--fail"),
          agentSelectable: true,
        },
      },
    };

    const sup = trackSupervisor(createServerSupervisor("mix", config));

    // Start on local.
    expect(await textOf(sup, "whoami")).toBe("local-p");

    // Failed switch local -> badRemote leaves local working.
    await expect(sup.switchProfile("badRemote", { fromAgent: true })).rejects.toThrow(/401/);
    expect(sup.status().active).toBe("local");
    expect(await textOf(sup, "whoami")).toBe("local-p");

    // Switch local -> remote.
    await sup.switchProfile("remote", { fromAgent: true });
    expect(sup.status().active).toBe("remote");
    expect(await textOf(sup, "whoami")).toBe("remote-p");

    // Failed switch remote -> badLocal leaves remote working.
    await expect(sup.switchProfile("badLocal", { fromAgent: true })).rejects.toThrow();
    expect(sup.status().active).toBe("remote");
    expect(await textOf(sup, "whoami")).toBe("remote-p");

    // Switch remote -> local.
    await sup.switchProfile("local", { fromAgent: true });
    expect(sup.status().active).toBe("local");
    expect(await textOf(sup, "whoami")).toBe("local-p");
  });

  it("never leaks a known token in errors, stderr, status, cache files, or session files even when echoed back", async () => {
    const TOKEN = "tok_super_secret_987654321";
    const fixture = await startFixture({ profileId: "secret-test" });

    // 1. Server echoes the Authorization header in a 500 error body (including a long body).
    const padding = "x".repeat(400);
    fixture.setFault({
      kind: "status",
      status: 500,
      body: (req) => `echoed: ${req.headers.authorization ?? ""} ${padding}`,
      match: (r) => r.mcpMethod === "tools/call" && r.toolName === "whoami",
      once: true,
    });

    const dir = await mkdtemp(join(tmpdir(), "smcp-remote-secret-"));
    tempDirs.push(dir);
    await mkdir(join(dir, ".simple-mcp"), { recursive: true });
    const configPath = join(dir, ".simple-mcp", "config.toml");
    const runtimeDir = join(dir, "run");
    const cacheDir = join(dir, "cache");

    const config = {
      version: 1,
      servers: {
        rem: {
          default: "main",
          settings: {
            token: { env: "REMOTE_API_TOKEN", secret: true },
          },
          profiles: {
            main: {
              url: fixture.url,
              headers: {
                Authorization: "Bearer ${settings.token}",
              },
            },
          },
        },
      },
    };
    await writeFile(configPath, stringifyToml(config), "utf8");

    const env = {
      ...getDefaultEnvironment(),
      // Keep children on the isolated home from test/setup.ts, not the real ~/.simple-mcp.
      SIMPLE_MCP_HOME: process.env.SIMPLE_MCP_HOME as string,
      SIMPLE_MCP_RUNTIME_DIR: runtimeDir,
      SIMPLE_MCP_CACHE_DIR: cacheDir,
      REMOTE_API_TOKEN: TOKEN,
    };

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [bin, "serve", "--config", configPath],
      env,
      stderr: "pipe",
    });
    let stderrOutput = "";
    transport.stderr?.on("data", (chunk: Buffer | string) => {
      stderrOutput += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    });

    const client = new Client({ name: "secret-gw-test", version: "1.0.0" });
    await client.connect(transport);
    clients.push(client);

    const callGw = async (name: string, args: Record<string, unknown> = {}) => {
      const res = (await client.callTool({ name, arguments: args })) as {
        isError?: boolean;
        content: { type: string; text: string }[];
      };
      return { isError: Boolean(res.isError), text: res.content[0]?.text ?? "" };
    };

    // Wait for background indexing to write cache file.
    let search = await callGw("search_tools", { query: "whoami" });
    const deadline = Date.now() + 5_000;
    while (!search.text.includes("rem.whoami") && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
      search = await callGw("search_tools", { query: "whoami" });
    }

    // Trigger HTTP 500 error that echoes the token back.
    const httpErrRes = await callGw("call_tool", { name: "rem.whoami", arguments: {} });
    expect(httpErrRes.isError).toBe(true);
    expect(httpErrRes.text).not.toContain(TOKEN);

    // Trigger MCP tool error that echoes the Authorization header back.
    const toolErrRes = await callGw("call_tool", {
      name: "rem.echo_error",
      arguments: { header: "authorization", message: "failed" },
    });
    expect(toolErrRes.isError).toBe(true);
    expect(toolErrRes.text).not.toContain(TOKEN);

    // Check status output.
    const statusRes = await callGw("status");
    expect(statusRes.text).not.toContain(TOKEN);

    // Check stderr.
    expect(stderrOutput).not.toContain(TOKEN);

    // Check all files in cacheDir and runtimeDir (session files).
    const readAllFiles = async (rootDir: string): Promise<string[]> => {
      const out: string[] = [];
      try {
        const entries = await readdir(rootDir, { withFileTypes: true });
        for (const entry of entries) {
          const full = join(rootDir, entry.name);
          if (entry.isDirectory()) {
            out.push(...(await readAllFiles(full)));
          } else if (entry.isFile()) {
            out.push(await readFile(full, "utf8"));
          }
        }
      } catch {
        return out;
      }
      return out;
    };

    const cacheContents = await readAllFiles(cacheDir);
    expect(cacheContents.length).toBeGreaterThan(0);
    for (const content of cacheContents) {
      expect(content).not.toContain(TOKEN);
    }

    const sessionContents = await readAllFiles(runtimeDir);
    expect(sessionContents.length).toBeGreaterThan(0);
    for (const content of sessionContents) {
      expect(content).not.toContain(TOKEN);
    }
  });

  it("redacts each cookie value individually from a literal Cookie header", async () => {
    const fixture = await startFixture({ profileId: "cookie-test" });
    fixture.setFault({
      kind: "status",
      status: 500,
      body: "rejected cookie sid=abc123 and theme=dark",
      match: (r) => r.mcpMethod === "tools/call",
    });

    const sup = trackSupervisor(
      createServerSupervisor("rem", {
        default: "main",
        profiles: {
          main: {
            url: fixture.url,
            headers: {
              Cookie: "sid=abc123; theme=dark",
            },
            agentSelectable: true,
          },
        },
      }),
    );

    let errMsg = "";
    try {
      await sup.callTool("whoami", {});
    } catch (err) {
      errMsg = err instanceof Error ? err.message : String(err);
    }
    expect(errMsg).not.toContain("abc123");
    expect(errMsg).not.toContain("dark");
    expect(errMsg).toContain("[REDACTED]");
  });

  it("fails promptly without retrying when an SSE response stream destroys the socket or ends without a result (problem 1)", async () => {
    const fixture = await startFixture({ profileId: "sse-drop-ok" });
    let now = 10_000;
    const sup = trackSupervisor(
      createServerSupervisor(
        "rem",
        {
          default: "main",
          profiles: { main: { url: fixture.url, agentSelectable: true } },
        },
        { now: () => now },
      ),
    );

    expect(await textOf(sup, "whoami")).toBe("sse-drop-ok");

    // 1a. Server answers 200 text/event-stream, sends a comment, then destroys the socket.
    fixture.clearRequests();
    fixture.setFault({
      kind: "custom",
      match: (r) => r.mcpMethod === "tools/call",
      once: true,
      handler: (req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(": keepalive\n\n");
        setTimeout(() => req.socket.destroy(), 20);
      },
    });

    const startA = Date.now();
    await expect(sup.callTool("whoami", {})).rejects.toThrow(/dropped.*not retried/i);
    expect(Date.now() - startA).toBeLessThan(2_000);
    expect(fixture.requests.filter((r) => r.mcpMethod === "tools/call")).toHaveLength(1);
    expect(sup.status().state).toBe("failed");

    // Reconnects on next call after backoff.
    now += 1_000;
    expect(await textOf(sup, "whoami")).toBe("sse-drop-ok");

    // 1b. Server answers 200 text/event-stream, sends a comment, then ends the stream cleanly.
    fixture.clearRequests();
    fixture.setFault({
      kind: "custom",
      match: (r) => r.mcpMethod === "tools/call",
      once: true,
      handler: (_req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(": keepalive\n\n");
        res.end();
      },
    });

    const startB = Date.now();
    await expect(sup.callTool("whoami", {})).rejects.toThrow(/dropped.*not retried/i);
    expect(Date.now() - startB).toBeLessThan(2_000);
    expect(fixture.requests.filter((r) => r.mcpMethod === "tools/call")).toHaveLength(1);
    expect(sup.status().state).toBe("failed");

    // Reconnects on next call after backoff.
    now += 1_000;
    expect(await textOf(sup, "whoami")).toBe("sse-drop-ok");
  });

  it("lets other in-flight calls finish when one parallel call drops its socket (problem 2)", async () => {
    const fixture = await startFixture({ profileId: "parallel-ok" });
    let now = 10_000;
    const sup = trackSupervisor(
      createServerSupervisor(
        "rem",
        {
          default: "main",
          profiles: { main: { url: fixture.url, agentSelectable: true } },
        },
        { now: () => now },
      ),
    );

    expect(await textOf(sup, "whoami")).toBe("parallel-ok");

    // Drop only the parallel `whoami` call, while `slow` is in flight.
    fixture.setFault({
      kind: "drop",
      match: (r) => r.mcpMethod === "tools/call" && r.toolName === "whoami",
      once: true,
    });

    const slowPromise = textOf(sup, "slow", { ms: 200 });
    await new Promise((r) => setTimeout(r, 30));
    const droppedPromise = sup.callTool("whoami", {});

    await expect(droppedPromise).rejects.toThrow(/dropped/i);
    // The slow call must still succeed!
    expect(await slowPromise).toBe("parallel-ok");

    // Next call after backoff reconnects cleanly.
    now += 1_000;
    expect(await textOf(sup, "whoami")).toBe("parallel-ok");
  });

  it("does not mistake a server JSON-RPC error containing 'terminated' or 'fetch failed' for a lost connection (problem 3)", async () => {
    const fixture = await startFixture({ profileId: "rpc-err-ok" });
    const sup = trackSupervisor(
      createServerSupervisor("rem", {
        default: "main",
        profiles: { main: { url: fixture.url, agentSelectable: true } },
      }),
    );

    expect(await textOf(sup, "whoami")).toBe("rpc-err-ok");
    const initCountBefore = fixture.requests.filter((r) => r.mcpMethod === "initialize").length;

    fixture.setFault({
      kind: "custom",
      match: (r) => r.mcpMethod === "tools/call",
      once: true,
      handler: (_req, res, recorded) => {
        const body = recorded.body as { id?: string | number };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            error: { code: -32000, message: "job terminated: upstream fetch failed" },
          }),
        );
      },
    });

    let errMsg = "";
    try {
      await sup.callTool("whoami", {});
    } catch (err) {
      errMsg = err instanceof Error ? err.message : String(err);
    }
    expect(errMsg).toContain("job terminated: upstream fetch failed");
    expect(errMsg).not.toContain("was dropped");
    expect(sup.status().state).toBe("ready");

    // Next call reuses the same session without reconnecting.
    expect(await textOf(sup, "whoami")).toBe("rpc-err-ok");
    expect(fixture.requests.filter((r) => r.mcpMethod === "initialize").length).toBe(
      initCountBefore,
    );
  });

  it("reconnects immediately without backoff on retry after a 404 expired session (problem 4)", async () => {
    const fixture = await startFixture({ profileId: "instant-retry" });
    // Fixed clock: if backoff were applied, an immediate retry would fail with "retry in 1s".
    const fixedNow = 10_000;
    const sup = trackSupervisor(
      createServerSupervisor(
        "rem",
        {
          default: "main",
          profiles: { main: { url: fixture.url, agentSelectable: true } },
        },
        { now: () => fixedNow },
      ),
    );

    expect(await textOf(sup, "whoami")).toBe("instant-retry");
    await fixture.expireSessions();

    await expect(sup.callTool("whoami", {})).rejects.toThrow(/404/);
    // Immediate retry at the exact same timestamp succeeds!
    expect(await textOf(sup, "whoami")).toBe("instant-retry");
  });

  it("strips query/fragment from error URLs and redacts literal query values raw and URL-encoded (problem 5)", async () => {
    const fixture = await startFixture({ profileId: "query-secret" });
    const rawSecret = "LITERAL/SECRET+KEY";
    const encodedSecret = encodeURIComponent(rawSecret);

    // 403 error must not include query string in the URL.
    fixture.setFault({ kind: "status", status: 403, body: "Forbidden" });
    const sup1 = trackSupervisor(
      createServerSupervisor("rem", {
        default: "main",
        profiles: {
          main: {
            url: `${fixture.url}?api_key=${encodedSecret}#frag`,
            agentSelectable: true,
          },
        },
      }),
    );

    let err403 = "";
    try {
      await sup1.callTool("whoami", {});
    } catch (err) {
      err403 = err instanceof Error ? err.message : String(err);
    }
    expect(err403).toContain("403");
    expect(err403).not.toContain("api_key");
    expect(err403).not.toContain(rawSecret);
    expect(err403).not.toContain(encodedSecret);
    expect(err403).not.toContain("#frag");

    // 500 error echoing both raw and URL-encoded query values must redact both.
    fixture.setFault({
      kind: "status",
      status: 500,
      body: `bad key raw=${rawSecret} enc=${encodedSecret}`,
    });
    const sup2 = trackSupervisor(
      createServerSupervisor("rem2", {
        default: "main",
        profiles: {
          main: {
            url: `${fixture.url}?api_key=${encodedSecret}`,
            agentSelectable: true,
          },
        },
      }),
    );

    let err500 = "";
    try {
      await sup2.callTool("whoami", {});
    } catch (err) {
      err500 = err instanceof Error ? err.message : String(err);
    }
    expect(err500).not.toContain(rawSecret);
    expect(err500).not.toContain(encodedSecret);
    expect(err500).toContain("[REDACTED]");
  });

  it("fails promptly when a resumable SSE stream gets 405 on GET resumption, while keeping standalone GET 405 harmless", async () => {
    const fixture = await startFixture({ profileId: "resume-405" });
    let now = 10_000;
    const sup = trackSupervisor(
      createServerSupervisor(
        "rem",
        {
          default: "main",
          profiles: { main: { url: fixture.url, agentSelectable: true } },
        },
        { now: () => now },
      ),
    );

    // Standalone GET returning 405 must be harmless.
    fixture.setFault({
      kind: "status",
      status: 405,
      body: "Method Not Allowed",
      match: (r) => r.method === "GET",
    });
    expect(await textOf(sup, "whoami")).toBe("resume-405");
    expect(sup.status().state).toBe("ready");

    // Now tools/call returns a resumable SSE stream (id: 1, retry: 10) and ends without a result,
    // and the follow-up GET with Last-Event-ID gets 405.
    fixture.clearRequests();
    fixture.setFault({
      kind: "custom",
      match: (r) => r.mcpMethod === "tools/call" || r.method === "GET",
      handler: (_req, res, recorded) => {
        if (recorded.method === "GET") {
          res.writeHead(405, { "content-type": "text/plain" });
          res.end("Method Not Allowed");
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("id: 1\nretry: 10\ndata:\n\n");
        res.end();
      },
    });

    const start = Date.now();
    await expect(sup.callTool("whoami", {})).rejects.toThrow(/dropped.*not retried/i);
    expect(Date.now() - start).toBeLessThan(2_000);
    expect(fixture.requests.filter((r) => r.mcpMethod === "tools/call")).toHaveLength(1);
    expect(sup.status().state).toBe("failed");

    // Reconnects once healthy.
    fixture.setFault(null);
    now += 1_000;
    expect(await textOf(sup, "whoami")).toBe("resume-405");
  });

  it("does not redact harmless URL query values like ?v=1 in tool errors", async () => {
    const fixture = await startFixture({ profileId: "harmless-query" });
    const sup = trackSupervisor(
      createServerSupervisor("rem", {
        default: "main",
        profiles: {
          main: {
            url: `${fixture.url}?v=1`,
            agentSelectable: true,
          },
        },
      }),
    );

    const res = (await sup.callTool("echo_error", {
      message: "found 11 issues in 2021",
    })) as { isError?: boolean; content: { type: string; text: string }[] };
    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toContain("found 11 issues in 2021");
    expect(res.content[0]?.text).not.toContain("[REDACTED]");
  });

  it("never exposes the internal dropped-stream marker during initialize or tools/list", async () => {
    const fixture = await startFixture({ profileId: "marker-test" });

    // Broken SSE stream during initialize.
    fixture.setFault({
      kind: "custom",
      match: (r) => r.mcpMethod === "initialize",
      once: true,
      handler: (_req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(": keepalive\n\n");
        res.end();
      },
    });

    let initErr = "";
    try {
      await connectUpstream("main", { url: fixture.url, agentSelectable: true });
    } catch (err) {
      initErr = err instanceof Error ? err.message : String(err);
    }
    expect(initErr).toMatch(/was dropped/i);
    expect(initErr).not.toContain("__simple_mcp_stream_dropped_");

    // Broken SSE stream during tools/list.
    const up = await connectUpstream("main", { url: fixture.url, agentSelectable: true });
    try {
      fixture.setFault({
        kind: "custom",
        match: (r) => r.mcpMethod === "tools/list",
        once: true,
        handler: (_req, res) => {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(": keepalive\n\n");
          res.end();
        },
      });

      let listErr = "";
      try {
        await up.client.listTools();
      } catch (err) {
        listErr = err instanceof Error ? err.message : String(err);
      }
      expect(listErr).toMatch(/was dropped/i);
      expect(listErr).not.toContain("__simple_mcp_stream_dropped_");
    } finally {
      await terminateUpstream(up);
    }
  });
});
