import { existsSync, realpathSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { parse as parseToml, TomlError } from "smol-toml";
import { z } from "zod";
import {
  globalEnvPath,
  type LoadedEnvFiles,
  loadLayeredEnvFiles,
  repoEnvPath,
} from "./env-file.js";
import {
  configMissingError,
  configUnreadableError,
  findTomlLine,
  formatSetupErrors,
  type SetupError,
  tomlSyntaxError,
} from "./errors.js";
import {
  extractSettingRefNames,
  isValidEnvName,
  isValidSettingKey,
  parseTemplate,
} from "./templates.js";

export const CONFIG_REL_PATH = join(".simple-mcp", "config.toml");

export const SettingTypeSchema = z
  .enum(["string", "integer", "boolean"])
  .describe("Expected value type for a declared setting.");

export type SettingType = z.infer<typeof SettingTypeSchema>;

function isValidIntegerString(value: string): boolean {
  if (value.length === 0) return false;
  const start = value[0] === "-" ? 1 : 0;
  if (start === value.length) return false;
  for (let i = start; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c < 48 || c > 57) return false;
  }
  return true;
}

/** Validate a string value against a setting's type and allowed values. Returns an error message or null. */
export function validateSettingValue(
  setting: { type: SettingType; allowed?: string[] | undefined },
  value: string,
): string | null {
  if (setting.type === "integer" && !isValidIntegerString(value)) {
    return `expected an integer`;
  }
  if (setting.type === "boolean" && value !== "true" && value !== "false") {
    return `expected "true" or "false"`;
  }
  if (setting.allowed && !setting.allowed.includes(value)) {
    return `must be one of: ${setting.allowed.join(", ")}`;
  }
  return null;
}

export const SettingSchema = z
  .strictObject({
    description: z
      .string()
      .optional()
      .describe("Human-readable explanation of what this setting controls."),
    env: z
      .string()
      .refine(isValidEnvName, "env must be a valid environment variable name")
      .optional()
      .describe(
        "Environment variable (or .env key) that supplies this setting when not overridden at runtime.",
      ),
    default: z
      .string()
      .optional()
      .describe("Fallback value used when neither a runtime override nor an env var is set."),
    type: SettingTypeSchema.default("string").describe(
      "Expected value type: string, integer, or boolean (default string).",
    ),
    allowed: z
      .array(z.string().min(1))
      .min(1)
      .optional()
      .describe("Optional allowlist of valid values for this setting."),
    secret: z
      .boolean()
      .default(false)
      .describe(
        "If true, this setting holds a secret: agents cannot read or set it, and its value is always redacted.",
      ),
    agentSettable: z
      .boolean()
      .optional()
      .describe(
        "Whether an agent may override this setting at runtime (defaults to true when secret is false, false when secret is true).",
      ),
  })
  .superRefine((s, ctx) => {
    if (s.secret && s.agentSettable === true) {
      ctx.addIssue({
        code: "custom",
        path: ["agentSettable"],
        message: "secret settings cannot set agentSettable = true",
      });
    }
    if (s.allowed) {
      for (const val of s.allowed) {
        const err = validateSettingValue({ type: s.type }, val);
        if (err) {
          ctx.addIssue({
            code: "custom",
            path: ["allowed"],
            message: `allowed value "${val}" is invalid for type "${s.type}": ${err}`,
          });
        }
      }
    }
    if (s.default !== undefined) {
      const err = validateSettingValue({ type: s.type, allowed: s.allowed }, s.default);
      if (err) {
        ctx.addIssue({
          code: "custom",
          path: ["default"],
          message: `default value "${s.default}" is invalid: ${err}`,
        });
      }
    }
  })
  .describe("Declared configurable setting for an MCP server.");

export type SettingDefinition = z.infer<typeof SettingSchema>;

/** Whether an agent may override this declared setting at runtime. */
export function isSettingAgentSettable(setting: SettingDefinition): boolean {
  return !setting.secret && (setting.agentSettable ?? true);
}

