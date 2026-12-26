import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Profile } from "../config/config.js";
import { isPidAlive } from "../runtime/sessions.js";
import { version } from "../version.js";

const execFileAsync = promisify(execFile);

export type Upstream = {
  profile: string;
  client: Client;
  transport: StdioClientTransport;
  pid: number | null;
  inFlight: number;
  retired: boolean;
  closed: boolean;
};

export type ConnectOptions = {
  startTimeoutMs?: number;
  shutdownGraceMs?: number;
};

const DEFAULT_SHUTDOWN_GRACE_MS = 500;

/** List all descendant PIDs of rootPid using POSIX `ps`. */
export async function listDescendantPids(rootPid: number): Promise<number[]> {
  if (process.platform === "win32" || !Number.isInteger(rootPid) || rootPid <= 0) {
    return [];
  }
  try {
    const { stdout } = await execFileAsync("ps", ["-eo", "pid=,ppid="]);
    const childrenByParent = new Map<number, number[]>();
    for (const line of stdout.split("\n")) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 2) continue;
      const pid = Number(parts[0]);
      const ppid = Number(parts[1]);
      if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue;
      let list = childrenByParent.get(ppid);
      if (!list) {
        list = [];
        childrenByParent.set(ppid, list);
      }
      list.push(pid);
    }
    const descendants: number[] = [];
    const queue: number[] = [rootPid];
    const seen = new Set<number>([rootPid]);
    while (queue.length > 0) {
      const current = queue.shift();
      if (current === undefined) break;
      for (const child of childrenByParent.get(current) ?? []) {
        if (!seen.has(child)) {
          seen.add(child);
          descendants.push(child);
          queue.push(child);
        }
      }
    }
    return descendants;
  } catch {
    return [];
  }
}

function signalPids(pids: number[], signal: NodeJS.Signals): void {
  for (const pid of pids) {
    try {
      process.kill(pid, signal);
    } catch {
      // Already exited or inaccessible.
    }
  }
}

async function waitForExit(pids: number[], timeoutMs: number): Promise<number[]> {
  const deadline = Date.now() + timeoutMs;
  let alive = pids.filter(isPidAlive);
  while (alive.length > 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
    alive = alive.filter(isPidAlive);
  }
  return alive;
}

/**
 * Bounded shutdown: snapshot descendants, close the MCP client, then SIGTERM,
 * then SIGKILL after a short grace period so no child or grandchild is orphaned.
 */
export async function terminateProcessTree(
  pid: number | null,
  closeClient: () => Promise<void>,
  graceMs = DEFAULT_SHUTDOWN_GRACE_MS,
): Promise<void> {
  const descendants = pid ? await listDescendantPids(pid) : [];
  const allPids = pid ? [...new Set([...descendants, pid])] : [];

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

  if (allPids.length === 0) return;

  // Snapshot again in case the child spawned anything else before exiting.
  const extraDescendants = pid && isPidAlive(pid) ? await listDescendantPids(pid) : [];
  const targets = [...new Set([...allPids, ...extraDescendants])];

  let alive = targets.filter(isPidAlive);
  if (alive.length === 0) return;

  signalPids(alive, "SIGTERM");
  alive = await waitForExit(alive, graceMs);
  if (alive.length === 0) return;

  signalPids(alive, "SIGKILL");
  await waitForExit(alive, 250);
}

export async function terminateUpstream(
  upstream: Upstream,
  graceMs = DEFAULT_SHUTDOWN_GRACE_MS,
): Promise<void> {
  if (upstream.closed) return;
  upstream.closed = true;
  const pid = upstream.pid ?? upstream.transport.pid;
  await terminateProcessTree(pid, () => upstream.client.close(), graceMs);
}

export async function connectUpstream(
  name: string,
  profile: Profile,
  opts?: ConnectOptions,
): Promise<Upstream> {
  const transport = new StdioClientTransport({
    command: profile.command,
    args: profile.args,
    // Only a safe default environment plus explicitly configured variables.
    env: { ...getDefaultEnvironment(), ...profile.env },
    stderr: "inherit",
  });
  const client = new Client({ name: "simple-mcp", version });
  const graceMs = opts?.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;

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

  return {
    profile: name,
    client,
    transport,
    pid: transport.pid,
    inFlight: 0,
    retired: false,
    closed: false,
  };
}

export async function closeWhenIdle(
  upstream: Upstream,
  graceMs = DEFAULT_SHUTDOWN_GRACE_MS,
): Promise<void> {
  upstream.retired = true;
  if (upstream.inFlight === 0) {
    await terminateUpstream(upstream, graceMs);
  }
}
