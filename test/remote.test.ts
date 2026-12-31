import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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

const root = fileURLToPath(new URL("..", import.meta.url));
const bin = join(root, "dist/cli/main.js");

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
});
