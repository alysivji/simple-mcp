import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ToolListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";
import type { Profile, ServerConfig } from "../config/config.js";
import { version } from "../version.js";

type Upstream = { profile: string; client: Client; inFlight: number; retired: boolean };

const log = (msg: string) => process.stderr.write(`[simple-mcp] ${msg}\n`);

async function connectUpstream(name: string, profile: Profile): Promise<Upstream> {
  const transport = new StdioClientTransport({
    command: profile.command,
    args: profile.args,
    // Only a safe default environment plus explicitly configured variables.
    env: { ...getDefaultEnvironment(), ...profile.env },
    stderr: "inherit",
  });
  const client = new Client({ name: "simple-mcp", version });
  await client.connect(transport);
  return { profile: name, client, inFlight: 0, retired: false };
}

async function closeWhenIdle(upstream: Upstream) {
  upstream.retired = true;
  if (upstream.inFlight === 0) await upstream.client.close().catch(() => {});
}

/**
 * A client-facing MCP server whose tools are forwarded to one upstream
 * profile at a time. The upstream can be swapped without the client noticing
 * anything except a tools/list_changed notification.
 */
export async function createProxy(serverName: string, config: ServerConfig) {
  let current = await connectUpstream(config.default, getProfile(config, config.default));
  let switching: Promise<unknown> = Promise.resolve();

  const server = new Server(
    { name: serverName, version },
    { capabilities: { tools: { listChanged: true } } },
  );

  server.setRequestHandler(ListToolsRequestSchema, (req) => current.client.listTools(req.params));

  server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    // Pin the call to the upstream that was active when it started.
    const upstream = current;
    upstream.inFlight++;
    try {
      return await upstream.client.callTool(req.params, undefined, {
        signal: extra.signal,
        timeout: 5 * 60_000,
      });
    } finally {
      upstream.inFlight--;
      if (upstream.retired && upstream.inFlight === 0) await closeWhenIdle(upstream);
    }
  });

  function watchUpstreamTools(upstream: Upstream) {
    upstream.client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
      if (upstream === current) await server.sendToolListChanged();
    });
  }
  watchUpstreamTools(current);

  /** Start the new profile first; only swap once it initialized. Serialized. */
  function switchProfile(profileName: string): Promise<{ from: string; to: string }> {
    const run = switching.then(async () => {
      const profile = getProfile(config, profileName);
      const next = await connectUpstream(profileName, profile);
      const previous = current;
      current = next;
      watchUpstreamTools(next);
      log(`switched ${serverName}: ${previous.profile} -> ${next.profile}`);
      await closeWhenIdle(previous);
      await server.sendToolListChanged().catch(() => {});
      return { from: previous.profile, to: next.profile };
    });
    switching = run.catch(() => {});
    return run;
  }

  return {
    server,
    connect: (transport: Transport) => server.connect(transport),
    switchProfile,
    status: () => ({
      server: serverName,
      active: current.profile,
      profiles: Object.keys(config.profiles),
    }),
    close: async () => {
      await server.close().catch(() => {});
      await current.client.close().catch(() => {});
    },
  };
}

function getProfile(config: ServerConfig, name: string): Profile {
  const profile = config.profiles[name];
  if (!profile) {
    throw new Error(`Unknown profile "${name}". Known: ${Object.keys(config.profiles).join(", ")}`);
  }
  return profile;
}

export type Proxy = Awaited<ReturnType<typeof createProxy>>;
