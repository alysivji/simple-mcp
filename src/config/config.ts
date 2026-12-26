import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";

export const ProcessCleanupSchema = z.enum(["tree", "child"]);
export type ProcessCleanup = z.infer<typeof ProcessCleanupSchema>;

export const ProfileSchema = z.object({
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).optional(),
  description: z.string().optional(),
  usage: z.string().optional(),
  agentSelectable: z.boolean().default(true),
  processCleanup: ProcessCleanupSchema.default("tree"),
  shutdownGraceMs: z.number().int().positive().optional(),
});

export const ServerSchema = z
  .object({
    default: z.string().min(1),
    description: z.string().optional(),
    usage: z.string().optional(),
    startTimeout: z.number().int().positive().optional(),
    idleTimeout: z.number().int().positive().optional(),
    shutdownGraceMs: z.number().int().positive().optional(),
    profiles: z.record(z.string(), ProfileSchema),
  })
  .refine((s) => s.default in s.profiles, {
    message: "default must name one of the profiles",
    path: ["default"],
  });

export const ConfigSchema = z.object({
  version: z.literal(1),
  servers: z.record(z.string(), ServerSchema),
});

export type Profile = z.infer<typeof ProfileSchema>;
export type ServerConfig = z.infer<typeof ServerSchema>;
export type Config = z.infer<typeof ConfigSchema>;

/** Explicit path, then $SIMPLE_MCP_CONFIG, then ./simple-mcp.json. */
export function resolveConfigPath(explicit?: string): string {
  return resolve(explicit ?? process.env.SIMPLE_MCP_CONFIG ?? "simple-mcp.json");
}

export async function loadConfig(path: string): Promise<Config> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch {
    throw new Error(`Config file not found: ${path}`);
  }
  const result = ConfigSchema.safeParse(JSON.parse(raw));
  if (!result.success) {
    throw new Error(`Invalid config ${path}:\n${z.prettifyError(result.error)}`);
  }
  return result.data;
}

export function getServer(config: Config, name: string): ServerConfig {
  const server = config.servers[name];
  if (!server) {
    const known = Object.keys(config.servers).join(", ") || "(none)";
    throw new Error(`Unknown server "${name}". Known servers: ${known}`);
  }
  return server;
}

/** Directory for runtime sockets and session files. Override with $SIMPLE_MCP_RUNTIME_DIR. */
export function runtimeDir(): string {
  return process.env.SIMPLE_MCP_RUNTIME_DIR ?? join(homedir(), ".simple-mcp", "run");
}

/** Directory for cached tool catalogs. Override with $SIMPLE_MCP_CACHE_DIR. */
export function cacheDir(): string {
  return process.env.SIMPLE_MCP_CACHE_DIR ?? join(homedir(), ".simple-mcp", "cache");
}
