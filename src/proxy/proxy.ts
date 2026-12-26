import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ToolListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";
import type { Profile, ServerConfig } from "../config/config.js";
import { version } from "../version.js";
import { closeWhenIdle, connectUpstream, terminateUpstream, type Upstream } from "./upstream.js";

const log = (msg: string) => process.stderr.write(`[simple-mcp] ${msg}\n`);

/**
 * A client-facing MCP server whose tools are forwarded to one upstream
 * profile at a time. The upstream can be swapped without the client noticing
 * anything except a tools/list_changed notification.
 */
export async function createProxy(serverName: string, config: ServerConfig) {
  const defaultProfile = getProfile(config, config.default);
  let current = await connectUpstream(config.default, defaultProfile, {
    ...(config.shutdownGraceMs !== undefined ? { shutdownGraceMs: config.shutdownGraceMs } : {}),
  });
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
      const next = await connectUpstream(profileName, profile, {
        ...(config.shutdownGraceMs !== undefined
          ? { shutdownGraceMs: config.shutdownGraceMs }
          : {}),
      });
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
      await terminateUpstream(current);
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
