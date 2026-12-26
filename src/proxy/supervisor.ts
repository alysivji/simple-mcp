import { writeCachedTools } from "../catalog/catalog.js";
import type { ProcessCleanup, Profile, ServerConfig } from "../config/config.js";
import {
  closeWhenIdle,
  connectUpstream,
  DEFAULT_SHUTDOWN_GRACE_MS,
  refreshTrackedProcesses,
  type TrackedProcess,
  terminateUpstream,
  type Upstream,
} from "./upstream.js";

export type ServerState = "stopped" | "starting" | "ready" | "stopping" | "failed";

export type ServerStatus = {
  server: string;
  active: string;
  state: ServerState;
  reason?: string;
  restarts: number;
  summary: string;
  profiles: Record<string, { description?: string; agentSelectable: boolean }>;
};

export type SupervisorOptions = {
  now?: () => number;
  shutdownGraceMs?: number;
  onTrackedProcessesChange?: (
    tracked: { processCleanup: ProcessCleanup; processes: TrackedProcess[] } | null,
  ) => void;
};

const DEFAULT_START_TIMEOUT_MS = 30_000;
const BACKOFF_BASE_MS = 500;
const BACKOFF_MAX_MS = 30_000;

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
 * States: stopped -> starting -> ready -> stopping -> stopped, plus failed.
 */
