import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import {
  readCachedTools,
  type SearchCandidate,
  searchCatalog,
  validateToolArguments,
} from "../catalog/catalog.js";
import type { Config } from "../config/config.js";
import { version } from "../version.js";
import { createServerSupervisor, type ServerSupervisor } from "./supervisor.js";

const GATEWAY_TOOLS: Tool[] = [
  {
    name: "search_tools",
    description:
      "Search available tools across configured MCP servers without starting them. Always call this first to discover tools, then describe_tool before calling call_tool.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Keywords to match against tool names and descriptions (empty lists all).",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "describe_tool",
    description:
      "Get the full input schema and usage notes for a tool returned by search_tools (e.g. 'chrome.new_page').",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Namespaced tool name in the form '<server>.<tool>'.",
        },
      },
      required: ["name"],
    },
  },
  {
    name: "call_tool",
    description:
      "Invoke a namespaced tool ('<server>.<tool>') on that server's active profile. Starts the server lazily on first use.",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Namespaced tool name in the form '<server>.<tool>'.",
        },
        arguments: {
          type: "object",
          description: "Arguments matching the tool's input schema.",
        },
      },
      required: ["name"],
    },
  },
  {
    name: "use_profile",
    description:
      "Switch a server to another configured profile (if that profile allows agent selection).",
    inputSchema: {
      type: "object",
      properties: {
        server: { type: "string", description: "Logical server name." },
        profile: { type: "string", description: "Profile name to activate." },
      },
      required: ["server", "profile"],
    },
  },
  {
    name: "status",
    description: "Show active profiles, runtime state, and available profiles for all servers.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
];

export function buildInstructions(config: Config): string {
  const lines = [
    "You are connected to simple-mcp, a local MCP gateway.",
    "Workflow: call search_tools(query) to find tools, describe_tool(name) for the input schema, then call_tool(name, arguments).",
    "Configured servers:",
  ];
  for (const [name, srv] of Object.entries(config.servers)) {
    const profiles = Object.keys(srv.profiles).join(", ");
    const desc = srv.description ? `: ${srv.description}` : "";
    lines.push(`- ${name}${desc} (default: ${srv.default}; profiles: ${profiles})`);
  }
  return lines.join("\n");
}

function parseNamespacedTool(fullName: string): { serverName: string; toolName: string } {
  const dot = fullName.indexOf(".");
  if (dot <= 0 || dot === fullName.length - 1) {
    throw new Error(`Tool name "${fullName}" must be namespaced as "<server>.<tool>"`);
  }
  return { serverName: fullName.slice(0, dot), toolName: fullName.slice(dot + 1) };
}

