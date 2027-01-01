/**
 * Runtime actor for one logical MCP server (ADR 004).
 *
 * - The brain is `mcp-server-actor-core.ts`: a pure `step(state, msg) -> [state, effects]`.
 * - This class (`McpServerActor`) is the imperative shell: an Effect runtime that
 *   owns the mailbox, feeds messages to `step` one at a time, and executes the
 *   effects it returns.
 *
 * An `McpServerActor` is not an individual OS process. It owns the lifecycle of
 * `McpUpstream` connections for one logical server and may temporarily manage
 * multiple upstreams during a profile switch.
 *
 * Every upstream is acquired with `acquireRelease` in its own scope, forked
 * from the actor's root scope. Closing an upstream's scope always terminates its
 * process tree, and closing the root scope closes every upstream scope and
 * interrupts every fiber. An upstream that is still starting when the actor
 * closes is terminated as soon as its start completes (acquisition can't be
 * interrupted half-way), so nothing that was spawned can outlive the actor.
 */
import { Cause, Effect, Exit, Queue, Scope } from "effect";
import { writeCachedTools } from "../catalog/catalog.js";
import { checkProfileSetup } from "../config/check.js";
import {
  isSettingAgentSettable,
  type McpProfile,
  type McpServerConfig,
  type SettingType,
  validateSettingValue,
} from "../config/config.js";
import type { EnvValueSource } from "../config/env-file.js";
import { describeValueSource, formatSetupErrors } from "../config/errors.js";
import {
  type ExpandOptions,
  resolveServerSettings,
  sameLaunchSettings,
} from "../config/templates.js";
import {
  applyOverridesPatch,
  type ConfigChangeResult,
  type CoreConfig,
  type Effect as CoreEffect,
  type CoreState,
  formatTransition,
  initialState,
  type Msg,
  serverState,
  step,
} from "./mcp-server-actor-core.js";
import {
  connectUpstream,
  DEFAULT_SHUTDOWN_GRACE_MS,
  formatRemoteError,
  isRemoteConnectionLostError,
  isRemoteSessionExpiredError,
  type McpUpstream,
  redactEnvValues,
  refreshTrackedProcesses,
  type TrackedProcess,
  terminateUpstream,
} from "./upstream.js";

export type ServerState = "stopped" | "starting" | "ready" | "stopping" | "failed";

export type SettingStatus = {
  description?: string;
  type: SettingType;
  allowed?: string[];
  env?: string;
  secret: boolean;
  agentSettable: boolean;
  source: EnvValueSource;
  value?: string;
  error?: string;
};

export type ServerStatus = {
  server: string;
  active: string;
  state: ServerState;
  reason?: string;
  restarts: number;
  summary: string;
  profiles: Record<string, { description?: string; agentSelectable: boolean }>;
  settings?: Record<string, SettingStatus>;
};

export type EnvLayers = {
  repoEnv?: Record<string, string>;
  globalEnv?: Record<string, string>;
};

export type McpServerActorOptions = {
  now?: () => number;
  shutdownGraceMs?: number;
  configPath?: string;
  rawText?: string;
  repoEnv?: Record<string, string>;
  globalEnv?: Record<string, string>;
  onTrackedProcessesChange?: (tracked: { processes: TrackedProcess[] } | null) => void;
  /** Emit opt-in `msg -> effects` transition logs to stderr. Defaults to `SIMPLE_MCP_DEBUG=1`. */
  debug?: boolean;
};

const DEFAULT_START_TIMEOUT_MS = 30_000;
const CALL_TIMEOUT_MS = 5 * 60_000;

const log = (msg: string) => process.stderr.write(`[simple-mcp] ${msg}\n`);

function formatToolErrorContext(serverName: string, upstream: McpUpstream): string {
  const parts = [`server "${serverName}"`, `profile "${upstream.profile}"`];
  if (upstream.resolvedSettings.length > 0) {
    const settingsText = upstream.resolvedSettings
      .map((s) => {
        const src = describeValueSource(s.source, s.env) ?? s.source;
        return `${s.key}=${s.value} (from ${src})`;
      })
      .join(", ");
    parts.push(`settings: ${settingsText}`);
  }
  const nonSettingDefaults = upstream.defaultedVars.filter(
    (d) => !d.variable.startsWith("settings."),
  );
  if (nonSettingDefaults.length > 0) {
    const defaults = nonSettingDefaults.map((d) => `${d.variable}=${d.defaultValue}`).join(", ");
    parts.push(`defaulted variables: ${defaults}`);
  }
  return `[simple-mcp context: ${parts.join(", ")}]`;
}

