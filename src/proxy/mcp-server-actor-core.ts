/**
 * Pure core of the server supervisor actor (ADR 004).
 *
 * `step(state, msg, ctx)` decides what happens next and returns the effects to
 * run. It performs no I/O, holds no timers and never awaits. A runtime owns the
 * mailbox, feeds messages in one at a time and executes the effects, which
 * report back as more messages.
 *
 * Every spawned upstream gets a generation number (`gen`). Events carry their
 * gen, so late events from an upstream that has been replaced or closed are
 * recognized and handled (usually: terminate it) instead of corrupting state.
 */

export type CoreProfile = { agentSelectable: boolean };

export type CoreConfig = {
  serverName: string;
  defaultProfile: string;
  profiles: Record<string, CoreProfile>;
  settingKeys?: string[];
  idleTimeoutMs?: number;
};

export type Ctx = { now: number };

const BACKOFF_BASE_MS = 500;
const BACKOFF_MAX_MS = 30_000;

// ---------------------------------------------------------------- state

/**
 * - starting:    spawn requested, MCP initialize not done yet
 * - serving:     the current upstream; receives new calls
 * - retiring:    replaced by a switch; finishes in-flight calls, then terminates
 * - terminating: terminate requested; waiting for `terminated`
 */
export type UpstreamStatus = "starting" | "serving" | "retiring" | "terminating";

export type CoreTrackedProcess = {
  pid: number;
  startTime: string;
};

export type UpstreamEntry = {
  profile: string;
  status: UpstreamStatus;
  inFlight: string[];
  /** spawn is held until an older copy of the same profile finishes terminating */
  spawnDeferred?: boolean;
  /** started with an older config; terminate as soon as it finishes starting */
  stale?: boolean;
  /** runtime overrides snapshot used to spawn this upstream */
  overrides?: Record<string, string>;
  /** tracked OS processes (root + descendants) for this upstream */
  trackedProcesses?: CoreTrackedProcess[];
};

export type PendingSwitch = {
  id: string;
  profile?: string;
  fromAgent: boolean;
  overridesPatch?: Record<string, string | null>;
  /** When false and profile didn't change, commit overrides without restarting a running upstream. */
  launchChanged?: boolean;
};

export type ConfigChangeResult = {
  restarted: boolean;
  profileFallback?: { from: string; to: string };
};

export type CoreState = {
  config: CoreConfig;
  active: string;
  /** Active runtime setting overrides for this server (session-only). */
  overrides: Record<string, string>;
  /** gen of the serving upstream, if any */
  current: number | null;
  nextGen: number;
  upstreams: Record<number, UpstreamEntry>;
  /** calls waiting for the lazy start of `active` */
  queuedCalls: string[];
  /** the switch whose target upstream is starting */
  switching:
    | (PendingSwitch & {
        from: string;
        targetProfile: string;
        nextOverrides: Record<string, string>;
        gen: number;
      })
    | null;
  /** switches waiting for the current start or switch to settle */
  switchQueue: PendingSwitch[];
  consecutiveFailures: number;
  failureReason: string | undefined;
  retryAt: number | null;
  restarts: number;
  closed: boolean;
  closeReplies: string[];
};

export function initialState(config: CoreConfig): CoreState {
  return {
    config: structuredClone(config),
    active: config.defaultProfile,
    overrides: {},
    current: null,
    nextGen: 1,
    upstreams: {},
    queuedCalls: [],
    switching: null,
    switchQueue: [],
    consecutiveFailures: 0,
    failureReason: undefined,
    retryAt: null,
    restarts: 0,
    closed: false,
    closeReplies: [],
  };
}

export function applyOverridesPatch(
  current: Record<string, string>,
  patch?: Record<string, string | null>,
): Record<string, string> {
  const next = { ...current };
  if (!patch) return next;
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete next[k];
    else next[k] = v;
  }
  return next;
}

function changedSettings(current: Record<string, string>, patch: Record<string, string | null>) {
  return Object.keys(patch).filter((key) => current[key] !== (patch[key] ?? undefined));
}

// ---------------------------------------------------------------- messages

