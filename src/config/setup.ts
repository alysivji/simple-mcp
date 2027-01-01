import { existsSync } from "node:fs";
import { lstat, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { version } from "../version.js";
import { ConfigSchema, findGitRoot, globalConfigPath } from "./config.js";
import { globalEnvPath, planEnvFileUpdate } from "./env-file.js";
import { formatSafeParseError } from "./errors.js";
import { newConfigWithServers, starterConfig } from "./init.js";
import {
  buildServeEntry,
  editCodexTable,
  HARNESS_NAMES,
  type HarnessName,
  isHarnessInstalled,
  renderCodexBlock,
  resolveHarnessConfigPath,
  resolveHomeDir,
} from "./install.js";
import {
  removeMcpServerEntry,
  removeProjectMcpServerEntry,
  spliceMcpServerEntry,
} from "./json-edit.js";
import {
  type ApplyWithBackupResult,
  applyPlannedChangesWithBackup,
  hasChanges,
  type PlannedFileChange,
} from "./safe-write.js";
import { extractTemplateVarNames, isValidEnvName } from "./templates.js";

export interface DiscoveredServer {
  name: string;
  harness: HarnessName;
  scope: "user" | "local";
  directory?: string;
  folderExists?: boolean;
  /** Git repository root containing `directory`, when the folder is inside a git repo. */
  repoRoot?: string;
  configPath: string;
  transport: "stdio" | "remote" | "unsupported";
  command?: string;
  args: string[];
  env: Record<string, string>;
  /** Codex `env_vars` pass-through names on an imported server, if any. */
  envVars: string[];
  /** Startup timeout in milliseconds (converted from `startup_timeout_sec`). */
  startTimeout?: number;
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
    repoRoot?: string;
    configPath: string;
  },
): DiscoveredServer {
  const base: Omit<DiscoveredServer, "transport"> = {
    name,
    harness: meta.harness,
    scope: meta.scope,
    ...(meta.directory !== undefined ? { directory: meta.directory } : {}),
    ...(meta.folderExists !== undefined ? { folderExists: meta.folderExists } : {}),
    ...(meta.repoRoot !== undefined ? { repoRoot: meta.repoRoot } : {}),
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
      unsupportedReason:
        "importing remote/HTTP servers is not supported yet (add manually with `simple-mcp add <name> --url <url>`)",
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
    if (args.some((a) => hasUnsafeInlineSecretAssignment(a))) {
      return {
        ...base,
        transport: "unsupported",
        unsupportedReason:
          "args contain an inline secret assignment inside a longer string that cannot be safely redacted",
      };
    }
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

  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== "boolean") {
      return {
        ...base,
        transport: "unsupported",
        unsupportedReason: 'malformed "enabled" setting (expected boolean)',
      };
    }
    if (raw.enabled === false) {
      return {
        ...base,
        transport: "unsupported",
        unsupportedReason: "server is disabled (enabled = false)",
      };
    }
  }

  if (raw.disabled !== undefined) {
    if (typeof raw.disabled !== "boolean") {
      return {
        ...base,
        transport: "unsupported",
        unsupportedReason: 'malformed "disabled" setting (expected boolean)',
      };
    }
    if (raw.disabled === true) {
      return {
        ...base,
        transport: "unsupported",
        unsupportedReason: "server is disabled (disabled = true)",
      };
    }
  }

  for (const limitKey of ["disabled_tools", "enabled_tools"] as const) {
    if (raw[limitKey] !== undefined) {
      if (
        !Array.isArray(raw[limitKey]) ||
        !(raw[limitKey] as unknown[]).every((v) => typeof v === "string")
      ) {
        return {
          ...base,
          transport: "unsupported",
          unsupportedReason: `malformed "${limitKey}" setting (expected array of strings)`,
        };
      }
      if ((raw[limitKey] as string[]).length > 0) {
        return {
          ...base,
          transport: "unsupported",
          unsupportedReason: `uses tool limits ("${limitKey}"), which simple-mcp cannot represent`,
        };
      }
    }
  }

  let startTimeout: number | undefined;
  if (raw.startup_timeout_sec !== undefined) {
    if (
      typeof raw.startup_timeout_sec !== "number" ||
      !Number.isFinite(raw.startup_timeout_sec) ||
      raw.startup_timeout_sec <= 0
    ) {
      return {
        ...base,
        transport: "unsupported",
        unsupportedReason: 'malformed "startup_timeout_sec" setting (expected positive number)',
      };
    }
    startTimeout = Math.round(raw.startup_timeout_sec * 1000);
  }

  if (raw.tool_timeout_sec !== undefined) {
    if (
      typeof raw.tool_timeout_sec !== "number" ||
      !Number.isFinite(raw.tool_timeout_sec) ||
      raw.tool_timeout_sec <= 0
    ) {
      return {
        ...base,
        transport: "unsupported",
        unsupportedReason: 'malformed "tool_timeout_sec" setting (expected positive number)',
      };
    }
    return {
      ...base,
      transport: "unsupported",
      unsupportedReason: 'uses "tool_timeout_sec", which simple-mcp cannot represent',
    };
  }

  const envVars: string[] = [];
  if (raw.env_vars !== undefined) {
    if (!Array.isArray(raw.env_vars) || !raw.env_vars.every((v) => typeof v === "string")) {
      return {
        ...base,
        transport: "unsupported",
        unsupportedReason: 'malformed "env_vars" setting (expected array of strings)',
      };
    }
    envVars.push(...raw.env_vars);
  }

  return {
    ...base,
    transport: "stdio",
    command: raw.command,
    args,
    env,
    envVars,
    ...(startTimeout !== undefined ? { startTimeout } : {}),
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
    return { servers: [], hasSimpleMcp: false, parseError: formatSafeParseError("JSON", err) };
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
        const repoRoot = folderExists ? findGitRoot(projectPath) : undefined;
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
              ...(repoRoot ? { repoRoot } : {}),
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
    return { servers: [], hasSimpleMcp: false, parseError: formatSafeParseError("TOML", err) };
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

export type FolderPlacement = "global" | "repo" | "skip";

export function folderServerKey(directory: string, serverName: string): string {
  return `${directory}\0${serverName}`;
}

export interface ConvertedServer {
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  startTimeout?: number;
  /** Env var names newly created by redacting secret values (user must set these). */
  createdEnvVars: string[];
  /** Secret values extracted during conversion (kept in memory only; never rendered in previews). */
  extractedSecrets: Record<string, string>;
  /** All `${VAR}` names referenced by this server (created or pre-existing). */
  referencedEnvVars: string[];
  /**
   * Non-secret literal env values (such as `TILT_PORT = "10350"`) that are written as
   * declared settings with that default, keyed by setting name. `env` keeps the literal
   * so existing configs can be compared; rendering swaps in `${settings.<key>}`.
   */
  settings: Record<string, { env: string; default: string }>;
}

export interface PlannedServerImport {
  name: string;
  /** Server description written to the config (suggested, or supplied by the user). */
  description: string;
  targetPath: string;
  scope: "global" | "repo";
  directory?: string;
  converted: ConvertedServer;
  sources: DiscoveredServer[];
  alreadyInConfig: boolean;
}

export type UnimportedKind =
  /** Folder-specific server whose folder no longer exists. Never imported. */
  | "stale"
  /** Folder-specific server left in the agent (skipped, or could not go where asked). */
  | "folder"
  /** Anything else: unsupported, conflicting, or already in simple-mcp with other settings. */
  | "other";

export interface UnimportedServer {
  name: string;
  harness: HarnessName;
  scope: "user" | "local";
  directory?: string;
  kind: UnimportedKind;
  reason: string;
}

export interface ConversionResult {
  imports: PlannedServerImport[];
  unimported: UnimportedServer[];
  /** New `${VAR}` variables created by redaction that the user needs to set. */
  createdEnvVars: string[];
  /** Extracted secret values kept in memory only (never rendered in previews). */
  extractedSecrets: Record<string, string>;
  /** All `${VAR}` variables referenced across imported servers. */
  referencedEnvVars: string[];
  /** Planned changes to global and repo `.simple-mcp/config.toml` files. */
  configChanges: PlannedFileChange[];
}

const SECRET_KEY_RE =
  /(?:key|token|secret|pass|pwd|auth|cred|private|cookie|session|jwt|bearer|pat|sig)/i;

const HARMLESS_ENV_VALUE_RE =
  /^(?:\d+|true|false|yes|no|on|off|development|production|staging|test|debug|info|warn|warning|error|trace|silent|localhost|127\.0\.0\.1|0\.0\.0\.0|https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?(?:\/[^\s?#]*)?)$/i;

const TEMPLATE_ONLY_RE = /^\$\{[A-Za-z_][A-Za-z0-9_]*(?::-[^}]*)?\}$/;

const SECRET_FLAG_RE =
  /^--?(?:api[-_]?key|token|access[-_]?token|auth[-_]?token|secret|password|passwd|pwd|auth|authorization|bearer|cookie|header|h|key|pat|credentials?|private[-_]?key)$/i;

const KNOWN_SECRET_PREFIX_RE =
  /^(?:sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{10,}|gho_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[A-Za-z0-9_-]{10,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|glpat-[A-Za-z0-9_-]{10,}|npm_[A-Za-z0-9]{10,}|Bearer\s+\S+|Basic\s+\S+)/;

const URL_CREDENTIALS_RE = /^[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/i;
const ENV_ASSIGNMENT_ARG_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.+)$/;
const ENV_FLAG_ASSIGNMENT_RE = /^(--env|-e)=([A-Za-z_][A-Za-z0-9_]*)=(.+)$/;
const INLINE_ASSIGNMENT_RE = /(?:^|[\s;|&])([A-Za-z_][A-Za-z0-9_]*)=([^\s;|&]+)/g;

function hasUnsafeInlineSecretAssignment(arg: string): boolean {
  if (!/\s/.test(arg)) return false;
  INLINE_ASSIGNMENT_RE.lastIndex = 0;
  let match: RegExpExecArray | null = INLINE_ASSIGNMENT_RE.exec(arg);
  while (match !== null) {
    const key = match[1] ?? "";
    const val = match[2] ?? "";
    if (extractTemplateVarNames(val).length === 0 && !isHarmlessEnvValue(key, val)) {
      return true;
    }
    match = INLINE_ASSIGNMENT_RE.exec(arg);
  }
  return false;
}
const URL_SECRET_QUERY_RE = /[?&](?:api[-_]?key|token|access_token|secret|key|auth)=[^&\s]+/i;

function toEnvVarName(raw: string): string {
  const cleaned = raw
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!cleaned) return "SECRET";
  return /^[0-9]/.test(cleaned) ? `_${cleaned}` : cleaned;
}

function isHarmlessEnvValue(key: string, value: string): boolean {
  if (SECRET_KEY_RE.test(key)) return false;
  return HARMLESS_ENV_VALUE_RE.test(value.trim());
}

function looksLikeSecretArgValue(value: string): boolean {
  if (TEMPLATE_ONLY_RE.test(value)) return false;
  if (KNOWN_SECRET_PREFIX_RE.test(value)) return true;
  if (URL_CREDENTIALS_RE.test(value) || URL_SECRET_QUERY_RE.test(value)) return true;
  return false;
}

function allocateVarName(base: string, used: Set<string>): string {
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  let idx = 2;
  while (used.has(`${base}_${idx}`)) {
    idx++;
  }
  const name = `${base}_${idx}`;
  used.add(name);
  return name;
}

export interface ConvertOptions {
  /** Env keys that must be prefixed with the server name to avoid clashing with another server or existing config. */
  disambiguateEnvKeys?: ReadonlySet<string>;
  /** Variable names already in use in the target config or other servers. */
  reservedVarNames?: Set<string>;
}

/**
 * Convert a discovered stdio server into simple-mcp profile fields,
 * replacing possibly secret values in args and env with `${VAR}`.
 */
export function convertDiscoveredServer(
  server: DiscoveredServer,
  options: ConvertOptions = {},
): ConvertedServer {
  const created = new Set<string>();
  const extractedSecrets: Record<string, string> = {};
  const referenced = new Set<string>();
  const usedVars = options.reservedVarNames ?? new Set<string>();
  const disambiguateEnvKeys = options.disambiguateEnvKeys ?? new Set<string>();
  const serverPrefix = toEnvVarName(server.name);

  // Convert args
  const convertedArgs: string[] = [];
  for (let i = 0; i < server.args.length; i++) {
    const arg = server.args[i] ?? "";

    // Preserve existing ${VAR} templates
    const existingVars = extractTemplateVarNames(arg);
    if (existingVars.length > 0) {
      for (const v of existingVars) referenced.add(v);
      convertedArgs.push(arg);
      continue;
    }

    // Handle --env=NAME=value or -e=NAME=value
    const envFlagMatch = ENV_FLAG_ASSIGNMENT_RE.exec(arg);
    if (envFlagMatch) {
      const flag = envFlagMatch[1] ?? "--env";
      const key = envFlagMatch[2] ?? "";
      const val = envFlagMatch[3] ?? "";
      if (isHarmlessEnvValue(key, val)) {
        convertedArgs.push(arg);
      } else {
        const baseName = toEnvVarName(key);
        const preferred =
          disambiguateEnvKeys.has(baseName) || usedVars.has(baseName)
            ? `${serverPrefix}_${baseName}`
            : baseName;
        const varName = allocateVarName(preferred, usedVars);
        created.add(varName);
        extractedSecrets[varName] = val;
        referenced.add(varName);
        convertedArgs.push(`${flag}=${key}=\${${varName}}`);
      }
      continue;
    }

    // Handle standalone NAME=value arg (e.g. after `-e` in `docker run -e API_TOKEN=secret img`)
    if (!arg.startsWith("-") && !/\s/.test(arg)) {
      const assignMatch = ENV_ASSIGNMENT_ARG_RE.exec(arg);
      if (assignMatch) {
        const key = assignMatch[1] ?? "";
        const val = assignMatch[2] ?? "";
        if (isHarmlessEnvValue(key, val)) {
          convertedArgs.push(arg);
        } else {
          const baseName = toEnvVarName(key);
          const preferred =
            disambiguateEnvKeys.has(baseName) || usedVars.has(baseName)
              ? `${serverPrefix}_${baseName}`
              : baseName;
          const varName = allocateVarName(preferred, usedVars);
          created.add(varName);
          extractedSecrets[varName] = val;
          referenced.add(varName);
          convertedArgs.push(`${key}=\${${varName}}`);
        }
        continue;
      }
    }

    // Handle --flag=value
    const eqIdx = arg.indexOf("=");
    if (eqIdx > 0 && arg.startsWith("-")) {
      const flag = arg.slice(0, eqIdx);
      const val = arg.slice(eqIdx + 1);
      if (SECRET_FLAG_RE.test(flag) || looksLikeSecretArgValue(val)) {
        const flagPart = toEnvVarName(flag.replace(/^-+/, ""));
        const varName = allocateVarName(`${serverPrefix}_${flagPart}`, usedVars);
        created.add(varName);
        extractedSecrets[varName] = val;
        referenced.add(varName);
        convertedArgs.push(`${flag}=\${${varName}}`);
        continue;
      }
    }

    // Handle --flag value (two separate args)
    if (SECRET_FLAG_RE.test(arg) && i + 1 < server.args.length) {
      const nextVal = server.args[i + 1] ?? "";
      const nextVars = extractTemplateVarNames(nextVal);
      if (nextVars.length > 0) {
        for (const v of nextVars) referenced.add(v);
        convertedArgs.push(arg, nextVal);
        i++;
        continue;
      }
      const flagPart = toEnvVarName(arg.replace(/^-+/, ""));
      const varName = allocateVarName(`${serverPrefix}_${flagPart}`, usedVars);
      created.add(varName);
      extractedSecrets[varName] = nextVal;
      referenced.add(varName);
      convertedArgs.push(arg, `\${${varName}}`);
      i++;
      continue;
    }

    // Handle standalone secret-looking arg
    if (looksLikeSecretArgValue(arg)) {
      const varName = allocateVarName(`${serverPrefix}_SECRET`, usedVars);
      created.add(varName);
      extractedSecrets[varName] = arg;
      referenced.add(varName);
      convertedArgs.push(`\${${varName}}`);
      continue;
    }

    convertedArgs.push(arg);
  }

  // Convert env
  const convertedEnv: Record<string, string> = {};
  const settings: ConvertedServer["settings"] = {};
  for (const [k, v] of Object.entries(server.env)) {
    const existingVars = extractTemplateVarNames(v);
    if (existingVars.length > 0) {
      for (const name of existingVars) referenced.add(name);
      convertedEnv[k] = v;
      continue;
    }
    if (isHarmlessEnvValue(k, v)) {
      convertedEnv[k] = v;
      if (isValidEnvName(k)) {
        settings[allocateSettingKey(k, server.name, settings)] = { env: k, default: v };
        referenced.add(k);
      }
      continue;
    }
    const baseName = toEnvVarName(k);
    const preferred =
      disambiguateEnvKeys.has(baseName) || usedVars.has(baseName)
        ? `${serverPrefix}_${baseName}`
        : baseName;
    const varName = allocateVarName(preferred, usedVars);
    created.add(varName);
    extractedSecrets[varName] = v;
    referenced.add(varName);
    convertedEnv[k] = `\${${varName}}`;
  }

  // Convert Codex env_vars pass-throughs into env = { VAR = "${VAR}" }
  for (const varName of server.envVars) {
    referenced.add(varName);
    if (!Object.hasOwn(convertedEnv, varName)) {
      convertedEnv[varName] = `\${${varName}}`;
    }
  }

  return {
    name: server.name,
    command: server.command ?? "",
    args: convertedArgs,
    env: convertedEnv,
    ...(server.startTimeout !== undefined ? { startTimeout: server.startTimeout } : {}),
    createdEnvVars: [...created].sort(),
    extractedSecrets,
    referencedEnvVars: [...referenced].sort(),
    settings,
  };
}

/** `TILT_PORT` on server `tilt` becomes setting `port`; other names are lowercased. */
function allocateSettingKey(
  envKey: string,
  serverName: string,
  taken: Record<string, unknown>,
): string {
  const lower = envKey.toLowerCase();
  const prefix = `${serverName.toLowerCase().replace(/[^a-z0-9]+/g, "_")}_`;
  const stripped = lower.startsWith(prefix) ? lower.slice(prefix.length) : lower;
  let base = (stripped || lower).replace(/[^a-z0-9_]+/g, "_");
  if (!/^[a-z_]/.test(base)) base = `_${base}`;
  let key = base;
  for (let i = 2; Object.hasOwn(taken, key); i++) key = `${base}_${i}`;
  return key;
}

/** Profile name for imported servers. Setup can't tell what a profile is for, only where it came from. */
export const IMPORTED_PROFILE = "imported";

const AGENT_LABELS: Record<HarnessName, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  agy: "Antigravity",
};

export function agentLabel(harness: HarnessName): string {
  return AGENT_LABELS[harness];
}

/** Known packages get a real description; anything else gets an honest placeholder. */
const KNOWN_PACKAGE_DESCRIPTIONS: ReadonlyArray<[RegExp, string]> = [
  [/^chrome-devtools-mcp(?:@|$)/, "Chrome browser automation and debugging"],
  [/^@0xbigboss\/tilt-mcp(?:@|$)/, "Tilt dev environment: resources, status and logs"],
];

export function suggestServerDescription(
  server: Pick<ConvertedServer, "name" | "command" | "args">,
): string {
  const words = [server.command, ...server.args];
  for (const word of words) {
    for (const [re, description] of KNOWN_PACKAGE_DESCRIPTIONS) {
      if (re.test(word)) return description;
    }
  }
  return `${server.name} MCP server (imported by setup; describe what it is for)`;
}

function importedProfileDescription(sources: readonly DiscoveredServer[]): string {
  const agents = [...new Set(sources.map((s) => agentLabel(s.harness)))];
  return `As configured in ${agents.join(" and ")} before simple-mcp setup`;
}

function sameRawDiscoveredServer(a: DiscoveredServer, b: DiscoveredServer): boolean {
  if (a.command !== b.command) return false;
  if (a.startTimeout !== b.startTimeout) return false;
  if (a.args.length !== b.args.length) return false;
  for (let i = 0; i < a.args.length; i++) {
    if (a.args[i] !== b.args[i]) return false;
  }
  const aKeys = Object.keys(a.env).sort();
  const bKeys = Object.keys(b.env).sort();
  if (aKeys.length !== bKeys.length) return false;
  for (let i = 0; i < aKeys.length; i++) {
    const k = aKeys[i];
    if (k !== bKeys[i]) return false;
    if (k && a.env[k] !== b.env[k]) return false;
  }
  const aVars = [...a.envVars].sort();
  const bVars = [...b.envVars].sort();
  if (aVars.length !== bVars.length) return false;
  for (let i = 0; i < aVars.length; i++) {
    if (aVars[i] !== bVars[i]) return false;
  }
  return true;
}

function sameConvertedServer(a: ConvertedServer, b: ConvertedServer): boolean {
  if (a.command !== b.command) return false;
  if (a.startTimeout !== b.startTimeout) return false;
  if (a.args.length !== b.args.length) return false;
  for (let i = 0; i < a.args.length; i++) {
    if (a.args[i] !== b.args[i]) return false;
  }
  const aKeys = Object.keys(a.env).sort();
  const bKeys = Object.keys(b.env).sort();
  if (aKeys.length !== bKeys.length) return false;
  for (let i = 0; i < aKeys.length; i++) {
    const k = aKeys[i];
    if (k !== bKeys[i]) return false;
    if (k && a.env[k] !== b.env[k]) return false;
  }
  return true;
}

function formatTomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
}

function renderConvertedServerBlock(imp: PlannedServerImport): string {
  const server = imp.converted;
  const serverKey = formatTomlKey(server.name);
  const profileKey = `[servers.${serverKey}.profiles.${IMPORTED_PROFILE}]`;
  const lines: string[] = [
    `[servers.${serverKey}]`,
    `description = ${JSON.stringify(imp.description)}`,
    `default = ${JSON.stringify(IMPORTED_PROFILE)}`,
    ...(server.startTimeout !== undefined ? [`startTimeout = ${server.startTimeout}`] : []),
  ];
  const settingByEnv = new Map<string, string>();
  for (const [key, setting] of Object.entries(server.settings)) {
    settingByEnv.set(setting.env, key);
    lines.push(
      "",
      `[servers.${serverKey}.settings.${formatTomlKey(key)}]`,
      `description = ${JSON.stringify(`Sets ${setting.env}. Override with the ${setting.env} environment variable or at runtime.`)}`,
      `env = ${JSON.stringify(setting.env)}`,
      `default = ${JSON.stringify(setting.default)}`,
    );
  }
  lines.push(
    "",
    profileKey,
    `description = ${JSON.stringify(importedProfileDescription(imp.sources))}`,
    `command = ${JSON.stringify(server.command)}`,
  );
  if (server.args.length > 0) {
    lines.push(`args = [${server.args.map((a) => JSON.stringify(a)).join(", ")}]`);
  }
  const envEntries = Object.entries(server.env).sort(([a], [b]) => a.localeCompare(b));
  if (envEntries.length > 0) {
    lines.push("");
    lines.push(`[servers.${serverKey}.profiles.${IMPORTED_PROFILE}.env]`);
    for (const [k, v] of envEntries) {
      const settingKey = settingByEnv.get(k);
      const value = settingKey ? `\${settings.${settingKey}}` : v;
      lines.push(`${formatTomlKey(k)} = ${JSON.stringify(value)}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

function readExistingProfile(
  rawToml: string,
  serverName: string,
): { exists: false } | { exists: true; converted?: ConvertedServer } {
  const parsed = parseToml(rawToml) as Record<string, unknown>;
  const servers = isRecord(parsed.servers) ? parsed.servers : {};
  const entry = servers[serverName];
  if (!isRecord(entry)) return { exists: false };

  const defaultName = typeof entry.default === "string" ? entry.default : "default";
  const profiles = isRecord(entry.profiles) ? entry.profiles : {};
  const profile = profiles[defaultName];
  if (!isRecord(profile) || typeof profile.command !== "string") {
    return { exists: true };
  }
  const args = Array.isArray(profile.args)
    ? profile.args.filter((a): a is string => typeof a === "string")
    : [];
  const declared = isRecord(entry.settings) ? entry.settings : {};
  const env: Record<string, string> = {};
  if (isRecord(profile.env)) {
    for (const [k, v] of Object.entries(profile.env)) {
      if (typeof v !== "string") continue;
      // Setup writes imported literals as `${settings.<key>}` with the literal as default.
      const ref = /^\$\{settings\.([A-Za-z0-9_-]+)\}$/.exec(v);
      const setting = ref?.[1] ? declared[ref[1]] : undefined;
      env[k] = isRecord(setting) && typeof setting.default === "string" ? setting.default : v;
    }
  }
  const startTimeout = typeof entry.startTimeout === "number" ? entry.startTimeout : undefined;
  return {
    exists: true,
    converted: {
      name: serverName,
      command: profile.command,
      args,
      env,
      ...(startTimeout !== undefined ? { startTimeout } : {}),
      createdEnvVars: [],
      extractedSecrets: {},
      referencedEnvVars: [],
      settings: {},
    },
  };
}

/**
 * Convert discovered servers from selected agents into simple-mcp configs,
 * merging identical definitions, reporting conflicts/unsupported/skipped servers,
 * and planning `.simple-mcp/config.toml` file changes. Never writes to disk.
 */
export async function planServerConversions(options: {
  homeDir: string;
  env?: NodeJS.ProcessEnv;
  servers: readonly DiscoveredServer[];
  folderPlacements?: Readonly<Record<string, FolderPlacement>>;
  /** Server descriptions keyed by server name; missing ones get `suggestServerDescription`. */
  descriptions?: Readonly<Record<string, string>>;
}): Promise<ConversionResult> {
  const env = { ...(options.env ?? process.env), SIMPLE_MCP_HOME: options.homeDir };
  const globalPath = globalConfigPath({ env });
  const folderPlacements = options.folderPlacements ?? {};

  const unimported: UnimportedServer[] = [];
  const grouped = new Map<
    string,
    {
      name: string;
      targetPath: string;
      scope: "global" | "repo";
      directory?: string;
      sources: DiscoveredServer[];
    }
  >();

  for (const server of options.servers) {
    if (server.transport !== "stdio") {
      unimported.push({
        name: server.name,
        harness: server.harness,
        scope: server.scope,
        ...(server.directory ? { directory: server.directory } : {}),
        kind: "other",
        reason: server.unsupportedReason ?? "unsupported server",
      });
      continue;
    }

    let targetPath = globalPath;
    let scope: "global" | "repo" = "global";
    let targetDir: string | undefined;

    if (server.scope === "local") {
      const dir = server.directory ?? "";
      const leaveInAgent = (kind: UnimportedKind, reason: string) => {
        unimported.push({
          name: server.name,
          harness: server.harness,
          scope: server.scope,
          directory: dir,
          kind,
          reason,
        });
      };
      // A folder that no longer exists makes the server dead: never import it, whatever was asked.
      if (server.folderExists === false) {
        leaveInAgent("stale", "stale: folder no longer exists");
        continue;
      }
      const placement = folderPlacements[folderServerKey(dir, server.name)] ?? "skip";
      if (placement === "skip") {
        leaveInAgent("folder", "folder-specific, skipped");
        continue;
      }
      if (placement === "repo") {
        if (!server.repoRoot) {
          leaveInAgent("folder", "folder-specific, not inside a git repo");
          continue;
        }
        targetPath = join(server.repoRoot, ".simple-mcp", "config.toml");
        scope = "repo";
        targetDir = server.repoRoot;
      }
    }

    const groupKey = `${targetPath}\0${server.name}`;
    const existing = grouped.get(groupKey);
    if (existing) {
      existing.sources.push(server);
    } else {
      grouped.set(groupKey, {
        name: server.name,
        targetPath,
        scope,
        ...(targetDir ? { directory: targetDir } : {}),
        sources: [server],
      });
    }
  }

  // Read existing target config files once and collect already-used ${VAR} names
  const existingContents = new Map<string, string | null>();
  const reservedVarsByTarget = new Map<string, Set<string>>();
  for (const group of grouped.values()) {
    if (!existingContents.has(group.targetPath)) {
      const content = await readOptionalFile(group.targetPath);
      existingContents.set(group.targetPath, content);
      const used = new Set<string>();
      if (content) {
        const nonComment = content
          .split("\n")
          .filter((line) => !line.trimStart().startsWith("#"))
          .join("\n");
        for (const v of extractTemplateVarNames(nonComment)) used.add(v);
      }
      reservedVarsByTarget.set(group.targetPath, used);
    }
  }

  // Filter out conflicting groups BEFORE redaction by comparing original values
  const nonConflictingGroups: Array<{
    name: string;
    targetPath: string;
    scope: "global" | "repo";
    directory?: string;
    sources: DiscoveredServer[];
  }> = [];

  for (const group of grouped.values()) {
    const first = group.sources[0];
    if (!first) continue;

    const allMatch = group.sources.every((src) => sameRawDiscoveredServer(first, src));
    if (!allMatch) {
      const agents = [...new Set(group.sources.map((s) => s.harness))].join(", ");
      for (const src of group.sources) {
        unimported.push({
          name: src.name,
          harness: src.harness,
          scope: src.scope,
          ...(src.directory ? { directory: src.directory } : {}),
          kind: "other",
          reason: `conflicting definitions across agents (${agents})`,
        });
      }
      continue;
    }
    nonConflictingGroups.push(group);
  }

  // Detect env keys used with different secret values across different servers in the same target file
  const disambiguateByTarget = new Map<string, Set<string>>();
  const envValueByTargetAndKey = new Map<string, Map<string, Set<string>>>();
  for (const group of nonConflictingGroups) {
    const first = group.sources[0];
    if (!first) continue;
    let keyMap = envValueByTargetAndKey.get(group.targetPath);
    if (!keyMap) {
      keyMap = new Map();
      envValueByTargetAndKey.set(group.targetPath, keyMap);
    }
    for (const [k, v] of Object.entries(first.env)) {
      if (extractTemplateVarNames(v).length > 0 || isHarmlessEnvValue(k, v)) continue;
      const varKey = toEnvVarName(k);
      let vals = keyMap.get(varKey);
      if (!vals) {
        vals = new Set();
        keyMap.set(varKey, vals);
      }
      vals.add(v);
    }
  }
  for (const [targetPath, keyMap] of envValueByTargetAndKey) {
    const disambig = new Set<string>();
    for (const [varKey, vals] of keyMap) {
      if (vals.size > 1) disambig.add(varKey);
    }
    disambiguateByTarget.set(targetPath, disambig);
  }

  const imports: PlannedServerImport[] = [];
  const createdEnvVars = new Set<string>();
  const extractedSecrets: Record<string, string> = {};
  const referencedEnvVars = new Set<string>();

  for (const group of nonConflictingGroups) {
    const first = group.sources[0];
    if (!first) continue;

    const before = existingContents.get(group.targetPath) ?? null;
    const reservedVars = reservedVarsByTarget.get(group.targetPath) ?? new Set<string>();
    const disambiguateEnvKeys = disambiguateByTarget.get(group.targetPath) ?? new Set<string>();

    // Check against existing simple-mcp config first (using a fresh copy of reservedVars if checking match)
    let alreadyInConfig = false;
    let converted: ConvertedServer;
    if (before !== null && before.trim() !== "") {
      const existing = readExistingProfile(before, group.name);
      if (existing.exists) {
        const probe = convertDiscoveredServer(first, { disambiguateEnvKeys });
        if (existing.converted && sameConvertedServer(existing.converted, probe)) {
          alreadyInConfig = true;
          converted = probe;
        } else {
          for (const src of group.sources) {
            unimported.push({
              name: src.name,
              harness: src.harness,
              scope: src.scope,
              ...(src.directory ? { directory: src.directory } : {}),
              kind: "other",
              reason: `already exists in ${group.targetPath} with different settings`,
            });
          }
          continue;
        }
      } else {
        converted = convertDiscoveredServer(first, {
          disambiguateEnvKeys,
          reservedVarNames: reservedVars,
        });
      }
    } else {
      converted = convertDiscoveredServer(first, {
        disambiguateEnvKeys,
        reservedVarNames: reservedVars,
      });
    }

    for (const v of converted.createdEnvVars) createdEnvVars.add(v);
    for (const [k, v] of Object.entries(converted.extractedSecrets)) {
      if (!(k in extractedSecrets)) extractedSecrets[k] = v;
    }
    for (const v of converted.referencedEnvVars) referencedEnvVars.add(v);

    const description = options.descriptions?.[group.name]?.trim();
    imports.push({
      name: group.name,
      description: description || suggestServerDescription(converted),
      targetPath: group.targetPath,
      scope: group.scope,
      ...(group.directory ? { directory: group.directory } : {}),
      converted,
      sources: group.sources,
      alreadyInConfig,
    });
  }

  // Build planned config file changes
  const importsByFile = new Map<string, PlannedServerImport[]>();
  for (const imp of imports) {
    if (imp.alreadyInConfig) continue;
    const list = importsByFile.get(imp.targetPath);
    if (list) list.push(imp);
    else importsByFile.set(imp.targetPath, [imp]);
  }

  const configChanges: PlannedFileChange[] = [];
  for (const [targetPath, fileImports] of importsByFile) {
    const before = existingContents.get(targetPath) ?? null;
    const blocks = fileImports.map((imp) => renderConvertedServerBlock(imp)).join("\n");
    const fileScope = targetPath === globalPath ? "global" : "repo";
    let after: string;
    if (before === null) {
      after = newConfigWithServers(fileScope, blocks);
    } else if (before.trim().length === 0) {
      after = `version = 1\n\n${blocks}`;
    } else {
      const normalized = before.endsWith("\n") ? before : `${before}\n`;
      after = `${normalized}\n${blocks}`;
    }

    const parsedAfter = parseToml(after);
    const validated = ConfigSchema.safeParse(parsedAfter);
    if (!validated.success) {
      throw new Error(
        `Generated config for ${targetPath} failed validation: ${validated.error.issues[0]?.message ?? "invalid config"}`,
      );
    }

    const scopeLabel = targetPath === globalPath ? "global" : "repo";
    const change: PlannedFileChange = {
      path: targetPath,
      before,
      after,
      description: before === null ? `Create ${scopeLabel} config` : `Update ${scopeLabel} config`,
    };
    if (hasChanges(change)) {
      configChanges.push(change);
    }
  }

  return {
    imports,
    unimported,
    createdEnvVars: [...createdEnvVars].sort(),
    extractedSecrets,
    referencedEnvVars: [...referencedEnvVars].sort(),
    configChanges,
  };
}

export interface SetupPlanOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  /** Which installed agents to configure. Defaults to all installed agents. */
  selectedAgents?: readonly HarnessName[];
  /** Placement choices for folder-specific servers, keyed by `folderServerKey(dir, name)`. */
  folderPlacements?: Readonly<Record<string, FolderPlacement>>;
  /** Descriptions for imported servers, keyed by server name (defaults are suggested). */
  descriptions?: Readonly<Record<string, string>>;
  /** Save extracted secret values into `~/.simple-mcp/.env` (mode 0600) so imported servers keep working. */
  saveSecretsToEnv?: boolean;
  /** Override package version for pinned npx URL (used in tests). */
  pkgVersion?: string;
}

export interface SetupPlan {
  homeDir: string;
  discoveredAgents: DiscoveredAgent[];
  selectedAgents: HarnessName[];
  imports: PlannedServerImport[];
  unimported: UnimportedServer[];
  createdEnvVars: string[];
  /** Extracted secret values kept in memory only (never included in previews). */
  extractedSecrets: Record<string, string>;
  referencedEnvVars: string[];
  /** Optional update to `~/.simple-mcp/.env` (mode 0600) when `saveSecretsToEnv` is enabled. */
  envChange?: PlannedFileChange;
  /** Changes to global and repo `.simple-mcp/config.toml` files (write first). */
  configChanges: PlannedFileChange[];
  /** Changes to agent config files (write second). */
  agentChanges: PlannedFileChange[];
  warnings: string[];
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchesCodexServerHeader(line: string, serverName: string): boolean {
  const escaped = escapeRegExp(serverName);
  const keyPattern = `(?:${escaped}|"${escaped}"|'${escaped}')`;
  const re = new RegExp(`^\\s*\\[mcp_servers\\.${keyPattern}(?:\\.|\\])`);
  return re.test(line);
}

const ANY_TOML_TABLE_RE = /^\s*\[/;

/**
 * Surgically remove `[mcp_servers.<name>]` and any sub-tables `[mcp_servers.<name>.*]`
 * from a Codex `config.toml` string, keeping all unrelated text and comments untouched.
 */
export function removeCodexServerTable(before: string, serverName: string): string {
  const lines = before.split("\n");
  const kept: string[] = [];
  let skipping = false;
  let skippedBlock: string[] = [];

  const flushTrailingForNextTable = () => {
    // Walk backwards over comments directly above the next table, plus blank lines before them
    let cut = skippedBlock.length;
    while (cut > 0 && (skippedBlock[cut - 1] ?? "").trimStart().startsWith("#")) {
      cut--;
    }
    const trailingComments = skippedBlock.slice(cut);
    let blankStart = cut;
    while (blankStart > 0 && (skippedBlock[blankStart - 1] ?? "").trim() === "") {
      blankStart--;
    }
    const hadBlankBeforeNext = blankStart < cut;

    if (kept.length > 0 && (hadBlankBeforeNext || trailingComments.length > 0)) {
      if ((kept[kept.length - 1] ?? "").trim() !== "") {
        kept.push("");
      }
    }
    kept.push(...trailingComments);
    skippedBlock = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (ANY_TOML_TABLE_RE.test(line)) {
      if (matchesCodexServerHeader(line, serverName)) {
        if (skipping) {
          skippedBlock = [];
        } else if (kept.length > 0 && (kept[kept.length - 1] ?? "").trim() === "") {
          kept.pop();
        }
        skipping = true;
        continue;
      }
      if (skipping) {
        flushTrailingForNextTable();
        skipping = false;
      }
    }
    if (skipping) {
      skippedBlock.push(line);
    } else {
      kept.push(line);
    }
  }

  // Trim leading blank lines left behind if the first table was removed
  while (kept.length > 0 && (kept[0] ?? "").trim() === "") {
    kept.shift();
  }

  const joined = kept.join("\n");
  if (joined.trim() === "") return "";
  return joined.endsWith("\n") ? joined : `${joined}\n`;
}

function sameSimpleMcpJsonEntry(existing: unknown, expected: Record<string, unknown>): boolean {
  if (!isRecord(existing)) return false;
  const existingKeys = Object.keys(existing).sort();
  const expectedKeys = Object.keys(expected).sort();
  if (existingKeys.length !== expectedKeys.length) return false;
  for (let i = 0; i < existingKeys.length; i++) {
    const key = existingKeys[i];
    if (key !== expectedKeys[i]) return false;
    if (key && JSON.stringify(existing[key]) !== JSON.stringify(expected[key])) {
      return false;
    }
  }
  return true;
}

function planJsonAgentEdit(
  agent: DiscoveredAgent,
  before: string | null,
  toRemove: readonly DiscoveredServer[],
  pkgVersion: string,
): PlannedFileChange | null {
  const harness = agent.harness as "claude-code" | "agy";
  const isEmptyOrMissing = before === null || (harness === "agy" && before.trim() === "");
  const serveEntry = buildServeEntry(pkgVersion);
  const desiredEntry: Record<string, unknown> =
    harness === "claude-code" ? { type: "stdio", ...serveEntry } : { ...serveEntry };

  const previewLines: string[] = [
    before === null ? `--- ${agent.configPath} (new file)` : `--- ${agent.configPath}`,
    `+++ ${agent.configPath}`,
  ];

  if (isEmptyOrMissing) {
    const after = `${JSON.stringify({ mcpServers: { "simple-mcp": desiredEntry } }, null, 2)}\n`;
    const entryLines = JSON.stringify({ "simple-mcp": desiredEntry }, null, 2)
      .split("\n")
      .slice(1, -1)
      .map((l) => `+ ${l}`);
    previewLines.push(...entryLines);
    return {
      path: agent.configPath,
      before,
      after,
      description: `Configure ${harness}`,
      newFileMode: 0o600,
      preview: previewLines.join("\n"),
    };
  }

  let current = before;
  for (const srv of toRemove) {
    if (srv.scope === "local" && srv.directory) {
      current = removeProjectMcpServerEntry(current, srv.directory, srv.name);
      previewLines.push(`- remove server "${srv.name}" (local: ${srv.directory})`);
    } else {
      current = removeMcpServerEntry(current, srv.name);
      previewLines.push(`- remove server "${srv.name}" (user)`);
    }
  }

  const parsed = JSON.parse(current) as Record<string, unknown>;
  const mcpServers = isRecord(parsed.mcpServers) ? parsed.mcpServers : {};
  const alreadyMatches =
    Object.hasOwn(mcpServers, "simple-mcp") &&
    sameSimpleMcpJsonEntry(mcpServers["simple-mcp"], desiredEntry);

  if (!alreadyMatches) {
    const replacing = Object.hasOwn(mcpServers, "simple-mcp");
    current = spliceMcpServerEntry(current, "simple-mcp", desiredEntry);
    JSON.parse(current);
    if (replacing) {
      previewLines.push(`-   "simple-mcp": { /* existing entry updated */ }`);
    }
    const entryLines = JSON.stringify({ "simple-mcp": desiredEntry }, null, 2)
      .split("\n")
      .slice(1, -1)
      .map((l) => `+ ${l}`);
    previewLines.push(...entryLines);
  } else {
    JSON.parse(current);
  }

  const change: PlannedFileChange = {
    path: agent.configPath,
    before,
    after: current,
    description: `Configure ${harness}`,
    newFileMode: 0o600,
    preview: previewLines.join("\n"),
  };
  return hasChanges(change) ? change : null;
}

function planCodexAgentEdit(
  agent: DiscoveredAgent,
  before: string | null,
  toRemove: readonly DiscoveredServer[],
  allEnvVars: readonly string[],
  pkgVersion: string,
): PlannedFileChange | null {
  const previewLines: string[] = [
    before === null ? `--- ${agent.configPath} (new file)` : `--- ${agent.configPath}`,
    `+++ ${agent.configPath}`,
  ];

  let current = before ?? "";
  for (const srv of toRemove) {
    current = removeCodexServerTable(current, srv.name);
    previewLines.push(`- remove server "${srv.name}" (user)`);
  }

  let parsed: Record<string, unknown> = {};
  if (current.trim() !== "") {
    parsed = parseToml(current) as Record<string, unknown>;
  }

  const mcpServers = isRecord(parsed.mcp_servers) ? parsed.mcp_servers : {};
  for (const srv of toRemove) {
    if (Object.hasOwn(mcpServers, srv.name)) {
      throw new Error(
        `Cannot safely remove "${srv.name}" from ${agent.configPath} without reformatting unrelated text.`,
      );
    }
  }

  const existingSimpleMcp = isRecord(mcpServers["simple-mcp"])
    ? mcpServers["simple-mcp"]
    : undefined;
  const existingEnvVars = Array.isArray(existingSimpleMcp?.env_vars)
    ? existingSimpleMcp.env_vars.filter((v): v is string => typeof v === "string")
    : [];
  const mergedEnvVars = [...new Set([...existingEnvVars, ...allEnvVars])].sort();

  const serveEntry = buildServeEntry(pkgVersion);
  const isStandardCommand =
    existingSimpleMcp !== undefined &&
    existingSimpleMcp.command === serveEntry.command &&
    Array.isArray(existingSimpleMcp.args) &&
    existingSimpleMcp.args.length === serveEntry.args.length &&
    existingSimpleMcp.args.every((a, i) => a === serveEntry.args[i]);

  const alreadyMatches =
    isStandardCommand &&
    JSON.stringify([...existingEnvVars].sort()) === JSON.stringify(mergedEnvVars);

  let after = current;
  if (!alreadyMatches) {
    if (current.trim() === "") {
      after = renderCodexBlock(mergedEnvVars, pkgVersion);
      previewLines.push(
        ...after
          .trimEnd()
          .split("\n")
          .map((l) => `+ ${l}`),
      );
    } else {
      const edited = editCodexTable(current, agent.configPath, {
        hasExistingSimpleMcp: existingSimpleMcp !== undefined,
        updateCommandAndArgs: !isStandardCommand,
        envVars: mergedEnvVars,
        pkgVersion,
      });
      after = edited.after;
      previewLines.push(...edited.previewLines);
    }
  }

  if (after.trim() !== "") {
    parseToml(after);
  }

  const change: PlannedFileChange = {
    path: agent.configPath,
    before,
    after,
    description: "Configure codex",
    newFileMode: 0o600,
    preview: previewLines.join("\n"),
  };
  return hasChanges(change) ? change : null;
}

async function collectExistingGlobalEnvVars(globalPath: string): Promise<string[]> {
  const raw = await readOptionalFile(globalPath);
  if (!raw) return [];
  const nonComment = raw
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n");
  return [...new Set(extractTemplateVarNames(nonComment))].sort();
}

/**
 * Plan a full `simple-mcp setup`: discover agents, convert & merge servers,
 * plan simple-mcp config writes, and plan agent config edits (removing imported
 * servers and adding/updating the pinned `simple-mcp` entry). Never writes to disk.
 */
export async function planSetup(options: SetupPlanOptions = {}): Promise<SetupPlan> {
  const pkgVersion = options.pkgVersion ?? version;
  const discovery = await discoverAgents({
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    ...(options.env ? { env: options.env } : {}),
  });

  const installedHarnesses = discovery.agents.filter((a) => a.installed).map((a) => a.harness);
  const selectedAgents = options.selectedAgents
    ? options.selectedAgents.filter((h) => installedHarnesses.includes(h))
    : installedHarnesses;

  const selectedSet = new Set<HarnessName>(selectedAgents);
  const warnings: string[] = [];

  const candidateServers: DiscoveredServer[] = [];
  for (const agent of discovery.agents) {
    if (!selectedSet.has(agent.harness)) continue;
    if (agent.parseError) {
      warnings.push(`Skipping ${agent.harness} (${agent.configPath}): ${agent.parseError}.`);
      continue;
    }
    candidateServers.push(...agent.servers);
  }

  const conversion = await planServerConversions({
    homeDir: discovery.homeDir,
    ...(options.env ? { env: options.env } : {}),
    servers: candidateServers,
    ...(options.folderPlacements ? { folderPlacements: options.folderPlacements } : {}),
    ...(options.descriptions ? { descriptions: options.descriptions } : {}),
  });

  // Ensure a starter global config exists if no global config exists and none was planned
  const env = { ...(options.env ?? process.env), SIMPLE_MCP_HOME: discovery.homeDir };
  const gPath = globalConfigPath({ env });
  const configChanges = [...conversion.configChanges];
  const hasGlobalChange = configChanges.some((c) => c.path === gPath);
  if (!hasGlobalChange && selectedAgents.length > 0) {
    const beforeGlobal = await readOptionalFile(gPath);
    if (beforeGlobal === null) {
      configChanges.push({
        path: gPath,
        before: null,
        after: starterConfig("global"),
        description: "Create starter global config",
      });
    }
  }

  // Group imported source entries by harness for removal
  const removalsByHarness = new Map<HarnessName, DiscoveredServer[]>();
  for (const imp of conversion.imports) {
    for (const src of imp.sources) {
      const list = removalsByHarness.get(src.harness);
      if (list) list.push(src);
      else removalsByHarness.set(src.harness, [src]);
    }
  }

  const existingGlobalVars = await collectExistingGlobalEnvVars(gPath);
  const allCodexEnvVars = [
    ...new Set([...existingGlobalVars, ...conversion.referencedEnvVars]),
  ].sort();

  const agentChanges: PlannedFileChange[] = [];
  for (const agent of discovery.agents) {
    if (!selectedSet.has(agent.harness) || agent.parseError) continue;
    const before = await readOptionalFile(agent.configPath);
    const toRemove = removalsByHarness.get(agent.harness) ?? [];

    const change =
      agent.harness === "codex"
        ? planCodexAgentEdit(agent, before, toRemove, allCodexEnvVars, pkgVersion)
        : planJsonAgentEdit(agent, before, toRemove, pkgVersion);

    if (change) {
      agentChanges.push(change);
    }
  }

  let envChange: PlannedFileChange | undefined;
  if (options.saveSecretsToEnv && Object.keys(conversion.extractedSecrets).length > 0) {
    const targetEnvPath = globalEnvPath({ homeDir: discovery.homeDir });
    const planned = await planEnvFileUpdate(targetEnvPath, conversion.extractedSecrets);
    if (hasChanges(planned)) {
      envChange = planned;
    }
  }

  return {
    homeDir: discovery.homeDir,
    discoveredAgents: discovery.agents,
    selectedAgents,
    imports: conversion.imports,
    unimported: conversion.unimported,
    createdEnvVars: conversion.createdEnvVars,
    extractedSecrets: conversion.extractedSecrets,
    referencedEnvVars: conversion.referencedEnvVars,
    ...(envChange ? { envChange } : {}),
    configChanges,
    agentChanges,
    warnings,
  };
}

/**
 * Apply a planned setup: writes user-only backups first, then simple-mcp configs
 * (and optional `~/.simple-mcp/.env`), then agent configs, rolling back all changes
 * if any write fails.
 */
export async function applySetupPlan(
  plan: SetupPlan,
  options: {
    backupDir?: string;
    beforeWrite?: (change: PlannedFileChange) => Promise<void> | void;
  } = {},
): Promise<ApplyWithBackupResult> {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupDir = options.backupDir ?? join(plan.homeDir, ".simple-mcp", "backups", stamp);
  const ordered = [
    ...plan.configChanges,
    ...(plan.envChange ? [plan.envChange] : []),
    ...plan.agentChanges,
  ];
  return applyPlannedChangesWithBackup(ordered, {
    backupDir,
    ...(options.beforeWrite ? { beforeWrite: options.beforeWrite } : {}),
  });
}
