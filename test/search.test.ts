import { describe, expect, it } from "vitest";
import { type SearchCandidate, searchCatalog } from "../src/catalog/catalog.js";
import {
  BM25SearchStrategy,
  DEFAULT_SEARCH_LIMIT,
  extractSchemaMetadata,
  KeywordSearchStrategy,
  MAX_SEARCH_LIMIT,
  SearchService,
  type SearchStrategy,
  toToolDocument,
} from "../src/search/index.js";

const FIXTURE_CANDIDATES: SearchCandidate[] = [
  {
    server: "chrome",
    profile: "headless",
    serverDescription: "Browser automation",
    tool: {
      name: "new_page",
      description: "Creates a new page",
      inputSchema: { type: "object" },
    },
  },
  {
    server: "chrome",
    profile: "headless",
    serverDescription: "Browser automation",
    tool: {
      name: "navigate_page",
      description: "Navigates the currently selected page to a URL.",
      inputSchema: { type: "object" },
    },
  },
  {
    server: "chrome",
    profile: "headless",
    serverDescription: "Browser automation",
    tool: {
      name: "list_pages",
      description: "Get a list of pages open in the browser.",
      inputSchema: { type: "object" },
    },
  },
  {
    server: "chrome",
    profile: "headless",
    serverDescription: "Browser automation",
    tool: {
      name: "close_page",
      description: "Closes the page by its index. The last open page cannot be closed.",
      inputSchema: { type: "object" },
    },
  },
  {
    server: "chrome",
    profile: "headless",
    serverDescription: "Browser automation",
    tool: {
      name: "select_page",
      description: "Select a page as a context for future tool calls.",
      inputSchema: { type: "object" },
    },
  },
  {
    server: "chrome",
    profile: "headless",
    serverDescription: "Browser automation",
    tool: {
      name: "take_screenshot",
      description: "Take a screenshot of the page or element.",
      inputSchema: { type: "object" },
    },
  },
  {
    server: "chrome",
    profile: "headless",
    serverDescription: "Browser automation",
    tool: {
      name: "click",
      description: "Clicks on the provided element",
      inputSchema: { type: "object" },
    },
  },
  {
    server: "tilt",
    profile: "local",
    serverDescription: "Local dev environment: service status and logs",
    tool: {
      name: "tilt_get_resources",
      description: "List Tilt resources and their current status",
      inputSchema: { type: "object" },
    },
  },
  {
    server: "tilt",
    profile: "local",
    serverDescription: "Local dev environment: service status and logs",
    tool: {
      name: "tilt_logs",
      description: "Fetch logs for a Tilt resource",
      inputSchema: { type: "object" },
    },
  },
];

describe("searchCatalog", () => {
  it("returns chrome.new_page in the first three results for 'open a web page'", () => {
    const results = searchCatalog(FIXTURE_CANDIDATES, "open a web page");
    const top3 = results.slice(0, 3).map((r) => r.name);
    expect(top3).toContain("chrome.new_page");
  });

  it("ranks exact full names and exact tool names first", () => {
    const byFullName = searchCatalog(FIXTURE_CANDIDATES, "chrome.new_page");
    expect(byFullName[0]?.name).toBe("chrome.new_page");

    const byToolName = searchCatalog(FIXTURE_CANDIDATES, "navigate_page");
    expect(byToolName[0]?.name).toBe("chrome.navigate_page");

    const byTiltName = searchCatalog(FIXTURE_CANDIDATES, "tilt.tilt_logs");
    expect(byTiltName[0]?.name).toBe("tilt.tilt_logs");
  });

  it("handles everyday phrases for Tilt and Chrome", () => {
    const status = searchCatalog(FIXTURE_CANDIDATES, "check tilt status");
    expect(status[0]?.name).toBe("tilt.tilt_get_resources");

    const logs = searchCatalog(FIXTURE_CANDIDATES, "service logs");
    expect(logs[0]?.name).toBe("tilt.tilt_logs");

    const shot = searchCatalog(FIXTURE_CANDIDATES, "take a screenshot");
    expect(shot[0]?.name).toBe("chrome.take_screenshot");
  });

  it("returns nothing for nonsense queries", () => {
    expect(searchCatalog(FIXTURE_CANDIDATES, "xyzzy frobnicate quux")).toEqual([]);
  });

  it("returns all candidates for an empty query", () => {
    expect(searchCatalog(FIXTURE_CANDIDATES, "")).toHaveLength(FIXTURE_CANDIDATES.length);
  });
});

