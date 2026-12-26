// Second deterministic upstream: typed arguments + profile tag + PID reporting.
// Usage: node math-server.ts <profileId>
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const [profileId = "default"] = process.argv.slice(2);

const server = new McpServer({ name: "math-fixture", version: "0.0.0" });
server.registerTool(
  "add",
  {
    description: "Add two numbers together",
    inputSchema: {
      a: z.number().describe("First operand"),
      b: z.number().describe("Second operand"),
    },
  },
  async ({ a, b }) => ({
    content: [{ type: "text", text: `${profileId}:${a + b}` }],
  }),
);
server.registerTool("pid", { description: "Return the math server PID" }, async () => ({
  content: [{ type: "text", text: String(process.pid) }],
}));
await server.connect(new StdioServerTransport());
