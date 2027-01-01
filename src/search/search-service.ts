import type {
  SearchOptions,
  SearchResponse,
  SearchResult,
  SearchStrategy,
  ToolDocument,
} from "./types.js";

export const DEFAULT_SEARCH_LIMIT = 5;
export const MAX_SEARCH_LIMIT = 20;

/** Normalizes a raw user/agent search query. */
export function normalizeQuery(query: string): string {
  return query.trim().replace(/\s+/g, " ").toLowerCase();
}

/** Clamps a requested limit to [1, MAX_SEARCH_LIMIT], defaulting to DEFAULT_SEARCH_LIMIT. */
export function clampSearchLimit(limit: number | undefined): number {
  if (typeof limit !== "number" || !Number.isFinite(limit)) {
    return DEFAULT_SEARCH_LIMIT;
  }
  return Math.max(1, Math.min(MAX_SEARCH_LIMIT, Math.floor(limit)));
}

/** Formats a ToolDocument into a compact gateway SearchResult (without inputSchema). */
export function formatSearchResult(doc: ToolDocument): SearchResult {
  return {
    name: doc.id,
    description: doc.description,
    server: doc.server,
    profile: doc.profile,
    ...(doc.usage ? { usage: doc.usage } : {}),
  };
}

/**
 * Orchestrates tool search independently of the underlying ranking strategy.
 * Owns query normalization, exact namespaced tool matching, optional server filtering,
 * result limits, deterministic tie-breaking, and compact result formatting.
 */
export class SearchService {
  private readonly strategy: SearchStrategy;

  constructor(strategy: SearchStrategy) {
    this.strategy = strategy;
  }

  get strategyName(): string {
    return this.strategy.name;
  }

  search(
    documents: readonly ToolDocument[],
    query: string,
    options?: SearchOptions,
  ): SearchResponse {
    const serverFilter = options?.server?.trim();
    const scopedDocs = serverFilter
      ? documents.filter((doc) => doc.server === serverFilter)
      : documents;

    const limit = clampSearchLimit(options?.limit);
    const normalized = normalizeQuery(query);

    if (!normalized) {
      const sorted = [...scopedDocs].sort((a, b) => a.id.localeCompare(b.id));
      const truncated = sorted.length > limit;
      const sliced = truncated ? sorted.slice(0, limit) : sorted;
      return {
        results: sliced.map(formatSearchResult),
        totalMatches: sorted.length,
        truncated,
      };
    }

    const docById = new Map<string, ToolDocument>();
    for (const doc of scopedDocs) {
      docById.set(doc.id, doc);
    }

    const ranked = this.strategy.rank(scopedDocs, normalized);
    const scoreById = new Map<string, number>();
    for (const match of ranked) {
      if (docById.has(match.id) && match.score > 0) {
        scoreById.set(match.id, match.score);
      }
    }

    // Ensure exact namespaced tool matches and exact unqualified tool name matches
    // are always included and prioritized deterministically.
    for (const doc of scopedDocs) {
      const idLower = doc.id.toLowerCase();
      const toolLower = doc.toolName.toLowerCase();
      if (idLower === normalized || toolLower === normalized) {
        if (!scoreById.has(doc.id)) {
          scoreById.set(doc.id, 0);
        }
      }
    }

    const entries: { doc: ToolDocument; exactTier: number; score: number }[] = [];
    for (const [id, score] of scoreById) {
      const doc = docById.get(id);
      if (!doc) continue;
      const idLower = doc.id.toLowerCase();
      const toolLower = doc.toolName.toLowerCase();
      let exactTier = 0;
      if (idLower === normalized) {
        exactTier = 2;
      } else if (toolLower === normalized) {
        exactTier = 1;
      }
      entries.push({ doc, exactTier, score });
    }

    entries.sort(
      (a, b) => b.exactTier - a.exactTier || b.score - a.score || a.doc.id.localeCompare(b.doc.id),
    );

    const totalMatches = entries.length;
    const truncated = totalMatches > limit;
    const sliced = truncated ? entries.slice(0, limit) : entries;

    return {
      results: sliced.map((e) => formatSearchResult(e.doc)),
      totalMatches,
      truncated,
    };
  }
}