export type Msg =
  // requests (each carries a reply id)
  | { type: "call"; id: string }
  | {
      type: "switch";
      id: string;
      profile?: string;
      fromAgent?: boolean;
      overridesPatch?: Record<string, string | null>;
      launchChanged?: boolean;
    }
  | {
      type: "configChanged";
      id: string;
      config: CoreConfig;
      /** Profiles whose final launch settings changed compared to the previous config. */
      changedProfiles: string[];
    }
  | { type: "configBroken"; id: string }
  | { type: "close"; id: string }
  // events produced by effects
  | { type: "started"; gen: number }
  | { type: "startFailed"; gen: number; error: string }
  | { type: "exited"; gen: number; reason: string }
  | {
      type: "callDone";
      gen: number;
      id: string;
      ok: boolean;
      connectionLost?: string;
      noBackoff?: boolean;
    }
  | { type: "idleTimeout"; gen: number }
  | { type: "terminated"; gen: number }
  | { type: "trackedProcesses"; gen: number; processes: CoreTrackedProcess[] };

// ---------------------------------------------------------------- effects

export type Effect =
  | { type: "spawn"; gen: number; profile: string; overrides?: Record<string, string> }
  | { type: "terminate"; gen: number }
  /** run the tool call `id` on upstream `gen`; the runtime replies with the result */
  | { type: "forward"; id: string; gen: number }
  | { type: "resolve"; id: string; value: unknown }
  | { type: "reject"; id: string; error: string }
  | { type: "setIdleTimer"; gen: number; ms: number }
  | { type: "clearIdleTimer" }
  | { type: "log"; message: string }
  | { type: "syncTrackedProcesses"; processes: CoreTrackedProcess[] };

export function combinedTrackedProcesses(state: CoreState): CoreTrackedProcess[] {
  const byPid = new Map<number, string>();
  for (const up of Object.values(state.upstreams)) {
    if (!up.trackedProcesses) continue;
    for (const proc of up.trackedProcesses) {
      byPid.set(proc.pid, proc.startTime);
    }
  }
  return [...byPid.entries()]
    .sort(([a], [b]) => a - b)
    .map(([pid, startTime]) => ({ pid, startTime }));
}

function sameTrackedProcesses(a: CoreTrackedProcess[], b: CoreTrackedProcess[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i]?.pid !== b[i]?.pid || a[i]?.startTime !== b[i]?.startTime) return false;
  }
  return true;
}

// ---------------------------------------------------------------- step

export function step(
  state: CoreState,
  msg: Msg,
  _config: CoreConfig,
  ctx: Ctx,
): [CoreState, Effect[]] {
  const beforeTracked = combinedTrackedProcesses(state);
  // Work on a copy so callers can keep the previous state (snapshots, tests).
  const s = structuredClone(state);
  const fx: Effect[] = [];
  const t = new Transition(s, fx, ctx);
  t.handle(msg);
  const afterTracked = combinedTrackedProcesses(s);
  if (!sameTrackedProcesses(beforeTracked, afterTracked)) {
    fx.push({ type: "syncTrackedProcesses", processes: afterTracked });
  }
  return [s, fx];
}

class Transition {
  constructor(
    private s: CoreState,
    private fx: Effect[],
    private ctx: Ctx,
  ) {}

  private get config(): CoreConfig {
    return this.s.config;
  }

  handle(msg: Msg) {
    switch (msg.type) {
      case "call":
        return this.call(msg.id);
      case "switch":
        return this.switchProfile({
          id: msg.id,
          ...(msg.profile !== undefined ? { profile: msg.profile } : {}),
          fromAgent: msg.fromAgent ?? false,
          ...(msg.overridesPatch !== undefined ? { overridesPatch: msg.overridesPatch } : {}),
          ...(msg.launchChanged !== undefined ? { launchChanged: msg.launchChanged } : {}),
        });
      case "configChanged":
        return this.configChanged(msg.id, msg.config, msg.changedProfiles);
      case "configBroken":
        return this.configBroken(msg.id);
      case "close":
        return this.close(msg.id);
      case "started":
        return this.started(msg.gen);
      case "startFailed":
        return this.startFailed(msg.gen, msg.error);
      case "exited":
        return this.exited(msg.gen, msg.reason);
      case "callDone":
        return this.callDone(msg.gen, msg.id, msg.ok, msg.connectionLost, msg.noBackoff);
      case "idleTimeout":
        return this.idleTimeout(msg.gen);
      case "terminated":
        return this.terminated(msg.gen);
      case "trackedProcesses":
        return this.trackedProcesses(msg.gen, msg.processes);
    }
  }

