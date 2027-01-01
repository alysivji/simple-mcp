import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import { promisify } from "node:util";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { McpError } from "@modelcontextprotocol/sdk/types.js";
import {
  isSettingAgentSettable,
  type McpProfile,
  type SettingDefinition,
} from "../config/config.js";
import {
  commandNotFoundError,
  findTomlLine,
  formatSetupError,
  invalidHeaderError,
  invalidSettingError,
  invalidUrlError,
  launchExitError,
  launchTimeoutError,
  missingEnvVarError,
  missingSettingError,
  setupFailure,
} from "../config/errors.js";
import {
  type DefaultedVar,
  expandProfileTemplates,
  MissingTemplateVariablesError,
  type ResolvedPublicSetting,
} from "../config/templates.js";
import { isPidAlive } from "../runtime/sessions.js";
import { version } from "../version.js";

const execFileAsync = promisify(execFile);

export type TrackedProcess = {
  pid: number;
  startTime: string;
};

type UpstreamBase = {
  profile: string;
  client: Client;
  shutdownGraceMs: number;
  defaultedVars: DefaultedVar[];
  resolvedSettings: ResolvedPublicSetting[];
  envValues: string[];
  inFlight: number;
  retired: boolean;
  closed: boolean;
};

export type LocalUpstream = UpstreamBase & {
  kind: "local";
  transport: StdioClientTransport;
  pid: number | null;
  trackedProcesses: Map<number, string>;
};

export type RemoteUpstream = UpstreamBase & {
  kind: "remote";
  transport: StreamableHTTPClientTransport;
  url: string;
  /** Called by the supervisor when client.onerror fires, to fail resumable SSE calls that exhausted retries. */
  handleClientError: (err: Error) => void;
  /** If `err` is our internal sentinel for a dropped SSE response stream, return the underlying Error. */
  takeDroppedStreamError: (err: unknown) => Error | undefined;
};

export type McpUpstream = LocalUpstream | RemoteUpstream;
export type Upstream = McpUpstream;

export type ConnectOptions = {
  signal?: AbortSignal;
  startTimeoutMs?: number;
  shutdownGraceMs?: number;
  env?: NodeJS.ProcessEnv;
  repoEnv?: Record<string, string>;
  globalEnv?: Record<string, string>;
  settings?: Record<string, SettingDefinition>;
  overrides?: Record<string, string>;
  serverName?: string;
  configPath?: string;
  rawText?: string;
  /** Reports local process snapshots while MCP initialization is pending. */
  onTrackedProcesses?: (processes: TrackedProcess[]) => void;
};

/** Replace any values read from environment variables with [REDACTED]. */
export function redactEnvValues(text: string, envValues: string[]): string {
  if (!text || envValues.length === 0) return text;
  const unique = [...new Set(envValues.filter((v) => v.length > 0))].sort(
    (a, b) => b.length - a.length,
  );
  let out = text;
  for (const val of unique) {
    out = out.split(val).join("[REDACTED]");
  }
  return out;
}

/** Redact sensitive values first, then shorten overly long error text. */
export function redactAndTruncate(text: string, envValues: string[], maxLen = 300): string {
  const redacted = redactEnvValues(text, envValues);
  if (redacted.length <= maxLen) return redacted;
  return `${redacted.slice(0, maxLen)}...`;
}

const CONNECTION_LOST_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_CLOSED",
  "UND_ERR_CONNECT_TIMEOUT",
  "ERR_SOCKET_CLOSED",
]);

function getErrnoCode(err: unknown): string | undefined {
  let cur: unknown = err;
  const seen = new Set<unknown>();
  while (cur && typeof cur === "object" && !seen.has(cur)) {
    seen.add(cur);
    const rec = cur as { code?: unknown; cause?: unknown };
    if (typeof rec.code === "string") return rec.code;
    cur = rec.cause;
  }
  return undefined;
}

function getHttpStatus(err: unknown): number | undefined {
  if (err instanceof UnauthorizedError) return 401;
  if (err instanceof StreamableHTTPError && typeof err.code === "number") return err.code;
  return undefined;
}

