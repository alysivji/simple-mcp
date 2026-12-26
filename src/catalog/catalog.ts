import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { type Config, cacheDir, type Profile } from "../config/config.js";
import { connectUpstream, terminateUpstream } from "../proxy/upstream.js";

export type CachedCatalog = {
  key: string;
  updatedAt: string;
  tools: Tool[];
};

export type SearchResult = {
  name: string;
  description: string;
  server: string;
  profile: string;
  usage?: string;
};

/** Deterministic hash of a profile's launch definition. */
export function profileCacheKey(profile: Profile): string {
  const sortedEnv = profile.env
    ? Object.fromEntries(Object.entries(profile.env).sort(([a], [b]) => a.localeCompare(b)))
    : undefined;
  const payload = JSON.stringify({
    command: profile.command,
    args: profile.args,
    env: sortedEnv,
  });
  return createHash("sha256").update(payload).digest("hex").slice(0, 16);
}

export function cacheFilePath(profile: Profile): string {
  return join(cacheDir(), `${profileCacheKey(profile)}.json`);
}

export async function readCachedTools(profile: Profile): Promise<Tool[] | null> {
  try {
    const raw = await readFile(cacheFilePath(profile), "utf8");
    const parsed = JSON.parse(raw) as CachedCatalog;
    if (!Array.isArray(parsed.tools)) return null;
    return parsed.tools;
  } catch {
    return null;
  }
}

export async function writeCachedTools(profile: Profile, tools: Tool[]): Promise<void> {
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

export async function indexProfile(name: string, profile: Profile): Promise<Tool[]> {
  const upstream = await connectUpstream(name, profile);
  try {
    const { tools } = await upstream.client.listTools();
    await writeCachedTools(profile, tools);
    return tools;
  } finally {
    await terminateUpstream(upstream);
  }
}

export type IndexSummary = {
  server: string;
  profile: string;
  toolCount: number;
};

export async function indexConfig(config: Config, serverFilter?: string): Promise<IndexSummary[]> {
  const serverNames = serverFilter ? [serverFilter] : Object.keys(config.servers);
  const results: IndexSummary[] = [];
  for (const serverName of serverNames) {
    const server = config.servers[serverName];
    if (!server) {
      throw new Error(`Unknown server "${serverName}"`);
    }
    for (const [profileName, profile] of Object.entries(server.profiles)) {
      const tools = await indexProfile(profileName, profile);
      results.push({ server: serverName, profile: profileName, toolCount: tools.length });
    }
  }
  return results;
}

export type SearchCandidate = {
  server: string;
  profile: string;
  serverDescription?: string;
  usage?: string;
  tool: Tool;
};

/** Plain case-insensitive keyword matching across names and descriptions. */
export function searchCatalog(candidates: SearchCandidate[], query: string): SearchResult[] {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const matches: SearchResult[] = [];
  for (const c of candidates) {
    const fullName = `${c.server}.${c.tool.name}`;
    const haystack = [fullName, c.tool.description ?? "", c.serverDescription ?? ""]
      .join(" ")
      .toLowerCase();
    if (terms.length === 0 || terms.every((t) => haystack.includes(t))) {
      matches.push({
        name: fullName,
        description: c.tool.description ?? "",
        server: c.server,
        profile: c.profile,
        ...(c.usage ? { usage: c.usage } : {}),
      });
    }
  }
  return matches;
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
