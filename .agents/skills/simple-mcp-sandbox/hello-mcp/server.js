#!/usr/bin/env node
// Hello-world MCP server. Usage: hello-mcp <profile>
// The profile name is echoed in every reply so profile switches are visible.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const [profile = "default"] = process.argv.slice(2);
const server = new McpServer({ name: "hello-mcp", version: "0.0.0" });
server.registerTool(
  "greet",
  { description: "Say hello to someone", inputSchema: { name: z.string().describe("Who to greet") } },
  async ({ name }) => ({ content: [{ type: "text", text: `hello ${name} from ${profile}` }] }),
);
await server.connect(new StdioServerTransport());
