import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ToolListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";
import type { McpProfile, McpServerConfig } from "../config/config.js";
import { version } from "../version.js";
import { connectUpstream, type McpUpstream, terminateUpstream } from "./upstream.js";

const log = (msg: string) => process.stderr.write(`[simple-mcp] ${msg}\n`);

/**
 * A client-facing MCP server whose tools are forwarded to one upstream
 * profile at a time. The upstream can be swapped without the client noticing
 * anything except a tools/list_changed notification.
 */
export async function createProxy(serverName: string, config: McpServerConfig) {
  const defaultProfile = getProfile(config, config.default);
  let current = await connectUpstream(config.default, defaultProfile, {
    ...(config.shutdownGraceMs !== undefined ? { shutdownGraceMs: config.shutdownGraceMs } : {}),
  });
  let switching: Promise<unknown> = Promise.resolve();
  const shutdown = new AbortController();
  const owned = new Map<McpUpstream, Promise<void> | null>([[current, null]]);
  let closing: Promise<void> | undefined;

  function stopUpstream(upstream: McpUpstream): Promise<void> {
    const pending = owned.get(upstream);
    if (pending === undefined) return Promise.resolve();
    if (pending) return pending;
    const termination = terminateUpstream(upstream).finally(() => {
      owned.delete(upstream);
    });
    owned.set(upstream, termination);
    return termination;
  }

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
      if (upstream.retired && upstream.inFlight === 0) await stopUpstream(upstream);
    }
  });

  function watchUpstreamTools(upstream: McpUpstream) {
    upstream.client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
      if (upstream === current) await server.sendToolListChanged();
    });
  }
  watchUpstreamTools(current);

  /** Start the new profile first; only swap once it initialized. Serialized. */
  function switchProfile(profileName: string): Promise<{ from: string; to: string }> {
    const run = switching.then(async () => {
      shutdown.signal.throwIfAborted();
      const profile = getProfile(config, profileName);
      const next = await connectUpstream(profileName, profile, {
        signal: shutdown.signal,
        ...(config.shutdownGraceMs !== undefined
          ? { shutdownGraceMs: config.shutdownGraceMs }
          : {}),
      });
      owned.set(next, null);
      shutdown.signal.throwIfAborted();
      const previous = current;
      current = next;
      watchUpstreamTools(next);
      log(`switched ${serverName}: ${previous.profile} -> ${next.profile}`);
      previous.retired = true;
      if (previous.inFlight === 0) await stopUpstream(previous);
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
    close: () => {
      closing ??= (async () => {
        shutdown.abort();
        await server.close().catch(() => {});
        await switching;
        await Promise.all(Array.from(owned.keys(), stopUpstream));
      })();
      return closing;
    },
  };
}

function getProfile(config: McpServerConfig, name: string): McpProfile {
  const profile = config.profiles[name];
  if (!profile) {
    throw new Error(`Unknown profile "${name}". Known: ${Object.keys(config.profiles).join(", ")}`);
  }
  return profile;
}

export type Proxy = Awaited<ReturnType<typeof createProxy>>;