const COMPLETE_ORIGIN_PREFIX = /^https?:\/\/[^/?#@]+\//i;

function findDisallowedAgentSettableInUrl(
  url: string,
  declared: Record<string, SettingDefinition>,
): string | null {
  let literalPrefix = "";
  let prefixHasOtherTemplate = false;
  for (const token of parseTemplate(url)) {
    if (token.kind === "text") {
      if (!prefixHasOtherTemplate) {
        literalPrefix += token.value;
      }
      continue;
    }
    if (token.kind === "setting") {
      const def = declared[token.key];
      if (def && isSettingAgentSettable(def)) {
        if (!COMPLETE_ORIGIN_PREFIX.test(literalPrefix)) {
          return token.key;
        }
        continue;
      }
    }
    prefixHasOtherTemplate = true;
  }
  return null;
}

export const ProfileSchema = z
  .strictObject({
    command: z
      .string()
      .min(1)
      .optional()
      .describe("Executable to launch for a local stdio profile (not template-expanded)."),
    args: z
      .array(z.string())
      .optional()
      .describe(
        "Arguments passed to the executable (local profiles only). Supports ${settings.<key>}, ${VAR}, and ${VAR:-default} templates.",
      ),
    env: z
      .record(z.string(), z.string())
      .optional()
      .describe(
        "Extra environment variables passed to the server (local profiles only). Values support ${settings.<key>}, ${VAR}, and ${VAR:-default} templates.",
      ),
    url: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Endpoint URL for a remote Streamable HTTP profile. Supports ${settings.<key>}, ${VAR}, and ${VAR:-default} templates.",
      ),
    headers: z
      .record(z.string().min(1), z.string())
      .optional()
      .describe(
        "HTTP headers sent to a remote profile. Values support ${settings.<key>}, ${VAR}, and ${VAR:-default} templates; header names are not expanded.",
      ),
    description: z
      .string()
      .optional()
      .describe("Human-readable summary of what this profile connects to."),
    usage: z
      .string()
      .optional()
      .describe(
        "Guidance appended to tool search and describe results when this profile is active.",
      ),
    agentSelectable: z
      .boolean()
      .default(true)
      .describe("Whether an agent may switch to this profile via use_profile (default true)."),
    shutdownGraceMs: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        "Milliseconds to wait after SIGTERM before sending SIGKILL on shutdown (local profiles only).",
      ),
  })
  .superRefine((p, ctx) => {
    const hasCommand = p.command !== undefined;
    const hasUrl = p.url !== undefined;
    if (hasCommand && hasUrl) {
      ctx.addIssue({
        code: "custom",
        path: ["url"],
        message: 'profile cannot specify both "command" and "url"',
      });
    } else if (!hasCommand && !hasUrl) {
      ctx.addIssue({
        code: "custom",
        path: [],
        message: 'profile must specify either "command" or "url"',
      });
    }
    if (!hasCommand) {
      if (p.args !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["args"],
          message: '"args" requires "command" and cannot be used with a remote "url" profile',
        });
      }
      if (p.env !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["env"],
          message: '"env" requires "command" and cannot be used with a remote "url" profile',
        });
      }
      if (p.shutdownGraceMs !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["shutdownGraceMs"],
          message:
            '"shutdownGraceMs" requires "command" and cannot be used with a remote "url" profile',
        });
      }
    }
    if (!hasUrl && p.headers !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["headers"],
        message: '"headers" requires "url" and cannot be used with a local "command" profile',
      });
    }
  })
  .describe("Launch configuration for one named profile of an MCP server.");

