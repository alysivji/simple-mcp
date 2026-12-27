import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Profile } from "../config/config.js";
import {
  type DefaultedVar,
  expandProfileTemplates,
  MissingTemplateVariablesError,
} from "../config/templates.js";
import { isPidAlive } from "../runtime/sessions.js";
import { version } from "../version.js";

const execFileAsync = promisify(execFile);

export type TrackedProcess = {
  pid: number;
  startTime: string;
};

export type Upstream = {
  profile: string;
  client: Client;
  transport: StdioClientTransport;
  pid: number | null;
  shutdownGraceMs: number;
  trackedProcesses: Map<number, string>;
  defaultedVars: DefaultedVar[];
  envValues: string[];
  inFlight: number;
  retired: boolean;
  closed: boolean;
};

export type ConnectOptions = {
  startTimeoutMs?: number;
  shutdownGraceMs?: number;
  env?: NodeJS.ProcessEnv;
};

export const DEFAULT_SHUTDOWN_GRACE_MS = 500;

const PS_ENV = { ...process.env, LC_ALL: "C" };

/** Read a process's start time (`ps -o lstart=`) to guard against PID reuse. */
export async function getProcessStartTime(pid: number): Promise<string | null> {
  if (process.platform === "win32" || !Number.isInteger(pid) || pid <= 0) {
    return null;
  }
  try {
    const { stdout } = await execFileAsync("ps", ["-p", String(pid), "-o", "lstart="], {
      env: PS_ENV,
    });
    const trimmed = stdout.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

/** List all descendant processes of rootPid with their start times using POSIX `ps`. */
export async function listDescendantProcesses(rootPid: number): Promise<TrackedProcess[]> {
  if (process.platform === "win32" || !Number.isInteger(rootPid) || rootPid <= 0) {
    return [];
  }
  try {
    const { stdout } = await execFileAsync("ps", ["-eo", "pid=,ppid=,lstart="], {
      env: PS_ENV,
    });
    const childrenByParent = new Map<number, TrackedProcess[]>();
    for (const line of stdout.split("\n")) {
      const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
      if (!match) continue;
      const pid = Number(match[1]);
      const ppid = Number(match[2]);
      const startTime = match[3]?.trim() ?? "";
      if (!Number.isInteger(pid) || !Number.isInteger(ppid) || !startTime) continue;
      let list = childrenByParent.get(ppid);
      if (!list) {
        list = [];
        childrenByParent.set(ppid, list);
      }
      list.push({ pid, startTime });
    }
    const descendants: TrackedProcess[] = [];
    const queue: number[] = [rootPid];
    const seen = new Set<number>([rootPid]);
    while (queue.length > 0) {
      const current = queue.shift();
      if (current === undefined) break;
      for (const child of childrenByParent.get(current) ?? []) {
        if (!seen.has(child.pid)) {
          seen.add(child.pid);
          descendants.push(child);
          queue.push(child.pid);
        }
      }
    }
    return descendants;
  } catch {
    return [];
  }
}

/** List all descendant PIDs of rootPid using POSIX `ps`. */
export async function listDescendantPids(rootPid: number): Promise<number[]> {
  const processes = await listDescendantProcesses(rootPid);
  return processes.map((p) => p.pid);
}

export type SignalDeps = {
  lookupStartTime?: (pid: number) => Promise<string | null>;
  kill?: (pid: number, signal: NodeJS.Signals) => void;
};

/** Keep only tracked processes that are still running with the exact recorded start time. */
export async function filterVerifiedAlive(
  tracked: TrackedProcess[],
  lookupStartTime: (pid: number) => Promise<string | null> = getProcessStartTime,
): Promise<TrackedProcess[]> {
  const verified: TrackedProcess[] = [];
  for (const proc of tracked) {
    const actual = await lookupStartTime(proc.pid);
    if (actual !== null && actual === proc.startTime) {
      verified.push(proc);
    }
  }
  return verified;
}

/** Verify each PID's start time before sending a signal; skips exited or reused PIDs. */
export async function signalVerifiedProcesses(
  tracked: TrackedProcess[],
  signal: NodeJS.Signals,
  deps?: SignalDeps,
): Promise<TrackedProcess[]> {
  const lookup = deps?.lookupStartTime ?? getProcessStartTime;
  const kill = deps?.kill ?? ((pid: number, sig: NodeJS.Signals) => process.kill(pid, sig));
  const verified = await filterVerifiedAlive(tracked, lookup);
  for (const proc of verified) {
    try {
      kill(proc.pid, signal);
    } catch {
      // Already exited or inaccessible.
    }
  }
  return verified;
}

async function waitForTrackedExit(
  tracked: TrackedProcess[],
  timeoutMs: number,
  lookupStartTime: (pid: number) => Promise<string | null> = getProcessStartTime,
): Promise<TrackedProcess[]> {
  const deadline = Date.now() + timeoutMs;
  let alive = await filterVerifiedAlive(tracked, lookupStartTime);
  while (alive.length > 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
    alive = await filterVerifiedAlive(alive, lookupStartTime);
  }
  return alive;
}

/** Send SIGTERM, wait up to graceMs, then SIGKILL any verified tracked processes still alive. */
export async function reapTrackedProcesses(
  tracked: TrackedProcess[],
  graceMs = DEFAULT_SHUTDOWN_GRACE_MS,
  deps?: SignalDeps,
): Promise<void> {
  if (tracked.length === 0) return;
  let alive = await signalVerifiedProcesses(tracked, "SIGTERM", deps);
  if (alive.length === 0) return;

  alive = await waitForTrackedExit(alive, graceMs, deps?.lookupStartTime);
  if (alive.length === 0) return;

  await signalVerifiedProcesses(alive, "SIGKILL", deps);
  await waitForTrackedExit(alive, 250, deps?.lookupStartTime);
}

/** Snapshot root PID and (in tree mode) its current descendants into upstream.trackedProcesses. */
export async function refreshTrackedProcesses(upstream: Upstream): Promise<TrackedProcess[]> {
  const pid = upstream.pid ?? upstream.transport.pid;
  if (pid && !upstream.trackedProcesses.has(pid)) {
    const startTime = await getProcessStartTime(pid);
    if (startTime) {
      upstream.trackedProcesses.set(pid, startTime);
    }
  }

  if (pid && isPidAlive(pid)) {
    const descendants = await listDescendantProcesses(pid);
    for (const proc of descendants) {
      upstream.trackedProcesses.set(proc.pid, proc.startTime);
    }
  }

  // Prune entries whose PIDs are no longer alive.
  for (const trackedPid of upstream.trackedProcesses.keys()) {
    if (!isPidAlive(trackedPid)) {
      upstream.trackedProcesses.delete(trackedPid);
    }
  }

  return [...upstream.trackedProcesses.entries()].map(([p, startTime]) => ({
    pid: p,
    startTime,
  }));
}

export type TerminateOptions = {
  trackedProcesses?: TrackedProcess[];
};

/**
 * Bounded shutdown: close the MCP client, then SIGTERM, then SIGKILL after a
 * grace period. Targets are only the process we spawned and its descendants
 * (tracked earlier or found now); never processes matched by name. A process
 * the upstream merely connects to (e.g. the user's own Chrome via
 * --autoConnect) is not a descendant and is never signaled. Every PID is
 * verified against its recorded start time to guard against PID reuse.
 */
export async function terminateProcessTree(
  pid: number | null,
  closeClient: () => Promise<void>,
  graceMs = DEFAULT_SHUTDOWN_GRACE_MS,
  opts?: TerminateOptions,
): Promise<void> {
  const targets = new Map<number, string>();
  for (const proc of opts?.trackedProcesses ?? []) {
    targets.set(proc.pid, proc.startTime);
  }

  if (pid && !targets.has(pid)) {
    const startTime = await getProcessStartTime(pid);
    if (startTime) targets.set(pid, startTime);
  }

  if (pid && isPidAlive(pid)) {
    for (const proc of await listDescendantProcesses(pid)) {
      targets.set(proc.pid, proc.startTime);
    }
  }

  let closeTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      closeClient().catch(() => {}),
      new Promise<void>((r) => {
        closeTimer = setTimeout(r, graceMs);
      }),
    ]);
  } finally {
    if (closeTimer) clearTimeout(closeTimer);
  }

  // Snapshot again in case the child spawned anything else before exiting.
  if (pid && isPidAlive(pid)) {
    for (const proc of await listDescendantProcesses(pid)) {
      targets.set(proc.pid, proc.startTime);
    }
  }

  const allTracked: TrackedProcess[] = [...targets.entries()].map(([p, startTime]) => ({
    pid: p,
    startTime,
  }));
  await reapTrackedProcesses(allTracked, graceMs);
}