describe("extractSchemaMetadata", () => {
  it("extracts nested object, array item, and union parameter names and descriptions", () => {
    const meta = extractSchemaMetadata({
      type: "object",
      properties: {
        sql: { type: "string", description: "SQL statement to explain" },
        options: {
          type: "object",
          description: "Execution options",
          properties: {
            analyze: { type: "boolean", description: "Run query and record timings" },
            buffers: { type: "boolean", description: "Include shared buffer statistics" },
          },
        },
        filters: {
          type: "array",
          items: {
            type: "object",
            properties: {
              field: { type: "string", description: "Column name to filter" },
            },
          },
        },
      },
    });

    expect(meta.parameterNames).toContain("sql");
    expect(meta.parameterNames).toContain("options");
    expect(meta.parameterNames).toContain("analyze");
    expect(meta.parameterNames).toContain("buffers");
    expect(meta.parameterNames).toContain("field");
    expect(meta.parameterDescriptions).toContain("Include shared buffer statistics");
    expect(meta.parameterDescriptions).toContain("Column name to filter");
  });
});

describe.each<[string, () => SearchStrategy]>([
  ["KeywordSearchStrategy", () => new KeywordSearchStrategy()],
  ["BM25SearchStrategy", () => new BM25SearchStrategy()],
])("SearchService with %s", (_label, makeStrategy) => {
  const docs = FIXTURE_CANDIDATES.map(toToolDocument);

  it("defaults limit to 5 and caps limit at 20", () => {
    const service = new SearchService(makeStrategy());
    const manyDocs = Array.from({ length: 25 }, (_, i) =>
      toToolDocument({
        server: "chrome",
        profile: "headless",
        tool: {
          name: `action_${String(i + 1).padStart(2, "0")}`,
          description: `Browser action ${i + 1}`,
          inputSchema: { type: "object" },
        },
      }),
    );

    const def = service.search(manyDocs, "browser");
    expect(def.results).toHaveLength(DEFAULT_SEARCH_LIMIT);
    expect(def.totalMatches).toBe(25);
    expect(def.truncated).toBe(true);

    const capped = service.search(manyDocs, "browser", { limit: 100 });
    expect(capped.results).toHaveLength(MAX_SEARCH_LIMIT);
    expect(capped.totalMatches).toBe(25);
    expect(capped.truncated).toBe(true);

    const minClamped = service.search(manyDocs, "browser", { limit: 0 });
    expect(minClamped.results).toHaveLength(1);
  });

  it("handles empty queries deterministically and respects limit and server filter", () => {
    const service = new SearchService(makeStrategy());
    const all = service.search(docs, "   ", { limit: 5 });
    expect(all.results).toHaveLength(5);
    expect(all.totalMatches).toBe(docs.length);
    expect(all.truncated).toBe(true);
    expect(all.results.map((r) => r.name)).toEqual(
      [...docs]
        .map((d) => d.id)
        .sort((a, b) => a.localeCompare(b))
        .slice(0, 5),
    );

    const tiltOnly = service.search(docs, "", { server: "tilt" });
    expect(tiltOnly.results.map((r) => r.name)).toEqual([
      "tilt.tilt_get_resources",
      "tilt.tilt_logs",
    ]);
    expect(tiltOnly.truncated).toBe(false);
  });

  it("handles ambiguous unqualified tool names with deterministic tie-breaking", () => {
    const service = new SearchService(makeStrategy());
    const ambiguousDocs = [
      toToolDocument({
        server: "zeta",
        profile: "default",
        tool: {
          name: "list_items",
          description: "List items in zeta",
          inputSchema: { type: "object" },
        },
      }),
      toToolDocument({
        server: "alpha",
        profile: "default",
        tool: {
          name: "list_items",
          description: "List items in alpha",
          inputSchema: { type: "object" },
        },
      }),
      toToolDocument({
        server: "alpha",
        profile: "default",
        tool: {
          name: "get_item",
          description: "Get a single item",
          inputSchema: { type: "object" },
        },
      }),
    ];

    const unqualified = service.search(ambiguousDocs, "list_items");
    expect(unqualified.results.slice(0, 2).map((r) => r.name)).toEqual([
      "alpha.list_items",
      "zeta.list_items",
    ]);

    const exactNamespaced = service.search(ambiguousDocs, "zeta.list_items");
    expect(exactNamespaced.results[0]?.name).toBe("zeta.list_items");
  });

  it("returns empty results for queries with no meaningful matches", () => {
    const service = new SearchService(makeStrategy());
    const res = service.search(docs, "xyzzy frobnicate quux");
    expect(res).toEqual({ results: [], totalMatches: 0, truncated: false });
  });

  it("indexes schema parameter metadata without returning it in compact results", () => {
    const service = new SearchService(makeStrategy());
    const schemaDocs = [
      toToolDocument({
        server: "postgres",
        profile: "readonly",
        tool: {
          name: "explain_query",
          description: "Show execution plan",
          inputSchema: {
            type: "object",
            properties: {
              options: {
                type: "object",
                properties: {
                  buffers: { type: "boolean", description: "Include shared buffer usage" },
                },
              },
            },
          },
        },
      }),
    ];

    const res = service.search(schemaDocs, "shared buffer usage");
    expect(res.results).toHaveLength(1);
    expect(res.results[0]?.name).toBe("postgres.explain_query");
    expect(Object.keys(res.results[0] ?? {}).sort()).toEqual([
      "description",
      "name",
      "profile",
      "server",
    ]);
  });
});