/** Return origin + pathname only (never query or fragment), redacted. */
export function safeUrlForError(rawUrl: string, envValues: string[]): string {
  try {
    const parsed = new URL(rawUrl);
    return redactEnvValues(`${parsed.origin}${parsed.pathname}`, envValues);
  } catch {
    const stripped = rawUrl.split(/[?#]/)[0] ?? rawUrl;
    return redactEnvValues(stripped, envValues);
  }
}

/** True when a remote call failed with HTTP 404 (expired session). */
export function isRemoteSessionExpiredError(err: unknown): boolean {
  return getHttpStatus(err) === 404;
}

/**
 * True when a remote call error indicates the HTTP session or connection is dead.
 * Decided by error type, HTTP status, and error code (including nested cause),
 * never by arbitrary text in a JSON-RPC error message returned by the server.
 */
export function isRemoteConnectionLostError(err: unknown): boolean {
  if (err instanceof McpError) return false;
  const status = getHttpStatus(err);
  if (status === 404 || status === 401) return true;
  const code = getErrnoCode(err);
  if (code && CONNECTION_LOST_CODES.has(code)) return true;
  if (err instanceof TypeError) return true;
  return false;
}

/** Turn remote HTTP/network errors into clear, redacted messages. */
export function formatRemoteError(
  err: unknown,
  opts: {
    url: string;
    envValues: string[];
    phase: "connect" | "call";
    timedOut?: boolean;
    timeoutMs?: number;
    droppedStream?: boolean;
  },
): string {
  const rawMsg = err instanceof Error ? err.message : String(err);
  const safeDetail = redactAndTruncate(rawMsg, opts.envValues);
  const safeUrl = safeUrlForError(opts.url, opts.envValues);

  if (opts.timedOut) {
    return `Timed out connecting to remote server "${safeUrl}" after ${opts.timeoutMs ?? 0}ms. Check that the server is reachable or increase startTimeout.`;
  }

  if (opts.droppedStream) {
    return `Connection to remote server "${safeUrl}" was dropped (${safeDetail}). The call was not retried; retry the call to reconnect.`;
  }

  const status = getHttpStatus(err);
  if (status === 401) {
    return `Remote server "${safeUrl}" returned 401 Unauthorized. Check the profile's headers (for example, Authorization). OAuth login is not supported yet.`;
  }
  if (status === 403) {
    return `Remote server "${safeUrl}" returned 403 Forbidden. Check that the credentials in the profile's headers have permission to access this server.`;
  }
  if (status === 404) {
    if (opts.phase === "call") {
      return `Remote server "${safeUrl}" returned 404 (session expired or not found). The connection has been reset; retry the call to reconnect.`;
    }
    return `Remote server "${safeUrl}" returned 404 Not Found. Check the profile's URL.`;
  }

  const code = getErrnoCode(err);
  if (code === "ECONNREFUSED") {
    return `Connection refused by remote server "${safeUrl}". Check that the server is running and the URL is correct.`;
  }

  if (isRemoteConnectionLostError(err)) {
    return `Connection to remote server "${safeUrl}" was dropped (${safeDetail}). The call was not retried; retry the call to reconnect.`;
  }

  return `Remote server "${safeUrl}" error: ${safeDetail}`;
}

function extractPostRequestId(init?: RequestInit): string | number | undefined {
  if (!init || (init.method ?? "GET").toUpperCase() !== "POST") return undefined;
  if (typeof init.body !== "string") return undefined;
  try {
    const parsed = JSON.parse(init.body) as Record<string, unknown>;
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      typeof parsed.method === "string" &&
      (typeof parsed.id === "string" || typeof parsed.id === "number")
    ) {
      return parsed.id;
    }
  } catch {
    // Not JSON
  }
  return undefined;
}

function getHeaderValue(headers: RequestInit["headers"], name: string): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  if (headers instanceof Headers) {
    return headers.get(name) ?? undefined;
  }
  if (Array.isArray(headers)) {
    for (const [k, v] of headers) {
      if (k.toLowerCase() === target) return v;
    }
    return undefined;
  }
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target && typeof v === "string") return v;
  }
  return undefined;
}

/**
 * Wrap `fetch` so that if a POST response returns `text/event-stream` and the
 * stream breaks or closes before delivering a JSON-RPC result for that request:
 * - When no SSE `id:` priming event was sent, fail the request immediately (the SDK will not resume it).
 * - When an SSE `id:` was sent, mark the request as resuming so it fails if SDK reconnection
 *   receives 405 Method Not Allowed or exhausts retries.
 * Standalone background GET SSE streams have no POST request ID and are never affected.
 */
