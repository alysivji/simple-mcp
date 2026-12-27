import { describe, expect, it } from "vitest";
import { type SearchCandidate, searchCatalog } from "../src/catalog/catalog.js";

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