export function createServerSupervisor(
  serverName: string,
  config: ServerConfig,
  opts?: SupervisorOptions,
) {
  const now = opts?.now ?? Date.now;
  const defaultShutdownGraceMs =
    config.shutdownGraceMs ?? opts?.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;
  const startTimeoutMs = config.startTimeout ?? DEFAULT_START_TIMEOUT_MS;

  let activeProfile = config.default;
  let state: ServerState = "stopped";
  let current: Upstream | null = null;
  let starting: Promise<Upstream> | null = null;
  let stoppingPromise: Promise<void> | null = null;
  let switching: Promise<unknown> = Promise.resolve();
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;

  let consecutiveFailures = 0;
  let restarts = 0;
  let failureReason: string | undefined;
  let nextRetryAt: number | null = null;

  const inFlightRejectors = new WeakMap<Upstream, Set<(err: Error) => void>>();

  function clearIdleTimer() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function scheduleIdleTimer() {
    clearIdleTimer();
    const timeoutMs = config.idleTimeout;
    if (!timeoutMs || closed || !current || current.inFlight > 0) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (closed || !current || current.inFlight > 0) return;
      void stopCurrentIdle();
    }, timeoutMs);
    idleTimer.unref();
  }

  function notifyTracked(upstream: Upstream | null) {
    if (!opts?.onTrackedProcessesChange) return;
    if (!upstream || upstream.closed) {
      opts.onTrackedProcessesChange(null);
      return;
    }
    const processes: TrackedProcess[] = [...upstream.trackedProcesses.entries()].map(
      ([pid, startTime]) => ({ pid, startTime }),
    );
    opts.onTrackedProcessesChange({ processCleanup: upstream.processCleanup, processes });
  }

  async function stopCurrentIdle(): Promise<void> {
    if (!current || current.inFlight > 0 || closed) return;
    const target = current;
    current = null;
    state = "stopping";
    log(`stopping idle ${serverName} (${target.profile})`);
    const p = terminateUpstream(target).finally(() => {
      notifyTracked(null);
      stoppingPromise = null;
      if (!current && !starting && state === "stopping") {
        state = "stopped";
      }
    });
    stoppingPromise = p;
    await p;
  }

  function recordFailure(reason: string) {
    consecutiveFailures++;
    restarts++;
    failureReason = reason;
    const delayMs = Math.min(BACKOFF_BASE_MS * 2 ** (consecutiveFailures - 1), BACKOFF_MAX_MS);
    nextRetryAt = now() + delayMs;
    state = "failed";
    log(`server ${serverName} failed: ${reason} (backoff ${delayMs}ms)`);
  }

  function clearFailure() {
    consecutiveFailures = 0;
    failureReason = undefined;
    nextRetryAt = null;
  }

  function watchUpstream(upstream: Upstream) {
    let lastError: string | undefined;
    inFlightRejectors.set(upstream, new Set());

    upstream.client.onerror = (err) => {
      lastError = err.message || String(err);
    };

    upstream.client.onclose = () => {
      if (upstream.closed || upstream.retired || closed || state === "stopping") return;
      if (upstream !== current) return;

      current = null;
      clearIdleTimer();
      const reason = lastError ?? "exited unexpectedly";
      recordFailure(reason);

      const rejectors = inFlightRejectors.get(upstream);
      if (rejectors) {
        const crashErr = new Error(
          `Upstream "${serverName}" (${upstream.profile}) crashed: ${reason}`,
        );
        for (const reject of rejectors) reject(crashErr);
        rejectors.clear();
      }

      // Ensure no orphaned grandchildren remain after a crash (tree mode only).
      void terminateUpstream(upstream)
        .catch(() => {})
        .finally(() => {
          if (!current) notifyTracked(null);
        });
    };
  }

  async function startProfile(profileName: string): Promise<Upstream> {
    const profile = getProfile(config, profileName);
    const upstream = await connectUpstream(profileName, profile, {
      startTimeoutMs,
      shutdownGraceMs: profile.shutdownGraceMs ?? defaultShutdownGraceMs,
    });
    watchUpstream(upstream);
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

    if (nextRetryAt !== null) {
      const remainingMs = nextRetryAt - now();
      if (remainingMs > 0) {
        const retrySec = Math.max(1, Math.ceil(remainingMs / 1000));
        return Promise.reject(new Error(`${serverName} is restarting, retry in ${retrySec}s`));
      }
    }

    const targetProfile = activeProfile;
    state = "starting";
    const p = (async () => {
      if (stoppingPromise) {
        await stoppingPromise.catch(() => {});
      }
      const upstream = await startProfile(targetProfile);
      if (closed) {
        await terminateUpstream(upstream);
        throw new Error(`Server "${serverName}" is closed`);
      }
      current = upstream;
      state = "ready";
      starting = null;
      notifyTracked(upstream);
      scheduleIdleTimer();
      return upstream;
    })().catch((err) => {
      starting = null;
      if (!closed && !current) {
        const msg = err instanceof Error ? err.message : String(err);
        recordFailure(msg);
      }
      throw err;
    });
    starting = p;
    return p;
  }

  async function callTool(toolName: string, args: Record<string, unknown>, signal?: AbortSignal) {
    const upstream = await ensureStarted();
    clearIdleTimer();
    upstream.inFlight++;

    const rejectors = inFlightRejectors.get(upstream);
    let rejectOnCrash: ((err: Error) => void) | undefined;
    const crashPromise = new Promise<never>((_, reject) => {
      rejectOnCrash = reject;
      rejectors?.add(reject);
    });

    try {
      const result = await Promise.race([
        upstream.client.callTool({ name: toolName, arguments: args }, undefined, {
          ...(signal ? { signal } : {}),
          timeout: 5 * 60_000,
        }),
        crashPromise,
      ]);
      clearFailure();
      if (upstream.processCleanup === "tree" && !upstream.closed) {
        await refreshTrackedProcesses(upstream);
        if (upstream === current) notifyTracked(upstream);
      }
      return result;
    } finally {
      if (rejectOnCrash) rejectors?.delete(rejectOnCrash);
      upstream.inFlight--;
      if (upstream.retired && upstream.inFlight === 0) {
        await closeWhenIdle(upstream);
      } else if (upstream === current && upstream.inFlight === 0) {
        scheduleIdleTimer();
      }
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
        // Still stopped or failed: switch lazily without spawning an upstream.
        activeProfile = profileName;
        clearFailure();
        state = "stopped";
        log(`switched ${serverName} (stopped): ${from} -> ${profileName}`);
        return { from, to: profileName };
      }

      if (starting) {
        await starting.catch(() => {});
      }
      clearIdleTimer();
      const next = await startProfile(profileName);
      const previous = current;
      activeProfile = profileName;
      current = next;
      clearFailure();
      state = "ready";
      notifyTracked(next);
      scheduleIdleTimer();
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
    const profiles: ServerStatus["profiles"] = {};
    for (const [name, p] of Object.entries(config.profiles)) {
      profiles[name] = {
        ...(p.description ? { description: p.description } : {}),
        agentSelectable: p.agentSelectable,
      };
    }
    const restartLabel = restarts === 1 ? "1 restart" : `${restarts} restarts`;
    const summary =
      state === "failed" ? `failed: ${failureReason ?? "unknown error"} (${restartLabel})` : state;
    return {
      server: serverName,
      active: activeProfile,
      state,
      ...(failureReason ? { reason: failureReason } : {}),
      restarts,
      summary,
      profiles,
    };
  }

  async function close(): Promise<void> {
    closed = true;
    clearIdleTimer();
    const pending = starting;
    const active = current;
    current = null;
    starting = null;
    if (active || pending) {
      state = "stopping";
    }
    if (stoppingPromise) {
      await stoppingPromise.catch(() => {});
    }
    if (pending) {
      const up = await pending.catch(() => null);
      if (up) await terminateUpstream(up);
    }
    if (active) {
      await terminateUpstream(active);
    }
    notifyTracked(null);
    state = "stopped";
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