  // ----- requests

  private call(id: string) {
    const s = this.s;
    if (s.closed) return this.reject(id, this.closedError());

    if (s.current !== null) return this.forward(id, s.current);

    if (this.lazyStartGen() !== null) {
      s.queuedCalls.push(id);
      return;
    }

    if (s.retryAt !== null && s.retryAt > this.ctx.now) {
      const retrySec = Math.max(1, Math.ceil((s.retryAt - this.ctx.now) / 1000));
      return this.reject(id, `${this.config.serverName} is restarting, retry in ${retrySec}s`);
    }

    this.spawn(s.active);
    s.queuedCalls.push(id);
  }

  private switchProfile(req: PendingSwitch) {
    const s = this.s;
    if (s.closed) return this.reject(req.id, this.closedError());

    const targetProfile = req.profile ?? s.active;
    const profile = this.config.profiles[targetProfile];
    if (!profile) {
      const known = Object.keys(this.config.profiles).join(", ");
      return this.reject(req.id, `Unknown profile "${targetProfile}". Known: ${known}`);
    }
    if (req.profile !== undefined && req.fromAgent && !profile.agentSelectable) {
      return this.reject(
        req.id,
        `Profile "${targetProfile}" on server "${this.config.serverName}" is not agent-selectable`,
      );
    }

    // Serialize: wait for an in-progress switch or lazy start to settle first.
    if (s.switching || this.lazyStartGen() !== null) {
      s.switchQueue.push(req);
      return;
    }

    const from = s.active;
    const nextOverrides = applyOverridesPatch(s.overrides, req.overridesPatch);
    const hasOverridePatch = req.overridesPatch !== undefined;

    if (s.current === null) {
      // Nothing running: update lazily without spawning.
      const changed = changedSettings(s.overrides, req.overridesPatch ?? {});
      s.active = targetProfile;
      s.overrides = nextOverrides;
      this.clearFailure();
      if (targetProfile !== from) {
        this.log(`switched ${this.config.serverName} (stopped): ${from} -> ${targetProfile}`);
      } else {
        this.log(`updated settings for ${this.config.serverName} (stopped)`);
      }
      return this.resolve(
        req.id,
        hasOverridePatch
          ? { from, to: targetProfile, restarted: false, changedSettings: changed }
          : { from, to: targetProfile },
      );
    }

    // Running, same profile, and final launch settings didn't change: commit without restarting.
    if (targetProfile === from && req.launchChanged === false) {
      const changed = changedSettings(s.overrides, req.overridesPatch ?? {});
      s.overrides = nextOverrides;
      this.log(`updated settings for ${this.config.serverName} (no restart needed)`);
      return this.resolve(req.id, {
        from,
        to: targetProfile,
        restarted: false,
        changedSettings: changed,
      });
    }

    this.fx.push({ type: "clearIdleTimer" });
    const gen = this.spawn(targetProfile, nextOverrides);
    s.switching = { ...req, from, targetProfile, nextOverrides, gen };
  }

