// Deterministic upstream: reports which profile it was started with.
// Usage: node profile-server.js <profileId> [--fail]
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

const [profileId = "unknown", flag] = process.argv.slice(2);
if (flag === "--fail") process.exit(3);

const server = new McpServer({ name: "fixture", version: "0.0.0" });
server.registerTool("whoami", { description: "Return the active profile" }, async () => ({
  content: [{ type: "text", text: profileId }],
}));
server.registerTool("slow", { description: "Wait 500ms, then return the profile" }, async () => {
  await new Promise((r) => setTimeout(r, 500));
  return { content: [{ type: "text", text: profileId }] };
});
await server.connect(new StdioServerTransport());
