import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { type Config, cacheDir, type McpProfile } from "../config/config.js";
import {
  type ConnectOptions,
  connectUpstream,
  monitorTrackedProcesses,
  terminateUpstream,
} from "../proxy/upstream.js";
import {
  BM25SearchStrategy,
  type SearchCandidate,
  type SearchResult,
  SearchService,
  toToolDocument,
} from "../search/index.js";

export type { SearchCandidate, SearchResult };

export type CachedCatalog = {
  key: string;
  updatedAt: string;
  tools: Tool[];
};

/** Deterministic hash of a profile's launch definition (unexpanded). */
export function profileCacheKey(profile: McpProfile): string {
  if (profile.url !== undefined) {
    const sortedHeaders = profile.headers
      ? Object.fromEntries(Object.entries(profile.headers).sort(([a], [b]) => a.localeCompare(b)))
      : undefined;
    const payload = JSON.stringify({
      url: profile.url,
      headers: sortedHeaders,
    });
    return createHash("sha256").update(payload).digest("hex").slice(0, 16);
  }
  const sortedEnv = profile.env
    ? Object.fromEntries(Object.entries(profile.env).sort(([a], [b]) => a.localeCompare(b)))
    : undefined;
  const payload = JSON.stringify({
    command: profile.command,
    args: profile.args ?? [],
    env: sortedEnv,
  });
  return createHash("sha256").update(payload).digest("hex").slice(0, 16);
}

export function cacheFilePath(profile: McpProfile): string {
  return join(cacheDir(), `${profileCacheKey(profile)}.json`);
}

export async function readCachedTools(profile: McpProfile): Promise<Tool[] | null> {
  try {
    const raw = await readFile(cacheFilePath(profile), "utf8");
    const parsed = JSON.parse(raw) as CachedCatalog;
    if (!Array.isArray(parsed.tools)) return null;
    return parsed.tools;
  } catch {
    return null;
  }
}

export async function writeCachedTools(profile: McpProfile, tools: Tool[]): Promise<void> {
  const dir = cacheDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const entry: CachedCatalog = {
    key: profileCacheKey(profile),
    updatedAt: new Date().toISOString(),
    tools,
  };
  await writeFile(cacheFilePath(profile), `${JSON.stringify(entry, null, 2)}\n`, {
    mode: 0o600,
  });
}

export async function indexProfile(
  name: string,
  profile: McpProfile,
  connectOpts?: ConnectOptions,
): Promise<Tool[]> {
  const upstream = await connectUpstream(name, profile, connectOpts);
  const report = connectOpts?.onTrackedProcesses;
  const stopTracking =
    upstream.kind === "local" && report ? monitorTrackedProcesses(upstream, report) : undefined;
  try {
    const signal = connectOpts?.signal;
    const { tools } = await upstream.client.listTools(undefined, signal ? { signal } : undefined);
    signal?.throwIfAborted();
    await writeCachedTools(profile, tools);
    return tools;
  } finally {
    await stopTracking?.();
    await terminateUpstream(upstream);
  }
}

export type IndexSummary = {
  server: string;
  profile: string;
  toolCount: number;
};

export async function indexConfig(
  config: Config,
  serverFilter?: string,
  envLayers?: { repoEnv?: Record<string, string>; globalEnv?: Record<string, string> },
): Promise<IndexSummary[]> {
  const serverNames = serverFilter ? [serverFilter] : Object.keys(config.servers);
  const results: IndexSummary[] = [];
  for (const serverName of serverNames) {
    const server = config.servers[serverName];
    if (!server) {
      throw new Error(`Unknown server "${serverName}"`);
    }
    for (const [profileName, profile] of Object.entries(server.profiles)) {
      const tools = await indexProfile(profileName, profile, {
        ...(server.settings ? { settings: server.settings } : {}),
        ...(envLayers?.repoEnv ? { repoEnv: envLayers.repoEnv } : {}),
        ...(envLayers?.globalEnv ? { globalEnv: envLayers.globalEnv } : {}),
      });
      results.push({ server: serverName, profile: profileName, toolCount: tools.length });
    }
  }
  return results;
}

const defaultCatalogSearch = new SearchService(new BM25SearchStrategy());

/** Ranked search across tool names, descriptions, schema parameters, and server metadata. */
export function searchCatalog(candidates: SearchCandidate[], query: string): SearchResult[] {
  const docs = candidates.map(toToolDocument);
  const limit = Math.max(1, docs.length);
  return defaultCatalogSearch.search(docs, query, { limit }).results;
}

type JsonSchema = {
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  enum?: unknown[];
  additionalProperties?: boolean | JsonSchema;
};

/**
 * Lightweight JSON Schema validation for MCP tool arguments.
 * Returns an array of human-readable error strings (empty if valid).
 */
export function validateToolArguments(
  schema: Tool["inputSchema"] | undefined,
  args: Record<string, unknown>,
): string[] {
  if (!schema) return [];
  const s = schema as JsonSchema;
  const errors: string[] = [];

  if (Array.isArray(s.required)) {
    for (const key of s.required) {
      if (!(key in args) || args[key] === undefined) {
        errors.push(`Missing required argument "${key}"`);
      }
    }
  }

  const props = s.properties ?? {};
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined) continue;
    const propSchema = props[key];
    if (!propSchema) {
      if (s.additionalProperties === false) {
        errors.push(`Unexpected argument "${key}"`);
      }
      continue;
    }
    const err = checkValueType(key, value, propSchema);
    if (err) errors.push(err);
  }

  return errors;
}

function checkValueType(key: string, value: unknown, schema: JsonSchema): string | null {
  if (schema.enum && !schema.enum.includes(value)) {
    return `Argument "${key}" must be one of: ${schema.enum.map((v) => JSON.stringify(v)).join(", ")}`;
  }
  if (!schema.type) return null;
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  const ok = types.some((t) => matchesType(value, t));
  if (!ok) {
    return `Argument "${key}" expected ${types.join(" | ")}, got ${describeType(value)}`;
  }
  return null;
}

function matchesType(value: unknown, type: string): boolean {
  switch (type) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && !Number.isNaN(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    case "array":
      return Array.isArray(value);
    case "object":
      return typeof value === "object" && value !== null && !Array.isArray(value);
    default:
      return true;
  }
}

function describeType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}