function createSseMonitoringFetch(hooks: {
  onStreamDropped: (requestId: string | number, err: Error) => void;
  onResumableStreamEnded: (requestId: string | number) => void;
  onResumeUnsupported: () => void;
  onResponseReceived: (requestId: string | number) => void;
}): FetchLike {
  return async (input, init) => {
    const method = (init?.method ?? "GET").toUpperCase();
    const requestId = extractPostRequestId(init);
    const response = await fetch(input, init);

    if (
      method === "GET" &&
      response.status === 405 &&
      getHeaderValue(init?.headers, "last-event-id") !== undefined
    ) {
      hooks.onResumeUnsupported();
      return response;
    }

    if (
      requestId === undefined ||
      !response.ok ||
      !response.body ||
      !response.headers.get("content-type")?.toLowerCase().includes("text/event-stream")
    ) {
      return response;
    }

    const upstreamReader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let pendingEventId = "";
    let hasDataLine = false;
    let hasEventId = false;
    let receivedResponse = false;

    const inspectText = (text: string) => {
      buffer += text;
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (line === "") {
          // End of SSE event block: per SSE spec, an event is only dispatched if it had a data: line.
          if (hasDataLine && pendingEventId.length > 0) {
            hasEventId = true;
          }
          hasDataLine = false;
          continue;
        }
        if (line.startsWith("id:")) {
          pendingEventId = line.slice(3).trim();
        } else if (line.startsWith("data:")) {
          hasDataLine = true;
          const payload = line.slice(5).trim();
          if (!payload) continue;
          try {
            const msg = JSON.parse(payload) as Record<string, unknown>;
            if (
              msg &&
              typeof msg === "object" &&
              msg.id === requestId &&
              ("result" in msg || "error" in msg)
            ) {
              receivedResponse = true;
              hooks.onResponseReceived(requestId);
            }
          } catch {
            // Partial or non-JSON data line
          }
        }
      }
    };

    const notifyIncomplete = (err?: unknown) => {
      if (receivedResponse) return;
      if (hasEventId) {
        hooks.onResumableStreamEnded(requestId);
      } else {
        const dropErr =
          err instanceof Error
            ? err
            : new Error("SSE response stream ended before returning a result");
        hooks.onStreamDropped(requestId, dropErr);
      }
    };

    const monitoredBody = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { value, done } = await upstreamReader.read();
          if (done) {
            inspectText(decoder.decode());
            if (buffer.length > 0) inspectText("\n");
            controller.close();
            notifyIncomplete();
            return;
          }
          inspectText(decoder.decode(value, { stream: true }));
          controller.enqueue(value);
        } catch (err) {
          controller.error(err);
          notifyIncomplete(err);
        }
      },
      cancel(reason) {
        return upstreamReader.cancel(reason);
      },
    });

    return new Response(monitoredBody, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
}

function tailLines(text: string, maxLines = 20): string {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.length > 0);
  return lines.slice(-maxLines).join("\n");
}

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

