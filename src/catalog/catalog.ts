import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { type Config, cacheDir, type Profile } from "../config/config.js";
import { type ConnectOptions, connectUpstream, terminateUpstream } from "../proxy/upstream.js";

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

/** Deterministic hash of a profile's launch definition (unexpanded). */
export function profileCacheKey(profile: Profile): string {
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

export async function indexProfile(
  name: string,
  profile: Profile,
  connectOpts?: ConnectOptions,
): Promise<Tool[]> {
  const upstream = await connectUpstream(name, profile, connectOpts);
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

export type SearchCandidate = {
  server: string;
  profile: string;
  serverDescription?: string;
  usage?: string;
  tool: Tool;
};

const STOP_WORDS = new Set([
  "a",
  "an",
  "the",
  "to",
  "of",
  "in",
  "on",
  "for",
  "with",
  "and",
  "or",
  "is",
  "are",
  "be",
  "by",
  "at",
  "from",
  "as",
  "it",
  "its",
  "this",
  "that",
  "my",
  "me",
  "i",
  "into",
  "about",
  "some",
  "any",
  "do",
  "does",
  "can",
  "how",
  "what",
]);

const SYNONYMS: Record<string, readonly string[]> = {
  open: ["new", "create", "launch", "start", "navigate"],
  new: ["open", "create"],
  create: ["new", "open"],
  web: ["browser", "url", "http", "site"],
  browser: ["web", "chrome", "page"],
  page: ["tab"],
  tab: ["page"],
  close: ["delete", "remove", "stop"],
  delete: ["remove", "close"],
  remove: ["delete", "close"],
  find: ["search", "list", "query"],
  search: ["find", "list", "query"],
  show: ["get", "read", "view", "list"],
  status: ["state", "health", "resource"],
  log: ["output", "console"],
  screenshot: ["snapshot", "capture", "image"],
  click: ["press", "tap"],
  type: ["fill", "input", "write"],
};

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function stem(token: string): string {
  if (token.length <= 3) return token;
  if (token.endsWith("ies") && token.length > 4) return `${token.slice(0, -3)}y`;
  if (token.endsWith("ing") && token.length > 5) return token.slice(0, -3);
  if (token.endsWith("ed") && token.length > 4) return token.slice(0, -2);
  if (token.endsWith("es") && token.length > 4) return token.slice(0, -2);
  if (token.endsWith("s") && !token.endsWith("ss") && token.length > 3) return token.slice(0, -1);
  return token;
}

function scoreTermInTokens(
  term: string,
  termStem: string,
  synonyms: readonly string[],
  tokens: string[],
  stems: string[],
  weights: { exact: number; prefix: number; synonym: number },
): number {
  let best = 0;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i] ?? "";
    const tokStem = stems[i] ?? "";
    if (tok === term) {
      return weights.exact;
    }
    if (tokStem === termStem || (term.length >= 3 && tok.startsWith(term))) {
      best = Math.max(best, weights.prefix);
    }
  }
  if (best > 0 || synonyms.length === 0) return best;
  for (const syn of synonyms) {
    const synStem = stem(syn);
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i] === syn || stems[i] === synStem) {
        return weights.synonym;
      }
    }
  }
  return 0;
}

/** Ranked keyword search across tool names, descriptions, and server metadata. */
export function searchCatalog(candidates: SearchCandidate[], query: string): SearchResult[] {
  const rawQuery = query.trim().toLowerCase();
  if (!rawQuery) {
    return candidates.map((c) => ({
      name: `${c.server}.${c.tool.name}`,
      description: c.tool.description ?? "",
      server: c.server,
      profile: c.profile,
      ...(c.usage ? { usage: c.usage } : {}),
    }));
  }

  const allTokens = tokenize(rawQuery);
  const filtered = allTokens.filter((t) => !STOP_WORDS.has(t));
  const terms = filtered.length > 0 ? filtered : allTokens;
  if (terms.length === 0) return [];

  const termData = terms.map((term) => {
    const termStem = stem(term);
    const synonyms = SYNONYMS[term] ?? SYNONYMS[termStem] ?? [];
    return { term, termStem, synonyms };
  });

  const scored: { result: SearchResult; score: number }[] = [];
  for (const c of candidates) {
    const fullName = `${c.server}.${c.tool.name}`;
    const fullNameLower = fullName.toLowerCase();
    const toolNameLower = c.tool.name.toLowerCase();

    let nameBonus = 0;
    if (fullNameLower === rawQuery) {
      nameBonus = 1000;
    } else if (toolNameLower === rawQuery) {
      nameBonus = 800;
    } else if (fullNameLower.includes(rawQuery)) {
      nameBonus = 200;
    }

    const toolTokens = tokenize(c.tool.name);
    const toolStems = toolTokens.map(stem);
    const serverTokens = tokenize(c.server);
    const serverStems = serverTokens.map(stem);
    const descTokens = tokenize(c.tool.description ?? "");
    const descStems = descTokens.map(stem);
    const serverDescTokens = tokenize(c.serverDescription ?? "");
    const serverDescStems = serverDescTokens.map(stem);

    let termScoreSum = 0;
    let matchedTerms = 0;

    for (const { term, termStem, synonyms } of termData) {
      const sTool = scoreTermInTokens(term, termStem, synonyms, toolTokens, toolStems, {
        exact: 30,
        prefix: 20,
        synonym: 14,
      });
      const sServer = scoreTermInTokens(term, termStem, synonyms, serverTokens, serverStems, {
        exact: 20,
        prefix: 14,
        synonym: 10,
      });
      const sDesc = scoreTermInTokens(term, termStem, synonyms, descTokens, descStems, {
        exact: 12,
        prefix: 8,
        synonym: 5,
      });
      const sServerDesc = scoreTermInTokens(
        term,
        termStem,
        synonyms,
        serverDescTokens,
        serverDescStems,
        {
          exact: 6,
          prefix: 4,
          synonym: 3,
        },
      );

      const bestForTerm = Math.max(sTool, sServer, sDesc, sServerDesc);
      if (bestForTerm > 0) {
        matchedTerms++;
        // Combine primary match with secondary field matches for better tie-breaking.
        termScoreSum += bestForTerm + (sTool + sServer + sDesc + sServerDesc - bestForTerm) * 0.25;
      }
    }

    const coverage = matchedTerms / termData.length;
    const totalScore = nameBonus + termScoreSum * coverage;

    if (totalScore > 0) {
      scored.push({
        score: totalScore,
        result: {
          name: fullName,
          description: c.tool.description ?? "",
          server: c.server,
          profile: c.profile,
          ...(c.usage ? { usage: c.usage } : {}),
        },
      });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.result.name.localeCompare(b.result.name));
  return scored.map((s) => s.result);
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
