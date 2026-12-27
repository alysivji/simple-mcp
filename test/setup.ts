import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

// Isolate every test run from the user's real ~/.simple-mcp/config.toml
// without breaking HOME-dependent toolchains like asdf/nvm.
const isolatedHome = mkdtempSync(join(tmpdir(), "smcp-test-home-"));
process.env.SIMPLE_MCP_HOME = isolatedHome;

afterAll(() => {
  rmSync(isolatedHome, { recursive: true, force: true });
});
