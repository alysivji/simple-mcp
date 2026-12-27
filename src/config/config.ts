import { statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, join, resolve } from "node:path";
import { parse as parseToml } from "smol-toml";
import { z } from "zod";

export const CONFIG_REL_PATH = join(".simple-mcp", "config.toml");

export const ProfileSchema = z.strictObject({
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).optional(),
  description: z.string().optional(),
  usage: z.string().optional(),
  agentSelectable: z.boolean().default(true),
  shutdownGraceMs: z.number().int().positive().optional(),
});

export const ServerSchema = z
  .strictObject({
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

export const ConfigSchema = z.strictObject({
  version: z.literal(1),
  servers: z.record(z.string(), ServerSchema),
});

export type Profile = z.infer<typeof ProfileSchema>;
export type ServerConfig = z.infer<typeof ServerSchema>;
export type Config = z.infer<typeof ConfigSchema>;

export type ResolveConfigOptions = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
};

/**
 * Resolve the config path once:
 * 1. Explicit `--config` (a repo folder or a config file)
 * 2. `$SIMPLE_MCP_CONFIG` (a repo folder or a config file)
 * 3. `.simple-mcp/config.toml` in the starting folder
 */
export function resolveConfigPath(explicit?: string, opts?: ResolveConfigOptions): string {
  const cwd = opts?.cwd ?? process.cwd();
  const env = opts?.env ?? process.env;
  const candidate = explicit ?? env.SIMPLE_MCP_CONFIG;
  if (!candidate) {
    return resolve(cwd, CONFIG_REL_PATH);
  }
  const full = resolve(cwd, candidate);
  try {
    if (statSync(full).isDirectory()) {
      return join(full, CONFIG_REL_PATH);
    }
    return full;
  } catch {
    // Path does not exist yet: treat paths without an extension (or ending with a separator) as a repo folder.
    if (candidate.endsWith("/") || candidate.endsWith("\\") || extname(full) === "") {
      return join(full, CONFIG_REL_PATH);
    }
    return full;
  }
}

export async function loadConfig(path: string): Promise<Config> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch {
    throw new Error(`Config file not found: ${path}`);
  }
  let parsed: unknown;
  try {
    parsed = parseToml(raw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid TOML in ${path}:\n${msg}`);
  }
  const result = ConfigSchema.safeParse(parsed);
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