export const ServerSchema = z
  .strictObject({
    default: z
      .string()
      .min(1)
      .describe("Name of the profile activated by default for this server."),
    description: z
      .string()
      .optional()
      .describe("Short description shown in gateway startup instructions and tool search."),
    usage: z
      .string()
      .optional()
      .describe("Server-wide usage notes included in tool search and describe responses."),
    startTimeout: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        "Milliseconds to wait for the server to complete MCP initialization before timing out.",
      ),
    idleTimeout: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("Milliseconds of inactivity after which an idle upstream process is stopped."),
    shutdownGraceMs: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("Default shutdown grace period in milliseconds for profiles of this server."),
    settings: z
      .record(z.string(), SettingSchema)
      .optional()
      .describe(
        "Declared configurable settings for this server, referenced via ${settings.<key>}.",
      ),
    profiles: z
      .record(z.string(), ProfileSchema)
      .describe("Named profiles available for this server."),
  })
  .superRefine((s, ctx) => {
    if (!(s.default in s.profiles)) {
      ctx.addIssue({
        code: "custom",
        path: ["default"],
        message: "default must name one of the profiles",
      });
    }
    const declared = s.settings ?? {};
    for (const key of Object.keys(declared)) {
      if (!isValidSettingKey(key)) {
        ctx.addIssue({
          code: "custom",
          path: ["settings", key],
          message: `setting name "${key}" must start with a letter or underscore and contain only letters, digits, underscores, or hyphens`,
        });
      }
    }
    for (const [profileName, profile] of Object.entries(s.profiles)) {
      for (const arg of profile.args ?? []) {
        for (const refKey of extractSettingRefNames(arg)) {
          if (!(refKey in declared)) {
            ctx.addIssue({
              code: "custom",
              path: ["profiles", profileName, "args"],
              message: `undeclared setting "${refKey}" referenced via \${settings.${refKey}}`,
            });
          }
        }
      }
      if (profile.env) {
        for (const val of Object.values(profile.env)) {
          for (const refKey of extractSettingRefNames(val)) {
            if (!(refKey in declared)) {
              ctx.addIssue({
                code: "custom",
                path: ["profiles", profileName, "env"],
                message: `undeclared setting "${refKey}" referenced via \${settings.${refKey}}`,
              });
            }
          }
        }
      }
      if (profile.url) {
        for (const refKey of extractSettingRefNames(profile.url)) {
          if (!(refKey in declared)) {
            ctx.addIssue({
              code: "custom",
              path: ["profiles", profileName, "url"],
              message: `undeclared setting "${refKey}" referenced via \${settings.${refKey}}`,
            });
          }
        }
        const disallowedKey = findDisallowedAgentSettableInUrl(profile.url, declared);
        if (disallowedKey) {
          ctx.addIssue({
            code: "custom",
            path: ["profiles", profileName, "url"],
            message: `agent-settable setting "${disallowedKey}" may only appear in the URL path or query after a complete "scheme://host/"`,
          });
        }
      }
      if (profile.headers) {
        for (const val of Object.values(profile.headers)) {
          for (const refKey of extractSettingRefNames(val)) {
            if (!(refKey in declared)) {
              ctx.addIssue({
                code: "custom",
                path: ["profiles", profileName, "headers"],
                message: `undeclared setting "${refKey}" referenced via \${settings.${refKey}}`,
              });
            }
          }
        }
      }
    }
  })
  .describe("Logical MCP server with one or more switchable profiles.");

export const ConfigSchema = z
  .strictObject({
    version: z.literal(1).describe("Configuration schema version. Must be 1."),
    useGlobal: z
      .boolean()
      .default(true)
      .describe(
        "Whether to load servers from the global config (~/.simple-mcp/config.toml). Repo config only; default true.",
      ),
    servers: z
      .record(z.string(), ServerSchema)
      .describe("Map of logical server names to their configurations."),
  })
  .describe("Root configuration for .simple-mcp/config.toml.");

export type McpProfile = z.infer<typeof ProfileSchema>;
export type Profile = McpProfile;
export type LocalProfile = McpProfile & { command: string; url?: undefined };
export type RemoteProfile = McpProfile & { url: string; command?: undefined };

export function isRemoteProfile(profile: McpProfile): profile is RemoteProfile {
  return profile.url !== undefined;
}

export type McpServerConfig = z.infer<typeof ServerSchema>;
export type ServerConfig = McpServerConfig;
export type Config = z.infer<typeof ConfigSchema>;

export type ResolveConfigOptions = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
};

export type ConfigScope = "global" | "repo";

export type ServerSource = {
  scope: ConfigScope;
  configPath: string;
};

export type ReplacedServer = {
  name: string;
  globalPath: string;
  repoPath: string;
};

export type ResolvedConfigSources = {
  globalPath: string;
  globalFound: boolean;
  repoPath?: string;
  repoFound: boolean;
  repoExplicit: boolean;
  searchedDirs: string[];
  repoRoot?: string;
};

export type ConfigDiscovery = {
  configPath: string;
  found: boolean;
  explicit: boolean;
  searchedDirs: string[];
  repoRoot?: string;
};

function isExistingFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Walk up from `startDir` looking for a `.git` directory or file (git worktree).
 * Returns the repository root directory, or `undefined` if not inside a git repo.
 */