  private configChanged(id: string, newConfig: CoreConfig, changedProfiles: string[]) {
    const s = this.s;
    if (s.closed) return this.reject(id, this.closedError());

    const changed = new Set(changedProfiles);
    const oldActive = s.active;
    let profileFallback: { from: string; to: string } | undefined;

    s.config = structuredClone(newConfig);

    // Drop overrides for settings that were removed from config.
    if (newConfig.settingKeys) {
      const allowedKeys = new Set(newConfig.settingKeys);
      for (const key of Object.keys(s.overrides)) {
        if (!allowedKeys.has(key)) delete s.overrides[key];
      }
    } else {
      s.overrides = {};
    }

    if (!(oldActive in newConfig.profiles)) {
      s.active = newConfig.defaultProfile;
      profileFallback = { from: oldActive, to: s.active };
    }

    const activeChanged = profileFallback !== undefined || changed.has(s.active);
    let restarted = false;

    // Handle an in-progress switch if its target profile was removed or changed.
    if (s.switching) {
      const sw = s.switching;
      if (!(sw.targetProfile in newConfig.profiles)) {
        this.markStale(sw.gen);
        s.switching = null;
        this.reject(sw.id, `Profile "${sw.targetProfile}" was removed in config reload`);
      } else if (changed.has(sw.targetProfile)) {
        this.markStale(sw.gen);
        const newGen = this.spawn(sw.targetProfile, sw.nextOverrides);
        s.switching = { ...sw, gen: newGen };
        restarted = true;
      }
    }

    // Handle an in-progress lazy start if the active profile changed.
    const lazyGen = this.lazyStartGen();
    if (lazyGen !== null && activeChanged) {
      this.markStale(lazyGen);
      restarted = true;
      if (s.queuedCalls.length > 0) {
        this.spawn(s.active);
      }
    }

    // Handle a currently serving upstream if the active profile changed.
    if (s.current !== null && activeChanged) {
      this.fx.push({ type: "clearIdleTimer" });
      const prev = s.current;
      s.current = null;
      this.retire(prev);
      restarted = true;
    }

    if (activeChanged) {
      this.clearFailure();
    } else if (s.current !== null && !s.switching) {
      // Idle timeout may have changed even if launch settings did not.
      this.fx.push({ type: "clearIdleTimer" });
      this.maybeScheduleIdle();
    }

    const result: ConfigChangeResult = {
      restarted,
      ...(profileFallback ? { profileFallback } : {}),
    };
    this.resolve(id, result);
    this.drainSwitchQueue();
  }

  private configBroken(id: string) {
    const s = this.s;
    if (s.closed) return this.reject(id, this.closedError());

    this.fx.push({ type: "clearIdleTimer" });
    const err = `Server "${this.config.serverName}" configuration is broken`;
    for (const callId of s.queuedCalls.splice(0)) this.reject(callId, err);
    if (s.switching) {
      this.markStale(s.switching.gen);
      this.reject(s.switching.id, err);
      s.switching = null;
    }
    for (const req of s.switchQueue.splice(0)) this.reject(req.id, err);
    const lazyGen = this.lazyStartGen();
    if (lazyGen !== null) this.markStale(lazyGen);
    if (s.current !== null) {
      const prev = s.current;
      s.current = null;
      this.retire(prev);
    }
    this.clearFailure();
    // Preserve s.active so when the config is fixed, the session keeps its active profile.
    this.resolve(id, undefined);
  }

  private markStale(gen: number) {
    const up = this.s.upstreams[gen];
    if (!up) return;
    if (up.spawnDeferred) {
      delete this.s.upstreams[gen];
    } else {
      up.stale = true;
    }
  }

  private close(id: string) {
    const s = this.s;
    s.closeReplies.push(id);
    if (!s.closed) {
      s.closed = true;
      this.fx.push({ type: "clearIdleTimer" });
      const err = this.closedError();
      for (const callId of s.queuedCalls.splice(0)) this.reject(callId, err);
      if (s.switching) this.reject(s.switching.id, err);
      s.switching = null;
      for (const req of s.switchQueue.splice(0)) this.reject(req.id, err);
      s.current = null;
      for (const [gen, up] of this.entries()) {
        // Starting upstreams are terminated when their `started` arrives.
        if (up.status === "serving" || up.status === "retiring") this.terminate(gen);
      }
    }
    this.maybeFinishClose();
  }

  // ----- events

