import { accessSync, constants, existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { parse as parseToml } from "smol-toml";
import {
  discoverConfigPath,
  globalConfigPath,
  loadLayeredConfig,
  type ResolveConfigOptions,
} from "./config.js";
import { STARTER_CONFIG } from "./init.js";
import { hasChanges, type PlannedFileChange } from "./safe-write.js";
import { extractTemplateVarNames } from "./templates.js";

export const HARNESS_NAMES = ["claude-code", "codex", "agy"] as const;
export type HarnessName = (typeof HARNESS_NAMES)[number];

export function isHarnessName(value: string): value is HarnessName {
  return (HARNESS_NAMES as readonly string[]).includes(value);
}

export function formatValidHarnessNames(): string {
  return HARNESS_NAMES.join(", ");
}

export interface ExistingServerWarning {
  name: string;
  scope: "user" | "project";
  removeCommand: string;
}

export interface InstallOptions {
  harness: string | undefined;
  config?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}

export interface PlannedInstallResult {
  harness: HarnessName;
  harnessConfigPath: string;
  changes: PlannedFileChange[];
  existingServers: ExistingServerWarning[];
  warnings: string[];
  codexEnvVars?: string[];
}

const HARNESS_BINARIES: Record<HarnessName, string> = {
  "claude-code": "claude",
  codex: "codex",
  agy: "agy",
};

function resolveHomeDir(options: { homeDir?: string; env?: NodeJS.ProcessEnv }): string {
  return (
    options.homeDir ??
    options.env?.SIMPLE_MCP_HOME ??
    options.env?.HOME ??
    process.env.SIMPLE_MCP_HOME ??
    homedir()
  );
}

export function resolveHarnessConfigPath(
  harness: HarnessName,
  options: { homeDir?: string; env?: NodeJS.ProcessEnv } = {},
): string {
  const home = resolveHomeDir(options);
  const env = options.env ?? process.env;
  switch (harness) {
    case "claude-code":
      return join(home, ".claude.json");
    case "codex":
      return env.CODEX_HOME
        ? join(env.CODEX_HOME, "config.toml")
        : join(home, ".codex", "config.toml");
    case "agy":
      return join(home, ".gemini", "config", "mcp_config.json");
  }
}

function isBinaryOnPath(binary: string, pathEnv: string | undefined): boolean {
  if (!pathEnv) return false;
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, binary);
    try {
      accessSync(candidate, constants.X_OK);
      return true;
    } catch {
      // keep searching
    }
  }
  return false;
}

function isHarnessInstalled(
  harness: HarnessName,
  configPath: string,
  env: NodeJS.ProcessEnv,
): boolean {
  if (isBinaryOnPath(HARNESS_BINARIES[harness], env.PATH)) {
    return true;
  }
  if (existsSync(configPath)) {
    return true;
  }
  // For codex and agy, having the config directory (~/.codex or ~/.gemini) indicates installation.
  if (harness === "codex" || harness === "agy") {
    return existsSync(dirname(configPath));
  }
  return false;
}