export async function terminateUpstream(upstream: Upstream, graceMs?: number): Promise<void> {
  if (upstream.closed) return;
  upstream.closed = true;
  const pid = upstream.pid ?? upstream.transport.pid;
  const trackedProcesses: TrackedProcess[] = [...upstream.trackedProcesses.entries()].map(
    ([p, startTime]) => ({ pid: p, startTime }),
  );
  await terminateProcessTree(
    pid,
    () => upstream.client.close(),
    graceMs ?? upstream.shutdownGraceMs,
    { trackedProcesses },
  );
}

export async function connectUpstream(
  name: string,
  profile: Profile,
  opts?: ConnectOptions,
): Promise<Upstream> {
  const expanded = expandProfileTemplates(profile, opts?.env ?? process.env);
  if (!expanded.ok) {
    throw new MissingTemplateVariablesError(expanded.missing);
  }
  const transport = new StdioClientTransport({
    command: profile.command,
    args: expanded.args,
    // Only a safe default environment plus explicitly configured variables.
    env: { ...getDefaultEnvironment(), ...expanded.env },
    stderr: "inherit",
  });
  const client = new Client({ name: "simple-mcp", version });
  const graceMs = profile.shutdownGraceMs ?? opts?.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;

  if (opts?.startTimeoutMs !== undefined && opts.startTimeoutMs > 0) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        client.connect(transport),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`Start timed out after ${opts.startTimeoutMs}ms`));
          }, opts.startTimeoutMs);
          timer.unref();
        }),
      ]);
    } catch (err) {
      await terminateProcessTree(transport.pid, () => client.close(), graceMs);
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  } else {
    try {
      await client.connect(transport);
    } catch (err) {
      await terminateProcessTree(transport.pid, () => client.close(), graceMs);
      throw err;
    }
  }

  const upstream: Upstream = {
    profile: name,
    client,
    transport,
    pid: transport.pid,
    shutdownGraceMs: graceMs,
    trackedProcesses: new Map(),
    defaultedVars: expanded.defaulted,
    envValues: expanded.envValues,
    inFlight: 0,
    retired: false,
    closed: false,
  };
  await refreshTrackedProcesses(upstream);
  return upstream;
}

export async function closeWhenIdle(upstream: Upstream, graceMs?: number): Promise<void> {
  upstream.retired = true;
  if (upstream.inFlight === 0) {
    await terminateUpstream(upstream, graceMs);
  }
}