  private started(gen: number) {
    const s = this.s;
    const up = s.upstreams[gen];
    if (up?.status !== "starting") return;

    // Closed or superseded by a config reload while starting: terminate immediately.
    if (s.closed || up.stale) return this.terminate(gen);

    if (s.switching?.gen === gen) {
      const sw = s.switching;
      const changed = changedSettings(s.overrides, sw.overridesPatch ?? {});
      s.switching = null;
      const previous = s.current;
      s.active = sw.targetProfile;
      s.overrides = sw.nextOverrides;
      s.current = gen;
      up.status = "serving";
      this.clearFailure();
      if (previous !== null) this.retire(previous);
      if (sw.targetProfile !== sw.from) {
        this.log(`switched ${this.config.serverName}: ${sw.from} -> ${sw.targetProfile}`);
      } else {
        this.log(`reconfigured ${this.config.serverName} (${sw.targetProfile})`);
      }
      this.resolve(
        sw.id,
        sw.overridesPatch !== undefined
          ? {
              from: sw.from,
              to: sw.targetProfile,
              restarted: true,
              changedSettings: changed,
            }
          : { from: sw.from, to: sw.targetProfile },
      );
    } else {
      s.current = gen;
      up.status = "serving";
      for (const id of s.queuedCalls.splice(0)) this.forward(id, gen);
    }
    this.maybeScheduleIdle();
    this.drainSwitchQueue();
  }

  private startFailed(gen: number, error: string) {
    const s = this.s;
    const up = s.upstreams[gen];
    if (up?.status !== "starting") return;
    delete s.upstreams[gen];

    if (s.closed) return this.maybeFinishClose();
    if (up.stale) return;

    if (s.switching?.gen === gen) {
      // The previous profile stays active.
      const sw = s.switching;
      s.switching = null;
      this.reject(sw.id, error);
      this.maybeScheduleIdle();
    } else {
      this.recordFailure(error);
      for (const id of s.queuedCalls.splice(0)) this.reject(id, error);
    }
    this.drainSwitchQueue();
  }

  private exited(gen: number, reason: string) {
    const s = this.s;
    const up = s.upstreams[gen];
    // Exits we caused (retiring/terminating) or from unknown gens are expected.
    if (up?.status !== "serving" || s.closed) return;

    if (s.current === gen) {
      s.current = null;
      this.fx.push({ type: "clearIdleTimer" });
      this.recordFailure(reason);
    }
    const crashErr = `Upstream "${this.config.serverName}" (${up.profile}) crashed: ${reason}`;
    for (const id of up.inFlight.splice(0)) this.reject(id, crashErr);
    // Reap whatever the crashed upstream left behind.
    this.terminate(gen);
  }

  private callDone(
    gen: number,
    id: string,
    ok: boolean,
    connectionLost?: string,
    noBackoff?: boolean,
  ) {
    const s = this.s;
    const up = s.upstreams[gen];
    if (!up) return;
    const i = up.inFlight.indexOf(id);
    if (i === -1) return; // already rejected, e.g. by a crash
    up.inFlight.splice(i, 1);
    if (ok) this.clearFailure();

    if (connectionLost !== undefined && up.status === "serving" && !s.closed) {
      if (s.current === gen) {
        s.current = null;
        this.fx.push({ type: "clearIdleTimer" });
        if (noBackoff) {
          s.failureReason = connectionLost;
          s.retryAt = null;
          this.log(`server ${this.config.serverName} session lost: ${connectionLost}`);
        } else {
          this.recordFailure(connectionLost);
        }
      }
      this.retire(gen);
      return;
    }

    if (up.inFlight.length > 0) return;
    if (up.status === "retiring") this.terminate(gen);
    else if (gen === s.current) this.maybeScheduleIdle();
  }

  private idleTimeout(gen: number) {
    const s = this.s;
    const up = s.upstreams[gen];
    if (s.closed || s.switching || gen !== s.current || !up || up.inFlight.length > 0) return;
    s.current = null;
    this.log(`stopping idle ${this.config.serverName} (${up.profile})`);
    this.terminate(gen);
  }

  private terminated(gen: number) {
    delete this.s.upstreams[gen];
    for (const [g, up] of this.entries()) {
      if (up.spawnDeferred && !this.olderCopyOf(up.profile)) {
        delete up.spawnDeferred;
        if (this.s.closed)
          delete this.s.upstreams[g]; // never spawned, nothing to stop
        else
          this.fx.push({
            type: "spawn",
            gen: g,
            profile: up.profile,
            ...(up.overrides ? { overrides: up.overrides } : {}),
          });
      }
    }
    this.maybeFinishClose();
  }

