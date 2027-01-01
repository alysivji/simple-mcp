import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runtimeDir } from "../config/config.js";
import { reapTrackedProcesses, type TrackedProcess } from "../proxy/upstream.js";

export type SessionTrackedUpstream = {
  processes: TrackedProcess[];
};

export type SessionRecord = {
  id: string;
  pid: number;
  cwd: string;
  configPath?: string;
  mode: "gateway" | "server";
  server?: string;
  clientName?: string;
  clientVersion?: string;
  startedAt: string;
  socketPath: string;
  trackedUpstreams?: Record<string, SessionTrackedUpstream>;
};

export type RegisteredSession = {
  record: SessionRecord;
  updateClient: (name?: string, version?: string) => Promise<void>;
  updateTrackedUpstreams: (upstreams: Record<string, SessionTrackedUpstream>) => Promise<void>;
  cleanup: () => Promise<void>;
};

function metaPathFor(id: string): string {
  return join(runtimeDir(), `session-${id}.json`);
}

function socketPathFor(id: string): string {
  return join(runtimeDir(), `session-${id}.sock`);
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export async function registerSession(opts: {
  mode: "gateway" | "server";
  server?: string;
  configPath?: string;
}): Promise<RegisteredSession> {
  const dir = runtimeDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  // Prune any dead sessions and reap their leftover tree-mode processes on startup.
  await listSessions().catch(() => {});

  const id = randomBytes(3).toString("hex");
  const record: SessionRecord = {
    id,
    pid: process.pid,
    cwd: process.cwd(),
    ...(opts.configPath ? { configPath: opts.configPath } : {}),
    mode: opts.mode,
    ...(opts.server ? { server: opts.server } : {}),
    startedAt: new Date().toISOString(),
    socketPath: socketPathFor(id),
  };

  const metaPath = metaPathFor(id);
  // Serialize writes and replace the file atomically, so concurrent updates
  // can't land out of order and readers never see a half-written record.
  let writes: Promise<void> = Promise.resolve();
  let closed = false;
  const save = () => {
    if (closed) return Promise.resolve();
    const snapshot = `${JSON.stringify(record, null, 2)}\n`;
    const run = writes.then(async () => {
      if (closed) return;
      const tmp = `${metaPath}.${process.pid}.tmp`;
      await writeFile(tmp, snapshot, { mode: 0o600 });
      await rename(tmp, metaPath);
    });
    writes = run.catch(() => {});
    return run;
  };
  await save();

  return {
    record,
    updateClient: async (name?: string, version?: string) => {
      if (name) record.clientName = name;
      if (version) record.clientVersion = version;
      await save().catch(() => {});
    },
    updateTrackedUpstreams: async (upstreams: Record<string, SessionTrackedUpstream>) => {
      if (Object.keys(upstreams).length > 0) {
        record.trackedUpstreams = upstreams;
      } else {
        delete record.trackedUpstreams;
      }
      await save().catch(() => {});
    },
    cleanup: async () => {
      closed = true;
      await writes.catch(() => {});
      await rm(metaPath, { force: true }).catch(() => {});
      await rm(`${metaPath}.${process.pid}.tmp`, { force: true }).catch(() => {});
      await rm(record.socketPath, { force: true }).catch(() => {});
    },
  };
}

/** List all live sessions, pruning dead sessions and reaping their tree-mode processes. */
export async function listSessions(): Promise<SessionRecord[]> {
  const dir = runtimeDir();
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }

  const live: SessionRecord[] = [];
  for (const name of entries) {
    if (!name.startsWith("session-") || !name.endsWith(".json")) continue;
    const fullPath = join(dir, name);
    try {
      const record = JSON.parse(await readFile(fullPath, "utf8")) as SessionRecord;
      if (!isPidAlive(record.pid)) {
        if (record.trackedUpstreams) {
          for (const entry of Object.values(record.trackedUpstreams)) {
            if (entry.processes.length > 0) {
              await reapTrackedProcesses(entry.processes).catch(() => {});
            }
          }
        }
        await rm(fullPath, { force: true }).catch(() => {});
        if (record.socketPath) await rm(record.socketPath, { force: true }).catch(() => {});
        continue;
      }
      live.push(record);
    } catch {
      await rm(fullPath, { force: true }).catch(() => {});
    }
  }

  return live.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
}

export async function resolveSession(opts: {
  sessionId?: string | undefined;
  server?: string | undefined;
}): Promise<SessionRecord> {
  const sessions = await listSessions();
  if (opts.sessionId) {
    const exact = sessions.find((s) => s.id === opts.sessionId);
    if (exact) return exact;
    const matches = sessions.filter((s) => s.id.startsWith(opts.sessionId ?? ""));
    if (matches.length === 1 && matches[0]) return matches[0];
    if (matches.length > 1) {
      throw new Error(
        `Ambiguous session "${opts.sessionId}". Matches: ${matches.map((m) => m.id).join(", ")}`,
      );
    }
    throw new Error(`No running simple-mcp session found matching "${opts.sessionId}"`);
  }

  const candidates = opts.server
    ? sessions.filter((s) => s.mode === "gateway" || s.server === opts.server)
    : sessions;

  if (candidates.length === 1 && candidates[0]) return candidates[0];
  if (candidates.length === 0) {
    const detail = opts.server ? ` for server "${opts.server}"` : "";
    throw new Error(`No running simple-mcp session found${detail}`);
  }
  throw new Error(
    `Multiple sessions running (${candidates.map((c) => c.id).join(", ")}); specify --session <id>`,
  );
}
