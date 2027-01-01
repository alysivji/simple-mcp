import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { SearchCandidate, ToolDocument } from "./types.js";

type SchemaNode = {
  description?: unknown;
  properties?: Record<string, SchemaNode>;
  items?: SchemaNode | SchemaNode[];
  anyOf?: SchemaNode[];
  oneOf?: SchemaNode[];
  allOf?: SchemaNode[];
};

const DEFAULT_MAX_SCHEMA_DEPTH = 4;

/**
 * Extracts flattened parameter names and descriptions from a JSON Schema,
 * walking nested object properties, array items, and union branches up to maxDepth.
 */
export function extractSchemaMetadata(
  schema: Tool["inputSchema"] | undefined,
  maxDepth = DEFAULT_MAX_SCHEMA_DEPTH,
): { parameterNames: string; parameterDescriptions: string } {
  if (!schema || typeof schema !== "object") {
    return { parameterNames: "", parameterDescriptions: "" };
  }

  const names = new Set<string>();
  const descriptions = new Set<string>();

  function visit(node: SchemaNode | undefined, depth: number): void {
    if (!node || typeof node !== "object" || depth > maxDepth) return;

    if (node.properties && typeof node.properties === "object") {
      for (const [propName, propSchema] of Object.entries(node.properties)) {
        if (propName) names.add(propName);
        if (propSchema && typeof propSchema === "object") {
          if (typeof propSchema.description === "string" && propSchema.description.trim()) {
            descriptions.add(propSchema.description.trim());
          }
          visit(propSchema, depth + 1);
        }
      }
    }

    if (node.items) {
      if (Array.isArray(node.items)) {
        for (const item of node.items) {
          visit(item, depth + 1);
        }
      } else {
        visit(node.items, depth + 1);
      }
    }

    for (const branchKey of ["anyOf", "oneOf", "allOf"] as const) {
      const branches = node[branchKey];
      if (Array.isArray(branches)) {
        for (const branch of branches) {
          visit(branch, depth + 1);
        }
      }
    }
  }

  visit(schema as SchemaNode, 0);

  return {
    parameterNames: [...names].join(" "),
    parameterDescriptions: [...descriptions].join(" "),
  };
}

/** Converts a catalog SearchCandidate into a normalized ToolDocument. */
export function toToolDocument(candidate: SearchCandidate): ToolDocument {
  const { parameterNames, parameterDescriptions } = extractSchemaMetadata(
    candidate.tool.inputSchema,
  );
  return {
    id: `${candidate.server}.${candidate.tool.name}`,
    toolName: candidate.tool.name,
    server: candidate.server,
    profile: candidate.profile,
    description: candidate.tool.description ?? "",
    serverDescription: candidate.serverDescription ?? "",
    parameterNames,
    parameterDescriptions,
    ...(candidate.usage ? { usage: candidate.usage } : {}),
  };
}