  private trackedProcesses(gen: number, processes: CoreTrackedProcess[]) {
    const up = this.s.upstreams[gen];
    if (!up) return;
    up.trackedProcesses = processes.map((p) => ({ pid: p.pid, startTime: p.startTime }));
  }

  // ----- helpers

  private entries(): [number, UpstreamEntry][] {
    return Object.entries(this.s.upstreams).map(([g, up]) => [Number(g), up]);
  }

  /** gen of a non-stale lazy start (not a switch target) in progress */
  private lazyStartGen(): number | null {
    for (const [gen, up] of this.entries()) {
      if (up.status === "starting" && !up.stale && this.s.switching?.gen !== gen) return gen;
    }
    return null;
  }

  private spawn(profile: string, overrides?: Record<string, string>): number {
    const gen = this.s.nextGen++;
    const effectiveOverrides = overrides ?? this.s.overrides;
    const snapshot =
      Object.keys(effectiveOverrides).length > 0 || Object.keys(this.s.overrides).length > 0
        ? { ...effectiveOverrides }
        : undefined;
    // Two copies of one profile may fight over a resource (a Chrome profile
    // directory, a port, a lock file), so wait for an older copy to exit.
    // Different profiles overlap freely; that's how a switch works.
    if (this.olderCopyOf(profile)) {
      this.s.upstreams[gen] = {
        profile,
        status: "starting",
        inFlight: [],
        spawnDeferred: true,
        ...(snapshot !== undefined ? { overrides: snapshot } : {}),
      };
    } else {
      this.s.upstreams[gen] = {
        profile,
        status: "starting",
        inFlight: [],
        ...(snapshot !== undefined ? { overrides: snapshot } : {}),
      };
      this.fx.push({
        type: "spawn",
        gen,
        profile,
        ...(snapshot !== undefined ? { overrides: snapshot } : {}),
      });
    }
    return gen;
  }

  private olderCopyOf(profile: string): boolean {
    return Object.values(this.s.upstreams).some(
      (u) => u.profile === profile && (u.status === "terminating" || u.status === "retiring"),
    );
  }

  private forward(id: string, gen: number) {
    this.s.upstreams[gen]?.inFlight.push(id);
    this.fx.push({ type: "clearIdleTimer" }, { type: "forward", id, gen });
  }

  private retire(gen: number) {
    const up = this.s.upstreams[gen];
    if (!up) return;
    if (up.inFlight.length === 0) this.terminate(gen);
    else up.status = "retiring";
  }

  private terminate(gen: number) {
    const up = this.s.upstreams[gen];
    if (!up || up.status === "terminating") return;
    up.status = "terminating";
    if (this.s.current === gen) this.s.current = null;
    this.fx.push({ type: "terminate", gen });
  }

  private maybeScheduleIdle() {
    const ms = this.config.idleTimeoutMs;
    const gen = this.s.current;
    if (!ms || this.s.closed || gen === null) return;
    if ((this.s.upstreams[gen]?.inFlight.length ?? 0) > 0) return;
    this.fx.push({ type: "setIdleTimer", gen, ms });
  }

  private maybeFinishClose() {
    const s = this.s;
    if (!s.closed || Object.keys(s.upstreams).length > 0) return;
    for (const id of s.closeReplies.splice(0)) this.resolve(id, undefined);
  }

  private drainSwitchQueue() {
    const s = this.s;
    while (!s.closed && !s.switching && this.lazyStartGen() === null) {
      const next = s.switchQueue.shift();
      if (!next) return;
      this.switchProfile(next);
    }
  }

  private recordFailure(reason: string) {
    const s = this.s;
    s.consecutiveFailures++;
    s.restarts++;
    s.failureReason = reason;
    const delayMs = Math.min(BACKOFF_BASE_MS * 2 ** (s.consecutiveFailures - 1), BACKOFF_MAX_MS);
    s.retryAt = this.ctx.now + delayMs;
    this.log(`server ${this.config.serverName} failed: ${reason} (backoff ${delayMs}ms)`);
  }

  private clearFailure() {
    this.s.consecutiveFailures = 0;
    this.s.failureReason = undefined;
    this.s.retryAt = null;
  }

  private closedError() {
    return `Server "${this.config.serverName}" is closed`;
  }

