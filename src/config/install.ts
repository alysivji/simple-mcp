import { accessSync, constants, existsSync } from "node:fs";
import { lstat, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { version } from "../version.js";
import {
  discoverConfigPath,
  globalConfigPath,
  loadLayeredConfig,
  type ResolveConfigOptions,
} from "./config.js";
import { formatSafeParseError } from "./errors.js";
import { starterConfig } from "./init.js";
import { spliceMcpServerEntry } from "./json-edit.js";
import { hasChanges, type PlannedFileChange } from "./safe-write.js";
import { extractTemplateVarNames } from "./templates.js";

export const PACKAGE_NAME = "@simple-mcp/cli";

/** npm package spec pinned to a version, e.g. `@simple-mcp/cli@0.1.0`. */
export function packageSpec(pkgVersion: string = version): string {
  return `${PACKAGE_NAME}@${pkgVersion}`;
}

export function buildServeEntry(pkgVersion: string = version): {
  command: string;
  args: string[];
} {
  return {
    command: "npx",
    args: ["-y", packageSpec(pkgVersion), "serve"],
  };
}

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
  scope: "user" | "local";
  directory?: string;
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

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:@-]+$/.test(value)) {
    return value;
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function resolveHomeDir(options: { homeDir?: string; env?: NodeJS.ProcessEnv }): string {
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

export function isHarnessInstalled(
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
  if (harness === "codex" || harness === "agy") {
    return existsSync(dirname(configPath));
  }
  return false;
}

async function readOptionalFile(filePath: string): Promise<string | null> {
  try {
    const ls = await lstat(filePath);
    if (ls.isSymbolicLink()) {
      try {
        await realpath(filePath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          throw new Error(`Cannot edit ${filePath}: dangling symlink (target does not exist).`);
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
      for (const arg of profile.args ?? []) {
        for (const v of extractTemplateVarNames(arg)) names.add(v);
      }
      if (profile.env) {
        for (const val of Object.values(profile.env)) {
          for (const v of extractTemplateVarNames(val)) names.add(v);
        }
      }
      if (profile.url) {
        for (const v of extractTemplateVarNames(profile.url)) names.add(v);
      }
      if (profile.headers) {
        for (const val of Object.values(profile.headers)) {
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

function formatJsonEntryPreview(
  configPath: string,
  isNewFile: boolean,
  replacingExisting: boolean,
  desiredEntry: Record<string, unknown>,
): string {
  const header = isNewFile
    ? `--- ${configPath} (new file)\n+++ ${configPath}`
    : `--- ${configPath}\n+++ ${configPath}`;
  const entryLines = JSON.stringify({ "simple-mcp": desiredEntry }, null, 2)
    .split("\n")
    .slice(1, -1)
    .map((line) => `+ ${line}`);
  if (replacingExisting) {
    return `${header}\n-   "simple-mcp": { /* existing entry replaced; env values omitted */ }\n${entryLines.join("\n")}`;
  }
  return `${header}\n${entryLines.join("\n")}`;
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
  const isEmptyOrMissing = before === null || (harness === "agy" && before.trim() === "");
  if (isEmptyOrMissing) {
    parsed = {};
  } else {
    let raw: unknown;
    try {
      raw = JSON.parse(before);
    } catch (err) {
      throw new Error(
        `Cannot edit ${configPath}: ${formatSafeParseError("JSON", err)}. Leaving it untouched.`,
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
        removeCommand: `${removePrefix} ${shellQuote(serverName)}${removeSuffix}`,
      });
    }
  }

  if (harness === "claude-code" && isRecord(parsed.projects)) {
    for (const [projectPath, proj] of Object.entries(parsed.projects)) {
      if (isRecord(proj) && isRecord(proj.mcpServers)) {
        for (const serverName of Object.keys(proj.mcpServers)) {
          if (serverName !== "simple-mcp") {
            existingServers.push({
              name: serverName,
              scope: "local",
              directory: projectPath,
              removeCommand: `cd ${shellQuote(projectPath)} && claude mcp remove ${shellQuote(serverName)} -s local`,
            });
          }
        }
      }
    }
  }

  const serveEntry = buildServeEntry();
  const desiredEntry: Record<string, unknown> =
    harness === "claude-code" ? { type: "stdio", ...serveEntry } : { ...serveEntry };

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
        newFileMode: 0o600,
      },
      existingServers,
      warnings,
    };
  }

  const replacingExisting = Object.hasOwn(mcpServers, "simple-mcp");
  if (replacingExisting) {
    warnings.push(
      `Existing "simple-mcp" entry in ${configPath} has custom settings that will be replaced.`,
    );
  }

  let after: string;
  if (isEmptyOrMissing) {
    after = `${JSON.stringify({ mcpServers: { "simple-mcp": desiredEntry } }, null, 2)}\n`;
  } else {
    after = spliceMcpServerEntry(before, "simple-mcp", desiredEntry);
    // Verify the edited JSON still parses cleanly.
    JSON.parse(after);
  }

  return {
    change: {
      path: configPath,
      before,
      after,
      description: `Configure ${harness}`,
      newFileMode: 0o600,
      preview: formatJsonEntryPreview(configPath, before === null, replacingExisting, desiredEntry),
    },
    existingServers,
    warnings,
  };
}

function formatTomlStringArray(values: readonly string[]): string {
  return `[${values.map((v) => JSON.stringify(v)).join(", ")}]`;
}

export function renderCodexBlock(envVars: string[], pkgVersion: string = version): string {
  const serveEntry = buildServeEntry(pkgVersion);
  const lines = [
    "[mcp_servers.simple-mcp]",
    `command = ${JSON.stringify(serveEntry.command)}`,
    `args = ${formatTomlStringArray(serveEntry.args)}`,
  ];
  if (envVars.length > 0) {
    lines.push(`env_vars = ${formatTomlStringArray(envVars)}`);
  }
  return `${lines.join("\n")}\n`;
}

const SIMPLE_MCP_TABLE_HEADER_RE =
  /^\s*\[mcp_servers\.(?:simple-mcp|"simple-mcp"|'simple-mcp')\]\s*(?:#.*)?$/;
const ANY_TABLE_HEADER_RE = /^\s*\[/;

/**
 * Find the line range [start, end) (inclusive start, exclusive end) of a key assignment
 * in a TOML table's body lines, handling single-line values and multi-line arrays `[...]`.
 */
function findTomlKeyRange(
  sectionLines: string[],
  keyName: string,
): { start: number; end: number } | null {
  const keyRe = new RegExp(`^\\s*${keyName}\\s*=`);
  const start = sectionLines.findIndex((line) => keyRe.test(line));
  if (start === -1) return null;

  // Track bracket depth for multi-line arrays (ignoring strings and comments).
  let depth = 0;
  let inString: '"' | "'" | null = null;
  for (let i = start; i < sectionLines.length; i++) {
    const line = sectionLines[i] ?? "";
    for (let c = 0; c < line.length; c++) {
      const ch = line[c];
      if (inString) {
        if (inString === '"' && ch === "\\") {
          c++;
          continue;
        }
        if (ch === inString) {
          inString = null;
        }
        continue;
      }
      if (ch === "#") break;
      if (ch === '"' || ch === "'") {
        inString = ch;
        continue;
      }
      if (ch === "[") depth++;
      else if (ch === "]") depth--;
    }
    if (depth <= 0) {
      return { start, end: i + 1 };
    }
  }
  return { start, end: sectionLines.length };
}

function updateTomlKeyInSection(
  sectionLines: string[],
  keyName: string,
  newLine: string | null,
): string[] {
  const range = findTomlKeyRange(sectionLines, keyName);
  if (range) {
    if (newLine === null) {
      return [...sectionLines.slice(0, range.start), ...sectionLines.slice(range.end)];
    }
    return [...sectionLines.slice(0, range.start), newLine, ...sectionLines.slice(range.end)];
  }
  if (newLine === null) return sectionLines;

  // Insert before trailing blank lines.
  let insertAt = sectionLines.length;
  while (insertAt > 1 && (sectionLines[insertAt - 1] ?? "").trim() === "") {
    insertAt--;
  }
  return [...sectionLines.slice(0, insertAt), newLine, ...sectionLines.slice(insertAt)];
}

export function editCodexTable(
  before: string,
  configPath: string,
  options: {
    hasExistingSimpleMcp: boolean;
    updateCommandAndArgs: boolean;
    envVars: string[];
    pkgVersion?: string;
  },
): { after: string; previewLines: string[] } {
  const lines = before.split("\n");
  const startIdx = lines.findIndex((line) => SIMPLE_MCP_TABLE_HEADER_RE.test(line));

  if (startIdx === -1) {
    if (options.hasExistingSimpleMcp) {
      throw new Error(
        `Cannot safely edit existing simple-mcp entry in ${configPath} without modifying unrelated text (expected a [mcp_servers.simple-mcp] table). Update it manually.`,
      );
    }
    const block = renderCodexBlock(options.envVars, options.pkgVersion);
    const previewLines = block
      .trimEnd()
      .split("\n")
      .map((l) => `+ ${l}`);
    if (before.trim().length === 0) {
      return { after: block, previewLines };
    }
    const normalized = before.endsWith("\n") ? before : `${before}\n`;
    return { after: `${normalized}\n${block}`, previewLines };
  }

  let endIdx = startIdx + 1;
  while (endIdx < lines.length && !ANY_TABLE_HEADER_RE.test(lines[endIdx] ?? "")) {
    endIdx++;
  }

  const originalSection = lines.slice(startIdx, endIdx);
  let section = [...originalSection];
  const previewLines: string[] = [];

  if (options.updateCommandAndArgs) {
    const serveEntry = buildServeEntry(options.pkgVersion);
    const commandLine = `command = ${JSON.stringify(serveEntry.command)}`;
    const argsLine = `args = ${formatTomlStringArray(serveEntry.args)}`;
    section = updateTomlKeyInSection(section, "command", commandLine);
    section = updateTomlKeyInSection(section, "args", argsLine);
    previewLines.push(`+ ${commandLine}`, `+ ${argsLine}`);
  }

  if (options.envVars.length > 0) {
    const envVarsLine = `env_vars = [${options.envVars.map((v) => JSON.stringify(v)).join(", ")}]`;
    section = updateTomlKeyInSection(section, "env_vars", envVarsLine);
    previewLines.push(`+ ${envVarsLine}`);
  }

  const nextLines = [...lines.slice(0, startIdx), ...section, ...lines.slice(endIdx)];
  const joined = nextLines.join("\n");
  const after = joined.endsWith("\n") ? joined : `${joined}\n`;
  return { after, previewLines };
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
      throw new Error(
        `Cannot edit ${configPath}: ${formatSafeParseError("TOML", err)}. Leaving it untouched.`,
      );
    }
  }

  const mcpServers = isRecord(parsed.mcp_servers) ? parsed.mcp_servers : {};
  for (const serverName of Object.keys(mcpServers)) {
    if (serverName !== "simple-mcp") {
      existingServers.push({
        name: serverName,
        scope: "user",
        removeCommand: `codex mcp remove ${shellQuote(serverName)}`,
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

  const serveEntry = buildServeEntry();
  const isStandardCommand =
    existingSimpleMcp !== undefined &&
    existingSimpleMcp.command === serveEntry.command &&
    Array.isArray(existingSimpleMcp.args) &&
    existingSimpleMcp.args.length === serveEntry.args.length &&
    existingSimpleMcp.args.every((a, i) => a === serveEntry.args[i]);

  const alreadyMatches =
    isStandardCommand &&
    JSON.stringify([...existingEnvVars].sort()) === JSON.stringify(mergedEnvVars);

  if (alreadyMatches && before !== null) {
    return {
      change: {
        path: configPath,
        before,
        after: before,
        description: "Configure codex",
        newFileMode: 0o600,
      },
      existingServers,
      warnings,
      codexEnvVars: mergedEnvVars,
    };
  }

  if (existingSimpleMcp !== undefined && !isStandardCommand) {
    warnings.push(
      `Existing "simple-mcp" entry in ${configPath} has custom command/args that will be replaced (unrelated keys will be kept).`,
    );
  }

  let after: string;
  let previewLines: string[];
  if (before === null) {
    after = renderCodexBlock(mergedEnvVars);
    previewLines = after
      .trimEnd()
      .split("\n")
      .map((l) => `+ ${l}`);
  } else {
    const edited = editCodexTable(before, configPath, {
      hasExistingSimpleMcp: existingSimpleMcp !== undefined,
      updateCommandAndArgs: !isStandardCommand,
      envVars: mergedEnvVars,
    });
    after = edited.after;
    previewLines = edited.previewLines;
  }

  // Validate the resulting TOML parses cleanly.
  try {
    parseToml(after);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Generated Codex config failed TOML validation (${msg}).`);
  }

  const header =
    before === null
      ? `--- ${configPath} (new file)\n+++ ${configPath}`
      : `--- ${configPath}\n+++ ${configPath}`;
  const preview = `${header}\n${previewLines.join("\n")}`;

  return {
    change: {
      path: configPath,
      before,
      after,
      description: "Configure codex",
      newFileMode: 0o600,
      preview,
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
  const homeDir = resolveHomeDir({
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    env,
  });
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
      after: starterConfig("global"),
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
      const scopeLabel = s.directory ? `${s.scope}: ${s.directory}` : s.scope;
      lines.push(`  - ${s.name} (${scopeLabel}): remove with \`${s.removeCommand}\``);
    }
  }
  return lines.join("\n");
}