export function findGitRoot(startDir: string): string | undefined {
  let current = resolve(startDir);
  while (true) {
    if (existsSync(join(current, ".git"))) {
      return current;
    }
    const parent = dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
}

/**
 * Discover `.simple-mcp/config.toml`:
 * 1. Explicit `--config` (a repo folder or a config file)
 * 2. `$SIMPLE_MCP_CONFIG` (a repo folder or a config file)
 * 3. Search `cwd` and each parent folder, stopping at the git repo root (inclusive).
 *    If not inside a git repo, search only `cwd`. Closest file wins; files are never merged.
 */
export function discoverConfigPath(
  explicit?: string,
  opts?: ResolveConfigOptions,
): ConfigDiscovery {
  const cwd = opts?.cwd ?? process.cwd();
  const env = opts?.env ?? process.env;
  const candidate = explicit ?? env.SIMPLE_MCP_CONFIG;
  if (candidate) {
    const full = resolve(cwd, candidate);
    let configPath: string;
    try {
      configPath = statSync(full).isDirectory() ? join(full, CONFIG_REL_PATH) : full;
    } catch {
      // Path does not exist yet: treat paths without an extension (or ending with a separator) as a repo folder.
      configPath =
        candidate.endsWith("/") || candidate.endsWith("\\") || extname(full) === ""
          ? join(full, CONFIG_REL_PATH)
          : full;
    }
    return {
      configPath,
      found: isExistingFile(configPath),
      explicit: true,
      searchedDirs: [],
    };
  }

  const startDir = resolve(cwd);
  const repoRoot = findGitRoot(startDir);
  const searchedDirs: string[] = [];
  if (repoRoot) {
    let current = startDir;
    while (true) {
      searchedDirs.push(current);
      if (current === repoRoot) break;
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  } else {
    searchedDirs.push(startDir);
  }

  for (const dir of searchedDirs) {
    const candidatePath = join(dir, CONFIG_REL_PATH);
    if (isExistingFile(candidatePath)) {
      return {
        configPath: candidatePath,
        found: true,
        explicit: false,
        searchedDirs,
        ...(repoRoot ? { repoRoot } : {}),
      };
    }
  }

  return {
    configPath: join(repoRoot ?? startDir, CONFIG_REL_PATH),
    found: false,
    explicit: false,
    searchedDirs,
    ...(repoRoot ? { repoRoot } : {}),
  };
}

/**
 * Resolve the config path once:
 * 1. Explicit `--config` (a repo folder or a config file)
 * 2. `$SIMPLE_MCP_CONFIG` (a repo folder or a config file)
 * 3. `.simple-mcp/config.toml` in the starting folder or an ancestor up to the git repo root
 */
export function resolveConfigPath(explicit?: string, opts?: ResolveConfigOptions): string {
  return discoverConfigPath(explicit, opts).configPath;
}

function pathsEqual(a: string, b: string): boolean {
  const ra = resolve(a);
  const rb = resolve(b);
  if (ra === rb) return true;
  try {
    return realpathSync(ra) === realpathSync(rb);
  } catch {
    return false;
  }
}

/**
 * Resolve the global config path (`~/.simple-mcp/config.toml`).
 * Respects `opts.homeDir`, `opts.env.HOME`, and `os.homedir()`.
 */
export function globalConfigPath(opts?: ResolveConfigOptions): string {
  const env = opts?.env ?? process.env;
  const home = opts?.homeDir ?? env.SIMPLE_MCP_HOME ?? env.HOME ?? homedir();
  return resolve(home, CONFIG_REL_PATH);
}

/**
 * Discover both the global config (`~/.simple-mcp/config.toml`) and the optional
 * repo config (closest `.simple-mcp/config.toml` up to the git root, or explicit `--config` / `SIMPLE_MCP_CONFIG`).
 *
 * When starting in the home directory without an explicit config, `~/.simple-mcp/config.toml`
 * is treated as the global config only so it is never loaded twice.
 */
export function discoverConfigSources(
  explicit?: string,
  opts?: ResolveConfigOptions,
): ResolvedConfigSources {
  const gPath = globalConfigPath(opts);
  const gFound = isExistingFile(gPath);
  const repo = discoverConfigPath(explicit, opts);

  const sameAsGlobal = pathsEqual(repo.configPath, gPath);
  if (sameAsGlobal && !repo.explicit) {
    return {
      globalPath: gPath,
      globalFound: gFound,
      repoFound: false,
      repoExplicit: false,
      searchedDirs: repo.searchedDirs,
      ...(repo.repoRoot ? { repoRoot: repo.repoRoot } : {}),
    };
  }

  return {
    globalPath: gPath,
    globalFound: gFound,
    ...(repo.found || repo.explicit ? { repoPath: repo.configPath } : {}),
    repoFound: repo.found,
    repoExplicit: repo.explicit,
    searchedDirs: repo.searchedDirs,
    ...(repo.repoRoot ? { repoRoot: repo.repoRoot } : {}),
  };
}

export type LoadedConfig = {
  configPath: string;
  config: Config;
  fileErrors: SetupError[];
  serverErrors: Record<string, SetupError[]>;
  rawText?: string;
};

export type LoadedLayeredConfig = LoadedConfig & {
  globalPath: string;
  globalFound: boolean;
  repoPath?: string;
  repoFound: boolean;
  repoExplicit: boolean;
  useGlobal: boolean;
  useGlobalSource?: string;
  serverSources: Record<string, ServerSource>;
  replacedServers: ReplacedServer[];
  globalConfig: LoadedConfig;
  repoConfig?: LoadedConfig;
  envFiles: LoadedEnvFiles;
};

function zodIssuesToSetupErrors(
  issues: z.core.$ZodIssue[],
  opts: { configPath: string; server?: string; rawText?: string },
): SetupError[] {
  return issues.map((issue) => {
    const pathParts = issue.path.map(String);
    let profile: string | undefined;
    let fieldParts = pathParts;
    if (opts.server && pathParts[0] === "profiles" && pathParts[1]) {
      profile = pathParts[1];
      fieldParts = pathParts.slice(2);
    }
    const field = fieldParts.length > 0 ? fieldParts.join(".") : undefined;
    const line = findTomlLine(opts.rawText, {
      ...(opts.server ? { server: opts.server } : {}),
      ...(profile ? { profile } : {}),
      ...(field ? { field } : {}),
    });
    const subject = opts.server ? `"${opts.server}"` : "config";
    const fix =
      issue.code === "unrecognized_keys"
        ? `remove the unknown key(s) (${issue.keys.join(", ")}) from ${opts.configPath}.`
        : `fix the invalid value in ${opts.configPath} (run "simple-mcp schema" to see valid fields).`;
    return {
      code: "config_invalid",
      subject,
      problem: issue.message,
      configPath: opts.configPath,
      ...(line !== undefined ? { line } : {}),
      ...(opts.server ? { server: opts.server } : {}),
      ...(profile ? { profile } : {}),
      ...(field ? { field } : {}),
      fix,
    };
  });
}

export type LoadConfigOptions = {
  searchedDirs?: string[];
  repoRoot?: string;
  scope?: ConfigScope;
};

/**
 * Load and validate a config file server by server without throwing.
 * Valid servers remain usable even when another server has configuration errors.
 */
export async function loadConfigLenient(
  path: string,
  opts?: LoadConfigOptions,
): Promise<LoadedConfig> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    const setupErr =
      code === "ENOENT"
        ? configMissingError(path, opts)
        : configUnreadableError(path, err instanceof Error ? err.message : String(err));
    return {
      configPath: path,
      config: { version: 1, useGlobal: true, servers: {} },
      fileErrors: [setupErr],
      serverErrors: {},
    };
  }

  let parsed: unknown;
  try {
    parsed = parseToml(raw);
  } catch (err) {
    const line = err instanceof TomlError ? err.line : undefined;
    const msg = err instanceof Error ? err.message : String(err);
    return {
      configPath: path,
      config: { version: 1, useGlobal: true, servers: {} },
      fileErrors: [tomlSyntaxError(path, msg, line)],
      serverErrors: {},
      rawText: raw,
    };
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {
      configPath: path,
      config: { version: 1, useGlobal: true, servers: {} },
      fileErrors: [
        {
          code: "config_invalid",
          subject: "config",
          problem: "config root must be a TOML table.",
          configPath: path,
          fix: 'run "simple-mcp init" or "simple-mcp schema" to see the expected format.',
        },
      ],
      serverErrors: {},
      rawText: raw,
    };
  }

  const rootObj = parsed as Record<string, unknown>;
  const fileErrors: SetupError[] = [];

  // Validate top-level keys (strict: only `version`, `useGlobal`, and `servers` allowed).
  const allowedTop = new Set(["version", "useGlobal", "servers"]);
  const unknownTop = Object.keys(rootObj).filter((k) => !allowedTop.has(k));
  if (unknownTop.length > 0) {
    fileErrors.push({
      code: "config_invalid",
      subject: "config",
      problem: `Unrecognized key(s): ${unknownTop.join(", ")}.`,
      configPath: path,
      field: unknownTop[0] ?? "",
      fix: `remove the unknown key(s) (${unknownTop.join(", ")}) from ${path}.`,
    });
  }

  if (rootObj.version !== 1) {
    fileErrors.push({
      code: "config_invalid",
      subject: "config",
      problem: `version must be 1 (got ${JSON.stringify(rootObj.version)}).`,
      configPath: path,
      field: "version",
      fix: `set "version = 1" at the top of ${path}.`,
    });
  }

  let useGlobal = true;
  if (rootObj.useGlobal !== undefined) {
    const line = findTomlLine(raw, { field: "useGlobal" });
    if (opts?.scope === "global") {
      fileErrors.push({
        code: "config_invalid",
        subject: "config",
        problem: '"useGlobal" is only allowed in a repo config, not in the global config.',
        configPath: path,
        ...(line !== undefined ? { line } : {}),
        field: "useGlobal",
        fix: `remove "useGlobal" from ${path}.`,
      });
    } else if (typeof rootObj.useGlobal !== "boolean") {
      fileErrors.push({
        code: "config_invalid",
        subject: "config",
        problem: `useGlobal must be a boolean (got ${JSON.stringify(rootObj.useGlobal)}).`,
        configPath: path,
        ...(line !== undefined ? { line } : {}),
        field: "useGlobal",
        fix: `set "useGlobal = false" or "useGlobal = true" (or remove it) in ${path}.`,
      });
    } else {
      useGlobal = rootObj.useGlobal;
    }
  }

  const rawServers = rootObj.servers;
  if (
    rawServers !== undefined &&
    (typeof rawServers !== "object" || rawServers === null || Array.isArray(rawServers))
  ) {
    fileErrors.push({
      code: "config_invalid",
      subject: "config",
      problem: '"servers" must be a table of server definitions.',
      configPath: path,
      field: "servers",
      fix: `define servers under [servers.<name>] in ${path}.`,
    });
    return {
      configPath: path,
      config: { version: 1, useGlobal, servers: {} },
      fileErrors,
      serverErrors: {},
      rawText: raw,
    };
  }

  const validServers: Record<string, McpServerConfig> = {};
  const serverErrors: Record<string, SetupError[]> = {};

  if (rawServers && typeof rawServers === "object") {
    for (const [serverName, rawServer] of Object.entries(rawServers as Record<string, unknown>)) {
      const res = ServerSchema.safeParse(rawServer);
      if (res.success) {
        validServers[serverName] = res.data;
      } else {
        serverErrors[serverName] = zodIssuesToSetupErrors(res.error.issues, {
          configPath: path,
          server: serverName,
          rawText: raw,
        });
      }
    }
  }

  return {
    configPath: path,
    config: { version: 1, useGlobal, servers: validServers },
    fileErrors,
    serverErrors,
    rawText: raw,
  };
}