  private resolve(id: string, value: unknown) {
    this.fx.push({ type: "resolve", id, value });
  }

  private reject(id: string, error: string) {
    this.fx.push({ type: "reject", id, error });
  }

  private log(message: string) {
    this.fx.push({ type: "log", message });
  }
}

// ---------------------------------------------------------------- status

export type CoreServerState = "stopped" | "starting" | "ready" | "stopping" | "failed";

/** The state `status()` reports, derived from the core state. */
export function serverState(s: CoreState): CoreServerState {
  const ups = Object.values(s.upstreams);
  if (s.closed) return ups.length > 0 ? "stopping" : "stopped";
  if (s.current !== null) return "ready";
  if (ups.some((u) => u.status === "starting")) return "starting";
  if (s.failureReason !== undefined) return "failed";
  if (ups.some((u) => u.status === "terminating")) return "stopping";
  return "stopped";
}

// ---------------------------------------------------------------- debug formatting

function formatMsg(msg: Msg): string {
  switch (msg.type) {
    case "call":
      return `call(id=${msg.id})`;
    case "switch": {
      const parts = [`id=${msg.id}`];
      if (msg.profile !== undefined) parts.push(`profile=${msg.profile}`);
      if (msg.fromAgent) parts.push("fromAgent=true");
      if (msg.overridesPatch !== undefined) {
        parts.push(`overrides=[${Object.keys(msg.overridesPatch).sort().join(",")}]`);
      }
      if (msg.launchChanged !== undefined) parts.push(`launchChanged=${msg.launchChanged}`);
      return `switch(${parts.join(", ")})`;
    }
    case "configChanged":
      return `configChanged(id=${msg.id}, changed=[${msg.changedProfiles.join(",")}])`;
    case "configBroken":
      return `configBroken(id=${msg.id})`;
    case "close":
      return `close(id=${msg.id})`;
    case "started":
      return `started(gen=${msg.gen})`;
    case "startFailed":
      return `startFailed(gen=${msg.gen})`;
    case "exited":
      return `exited(gen=${msg.gen})`;
    case "callDone": {
      const parts = [`gen=${msg.gen}`, `id=${msg.id}`, `ok=${msg.ok}`];
      if (msg.connectionLost !== undefined) parts.push("connectionLost=true");
      if (msg.noBackoff) parts.push("noBackoff=true");
      return `callDone(${parts.join(", ")})`;
    }
    case "idleTimeout":
      return `idleTimeout(gen=${msg.gen})`;
    case "terminated":
      return `terminated(gen=${msg.gen})`;
    case "trackedProcesses":
      return `trackedProcesses(gen=${msg.gen}, pids=[${msg.processes.map((p) => p.pid).join(",")}])`;
  }
}

function formatEffect(e: Effect): string {
  switch (e.type) {
    case "spawn": {
      const parts = [`gen=${e.gen}`, `profile=${e.profile}`];
      if (e.overrides !== undefined) {
        parts.push(`overrides=[${Object.keys(e.overrides).sort().join(",")}]`);
      }
      return `spawn(${parts.join(", ")})`;
    }
    case "terminate":
      return `terminate(gen=${e.gen})`;
    case "forward":
      return `forward(id=${e.id}, gen=${e.gen})`;
    case "resolve":
      return `resolve(id=${e.id})`;
    case "reject":
      return `reject(id=${e.id})`;
    case "setIdleTimer":
      return `setIdleTimer(gen=${e.gen}, ms=${e.ms})`;
    case "clearIdleTimer":
      return "clearIdleTimer";
    case "log":
      return "log";
    case "syncTrackedProcesses":
      return `syncTrackedProcesses(pids=[${e.processes.map((p) => p.pid).join(",")}])`;
  }
}

/**
 * Format a single actor transition for opt-in stderr debug logging.
 * Intentionally omits setting/override values, error payloads, and resolve
 * values so secrets can never leak into debug logs.
 */
export function formatTransition(serverName: string, msg: Msg, effects: Effect[]): string {
  const fxList = effects.map(formatEffect).join(", ");
  return `[simple-mcp:debug] ${serverName}: ${formatMsg(msg)} -> [${fxList}]`;
}
