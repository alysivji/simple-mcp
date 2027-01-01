# ADR 008: Strategy-based tool search with BM25 (MiniSearch)

**Status:** accepted.

## Context

`simple-mcp` exposes `search_tools`, `describe_tool`, and `call_tool` over an on-disk tool catalog so agents can discover tools across configured MCP servers without starting upstreams or loading every tool's full JSON schema into context ([ADR 003](003-gateway-with-tool-search.md)).

The initial search implementation in `src/catalog/catalog.ts` used a hand-written keyword scorer with fixed weights, stemming, synonyms, and query coverage. It had three limitations:

1. **Tight coupling.** Query normalization, exact-match handling, ranking, and result formatting lived in a single function, making it hard to experiment with or benchmark alternative ranking algorithms.
2. **Limited metadata coverage.** Input-schema parameter names and descriptions (including nested properties) were not indexed, even though users often search by parameter concepts (e.g., `buffers`, `resourceTypes`, `reviewers`).
3. **Unbounded context consumption.** `search_tools` defaulted to 10 results (max 50) and did not support filtering to a specific server.

## Decision

### Strategy pattern with composition

Introduce a standalone `src/search/` module decoupled from the gateway, actor supervisors, filesystem, and MCP transports:

- **`ToolDocument`**: normalized searchable representation of an MCP tool (`id`, `toolName`, `server`, `profile`, `description`, `serverDescription`, `parameterNames`, `parameterDescriptions`, optional `usage`).
- **`SearchStrategy`**: interface (`rank(documents, normalizedQuery) -> RankedMatch[]`) owning relevance ranking only.
- **`KeywordSearchStrategy`**: preserves the baseline keyword algorithm (field weights, stemming, synonyms, exact-name boosting, query coverage) extended with parameter fields.
- **`BM25SearchStrategy`**: implements BM25 ranking using `minisearch` with field boosts (`toolName: 6`, `id: 5`, `description: 3`, `server: 2.5`, `parameterNames: 1.8`, `serverDescription: 1.2`, `parameterDescriptions: 1.0`), camelCase + punctuation tokenization, stemming, stop-word filtering, prefix/fuzzy matching, and discounted synonym expansion.
- **`SearchService`**: composed with a `SearchStrategy`, owning query normalization, optional `server` filtering, exact namespaced and unqualified tool-name prioritization, deterministic tie-breaking (`exactTier`, `score`, `id.localeCompare`), result limits (default `5`, max `20`), and compact result formatting (omitting `inputSchema` and indexed parameter metadata).

### Gateway integration

Extend `search_tools` with:
- `query` (required string)
- `server` (optional logical server name filter)
- `limit` (optional integer, default `5`, capped at `20`)

Full tool schemas remain available only through `describe_tool`. Search continues to operate exclusively over the on-disk cached catalog without starting upstream servers, preserving active-profile semantics, live config reloads, indexing status, and setup-error reporting.

### Recommended default strategy: `BM25SearchStrategy`

Both strategies were evaluated against the same deterministic fixture suite (`test/eval/search-fixtures.ts`, `test/eval/search-eval.ts`) covering 31 tools across 6 servers (`chrome`, `github`, `postgres`, `slack`, `tilt`, `fs`) and 32 queries across 9 categories (exact names, multi-word tasks, synonyms, similar tools, ambiguous queries, cross-server, server-specific, parameter metadata, and no-match queries):

| Strategy | Recall@1 | Recall@5 | MRR | No-Match Acc | Avg Latency (ms) | P95 Latency (ms) | Avg Response (bytes) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `keyword` | 100.0% | 100.0% | 1.000 | 100.0% | 0.159 | 0.275 | 643 |
| `bm25` | 100.0% | 100.0% | 1.000 | 100.0% | 0.099 | 0.472 | 638 |

`BM25SearchStrategy` is selected as the default because:
1. It matches the baseline's 100% Recall@1, 100% Recall@5, 1.000 MRR, and 100% no-match accuracy, preserving all existing successful search behaviors.
2. Its inverted index delivers ~38% lower average query latency (0.099 ms vs 0.159 ms) and scales sub-linearly as catalogs grow.
3. BM25 IDF weighting naturally down-weights ubiquitous terms (`page`, `list`, `get`, `query`) and adds typo tolerance for longer terms while remaining lightweight, local, and provider-independent (no embeddings or external services).

## Non-goals (deferred)

- Embeddings, vector databases, or external search services.
- Dynamic strategy selection or hybrid ranking.
- Exposing strategy selection to the consuming agent.