function emptyLoadedConfig(path: string): LoadedConfig {
  return {
    configPath: path,
    config: { version: 1, useGlobal: true, servers: {} },
    fileErrors: [],
    serverErrors: {},
  };
}

export function mergeLayeredConfigs(
  globalPath: string,
  globalConfig: LoadedConfig,
  repoConfig?: LoadedConfig,
): {
  config: Config;
  fileErrors: SetupError[];
  serverErrors: Record<string, SetupError[]>;
  serverSources: Record<string, ServerSource>;
  replacedServers: ReplacedServer[];
} {
  const servers: Record<string, McpServerConfig> = { ...globalConfig.config.servers };
  const serverSources: Record<string, ServerSource> = {};
  const serverErrors: Record<string, SetupError[]> = {};
  const replacedServers: ReplacedServer[] = [];

  for (const name of Object.keys(globalConfig.config.servers)) {
    serverSources[name] = { scope: "global", configPath: globalPath };
  }
  for (const [name, errs] of Object.entries(globalConfig.serverErrors)) {
    serverErrors[name] = errs;
    serverSources[name] = { scope: "global", configPath: globalPath };
  }

  if (repoConfig) {
    const hadGlobal = (name: string) =>
      name in globalConfig.config.servers || name in globalConfig.serverErrors;

    for (const [name, serverCfg] of Object.entries(repoConfig.config.servers)) {
      if (hadGlobal(name)) {
        replacedServers.push({
          name,
          globalPath,
          repoPath: repoConfig.configPath,
        });
        delete serverErrors[name];
      }
      servers[name] = serverCfg;
      serverSources[name] = { scope: "repo", configPath: repoConfig.configPath };
    }

    for (const [name, errs] of Object.entries(repoConfig.serverErrors)) {
      if (hadGlobal(name)) {
        replacedServers.push({
          name,
          globalPath,
          repoPath: repoConfig.configPath,
        });
      }
      delete servers[name];
      serverErrors[name] = errs;
      serverSources[name] = { scope: "repo", configPath: repoConfig.configPath };
    }
  }

  const useGlobal = repoConfig?.config.useGlobal ?? true;
  const fileErrors = [...globalConfig.fileErrors, ...(repoConfig?.fileErrors ?? [])];
  return {
    config: { version: 1, useGlobal, servers },
    fileErrors,
    serverErrors,
    serverSources,
    replacedServers,
  };
}

