import { z } from "zod";
import { ConfigSchema } from "./config.js";

export const SCHEMA_URL =
  "https://raw.githubusercontent.com/alysivji/simple-mcp/main/schema/v1.json";

export function generateConfigJsonSchema(): Record<string, unknown> {
  const generated = z.toJSONSchema(ConfigSchema, { io: "input" }) as Record<string, unknown>;
  return {
    $schema: generated.$schema ?? "https://json-schema.org/draft/2020-12/schema",
    $id: SCHEMA_URL,
    title: "simple-mcp config (v1)",
    ...generated,
  };
}

export function renderConfigJsonSchema(): string {
  return `${JSON.stringify(generateConfigJsonSchema(), null, 2)}\n`;
}
