import MiniSearch from "minisearch";
import { getSynonyms, STOP_WORDS, stem, tokenize } from "./text.js";
import type { RankedMatch, SearchStrategy, ToolDocument } from "./types.js";

const INDEXED_FIELDS = [
  "id",
  "toolName",
  "description",
  "server",
  "serverDescription",
  "parameterNames",
  "parameterDescriptions",
] as const;

const FIELD_BOOSTS: Record<(typeof INDEXED_FIELDS)[number], number> = {
  toolName: 6,
  id: 5,
  description: 3,
  server: 2.5,
  parameterNames: 1.8,
  serverDescription: 1.2,
  parameterDescriptions: 1.0,
};

function processIndexTerm(term: string): string | null {
  if (STOP_WORDS.has(term)) return null;
  return stem(term);
}

function createIndex(documents: readonly ToolDocument[]): MiniSearch<ToolDocument> {
  const index = new MiniSearch<ToolDocument>({
    idField: "id",
    fields: [...INDEXED_FIELDS],
    tokenize,
    processTerm: processIndexTerm,
    searchOptions: {
      boost: FIELD_BOOSTS,
      prefix: (term) => term.length >= 3,
      fuzzy: (term) => (term.length >= 5 ? 0.2 : false),
      combineWith: "OR",
    },
  });
  index.addAll(documents);
  return index;
}

/**
 * BM25 search strategy backed by MiniSearch.
 * Supports field weighting, stemming, prefix/fuzzy matching, and lightweight synonym expansion.
 */
export class BM25SearchStrategy implements SearchStrategy {
  readonly name = "bm25";

  private cachedDocs: readonly ToolDocument[] | null = null;
  private cachedIndex: MiniSearch<ToolDocument> | null = null;

  private getIndex(documents: readonly ToolDocument[]): MiniSearch<ToolDocument> {
    if (this.cachedDocs === documents && this.cachedIndex) {
      return this.cachedIndex;
    }
    const index = createIndex(documents);
    this.cachedDocs = documents;
    this.cachedIndex = index;
    return index;
  }

  rank(documents: readonly ToolDocument[], normalizedQuery: string): RankedMatch[] {
    if (!normalizedQuery || documents.length === 0) return [];

    const index = this.getIndex(documents);
    const primaryResults = index.search(normalizedQuery);

    const scoreMap = new Map<string, number>();
    for (const hit of primaryResults) {
      scoreMap.set(String(hit.id), hit.score);
    }

    // Expand query with synonyms at a discounted weight so exact/stemmed matches
    // always outrank synonym-only matches while preserving recall on everyday phrasing.
    const tokens = tokenize(normalizedQuery).filter((t) => !STOP_WORDS.has(t));
    const synonymTerms = new Set<string>();
    for (const token of tokens) {
      for (const syn of getSynonyms(token)) {
        if (!tokens.includes(syn)) {
          synonymTerms.add(syn);
        }
      }
    }

    if (synonymTerms.size > 0) {
      const synQuery = [...synonymTerms].join(" ");
      const synResults = index.search(synQuery, {
        fuzzy: false,
      });
      for (const hit of synResults) {
        const id = String(hit.id);
        const existing = scoreMap.get(id) ?? 0;
        scoreMap.set(id, existing + hit.score * 0.45);
      }
    }

    const matches: RankedMatch[] = [];
    for (const [id, score] of scoreMap) {
      if (score > 0) {
        matches.push({ id, score });
      }
    }
    return matches;
  }
}