/** Update the tracked root PID and descendants, retaining live processes that were reparented. */
export async function refreshTrackedProcesses(upstream: McpUpstream): Promise<TrackedProcess[]> {
  if (upstream.kind !== "local") return [];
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

/** Sample a local process tree until the caller drains the last sample. */
export function monitorTrackedProcesses(
  upstream: LocalUpstream,
  report?: (processes: TrackedProcess[]) => void,
): () => Promise<void> {
  let pendingSnapshot: Promise<void> | undefined;
  let previousSnapshot: string | undefined;
  const poll = () => {
    if (pendingSnapshot || !(upstream.pid ?? upstream.transport.pid)) return;
    pendingSnapshot = refreshTrackedProcesses(upstream)
      .then((processes) => {
        const snapshot = JSON.stringify(processes);
        if (snapshot === previousSnapshot) return;
        previousSnapshot = snapshot;
        report?.(processes);
      })
      .catch(() => {})
      .finally(() => {
        pendingSnapshot = undefined;
      });
  };

  poll();
  const interval = setInterval(poll, 100).unref();
  return async () => {
    clearInterval(interval);
    await pendingSnapshot;
  };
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

async function runWithTimeout(fn: () => Promise<void>, timeoutMs: number): Promise<void> {
  if (timeoutMs <= 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      fn().catch(() => {}),
      new Promise<void>((r) => {
        timer = setTimeout(r, timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function terminateUpstream(upstream: McpUpstream, graceMs?: number): Promise<void> {
  if (upstream.closed) return;
  upstream.closed = true;
  const effectiveGraceMs = graceMs ?? upstream.shutdownGraceMs;
  if (upstream.kind === "remote") {
    const deadline = Date.now() + effectiveGraceMs;
    await runWithTimeout(() => upstream.transport.terminateSession(), effectiveGraceMs);
    const remaining = Math.max(0, deadline - Date.now());
    if (remaining > 0) {
      await runWithTimeout(() => upstream.client.close(), remaining);
    } else {
      void upstream.client.close().catch(() => {});
    }
    return;
  }
  const pid = upstream.pid ?? upstream.transport.pid;
  const trackedProcesses: TrackedProcess[] = [...upstream.trackedProcesses.entries()].map(
    ([p, startTime]) => ({ pid: p, startTime }),
  );
  await terminateProcessTree(pid, () => upstream.client.close(), effectiveGraceMs, {
    trackedProcesses,
  });
}

async function connectClient(
  client: Client,
  transport: StdioClientTransport | StreamableHTTPClientTransport,
  signal?: AbortSignal,
): Promise<void> {
  if (!signal) return client.connect(transport);
  signal.throwIfAborted();
  let listener: ReturnType<typeof addAbortListener> | undefined;
  try {
    await Promise.race([
      client.connect(transport),
      new Promise<never>((_, reject) => {
        listener = addAbortListener(signal, () => reject(signal.reason));
      }),
    ]);
  } finally {
    listener?.[Symbol.dispose]();
  }
}

export async function connectUpstream(
  name: string,
  profile: McpProfile,
  opts?: ConnectOptions,
): Promise<McpUpstream> {
  const expanded = expandProfileTemplates(profile, {
    env: opts?.env ?? process.env,
    ...(opts?.repoEnv ? { repoEnv: opts.repoEnv } : {}),
    ...(opts?.globalEnv ? { globalEnv: opts.globalEnv } : {}),
    ...(opts?.settings ? { settings: opts.settings } : {}),
    ...(opts?.overrides ? { overrides: opts.overrides } : {}),
  });
  if (!expanded.ok) {
    if (opts?.configPath && opts?.serverName) {
      const firstInvalid = expanded.invalidSettings[0];
      if (firstInvalid) {
        throw setupFailure(
          invalidSettingError({
            configPath: opts.configPath,
            server: opts.serverName,
            profile: name,
            setting: firstInvalid.setting,
            reason: firstInvalid.reason,
            ...(firstInvalid.definition.env ? { envVar: firstInvalid.definition.env } : {}),
            secret: firstInvalid.definition.secret,
            agentSettable: isSettingAgentSettable(firstInvalid.definition),
            source: firstInvalid.source,
          }),
        );
      }
      const firstSetting = expanded.missingSettings[0];
      if (firstSetting) {
        const line = findTomlLine(opts.rawText, {
          server: opts.serverName,
          profile: name,
          field: firstSetting.field,
        });
        throw setupFailure(
          missingSettingError({
            configPath: opts.configPath,
            server: opts.serverName,
            profile: name,
            field: firstSetting.field,
            setting: firstSetting.setting,
            ...(firstSetting.definition.description
              ? { description: firstSetting.definition.description }
              : {}),
            ...(firstSetting.definition.env ? { envVar: firstSetting.definition.env } : {}),
            secret: firstSetting.definition.secret,
            agentSettable: isSettingAgentSettable(firstSetting.definition),
            ...(line !== undefined ? { line } : {}),
          }),
        );
      }
      const first = expanded.missing[0];
      if (first) {
        const line = findTomlLine(opts.rawText, {
          server: opts.serverName,
          profile: name,
          field: first.field,
        });
        throw setupFailure(
          missingEnvVarError({
            configPath: opts.configPath,
            server: opts.serverName,
            profile: name,
            field: first.field,
            variable: first.variable,
            ...(line !== undefined ? { line } : {}),
          }),
        );
      }
      if (expanded.invalidUrl) {
        const line = findTomlLine(opts.rawText, {
          server: opts.serverName,
          profile: name,
          field: "url",
        });
        throw setupFailure(
          invalidUrlError({
            configPath: opts.configPath,
            server: opts.serverName,
            profile: name,
            reason: expanded.invalidUrl,
            ...(line !== undefined ? { line } : {}),
          }),
        );
      }
      const firstInvalidHeader = expanded.invalidHeaders?.[0];
      if (firstInvalidHeader) {
        const line = findTomlLine(opts.rawText, {
          server: opts.serverName,
          profile: name,
          field: "headers",
        });
        throw setupFailure(
          invalidHeaderError({
            configPath: opts.configPath,
            server: opts.serverName,
            profile: name,
            headerName: firstInvalidHeader.headerName,
            reason: firstInvalidHeader.reason,
            ...(line !== undefined ? { line } : {}),
          }),
        );
      }
    }
    throw new MissingTemplateVariablesError(expanded.missing, undefined, {
      missingSettings: expanded.missingSettings,
      invalidSettings: expanded.invalidSettings,
      ...(expanded.invalidUrl !== undefined ? { invalidUrl: expanded.invalidUrl } : {}),
      ...(expanded.invalidHeaders ? { invalidHeaders: expanded.invalidHeaders } : {}),
    });
  }

  const graceMs = profile.shutdownGraceMs ?? opts?.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;

  if (profile.url !== undefined && expanded.url !== undefined) {
    const headers = expanded.headers;
    const resumingRequests = new Set<string | number>();
    const droppedStreamErrors = new Map<string, Error>();

    const failDroppedRequest = (requestId: string | number, err: Error) => {
      resumingRequests.delete(requestId);
      const sentinel = `__simple_mcp_stream_dropped_${randomUUID()}__`;
      droppedStreamErrors.set(sentinel, err);
      transport.onmessage?.({
        jsonrpc: "2.0",
        id: requestId,
        error: { code: -32000, message: sentinel },
      });
    };

    const takeDroppedStreamError = (err: unknown): Error | undefined => {
      if (!(err instanceof Error) || droppedStreamErrors.size === 0) return undefined;
      for (const [sentinel, droppedErr] of droppedStreamErrors.entries()) {
        if (err.message.includes(sentinel)) {
          droppedStreamErrors.delete(sentinel);
          return droppedErr;
        }
      }
      return undefined;
    };

    const monitoredFetch = createSseMonitoringFetch({
      onStreamDropped: (requestId, err) => failDroppedRequest(requestId, err),
      onResumableStreamEnded: (requestId) => {
        resumingRequests.add(requestId);
      },
      onResumeUnsupported: () => {
        if (resumingRequests.size === 0) return;
        const err = new Error("SSE stream resumption is not supported by the server (405)");
        for (const reqId of [...resumingRequests]) {
          failDroppedRequest(reqId, err);
        }
      },
      onResponseReceived: (requestId) => {
        resumingRequests.delete(requestId);
      },
    });

    const transport = new StreamableHTTPClientTransport(new URL(expanded.url), {
      fetch: monitoredFetch,
      ...(headers && Object.keys(headers).length > 0 ? { requestInit: { headers } } : {}),
    });
    const client = new Client({ name: "simple-mcp", version });

    let timedOut = false;
    const connectRemote = async () => {
      if (opts?.startTimeoutMs !== undefined && opts.startTimeoutMs > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            connectClient(client, transport, opts.signal),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => {
                timedOut = true;
                reject(new Error(`Connection timed out after ${opts.startTimeoutMs}ms`));
              }, opts.startTimeoutMs);
              timer.unref();
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      } else {
        await connectClient(client, transport, opts?.signal);
      }
    };

    try {
      await connectRemote();
    } catch (err) {
      await runWithTimeout(() => client.close(), graceMs);
      const droppedStreamErr = takeDroppedStreamError(err);
      throw new Error(
        formatRemoteError(droppedStreamErr ?? err, {
          url: expanded.url,
          envValues: expanded.envValues,
          phase: "connect",
          timedOut,
          ...(droppedStreamErr ? { droppedStream: true } : {}),
          ...(opts?.startTimeoutMs !== undefined ? { timeoutMs: opts.startTimeoutMs } : {}),
        }),
      );
    }

    const remoteUrl = expanded.url;
    const origListTools = client.listTools.bind(client);
    client.listTools = async (...args) => {
      try {
        return await origListTools(...args);
      } catch (err) {
        const droppedStreamErr = takeDroppedStreamError(err);
        if (droppedStreamErr) {
          throw new Error(
            formatRemoteError(droppedStreamErr, {
              url: remoteUrl,
              envValues: expanded.envValues,
              phase: "call",
              droppedStream: true,
            }),
          );
        }
        throw err;
      }
    };

    const upstream: RemoteUpstream = {
      kind: "remote",
      profile: name,
      client,
      transport,
      url: remoteUrl,
      shutdownGraceMs: graceMs,
      defaultedVars: expanded.defaulted,
      resolvedSettings: expanded.resolvedSettings,
      envValues: expanded.envValues,
      inFlight: 0,
      retired: false,
      closed: false,
      handleClientError(err: Error) {
        if (resumingRequests.size > 0 && err.message.includes("Maximum reconnection attempts")) {
          for (const reqId of [...resumingRequests]) {
            failDroppedRequest(reqId, err);
          }
        }
      },
      takeDroppedStreamError,
    };
    return upstream;
  }

  if (profile.command === undefined) {
    throw new Error(`Profile "${name}" must specify either "command" or "url".`);
  }
  const command = profile.command;
  const transport = new StdioClientTransport({
    command,
    args: expanded.args,
    // Only a safe default environment plus explicitly configured variables.
    env: { ...getDefaultEnvironment(), ...expanded.env },
    stderr: "pipe",
  });
  let stderrBuf = "";
  const stderrStream = transport.stderr;
  if (stderrStream) {
    stderrStream.on("data", (chunk: Buffer | string) => {
      const str = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      stderrBuf += str;
      if (stderrBuf.length > 8192) {
        stderrBuf = stderrBuf.slice(-8192);
      }
    });
  }

  const client = new Client({ name: "simple-mcp", version });

  const formatLaunchFailure = async (err: unknown, timedOut: boolean): Promise<Error> => {
    // Allow any final stderr chunk from a dying child to flush.
    if (stderrBuf.length === 0) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const rawMsg = err instanceof Error ? err.message : String(err);
    const redactedMsg = redactEnvValues(rawMsg, expanded.envValues);
    const output = tailLines(redactEnvValues(stderrBuf, expanded.envValues));

    if (!opts?.configPath || !opts?.serverName) {
      return new Error(output ? `${redactedMsg}\n${output}` : redactedMsg);
    }

    const line = findTomlLine(opts.rawText, {
      server: opts.serverName,
      profile: name,
      field: "command",
    });

    if (timedOut) {
      return setupFailure(
        launchTimeoutError({
          configPath: opts.configPath,
          server: opts.serverName,
          profile: name,
          timeoutMs: opts.startTimeoutMs ?? 0,
          ...(output ? { output } : {}),
          ...(line !== undefined ? { line } : {}),
        }),
      );
    }

    const errno = (err as NodeJS.ErrnoException)?.code;
    if (errno === "ENOENT" || redactedMsg.includes("ENOENT")) {
      return setupFailure(
        commandNotFoundError({
          configPath: opts.configPath,
          server: opts.serverName,
          profile: name,
          command,
          ...(line !== undefined ? { line } : {}),
        }),
      );
    }

    return setupFailure(
      launchExitError({
        configPath: opts.configPath,
        server: opts.serverName,
        profile: name,
        reason: redactedMsg,
        ...(output ? { output } : {}),
        ...(line !== undefined ? { line } : {}),
      }),
    );
  };

  const upstream: LocalUpstream = {
    kind: "local",
    profile: name,
    client,
    transport,
    pid: null,
    shutdownGraceMs: graceMs,
    trackedProcesses: new Map(),
    defaultedVars: expanded.defaulted,
    resolvedSettings: expanded.resolvedSettings,
    envValues: expanded.envValues,
    inFlight: 0,
    retired: false,
    closed: false,
  };

  let timedOut = false;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let stopTracking: (() => Promise<void>) | undefined;
  try {
    try {
      const connectPromise = connectClient(client, transport, opts?.signal);
      if (opts?.onTrackedProcesses || opts?.signal) {
        stopTracking = monitorTrackedProcesses(upstream, opts.onTrackedProcesses);
      }
      const startTimeoutMs = opts?.startTimeoutMs;
      if (startTimeoutMs !== undefined && startTimeoutMs > 0) {
        await Promise.race([
          connectPromise,
          new Promise<never>((_, reject) => {
            timeout = setTimeout(() => {
              timedOut = true;
              reject(new Error(`Start timed out after ${startTimeoutMs}ms`));
            }, startTimeoutMs).unref();
          }),
        ]);
      } else {
        await connectPromise;
      }
    } finally {
      clearTimeout(timeout);
      // Drain startup sampling before publishing readiness or cleaning up a failed start.
      await stopTracking?.();
    }
  } catch (err) {
    const trackedProcesses = [...upstream.trackedProcesses].map(([pid, startTime]) => ({
      pid,
      startTime,
    }));
    await terminateProcessTree(transport.pid, () => client.close(), graceMs, { trackedProcesses });
    throw await formatLaunchFailure(err, timedOut);
  }

  upstream.pid = transport.pid;
  await refreshTrackedProcesses(upstream);
  return upstream;
}