function annotateToolError(
  serverName: string,
  upstream: McpUpstream,
  result: Awaited<ReturnType<McpUpstream["client"]["callTool"]>>,
): Awaited<ReturnType<McpUpstream["client"]["callTool"]>> {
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
type PendingConfigUpdate = { config: McpServerConfig; rawText?: string; envLayers?: EnvLayers };
type LiveUpstream = { upstream: McpUpstream; scope: Scope.Closeable };

function toCoreConfig(serverName: string, config: McpServerConfig): CoreConfig {
  return {
    serverName,
    defaultProfile: config.default,
    profiles: Object.fromEntries(
      Object.entries(config.profiles).map(([name, p]) => [
        name,
        { agentSelectable: p.agentSelectable },
      ]),
    ),
    ...(config.settings ? { settingKeys: Object.keys(config.settings) } : {}),
    ...(config.idleTimeout ? { idleTimeoutMs: config.idleTimeout } : {}),
  };
}

export class McpServerActor {
  readonly serverName: string;

  private readonly now: () => number;
  private readonly debug: boolean;
  private readonly opts: McpServerActorOptions | undefined;

  private currentConfig: McpServerConfig;
  private currentRawText: string | undefined;
  private currentRepoEnv: Record<string, string> | undefined;
  private currentGlobalEnv: Record<string, string> | undefined;
  private core: CoreConfig;

  // Owned by the actor loop. `status()` only reads the latest snapshot.
  private state: CoreState;
  private readonly live = new Map<number, LiveUpstream>();
  private readonly replies = new Map<string, Reply>();
  private readonly calls = new Map<string, CallRequest>();
  private readonly pendingConfigs = new Map<string, PendingConfigUpdate>();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private seq = 0;
  private shutDown = false;
  private closing: Promise<void> | null = null;

  private readonly root: Scope.Closeable;
  private readonly mailbox: Queue.Queue<Msg>;

  constructor(serverName: string, initialConfig: McpServerConfig, opts?: McpServerActorOptions) {
    this.serverName = serverName;
    this.opts = opts;
    this.now = opts?.now ?? Date.now;
    this.debug = opts?.debug ?? process.env.SIMPLE_MCP_DEBUG === "1";
    this.currentConfig = initialConfig;
    this.currentRawText = opts?.rawText;
    this.currentRepoEnv = opts?.repoEnv;
    this.currentGlobalEnv = opts?.globalEnv;
    this.core = toCoreConfig(serverName, initialConfig);
    this.state = initialState(this.core);

    this.root = Effect.runSync(Scope.make());
    this.mailbox = Effect.runSync(Queue.unbounded<Msg>());
    Effect.runSync(
      Effect.forkIn(
        Effect.onExit(this.runLoop(), (exit) => {
          if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) {
            log(`actor loop failed for ${this.serverName}: ${Cause.pretty(exit.cause)}`);
          }
          return Effect.void;
        }),
        this.root,
      ),
    );
  }

  get config(): McpServerConfig {
    return this.currentConfig;
  }

  // ---------------------------------------------------------------- public interface

  callTool(toolName: string, args: Record<string, unknown>, signal?: AbortSignal) {
    return this.request<Awaited<ReturnType<McpUpstream["client"]["callTool"]>>>((id) => {
      this.calls.set(id, { tool: toolName, args, ...(signal ? { signal } : {}) });
      return { type: "call", id };
    });
  }

  switchProfile(
    profileName: string,
    opts?: { fromAgent?: boolean; settings?: Record<string, string | null> },
  ) {
    return this.request<{
      from: string;
      to: string;
      restarted?: boolean;
      changedSettings?: string[];
    }>((id) => ({
      type: "switch",
      id,
      profile: profileName,
      fromAgent: opts?.fromAgent ?? false,
      ...(opts?.settings !== undefined ? { overridesPatch: opts.settings } : {}),
    }));
  }

  configure(settingsPatch: Record<string, string | null>, opts?: { fromAgent?: boolean }) {
    return this.request<{
      from: string;
      to: string;
      restarted: boolean;
      changedSettings: string[];
    }>((id) => ({
      type: "switch",
      id,
      fromAgent: opts?.fromAgent ?? false,
      overridesPatch: settingsPatch,
    }));
  }

  updateConfig(
    newConfig: McpServerConfig,
    rawText?: string,
    envLayers?: EnvLayers,
  ): Promise<ConfigChangeResult> {
    return this.request<ConfigChangeResult>((id) => {
      this.pendingConfigs.set(id, {
        config: newConfig,
        ...(rawText !== undefined ? { rawText } : {}),
        ...(envLayers !== undefined ? { envLayers } : {}),
      });
      return { type: "configChanged", id, config: this.core, changedProfiles: [] };
    });
  }

  markConfigBroken(): Promise<void> {
    return this.request<void>((id) => ({ type: "configBroken", id }));
  }

  getActiveProfile(): { name: string; profile: McpProfile } {
    return { name: this.state.active, profile: this.getProfile(this.state.active) };
  }

  status(): ServerStatus {
    const profiles: ServerStatus["profiles"] = {};
    for (const [name, p] of Object.entries(this.currentConfig.profiles)) {
      profiles[name] = {
        ...(p.description ? { description: p.description } : {}),
        agentSelectable: p.agentSelectable,
      };
    }
    let settingsStatus: Record<string, SettingStatus> | undefined;
    if (this.currentConfig.settings && Object.keys(this.currentConfig.settings).length > 0) {
      const resolved = resolveServerSettings(this.currentConfig.settings, {
        env: process.env,
        ...(this.currentRepoEnv ? { repoEnv: this.currentRepoEnv } : {}),
        ...(this.currentGlobalEnv ? { globalEnv: this.currentGlobalEnv } : {}),
        ...(Object.keys(this.state.overrides).length > 0
          ? { overrides: this.state.overrides }
          : {}),
      });
      settingsStatus = {};
      for (const [key, r] of Object.entries(resolved)) {
        settingsStatus[key] = {
          ...(r.definition.description ? { description: r.definition.description } : {}),
          type: r.definition.type,
          ...(r.definition.allowed ? { allowed: r.definition.allowed } : {}),
          ...(r.definition.env ? { env: r.definition.env } : {}),
          secret: r.definition.secret,
          agentSettable: r.agentSettable,
          source: r.source,
          ...(r.value !== undefined ? { value: r.definition.secret ? "[REDACTED]" : r.value } : {}),
          ...(r.validationError ? { error: r.validationError } : {}),
        };
      }
    }
    const s = serverState(this.state);
    const restartLabel =
      this.state.restarts === 1 ? "1 restart" : `${this.state.restarts} restarts`;
    const summary =
      s === "failed"
        ? `failed: ${this.state.failureReason ?? "unknown error"} (${restartLabel})`
        : s;
    return {
      server: this.serverName,
      active: this.state.active,
      state: s,
      ...(this.state.failureReason ? { reason: this.state.failureReason } : {}),
      restarts: this.state.restarts,
      summary,
      profiles,
      ...(settingsStatus ? { settings: settingsStatus } : {}),
    };
  }

  close(): Promise<void> {
    this.closing ??= (async () => {
      // The core terminates every upstream (including ones still starting) and
      // replies once all are gone. Then the root scope ends every fiber.
      await this.request<void>((id) => ({ type: "close", id }));
      this.shutDown = true;
      if (this.idleTimer) clearTimeout(this.idleTimer);
      await Effect.runPromise(Scope.close(this.root, Exit.void));
      for (const id of [...this.replies.keys()]) {
        this.settle(id, { error: new Error(`Server "${this.serverName}" is closed`) });
      }
    })();
    return this.closing;
  }

  // ---------------------------------------------------------------- mailbox helpers

  private send(msg: Msg): void {
    Queue.offerUnsafe(this.mailbox, msg);
  }

  private request<T>(make: (id: string) => Msg): Promise<T> {
    // After close() the loop is gone; answer here instead of hanging.
    if (this.shutDown) return Promise.reject(new Error(`Server "${this.serverName}" is closed`));
    const id = `r${++this.seq}`;
    return new Promise<T>((resolve, reject) => {
      this.replies.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.send(make(id));
    });
  }

  private settle(id: string, outcome: { value: unknown } | { error: Error }): void {
    const reply = this.replies.get(id);
    if (!reply) return; // already settled (e.g. rejected by a crash)
    this.replies.delete(id);
    this.calls.delete(id);
    if ("error" in outcome) reply.reject(outcome.error);
    else reply.resolve(outcome.value);
  }

  private getProfile(name: string): McpProfile {
    const profile = this.currentConfig.profiles[name];
    if (!profile) throw new Error(`Unknown profile "${name}"`);
    return profile;
  }

  private buildExpandOptions(
    cfg: McpServerConfig,
    overrides: Record<string, string>,
    envLayers?: EnvLayers,
  ): ExpandOptions {
    const repoEnv = envLayers ? envLayers.repoEnv : this.currentRepoEnv;
    const globalEnv = envLayers ? envLayers.globalEnv : this.currentGlobalEnv;
    return {
      env: process.env,
      ...(repoEnv ? { repoEnv } : {}),
      ...(globalEnv ? { globalEnv } : {}),
      ...(cfg.settings ? { settings: cfg.settings } : {}),
      ...(Object.keys(overrides).length > 0 ? { overrides } : {}),
    };
  }

  private validateSettingsPatch(
    patch: Record<string, string | null>,
    fromAgent: boolean,
  ): string | null {
    const declared = this.currentConfig.settings ?? {};
    const knownKeys = Object.keys(declared);
    for (const [key, value] of Object.entries(patch)) {
      const def = declared[key];
      if (!def) {
        const knownMsg =
          knownKeys.length > 0
            ? `Declared settings for "${this.serverName}": ${knownKeys.join(", ")}.`
            : `Server "${this.serverName}" has no declared settings.`;
        return `Unknown setting "${key}" on server "${this.serverName}". ${knownMsg}`;
      }
      if (fromAgent && !isSettingAgentSettable(def)) {
        return def.secret
          ? `Setting "${key}" on server "${this.serverName}" is a secret and cannot be set by an agent. Ask the user to set it via "simple-mcp env set ${def.env ?? key}=<value>" or in their shell.`
          : `Setting "${key}" on server "${this.serverName}" is not agent-settable. Ask the user to set it via "simple-mcp set ${this.serverName} ${key}=<value>".`;
      }
      if (value !== null) {
        const err = validateSettingValue(def, value);
        if (err) {
          return `Invalid value for setting "${key}" on server "${this.serverName}": ${err}.`;
        }
      }
    }
    return null;
  }

  // ---------------------------------------------------------------- effects

  /** Spawn an upstream into its own scope. Release = terminate its process tree. */
  private spawnUpstream(
    gen: number,
    profileName: string,
    spawnOverrides?: Record<string, string>,
  ): Effect.Effect<void> {
    const actor = this;
    return Effect.gen(function* () {
      const profile = actor.getProfile(profileName);
      const defaultShutdownGraceMs =
        actor.currentConfig.shutdownGraceMs ??
        actor.opts?.shutdownGraceMs ??
        DEFAULT_SHUTDOWN_GRACE_MS;
      const startTimeoutMs = actor.currentConfig.startTimeout ?? DEFAULT_START_TIMEOUT_MS;
      const rawText = actor.currentRawText;
      const repoEnv = actor.currentRepoEnv;
      const globalEnv = actor.currentGlobalEnv;
      const settings = actor.currentConfig.settings;
      const overrides = spawnOverrides ?? actor.state.overrides;
      const scope = yield* Scope.fork(actor.root);
      const acquired = yield* Effect.acquireRelease(
        Effect.promise(() =>
          connectUpstream(profileName, profile, {
            startTimeoutMs,
            shutdownGraceMs: profile.shutdownGraceMs ?? defaultShutdownGraceMs,
            serverName: actor.serverName,
            ...(actor.opts?.configPath ? { configPath: actor.opts.configPath } : {}),
            ...(rawText ? { rawText } : {}),
            ...(repoEnv ? { repoEnv } : {}),
            ...(globalEnv ? { globalEnv } : {}),
            ...(settings ? { settings } : {}),
            ...(Object.keys(overrides).length > 0 ? { overrides } : {}),
            onTrackedProcesses: (processes) => {
              actor.send({ type: "trackedProcesses", gen, processes });
            },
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
        actor.send({ type: "startFailed", gen, error: acquired.error });
        return;
      }

      const upstream = acquired.upstream;
      actor.live.set(gen, { upstream, scope });
      if (upstream.kind === "local" && upstream.trackedProcesses.size > 0) {
        const processes = [...upstream.trackedProcesses.entries()].map(([pid, startTime]) => ({
          pid,
          startTime,
        }));
        actor.send({ type: "trackedProcesses", gen, processes });
      }
      let lastError: string | undefined;
      upstream.client.onerror = (err) => {
        lastError = err.message || String(err);
        if (upstream.kind === "remote") {
          upstream.handleClientError(err);
        }
      };
      upstream.client.onclose = () => {
        // The core ignores exits it caused (terminating/retiring upstreams).
        actor.send({ type: "exited", gen, reason: lastError ?? "exited unexpectedly" });
      };
      // Refresh the on-disk tool catalog in the background.
      upstream.client
        .listTools()
        .then(({ tools }) => writeCachedTools(profile, tools))
        .catch(() => {});
      actor.send({ type: "started", gen });
    });
  }

  private terminateUpstream(gen: number): Effect.Effect<void> {
    const actor = this;
    return Effect.gen(function* () {
      const entry = actor.live.get(gen);
      if (entry) {
        yield* Scope.close(entry.scope, Exit.void);
        actor.live.delete(gen);
      }
      actor.send({ type: "terminated", gen });
    });
  }

  private forwardToolCall(id: string, gen: number): Effect.Effect<void> {
    return Effect.promise(async (interrupted) => {
      const req = this.calls.get(id);
      const upstream = this.live.get(gen)?.upstream;
      if (!req || !upstream) {
        this.settle(id, { error: new Error(`Upstream "${this.serverName}" is not running`) });
        this.send({ type: "callDone", gen, id, ok: false });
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
        if (!upstream.closed && upstream.kind === "local") {
          const processes = await refreshTrackedProcesses(upstream);
          this.send({ type: "trackedProcesses", gen, processes });
        }
        const finalResult = annotateToolError(this.serverName, upstream, result);
        this.settle(id, { value: finalResult });
        this.send({ type: "callDone", gen, id, ok: true });
      } catch (err) {
        const isRemote = upstream.kind === "remote";
        const droppedStreamErr = isRemote ? upstream.takeDroppedStreamError(err) : undefined;
        const msg = isRemote
          ? formatRemoteError(droppedStreamErr ?? err, {
              url: upstream.url,
              envValues: upstream.envValues,
              phase: "call",
              ...(droppedStreamErr ? { droppedStream: true } : {}),
            })
          : redactEnvValues(err instanceof Error ? err.message : String(err), upstream.envValues);
        const context = formatToolErrorContext(this.serverName, upstream);
        const isLost =
          isRemote && (droppedStreamErr !== undefined || isRemoteConnectionLostError(err));
        const connectionLost = isLost ? msg : undefined;
        const noBackoff = isRemote && isRemoteSessionExpiredError(err);
        this.settle(id, { error: new Error(`${msg}\n${context}`) });
        this.send({
          type: "callDone",
          gen,
          id,
          ok: false,
          ...(connectionLost !== undefined ? { connectionLost } : {}),
          ...(noBackoff ? { noBackoff: true } : {}),
        });
      } finally {
        upstream.inFlight--;
      }
    });
  }

  /** Run one effect. Slow work is forked into the root scope, never awaited. */
  private runEffect(effect: CoreEffect): Effect.Effect<unknown> {
    switch (effect.type) {
      case "spawn":
        return Effect.forkIn(
          this.spawnUpstream(effect.gen, effect.profile, effect.overrides),
          this.root,
        );
      case "terminate":
        return Effect.forkIn(this.terminateUpstream(effect.gen), this.root);
      case "forward":
        return Effect.forkIn(this.forwardToolCall(effect.id, effect.gen), this.root);
      case "resolve":
        return Effect.sync(() => this.settle(effect.id, { value: effect.value }));
      case "reject":
        return Effect.sync(() => this.settle(effect.id, { error: new Error(effect.error) }));
      case "setIdleTimer":
        return Effect.sync(() => {
          if (this.idleTimer) clearTimeout(this.idleTimer);
          this.idleTimer = setTimeout(
            () => this.send({ type: "idleTimeout", gen: effect.gen }),
            effect.ms,
          );
          this.idleTimer.unref();
        });
      case "clearIdleTimer":
        return Effect.sync(() => {
          if (this.idleTimer) clearTimeout(this.idleTimer);
          this.idleTimer = null;
        });
      case "log":
        return Effect.sync(() => log(effect.message));
      case "syncTrackedProcesses":
        return Effect.sync(() => {
          this.opts?.onTrackedProcessesChange?.(
            effect.processes.length > 0 ? { processes: effect.processes } : null,
          );
        });
    }
  }

  // ---------------------------------------------------------------- the actor loop

  private prepareSwitchMsg(msg: Extract<Msg, { type: "switch" }>): Msg | null {
    if (msg.overridesPatch) {
      const patchErr = this.validateSettingsPatch(msg.overridesPatch, msg.fromAgent ?? false);
      if (patchErr) {
        this.settle(msg.id, { error: new Error(patchErr) });
        return null;
      }
    }
    const targetName = msg.profile ?? this.state.active;
    const target = this.currentConfig.profiles[targetName];
    if (target && !(msg.profile !== undefined && msg.fromAgent && !target.agentSelectable)) {
      const nextOverrides = applyOverridesPatch(this.state.overrides, msg.overridesPatch);
      const setupErrors = checkProfileSetup({
        configPath: this.opts?.configPath ?? "<config>",
        server: this.serverName,
        profileName: targetName,
        profile: target,
        ...(this.currentConfig.settings ? { settings: this.currentConfig.settings } : {}),
        ...(Object.keys(nextOverrides).length > 0 ? { overrides: nextOverrides } : {}),
        ...(this.currentRepoEnv ? { repoEnv: this.currentRepoEnv } : {}),
        ...(this.currentGlobalEnv ? { globalEnv: this.currentGlobalEnv } : {}),
        ...(this.currentRawText !== undefined ? { rawText: this.currentRawText } : {}),
      });
      if (setupErrors.length > 0) {
        this.settle(msg.id, { error: new Error(formatSetupErrors(setupErrors)) });
        return null;
      }
      if (msg.overridesPatch !== undefined && targetName === this.state.active) {
        const prevOpts = this.buildExpandOptions(this.currentConfig, this.state.overrides);
        const nextOpts = this.buildExpandOptions(this.currentConfig, nextOverrides);
        const launchChanged = !sameLaunchSettings(target, target, prevOpts, nextOpts);
        return { ...msg, launchChanged };
      }
    }
    return msg;
  }

  private prepareConfigChangedMsg(msg: Extract<Msg, { type: "configChanged" }>): Msg {
    const pending = this.pendingConfigs.get(msg.id);
    this.pendingConfigs.delete(msg.id);
    if (!pending) return msg;

    const nextOverrides = { ...this.state.overrides };
    if (pending.config.settings) {
      for (const key of Object.keys(nextOverrides)) {
        if (!(key in pending.config.settings)) delete nextOverrides[key];
      }
    } else {
      for (const key of Object.keys(nextOverrides)) {
        delete nextOverrides[key];
      }
    }
    const prevOpts = this.buildExpandOptions(this.currentConfig, this.state.overrides);
    const nextOpts = this.buildExpandOptions(pending.config, nextOverrides, pending.envLayers);
    const changedProfiles: string[] = [];
    for (const [name, nextProfile] of Object.entries(pending.config.profiles)) {
      const prevProfile = this.currentConfig.profiles[name];
      if (!prevProfile || !sameLaunchSettings(prevProfile, nextProfile, prevOpts, nextOpts)) {
        changedProfiles.push(name);
      }
    }
    this.currentConfig = pending.config;
    this.currentRawText = pending.rawText;
    if (pending.envLayers) {
      this.currentRepoEnv = pending.envLayers.repoEnv;
      this.currentGlobalEnv = pending.envLayers.globalEnv;
    }
    this.core = toCoreConfig(this.serverName, pending.config);
    return { type: "configChanged", id: msg.id, config: this.core, changedProfiles };
  }

  private runLoop(): Effect.Effect<never> {
    const actor = this;
    return Effect.gen(function* () {
      while (true) {
        let msg = yield* Queue.take(actor.mailbox);
        if (msg.type === "switch") {
          const prepared = actor.prepareSwitchMsg(msg);
          if (!prepared) continue;
          msg = prepared;
        } else if (msg.type === "configChanged") {
          msg = actor.prepareConfigChangedMsg(msg);
        }
        const [next, effects] = step(actor.state, msg, actor.core, { now: actor.now() });
        if (actor.debug) {
          process.stderr.write(`${formatTransition(actor.serverName, msg, effects)}\n`);
        }
        actor.state = next;
        for (const e of effects) yield* actor.runEffect(e);
      }
    });
  }
}
