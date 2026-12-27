/**
 * Server supervisor: an actor (ADR 004).
 *
 * - The brain is `supervisor-core.ts`: a pure `step(state, msg) -> [state, effects]`.
 * - This file is the hands: an Effect runtime that owns the mailbox, feeds
 *   messages to `step` one at a time and runs the effects it returns.
 *
 * Every upstream is acquired with `acquireRelease` in its own scope, forked
 * from a root scope. Closing an upstream's scope always terminates its process
 * tree, and closing the root scope closes every upstream scope and interrupts
 * every fiber. An upstream that is still starting when the supervisor closes is
 * terminated as soon as its start completes (acquisition can't be interrupted
 * half-way), so nothing that was spawned can outlive the supervisor.
 */
import { Effect, Exit, type Fiber, Queue, Scope } from "effect";
import { writeCachedTools } from "../catalog/catalog.js";
import { checkProfileSetup } from "../config/check.js";
import type { Profile, ServerConfig } from "../config/config.js";
import { formatSetupErrors } from "../config/errors.js";
import { sameLaunchSettings } from "../config/templates.js";
import {
  type ConfigChangeResult,
  type CoreConfig,
  type Effect as CoreEffect,
  initialState,
  type Msg,
  serverState,
  step,
} from "./supervisor-core.js";
import {
  connectUpstream,
  DEFAULT_SHUTDOWN_GRACE_MS,
  redactEnvValues,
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
  configPath?: string;
  rawText?: string;
  onTrackedProcessesChange?: (tracked: { processes: TrackedProcess[] } | null) => void;
};

const DEFAULT_START_TIMEOUT_MS = 30_000;
const CALL_TIMEOUT_MS = 5 * 60_000;

const log = (msg: string) => process.stderr.write(`[simple-mcp] ${msg}\n`);

function formatToolErrorContext(serverName: string, upstream: Upstream): string {
  const parts = [`server "${serverName}"`, `profile "${upstream.profile}"`];
  if (upstream.defaultedVars.length > 0) {
    const defaults = upstream.defaultedVars
      .map((d) => `${d.variable}=${d.defaultValue}`)
      .join(", ");
    parts.push(`defaulted variables: ${defaults}`);
  }
  return `[simple-mcp context: ${parts.join(", ")}]`;
}

function annotateToolError(
  serverName: string,
  upstream: Upstream,
  result: Awaited<ReturnType<Upstream["client"]["callTool"]>>,
): Awaited<ReturnType<Upstream["client"]["callTool"]>> {
  if (!result || typeof result !== "object" || !("isError" in result) || !result.isError) {
    return result;
  }
  const content = Array.isArray(result.content)
    ? result.content.map((item) => {
        if (
          item &&
          typeof item === "object" &&
          item.type === "text" &&
          typeof item.text === "string"
        ) {
          return { ...item, text: redactEnvValues(item.text, upstream.envValues) };
        }
        return item;
      })
    : [];
  content.push({ type: "text" as const, text: formatToolErrorContext(serverName, upstream) });
  return { ...result, content };
}

type Reply = { resolve: (value: unknown) => void; reject: (err: Error) => void };
type CallRequest = { tool: string; args: Record<string, unknown>; signal?: AbortSignal };
type PendingConfigUpdate = { config: ServerConfig; rawText?: string };
type Live = { upstream: Upstream; scope: Scope.Closeable };

function toCoreConfig(serverName: string, config: ServerConfig): CoreConfig {
  return {
    serverName,
    defaultProfile: config.default,
    profiles: Object.fromEntries(
      Object.entries(config.profiles).map(([name, p]) => [
        name,
        { agentSelectable: p.agentSelectable },
      ]),
    ),
    ...(config.idleTimeout ? { idleTimeoutMs: config.idleTimeout } : {}),
  };
}

