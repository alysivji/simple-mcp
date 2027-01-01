import type { Tool } from "@modelcontextprotocol/sdk/types.js";

/** Input candidate representing a tool on a server's active profile. */
export type SearchCandidate = {
  server: string;
  profile: string;
  serverDescription?: string;
  usage?: string;
  tool: Tool;
};

/** Normalized searchable representation of an MCP tool. */
export type ToolDocument = {
  /** Namespaced tool identifier: "<server>.<tool>". */
  id: string;
  /** Unqualified tool name. */
  toolName: string;
  /** Logical server name. */
  server: string;
  /** Active profile name. */
  profile: string;
  /** Tool description. */
  description: string;
  /** Server description. */
  serverDescription: string;
  /** Flattened parameter names extracted from inputSchema (including nested). */
  parameterNames: string;
  /** Flattened parameter descriptions extracted from inputSchema (including nested). */
  parameterDescriptions: string;
  /** Optional usage guidance returned in compact search results. */
  usage?: string;
};

/** Strategy ranking output for a single document. */
export type RankedMatch = {
  id: string;
  score: number;
};

/** Strategy interface for relevance ranking of tool documents. */
export interface SearchStrategy {
  readonly name: string;
  rank(documents: readonly ToolDocument[], normalizedQuery: string): RankedMatch[];
}

/** Compact search result returned to the gateway and agent. */
export type SearchResult = {
  name: string;
  description: string;
  server: string;
  profile: string;
  usage?: string;
};

/** Options for SearchService.search(). */
export type SearchOptions = {
  server?: string;
  limit?: number;
};

/** Bounded search response produced by SearchService. */
export type SearchResponse = {
  results: SearchResult[];
  totalMatches: number;
  truncated: boolean;
};
