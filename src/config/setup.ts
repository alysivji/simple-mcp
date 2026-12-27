import { existsSync } from "node:fs";
import { lstat, readFile, realpath } from "node:fs/promises";
import { parse as parseToml } from "smol-toml";
import {
  HARNESS_NAMES,
  type HarnessName,
  isHarnessInstalled,
  resolveHarnessConfigPath,
  resolveHomeDir,
} from "./install.js";

export interface DiscoveredServer {
  name: string;
  harness: HarnessName;
  scope: "user" | "local";
  directory?: string;
  folderExists?: boolean;
  configPath: string;
  transport: "stdio" | "remote" | "unsupported";
  command?: string;
  args: string[];
  env: Record<string, string>;
  /** Codex `env_vars` pass-through names on an imported server, if any. */
  envVars: string[];
  unsupportedReason?: string;
}

export interface DiscoveredAgent {
  harness: HarnessName;
  installed: boolean;
  configPath: string;
  configExists: boolean;
  hasSimpleMcp: boolean;
  servers: DiscoveredServer[];
  parseError?: string;
}

export interface DiscoverAgentsOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  harnesses?: readonly HarnessName[];
}

export interface DiscoveryResult {
  homeDir: string;
  agents: DiscoveredAgent[];
}

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

async function readOptionalFile(filePath: string): Promise<string | null> {
  try {
    const ls = await lstat(filePath);
    if (ls.isSymbolicLink()) {
      try {
        await realpath(filePath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          throw new Error(`Cannot read ${filePath}: dangling symlink (target does not exist).`);
        }
        throw err;
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }

  try {
    return await readFile(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

const KNOWN_STDIO_KEYS = new Set([
  "type",
  "command",
  "args",
  "env",
  "env_vars",
  "disabled",
  "enabled",
  "startup_timeout_sec",
  "tool_timeout_sec",
  "enabled_tools",
  "disabled_tools",
]);

function parseServerEntry(
  name: string,
  raw: unknown,
  meta: {
    harness: HarnessName;
    scope: "user" | "local";
    directory?: string;
    folderExists?: boolean;
    configPath: string;
  },
): DiscoveredServer {
  const base: Omit<DiscoveredServer, "transport"> = {
    name,
    harness: meta.harness,
    scope: meta.scope,
    ...(meta.directory !== undefined ? { directory: meta.directory } : {}),
    ...(meta.folderExists !== undefined ? { folderExists: meta.folderExists } : {}),
    configPath: meta.configPath,
    args: [],
    env: {},
    envVars: [],
  };

  if (!isRecord(raw)) {
    return {
      ...base,
      transport: "unsupported",
      unsupportedReason: "entry is not an object",
    };
  }

  const rawType = typeof raw.type === "string" ? raw.type.toLowerCase() : undefined;
  const hasUrl =
    typeof raw.url === "string" ||
    typeof raw.serverUrl === "string" ||
    typeof raw.httpUrl === "string";

  if (
    hasUrl ||
    rawType === "http" ||
    rawType === "sse" ||
    rawType === "streamable-http" ||
    rawType === "streamablehttp" ||
    rawType === "remote"
  ) {
    return {
      ...base,
      transport: "remote",
      unsupportedReason: "remote/HTTP servers are not supported",
    };
  }

  if (rawType && rawType !== "stdio") {
    return {
      ...base,
      transport: "unsupported",
      unsupportedReason: `unsupported server type "${raw.type}"`,
    };
  }

  if (typeof raw.command !== "string" || raw.command.trim() === "") {
    return {
      ...base,
      transport: "unsupported",
      unsupportedReason: "missing command",
    };
  }

  if (typeof raw.cwd === "string" && raw.cwd.trim() !== "") {
    return {
      ...base,
      transport: "unsupported",
      unsupportedReason: 'uses "cwd", which simple-mcp cannot represent',
    };
  }

  const extraUnsupported = Object.keys(raw).filter(
    (k) => !KNOWN_STDIO_KEYS.has(k) && raw[k] !== undefined,
  );
  if (extraUnsupported.length > 0) {
    return {
      ...base,
      transport: "unsupported",
      unsupportedReason: `uses unsupported setting(s): ${extraUnsupported.join(", ")}`,
    };
  }

  const args: string[] = [];
  if (raw.args !== undefined) {
    if (!Array.isArray(raw.args) || !raw.args.every((a) => typeof a === "string")) {
      return {
        ...base,
        transport: "unsupported",
        unsupportedReason: "args must be an array of strings",
      };
    }
    args.push(...raw.args);
  }

  const env: Record<string, string> = {};
  if (raw.env !== undefined) {
    if (!isRecord(raw.env)) {
      return {
        ...base,
        transport: "unsupported",
        unsupportedReason: "env must be an object",
      };
    }
    for (const [k, v] of Object.entries(raw.env)) {
      if (typeof v === "string") {
        env[k] = v;
      } else if (typeof v === "number" || typeof v === "boolean") {
        env[k] = String(v);
      } else {
        return {
          ...base,
          transport: "unsupported",
          unsupportedReason: `env.${k} is not a string`,
        };
      }
    }
  }

  const envVars: string[] = [];
  if (raw.env_vars !== undefined) {
    if (Array.isArray(raw.env_vars) && raw.env_vars.every((v) => typeof v === "string")) {
      envVars.push(...raw.env_vars);
    }
  }

  return {
    ...base,
    transport: "stdio",
    command: raw.command,
    args,
    env,
    envVars,
  };
}

function discoverJsonAgentServers(
  harness: "claude-code" | "agy",
  configPath: string,
  content: string,
): { servers: DiscoveredServer[]; hasSimpleMcp: boolean; parseError?: string } {
  if (harness === "agy" && content.trim() === "") {
    return { servers: [], hasSimpleMcp: false };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(content);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { servers: [], hasSimpleMcp: false, parseError: `invalid JSON (${msg})` };
  }
  if (!isRecord(raw)) {
    return {
      servers: [],
      hasSimpleMcp: false,
      parseError: "expected a JSON object at top level",
    };
  }

  const servers: DiscoveredServer[] = [];
  let hasSimpleMcp = false;

  if (isRecord(raw.mcpServers)) {
    for (const [name, entry] of Object.entries(raw.mcpServers)) {
      if (name === "simple-mcp") {
        hasSimpleMcp = true;
        continue;
      }
      servers.push(
        parseServerEntry(name, entry, {
          harness,
          scope: "user",
          configPath,
        }),
      );
    }
  }

  if (harness === "claude-code" && isRecord(raw.projects)) {
    for (const [projectPath, proj] of Object.entries(raw.projects)) {
      if (isRecord(proj) && isRecord(proj.mcpServers)) {
        const folderExists = existsSync(projectPath);
        for (const [name, entry] of Object.entries(proj.mcpServers)) {
          if (name === "simple-mcp") {
            continue;
          }
          servers.push(
            parseServerEntry(name, entry, {
              harness,
              scope: "local",
              directory: projectPath,
              folderExists,
              configPath,
            }),
          );
        }
      }
    }
  }

  return { servers, hasSimpleMcp };
}

function discoverCodexAgentServers(
  configPath: string,
  content: string,
): { servers: DiscoveredServer[]; hasSimpleMcp: boolean; parseError?: string } {
  if (content.trim() === "") {
    return { servers: [], hasSimpleMcp: false };
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = parseToml(content) as Record<string, unknown>;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { servers: [], hasSimpleMcp: false, parseError: `invalid TOML (${msg})` };
  }

  const servers: DiscoveredServer[] = [];
  let hasSimpleMcp = false;

  if (isRecord(parsed.mcp_servers)) {
    for (const [name, entry] of Object.entries(parsed.mcp_servers)) {
      if (name === "simple-mcp") {
        hasSimpleMcp = true;
        continue;
      }
      servers.push(
        parseServerEntry(name, entry, {
          harness: "codex",
          scope: "user",
          configPath,
        }),
      );
    }
  }

  return { servers, hasSimpleMcp };
}

/**
 * Find installed agents and read their user-level servers, plus Claude Code's
 * folder-specific servers, without writing anything to disk.
 */
export async function discoverAgents(
  options: DiscoverAgentsOptions = {},
): Promise<DiscoveryResult> {
  const env = options.env ?? process.env;
  const homeDir = resolveHomeDir({
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    env,
  });
  const targetHarnesses = options.harnesses ?? HARNESS_NAMES;
  const agents: DiscoveredAgent[] = [];

  for (const harness of targetHarnesses) {
    const configPath = resolveHarnessConfigPath(harness, { homeDir, env });
    const installed = isHarnessInstalled(harness, configPath, env);
    const content = await readOptionalFile(configPath);
    const configExists = content !== null;

    if (!configExists) {
      agents.push({
        harness,
        installed,
        configPath,
        configExists: false,
        hasSimpleMcp: false,
        servers: [],
      });
      continue;
    }

    const discovered =
      harness === "codex"
        ? discoverCodexAgentServers(configPath, content)
        : discoverJsonAgentServers(harness, configPath, content);

    agents.push({
      harness,
      installed,
      configPath,
      configExists: true,
      hasSimpleMcp: discovered.hasSimpleMcp,
      servers: discovered.servers,
      ...(discovered.parseError ? { parseError: discovered.parseError } : {}),
    });
  }

  return { homeDir, agents };
}