function jsonText(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

function errorText(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

export function createGateway(config: Config) {
  const supervisors = new Map<string, ServerSupervisor>();
  for (const [name, srvConfig] of Object.entries(config.servers)) {
    supervisors.set(name, createServerSupervisor(name, srvConfig));
  }

  const instructions = buildInstructions(config);
  const server = new Server(
    { name: "simple-mcp", version },
    { capabilities: { tools: { listChanged: true } }, instructions },
  );

  function getSupervisor(name: string): ServerSupervisor {
    const sup = supervisors.get(name);
    if (!sup) {
      const known = [...supervisors.keys()].join(", ") || "(none)";
      throw new Error(`Unknown server "${name}". Known servers: ${known}`);
    }
    return sup;
  }

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: GATEWAY_TOOLS,
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    const { name, arguments: rawArgs } = req.params;
    const args = (rawArgs ?? {}) as Record<string, unknown>;

    try {
      switch (name) {
        case "search_tools": {
          const query = typeof args.query === "string" ? args.query : "";
          const candidates: SearchCandidate[] = [];
          const uncached: string[] = [];

          for (const [srvName, sup] of supervisors) {
            const { name: profName, profile } = sup.getActiveProfile();
            const tools = await readCachedTools(profile);
            if (!tools) {
              uncached.push(`${srvName}:${profName}`);
              continue;
            }
            const usage = [sup.config.usage, profile.usage].filter(Boolean).join(" ") || undefined;
            for (const tool of tools) {
              candidates.push({
                server: srvName,
                profile: profName,
                ...(sup.config.description ? { serverDescription: sup.config.description } : {}),
                ...(usage ? { usage } : {}),
                tool,
              });
            }
          }

          const results = searchCatalog(candidates, query);
          return jsonText({
            results,
            ...(uncached.length > 0 ? { uncached } : {}),
          });
        }

        case "describe_tool": {
          const fullName = typeof args.name === "string" ? args.name : "";
          const { serverName, toolName } = parseNamespacedTool(fullName);
          const sup = getSupervisor(serverName);
          const { name: profName, profile } = sup.getActiveProfile();
          const tools = await readCachedTools(profile);
          if (!tools) {
            return errorText(
              `No cached tool catalog for ${serverName}:${profName}. Run "simple-mcp index" first.`,
            );
          }
          const tool = tools.find((t) => t.name === toolName);
          if (!tool) {
            return errorText(`Tool "${fullName}" not found on active profile "${profName}".`);
          }
          const usage = [sup.config.usage, profile.usage].filter(Boolean).join(" ") || undefined;
          return jsonText({
            name: fullName,
            description: tool.description ?? "",
            inputSchema: tool.inputSchema,
            server: serverName,
            profile: profName,
            ...(usage ? { usage } : {}),
          });
        }

        case "call_tool": {
          const fullName = typeof args.name === "string" ? args.name : "";
          const { serverName, toolName } = parseNamespacedTool(fullName);
          const sup = getSupervisor(serverName);
          const toolArgs = (args.arguments ?? {}) as Record<string, unknown>;
          if (typeof toolArgs !== "object" || toolArgs === null || Array.isArray(toolArgs)) {
            return errorText(`"arguments" must be an object`);
          }

          const { profile } = sup.getActiveProfile();
          const cached = await readCachedTools(profile);
          if (cached) {
            const tool = cached.find((t) => t.name === toolName);
            if (!tool) {
              return errorText(
                `Tool "${fullName}" not found in catalog for active profile "${sup.getActiveProfile().name}".`,
              );
            }
            const errors = validateToolArguments(tool.inputSchema, toolArgs);
            if (errors.length > 0) {
              return errorText(`Invalid arguments for "${fullName}": ${errors.join("; ")}`);
            }
          }

          return await sup.callTool(toolName, toolArgs, extra.signal);
        }

        case "use_profile": {
          const serverName = typeof args.server === "string" ? args.server : "";
          const profileName = typeof args.profile === "string" ? args.profile : "";
          const sup = getSupervisor(serverName);
          const result = await sup.switchProfile(profileName, { fromAgent: true });
          await server.sendToolListChanged().catch(() => {});
          return jsonText(result);
        }

        case "status": {
          return jsonText(status());
        }

        default:
          return errorText(`Unknown gateway tool "${name}"`);
      }
    } catch (err) {
      return errorText(err instanceof Error ? err.message : String(err));
    }
  });

  function status(serverName?: string) {
    if (serverName) {
      return getSupervisor(serverName).status();
    }
    const servers: Record<string, ReturnType<ServerSupervisor["status"]>> = {};
    for (const [name, sup] of supervisors) {
      servers[name] = sup.status();
    }
    return { servers };
  }

  async function switchProfile(serverName: string, profileName: string) {
    const sup = getSupervisor(serverName);
    const result = await sup.switchProfile(profileName, { fromAgent: false });
    await server.sendToolListChanged().catch(() => {});
    return result;
  }

  return {
    server,
    instructions,
    connect: (transport: Transport) => server.connect(transport),
    status,
    switchProfile,
    close: async () => {
      await server.close().catch(() => {});
      await Promise.all([...supervisors.values()].map((s) => s.close()));
    },
  };
}

export type Gateway = ReturnType<typeof createGateway>;