async function readOptionalFile(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

/**
 * Collect all `${VAR}` and `${VAR:-default}` variable names used in both the global
 * and repo `.simple-mcp/config.toml` files (never values).
 */
async function collectConfigEnvVarNames(
  explicitConfig: string | undefined,
  resolveOpts: ResolveConfigOptions,
): Promise<string[]> {
  const names = new Set<string>();
  const loaded = await loadLayeredConfig(explicitConfig, resolveOpts);
  for (const server of Object.values(loaded.config.servers)) {
    for (const profile of Object.values(server.profiles)) {
      for (const arg of profile.args) {
        for (const v of extractTemplateVarNames(arg)) names.add(v);
      }
      if (profile.env) {
        for (const val of Object.values(profile.env)) {
          for (const v of extractTemplateVarNames(val)) names.add(v);
        }
      }
    }
  }

  // Also scan non-comment lines of raw files in case a server had a validation error
  // but still references ${VAR}.
  const gPath = globalConfigPath(resolveOpts);
  const discovery = discoverConfigPath(explicitConfig, resolveOpts);
  const rawPaths = [
    gPath,
    ...(discovery.found && discovery.configPath !== gPath ? [discovery.configPath] : []),
  ];
  for (const p of rawPaths) {
    const raw = await readOptionalFile(p);
    if (raw) {
      const nonCommentText = raw
        .split("\n")
        .filter((line) => !line.trimStart().startsWith("#"))
        .join("\n");
      for (const v of extractTemplateVarNames(nonCommentText)) names.add(v);
    }
  }

  return [...names].sort();
}

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function sameSimpleMcpEntry(existing: unknown, expected: Record<string, unknown>): boolean {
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

function planJsonHarness(
  harness: "claude-code" | "agy",
  configPath: string,
  before: string | null,
): {
  change: PlannedFileChange;
  existingServers: ExistingServerWarning[];
  warnings: string[];
} {
  const warnings: string[] = [];
  const existingServers: ExistingServerWarning[] = [];

  let parsed: Record<string, unknown>;
  if (before === null || (harness === "agy" && before.trim() === "")) {
    parsed = {};
  } else {
    let raw: unknown;
    try {
      raw = JSON.parse(before);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Cannot edit ${configPath}: file is not valid JSON (${msg}). Leaving it untouched.`,
      );
    }
    if (!isRecord(raw)) {
      throw new Error(
        `Cannot edit ${configPath}: expected a JSON object at top level. Leaving it untouched.`,
      );
    }
    parsed = raw;
  }

  const removePrefix = harness === "claude-code" ? "claude mcp remove" : "agy mcp remove";
  const removeSuffix = harness === "claude-code" ? " -s user" : "";

  const mcpServers = isRecord(parsed.mcpServers) ? { ...parsed.mcpServers } : {};
  for (const serverName of Object.keys(mcpServers)) {
    if (serverName !== "simple-mcp") {
      existingServers.push({
        name: serverName,
        scope: "user",
        removeCommand: `${removePrefix} ${serverName}${removeSuffix}`,
      });
    }
  }

  if (harness === "claude-code" && isRecord(parsed.projects)) {
    const seenProjectServers = new Set<string>();
    for (const proj of Object.values(parsed.projects)) {
      if (isRecord(proj) && isRecord(proj.mcpServers)) {
        for (const serverName of Object.keys(proj.mcpServers)) {
          if (serverName !== "simple-mcp" && !seenProjectServers.has(serverName)) {
            seenProjectServers.add(serverName);
            existingServers.push({
              name: serverName,
              scope: "project",
              removeCommand: `claude mcp remove ${serverName} -s project`,
            });
          }
        }
      }
    }
  }

  const desiredEntry: Record<string, unknown> =
    harness === "claude-code"
      ? { type: "stdio", command: "simple-mcp", args: ["serve"] }
      : { command: "simple-mcp", args: ["serve"] };

  if (
    Object.hasOwn(mcpServers, "simple-mcp") &&
    sameSimpleMcpEntry(mcpServers["simple-mcp"], desiredEntry)
  ) {
    return {
      change: {
        path: configPath,
        before,
        after: before ?? "",
        description: `Configure ${harness}`,
      },
      existingServers,
      warnings,
    };
  }

  if (Object.hasOwn(mcpServers, "simple-mcp")) {
    warnings.push(
      `Existing "simple-mcp" entry in ${configPath} has custom settings that will be replaced.`,
    );
  }

  const updated: Record<string, unknown> = {
    ...parsed,
    mcpServers: {
      ...mcpServers,
      "simple-mcp": desiredEntry,
    },
  };

  const after = `${JSON.stringify(updated, null, 2)}\n`;
  return {
    change: {
      path: configPath,
      before,
      after,
      description: `Configure ${harness}`,
      contextLines: 0,
    },
    existingServers,
    warnings,
  };
}

function renderCodexBlock(envVars: string[]): string {
  const lines = ["[mcp_servers.simple-mcp]", 'command = "simple-mcp"', 'args = ["serve"]'];
  if (envVars.length > 0) {
    lines.push(`env_vars = [${envVars.map((v) => JSON.stringify(v)).join(", ")}]`);
  }
  return `${lines.join("\n")}\n`;
}

const SIMPLE_MCP_TABLE_HEADER_RE =
  /^\s*\[mcp_servers\.(?:simple-mcp|"simple-mcp"|'simple-mcp')\]\s*(?:#.*)?$/;
const ANY_TABLE_HEADER_RE = /^\s*\[/;

function replaceOrAppendCodexTable(before: string, block: string): string {
  const lines = before.split("\n");
  const startIdx = lines.findIndex((line) => SIMPLE_MCP_TABLE_HEADER_RE.test(line));
  if (startIdx === -1) {
    if (before.trim().length === 0) {
      return block;
    }
    const normalized = before.endsWith("\n") ? before : `${before}\n`;
    return `${normalized}\n${block}`;
  }

  let endIdx = startIdx + 1;
  while (endIdx < lines.length && !ANY_TABLE_HEADER_RE.test(lines[endIdx] ?? "")) {
    endIdx++;
  }

  // Preserve trailing blank lines before the next table header.
  let trailingBlank = 0;
  while (
    endIdx - 1 - trailingBlank > startIdx &&
    (lines[endIdx - 1 - trailingBlank] ?? "").trim() === ""
  ) {
    trailingBlank++;
  }

  const blockLines = block.trimEnd().split("\n");
  const nextLines = [
    ...lines.slice(0, startIdx),
    ...blockLines,
    ...lines.slice(endIdx - trailingBlank),
  ];
  const joined = nextLines.join("\n");
  return joined.endsWith("\n") ? joined : `${joined}\n`;
}

function planCodexHarness(
  configPath: string,
  before: string | null,
  configEnvVars: string[],
): {
  change: PlannedFileChange;
  existingServers: ExistingServerWarning[];
  warnings: string[];
  codexEnvVars: string[];
} {
  const warnings: string[] = [];
  const existingServers: ExistingServerWarning[] = [];

  let parsed: Record<string, unknown> = {};
  if (before !== null && before.trim() !== "") {
    try {
      parsed = parseToml(before) as Record<string, unknown>;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Cannot edit ${configPath}: file is not valid TOML (${msg}). Leaving it untouched.`,
      );
    }
  }

  const mcpServers = isRecord(parsed.mcp_servers) ? parsed.mcp_servers : {};
  for (const serverName of Object.keys(mcpServers)) {
    if (serverName !== "simple-mcp") {
      existingServers.push({
        name: serverName,
        scope: "user",
        removeCommand: `codex mcp remove ${serverName}`,
      });
    }
  }

  const existingSimpleMcp = isRecord(mcpServers["simple-mcp"])
    ? mcpServers["simple-mcp"]
    : undefined;
  const existingEnvVars = Array.isArray(existingSimpleMcp?.env_vars)
    ? existingSimpleMcp.env_vars.filter((v): v is string => typeof v === "string")
    : [];

  const mergedEnvVars = [...new Set([...existingEnvVars, ...configEnvVars])].sort();

  const alreadyMatches =
    existingSimpleMcp !== undefined &&
    existingSimpleMcp.command === "simple-mcp" &&
    Array.isArray(existingSimpleMcp.args) &&
    existingSimpleMcp.args.length === 1 &&
    existingSimpleMcp.args[0] === "serve" &&
    JSON.stringify([...existingEnvVars].sort()) === JSON.stringify(mergedEnvVars);

  if (alreadyMatches && before !== null) {
    return {
      change: {
        path: configPath,
        before,
        after: before,
        description: "Configure codex",
      },
      existingServers,
      warnings,
      codexEnvVars: mergedEnvVars,
    };
  }

  if (existingSimpleMcp !== undefined) {
    const isStandardCommand =
      existingSimpleMcp.command === "simple-mcp" &&
      Array.isArray(existingSimpleMcp.args) &&
      existingSimpleMcp.args.length === 1 &&
      existingSimpleMcp.args[0] === "serve";
    if (!isStandardCommand) {
      warnings.push(
        `Existing "simple-mcp" entry in ${configPath} has custom settings that will be replaced.`,
      );
    }
  }

  const block = renderCodexBlock(mergedEnvVars);
  const after = before === null ? block : replaceOrAppendCodexTable(before, block);

  // Validate the resulting TOML parses cleanly.
  try {
    parseToml(after);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Generated Codex config failed TOML validation (${msg}).`);
  }

  return {
    change: {
      path: configPath,
      before,
      after,
      description: "Configure codex",
      contextLines: 0,
    },
    existingServers,
    warnings,
    codexEnvVars: mergedEnvVars,
  };
}

/**
 * Plan installing simple-mcp as a user-level MCP server in one named harness.
 * Reads and modifies only the named harness's config, plus offers a starter
 * `~/.simple-mcp/config.toml` if none exists. Never writes to disk.
 */
export async function planInstall(options: InstallOptions): Promise<PlannedInstallResult> {
  const rawName = options.harness?.trim();
  if (!rawName) {
    throw new Error(
      `Missing harness name. Usage: simple-mcp install <harness-name>\nValid harness names: ${formatValidHarnessNames()}`,
    );
  }
  if (!isHarnessName(rawName)) {
    throw new Error(
      `Unknown harness "${rawName}". Valid harness names: ${formatValidHarnessNames()}`,
    );
  }

  const harness: HarnessName = rawName;
  const env = options.env ?? process.env;
  const homeDir = resolveHomeDir({ ...(options.homeDir ? { homeDir: options.homeDir } : {}), env });
  const harnessConfigPath = resolveHarnessConfigPath(harness, { homeDir, env });

  if (!isHarnessInstalled(harness, harnessConfigPath, env)) {
    throw new Error(
      `${harness} does not appear to be installed ("${HARNESS_BINARIES[harness]}" not found on PATH and ${harnessConfigPath} does not exist).`,
    );
  }

  const resolveOpts: ResolveConfigOptions = {
    ...(options.cwd ? { cwd: options.cwd } : {}),
    env: { ...env, SIMPLE_MCP_HOME: homeDir },
  };

  const beforeHarness = await readOptionalFile(harnessConfigPath);
  const changes: PlannedFileChange[] = [];
  let existingServers: ExistingServerWarning[] = [];
  let warnings: string[] = [];
  let codexEnvVars: string[] | undefined;

  if (harness === "codex") {
    const configEnvVars = await collectConfigEnvVarNames(options.config, resolveOpts);
    const res = planCodexHarness(harnessConfigPath, beforeHarness, configEnvVars);
    if (hasChanges(res.change)) changes.push(res.change);
    existingServers = res.existingServers;
    warnings = res.warnings;
    codexEnvVars = res.codexEnvVars;
  } else {
    const res = planJsonHarness(harness, harnessConfigPath, beforeHarness);
    if (hasChanges(res.change)) changes.push(res.change);
    existingServers = res.existingServers;
    warnings = res.warnings;
  }

  // Offer a starter global config if none exists.
  const gPath = globalConfigPath(resolveOpts);
  const beforeGlobal = await readOptionalFile(gPath);
  if (beforeGlobal === null) {
    changes.push({
      path: gPath,
      before: null,
      after: STARTER_CONFIG,
      description: "Create starter global config",
    });
  }

  return {
    harness,
    harnessConfigPath,
    changes,
    existingServers,
    warnings,
    ...(codexEnvVars !== undefined ? { codexEnvVars } : {}),
  };
}

export function formatInstallWarnings(result: PlannedInstallResult): string {
  const lines: string[] = [];
  for (const w of result.warnings) {
    lines.push(`Warning: ${w}`);
  }
  if (result.existingServers.length > 0) {
    lines.push(
      `Existing MCP servers in ${result.harness} may duplicate servers managed by simple-mcp (not removed):`,
    );
    for (const s of result.existingServers) {
      lines.push(`  - ${s.name} (${s.scope}): remove with \`${s.removeCommand}\``);
    }
  }
  return lines.join("\n");
}