/**
 * Load both the global config (`~/.simple-mcp/config.toml`) and the optional repo config,
 * combining them so repo servers replace whole global servers with the same name.
 *
 * - Missing global or discovered repo file is NOT an error.
 * - An explicit `--config` / `SIMPLE_MCP_CONFIG` path that does not exist IS an error.
 * - A broken repo server with the same name as a global server shadows the global server
 *   and surfaces its error rather than falling back.
 * - A broken repo file leaves valid global servers working while reporting the repo file error.
 * - When the repo config sets `useGlobal = false`, the global config is skipped so its
 *   servers and errors do not affect the repo.
 */
export async function loadLayeredConfig(
  explicit?: string,
  opts?: ResolveConfigOptions,
): Promise<LoadedLayeredConfig> {
  const sources = discoverConfigSources(explicit, opts);

  const loadRepo =
    sources.repoPath !== undefined &&
    (sources.repoExplicit || sources.repoFound) &&
    !(sources.repoFound && pathsEqual(sources.repoPath, sources.globalPath));

  const repoConfig =
    loadRepo && sources.repoPath
      ? await loadConfigLenient(sources.repoPath, {
          scope: "repo",
          searchedDirs: sources.searchedDirs,
          ...(sources.repoRoot ? { repoRoot: sources.repoRoot } : {}),
        })
      : undefined;

  const useGlobal = repoConfig?.config.useGlobal ?? true;
  const useGlobalSource = useGlobal ? undefined : repoConfig?.configPath;

  const globalConfig =
    useGlobal && sources.globalFound
      ? await loadConfigLenient(sources.globalPath, { scope: "global" })
      : emptyLoadedConfig(sources.globalPath);

  // Always load ~/.simple-mcp/.env even when useGlobal = false so shared tokens still work.
  const rEnvPath = sources.repoPath ? repoEnvPath(sources.repoPath) : undefined;
  const envFiles = await loadLayeredEnvFiles({
    globalPath: globalEnvPath(opts),
    ...(rEnvPath ? { repoPath: rEnvPath } : {}),
  });

  const merged = mergeLayeredConfigs(sources.globalPath, globalConfig, repoConfig);
  const primaryPath =
    sources.repoPath ??
    (sources.globalFound ? sources.globalPath : discoverConfigPath(explicit, opts).configPath);

  const primaryRawText = repoConfig?.rawText ?? globalConfig.rawText;

  return {
    configPath: primaryPath,
    config: merged.config,
    fileErrors: [...merged.fileErrors, ...envFiles.errors],
    serverErrors: merged.serverErrors,
    ...(primaryRawText !== undefined ? { rawText: primaryRawText } : {}),
    globalPath: sources.globalPath,
    globalFound: sources.globalFound,
    ...(sources.repoPath ? { repoPath: sources.repoPath } : {}),
    repoFound: sources.repoFound,
    repoExplicit: sources.repoExplicit,
    useGlobal,
    ...(useGlobalSource ? { useGlobalSource } : {}),
    serverSources: merged.serverSources,
    replacedServers: merged.replacedServers,
    globalConfig,
    ...(repoConfig ? { repoConfig } : {}),
    envFiles,
  };
}

export async function loadConfig(path: string, opts?: LoadConfigOptions): Promise<Config> {
  const loaded = await loadConfigLenient(path, opts);
  const allErrors = [...loaded.fileErrors, ...Object.values(loaded.serverErrors).flat()];
  if (allErrors.length > 0) {
    throw new Error(formatSetupErrors(allErrors));
  }
  return loaded.config;
}

export function getServer(config: Config, name: string): McpServerConfig {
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
