import { writeCachedTools } from "../catalog/catalog.js";
import type { Profile, ServerConfig } from "../config/config.js";
import { closeWhenIdle, connectUpstream, type Upstream } from "./upstream.js";

export type ServerState = "stopped" | "starting" | "ready";

export type ServerStatus = {
  server: string;
  active: string;
  state: ServerState;
  profiles: Record<string, { description?: string; agentSelectable: boolean }>;
};

const log = (msg: string) => process.stderr.write(`[simple-mcp] ${msg}\n`);

function getProfile(config: ServerConfig, name: string): Profile {
  const profile = config.profiles[name];
  if (!profile) {
    throw new Error(`Unknown profile "${name}". Known: ${Object.keys(config.profiles).join(", ")}`);
  }
  return profile;
}

/**
 * Lazy-start supervisor for a single logical server.
 * Starts its upstream on the first tool call; concurrent first calls share one start.
 */
export function createServerSupervisor(serverName: string, config: ServerConfig) {
  let activeProfile = config.default;
  let current: Upstream | null = null;
  let starting: Promise<Upstream> | null = null;
  let switching: Promise<unknown> = Promise.resolve();
  let closed = false;

  async function startProfile(profileName: string): Promise<Upstream> {
    const profile = getProfile(config, profileName);
    const upstream = await connectUpstream(profileName, profile);
    // Refresh on-disk tool catalog in the background if possible.
    upstream.client
      .listTools()
      .then(({ tools }) => writeCachedTools(profile, tools))
      .catch(() => {});
    return upstream;
  }

  function ensureStarted(): Promise<Upstream> {
    if (closed) return Promise.reject(new Error(`Server "${serverName}" is closed`));
    if (current) return Promise.resolve(current);
    if (starting) return starting;

    const targetProfile = activeProfile;
    const p = startProfile(targetProfile)
      .then(async (upstream) => {
        if (closed) {
          await upstream.client.close().catch(() => {});
          throw new Error(`Server "${serverName}" is closed`);
        }
        current = upstream;
        starting = null;
        return upstream;
      })
      .catch((err) => {
        starting = null;
        throw err;
      });
    starting = p;
    return p;
  }

  async function callTool(toolName: string, args: Record<string, unknown>, signal?: AbortSignal) {
    const upstream = await ensureStarted();
    upstream.inFlight++;
    try {
      return await upstream.client.callTool({ name: toolName, arguments: args }, undefined, {
        ...(signal ? { signal } : {}),
        timeout: 5 * 60_000,
      });
    } finally {
      upstream.inFlight--;
      if (upstream.retired && upstream.inFlight === 0) await closeWhenIdle(upstream);
    }
  }

  function switchProfile(
    profileName: string,
    opts?: { fromAgent?: boolean },
  ): Promise<{ from: string; to: string }> {
    const run = switching.then(async () => {
      const profile = getProfile(config, profileName);
      if (opts?.fromAgent && !profile.agentSelectable) {
        throw new Error(
          `Profile "${profileName}" on server "${serverName}" is not agent-selectable`,
        );
      }

      const from = activeProfile;
      if (!current && !starting) {
        // Still stopped: switch lazily without spawning an upstream.
        activeProfile = profileName;
        log(`switched ${serverName} (stopped): ${from} -> ${profileName}`);
        return { from, to: profileName };
      }

      if (starting) {
        await starting.catch(() => {});
      }
      const next = await startProfile(profileName);
      const previous = current;
      activeProfile = profileName;
      current = next;
      log(`switched ${serverName}: ${from} -> ${profileName}`);
      if (previous) await closeWhenIdle(previous);
      return { from, to: profileName };
    });
    switching = run.catch(() => {});
    return run;
  }

  function getActiveProfile(): { name: string; profile: Profile } {
    return { name: activeProfile, profile: getProfile(config, activeProfile) };
  }

  function status(): ServerStatus {
    const state: ServerState = current ? "ready" : starting ? "starting" : "stopped";
    const profiles: ServerStatus["profiles"] = {};
    for (const [name, p] of Object.entries(config.profiles)) {
      profiles[name] = {
        ...(p.description ? { description: p.description } : {}),
        agentSelectable: p.agentSelectable,
      };
    }
    return { server: serverName, active: activeProfile, state, profiles };
  }

  async function close(): Promise<void> {
    closed = true;
    const pending = starting;
    const active = current;
    current = null;
    starting = null;
    if (pending) {
      const up = await pending.catch(() => null);
      if (up) await up.client.close().catch(() => {});
    }
    if (active) {
      await active.client.close().catch(() => {});
    }
  }

  return {
    serverName,
    config,
    getActiveProfile,
    callTool,
    switchProfile,
    status,
    close,
  };
}

export type ServerSupervisor = ReturnType<typeof createServerSupervisor>;