export function createServerSupervisor(
  serverName: string,
  initialConfig: ServerConfig,
  opts?: SupervisorOptions,
) {
  const now = opts?.now ?? Date.now;
  let currentConfig = initialConfig;
  let currentRawText = opts?.rawText;
  let core = toCoreConfig(serverName, initialConfig);

  // Owned by the actor loop. `status()` only reads the latest snapshot.
  let state = initialState(core);
  const live = new Map<number, Live>();
  const replies = new Map<string, Reply>();
  const calls = new Map<string, CallRequest>();
  const pendingConfigs = new Map<string, PendingConfigUpdate>();
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let seq = 0;

  const root = Effect.runSync(Scope.make());
  const mailbox = Effect.runSync(Queue.unbounded<Msg>());
  const send = (msg: Msg) => {
    Queue.offerUnsafe(mailbox, msg);
  };

  let shutDown = false;
  function request<T>(make: (id: string) => Msg): Promise<T> {
    // After close() the loop is gone; answer here instead of hanging.
    if (shutDown) return Promise.reject(new Error(`Server "${serverName}" is closed`));
    const id = `r${++seq}`;
    return new Promise<T>((resolve, reject) => {
      replies.set(id, { resolve: resolve as (v: unknown) => void, reject });
      send(make(id));
    });
  }

  function settle(id: string, outcome: { value: unknown } | { error: Error }) {
    const reply = replies.get(id);
    if (!reply) return; // already settled (e.g. rejected by a crash)
    replies.delete(id);
    calls.delete(id);
    if ("error" in outcome) reply.reject(outcome.error);
    else reply.resolve(outcome.value);
  }

  function notifyTracked() {
    if (!opts?.onTrackedProcessesChange) return;
    const up = state.current === null ? undefined : live.get(state.current)?.upstream;
    if (!up || up.closed) {
      opts.onTrackedProcessesChange(null);
      return;
    }
    const processes = [...up.trackedProcesses.entries()].map(([pid, startTime]) => ({
      pid,
      startTime,
    }));
    opts.onTrackedProcessesChange({ processes });
  }

  function getProfile(name: string): Profile {
    const profile = currentConfig.profiles[name];
    if (!profile) throw new Error(`Unknown profile "${name}"`);
    return profile;
  }

  // ---------------------------------------------------------------- effects

  /** Spawn an upstream into its own scope. Release = terminate its process tree. */
  const spawn = (gen: number, profileName: string) =>
    Effect.gen(function* () {
      const profile = getProfile(profileName);
      const defaultShutdownGraceMs =
        currentConfig.shutdownGraceMs ?? opts?.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;
      const startTimeoutMs = currentConfig.startTimeout ?? DEFAULT_START_TIMEOUT_MS;
      const rawText = currentRawText;
      const scope = yield* Scope.fork(root);
      const acquired = yield* Effect.acquireRelease(
        Effect.promise(() =>
          connectUpstream(profileName, profile, {
            startTimeoutMs,
            shutdownGraceMs: profile.shutdownGraceMs ?? defaultShutdownGraceMs,
            serverName,
            ...(opts?.configPath ? { configPath: opts.configPath } : {}),
            ...(rawText ? { rawText } : {}),
          }).then(
            (upstream) => ({ ok: true as const, upstream }),
            (err: unknown) => ({
              ok: false as const,
              error: err instanceof Error ? err.message : String(err),
            }),
          ),
        ),
        (result) =>
          result.ok ? Effect.promise(() => terminateUpstream(result.upstream)) : Effect.void,
      ).pipe(Scope.provide(scope));

      if (!acquired.ok) {
        yield* Scope.close(scope, Exit.void);
        send({ type: "startFailed", gen, error: acquired.error });
        return;
      }

      const upstream = acquired.upstream;
      live.set(gen, { upstream, scope });
      let lastError: string | undefined;
      upstream.client.onerror = (err) => {
        lastError = err.message || String(err);
      };
      upstream.client.onclose = () => {
        // The core ignores exits it caused (terminating/retiring upstreams).
        send({ type: "exited", gen, reason: lastError ?? "exited unexpectedly" });
      };
      // Refresh the on-disk tool catalog in the background.
      upstream.client
        .listTools()
        .then(({ tools }) => writeCachedTools(profile, tools))
        .catch(() => {});
      send({ type: "started", gen });
    });

  const terminate = (gen: number) =>
    Effect.gen(function* () {
      const entry = live.get(gen);
      if (entry) {
        yield* Scope.close(entry.scope, Exit.void);
        live.delete(gen);
      }
      send({ type: "terminated", gen });
    });

  const forward = (id: string, gen: number) =>
    Effect.promise(async (interrupted) => {
      const req = calls.get(id);
      const upstream = live.get(gen)?.upstream;
      if (!req || !upstream) {
        settle(id, { error: new Error(`Upstream "${serverName}" is not running`) });
        send({ type: "callDone", gen, id, ok: false });
        return;
      }
      upstream.inFlight++;
      const signal = req.signal ? AbortSignal.any([req.signal, interrupted]) : interrupted;
      try {
        const result = await upstream.client.callTool(
          { name: req.tool, arguments: req.args },
          undefined,
          {
            signal,
            timeout: CALL_TIMEOUT_MS,
          },
        );
        if (!upstream.closed) await refreshTrackedProcesses(upstream);
        const finalResult = annotateToolError(serverName, upstream, result);
        settle(id, { value: finalResult });
        send({ type: "callDone", gen, id, ok: true });
      } catch (err) {
        const msg = redactEnvValues(
          err instanceof Error ? err.message : String(err),
          upstream.envValues,
        );
        const context = formatToolErrorContext(serverName, upstream);
        settle(id, { error: new Error(`${msg}\n${context}`) });
        send({ type: "callDone", gen, id, ok: false });
      } finally {
        upstream.inFlight--;
      }
    });

  /** Run one effect. Slow work is forked into the root scope, never awaited. */
  function run(e: CoreEffect): Effect.Effect<unknown> {
    switch (e.type) {
      case "spawn":
        return Effect.forkIn(spawn(e.gen, e.profile), root);
      case "terminate":
        return Effect.forkIn(terminate(e.gen), root);
      case "forward":
        return Effect.forkIn(forward(e.id, e.gen), root);
      case "resolve":
        return Effect.sync(() => settle(e.id, { value: e.value }));
      case "reject":
        return Effect.sync(() => settle(e.id, { error: new Error(e.error) }));
      case "setIdleTimer":
        return Effect.sync(() => {
          if (idleTimer) clearTimeout(idleTimer);
          idleTimer = setTimeout(() => send({ type: "idleTimeout", gen: e.gen }), e.ms);
          idleTimer.unref();
        });
      case "clearIdleTimer":
        return Effect.sync(() => {
          if (idleTimer) clearTimeout(idleTimer);
          idleTimer = null;
        });
      case "log":
        return Effect.sync(() => log(e.message));
    }
  }

  // ---------------------------------------------------------------- the actor loop

  const loop = Effect.gen(function* () {
    while (true) {
      let msg = yield* Queue.take(mailbox);
      if (msg.type === "switch") {
        const target = currentConfig.profiles[msg.profile];
        if (target && !(msg.fromAgent && !target.agentSelectable)) {
          const setupErrors = checkProfileSetup({
            configPath: opts?.configPath ?? "<config>",
            server: serverName,
            profileName: msg.profile,
            profile: target,
            ...(currentRawText !== undefined ? { rawText: currentRawText } : {}),
          });
          if (setupErrors.length > 0) {
            settle(msg.id, { error: new Error(formatSetupErrors(setupErrors)) });
            continue;
          }
        }
      }
      if (msg.type === "configChanged") {
        const pending = pendingConfigs.get(msg.id);
        pendingConfigs.delete(msg.id);
        if (pending) {
          const changedProfiles: string[] = [];
          for (const [name, nextProfile] of Object.entries(pending.config.profiles)) {
            const prevProfile = currentConfig.profiles[name];
            if (!prevProfile || !sameLaunchSettings(prevProfile, nextProfile)) {
              changedProfiles.push(name);
            }
          }
          currentConfig = pending.config;
          currentRawText = pending.rawText;
          core = toCoreConfig(serverName, pending.config);
          msg = { type: "configChanged", id: msg.id, config: core, changedProfiles };
        }
      }
      const [next, effects] = step(state, msg, core, { now: now() });
      state = next;
      for (const e of effects) yield* run(e);
      if (msg.type !== "call" && msg.type !== "switch") notifyTracked();
    }
  });
  const loopFiber: Fiber.Fiber<unknown> = Effect.runSync(Effect.forkIn(loop, root));
  void loopFiber;

  // ---------------------------------------------------------------- public interface

  function callTool(toolName: string, args: Record<string, unknown>, signal?: AbortSignal) {
    return request<Awaited<ReturnType<Upstream["client"]["callTool"]>>>((id) => {
      calls.set(id, { tool: toolName, args, ...(signal ? { signal } : {}) });
      return { type: "call", id };
    });
  }

  function switchProfile(profileName: string, o?: { fromAgent?: boolean }) {
    return request<{ from: string; to: string }>((id) => ({
      type: "switch",
      id,
      profile: profileName,
      fromAgent: o?.fromAgent ?? false,
    }));
  }

  function updateConfig(newConfig: ServerConfig, rawText?: string): Promise<ConfigChangeResult> {
    return request<ConfigChangeResult>((id) => {
      pendingConfigs.set(id, { config: newConfig, ...(rawText !== undefined ? { rawText } : {}) });
      return { type: "configChanged", id, config: core, changedProfiles: [] };
    });
  }

  function markConfigBroken(): Promise<void> {
    return request<void>((id) => ({ type: "configBroken", id }));
  }

  function getActiveProfile(): { name: string; profile: Profile } {
    return { name: state.active, profile: getProfile(state.active) };
  }

  function status(): ServerStatus {
    const profiles: ServerStatus["profiles"] = {};
    for (const [name, p] of Object.entries(currentConfig.profiles)) {
      profiles[name] = {
        ...(p.description ? { description: p.description } : {}),
        agentSelectable: p.agentSelectable,
      };
    }
    const s = serverState(state);
    const restartLabel = state.restarts === 1 ? "1 restart" : `${state.restarts} restarts`;
    const summary =
      s === "failed" ? `failed: ${state.failureReason ?? "unknown error"} (${restartLabel})` : s;
    return {
      server: serverName,
      active: state.active,
      state: s,
      ...(state.failureReason ? { reason: state.failureReason } : {}),
      restarts: state.restarts,
      summary,
      profiles,
    };
  }

  let closing: Promise<void> | null = null;
  function close(): Promise<void> {
    closing ??= (async () => {
      // The core terminates every upstream (including ones still starting) and
      // replies once all are gone. Then the root scope ends every fiber.
      await request<void>((id) => ({ type: "close", id }));
      shutDown = true;
      if (idleTimer) clearTimeout(idleTimer);
      await Effect.runPromise(Scope.close(root, Exit.void));
      for (const id of [...replies.keys()])
        settle(id, { error: new Error(`Server "${serverName}" is closed`) });
    })();
    return closing;
  }

  return {
    serverName,
    get config() {
      return currentConfig;
    },
    getActiveProfile,
    callTool,
    switchProfile,
    updateConfig,
    markConfigBroken,
    status,
    close,
  };
}

export type ServerSupervisor = ReturnType<typeof createServerSupervisor>;
