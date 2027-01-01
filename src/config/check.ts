import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import {
  isSettingAgentSettable,
  type LoadConfigOptions,
  loadConfigLenient,
  loadLayeredConfig,
  type McpProfile,
  type ResolveConfigOptions,
  type SettingDefinition,
} from "./config.js";
import { checkRepoEnvGitignore, loadEnvFile, repoEnvPath } from "./env-file.js";
import {
  commandNotFoundError,
  findTomlLine,
  formatSetupError,
  invalidHeaderError,
  invalidSettingError,
  invalidUrlError,
  missingEnvVarError,
  missingSettingError,
  type SetupError,
} from "./errors.js";
import { highlightCommands, plainStyle, type Style } from "./style.js";
import { expandProfileTemplates } from "./templates.js";

export type CheckResult = {
  ok: boolean;
  configPath: string;
  errors: SetupError[];
  formatted: string[];
};

function isExecutableFile(filePath: string): boolean {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function commandExistsOnPath(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (command.includes("/") || command.includes("\\")) {
    return isExecutableFile(command);
  }
  const pathEnv = env.PATH ?? process.env.PATH ?? "";
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    if (isExecutableFile(join(dir, command))) {
      return true;
    }
  }
  return false;
}

/**
 * Check a single profile for static setup problems (missing command on PATH, unset required env vars,
 * or missing/invalid declared settings).
 */
export function checkProfileSetup(opts: {
  configPath: string;
  server: string;
  profileName: string;
  profile: McpProfile;
  settings?: Record<string, SettingDefinition>;
  overrides?: Record<string, string>;
  rawText?: string;
  env?: NodeJS.ProcessEnv;
  repoEnv?: Record<string, string>;
  globalEnv?: Record<string, string>;
}): SetupError[] {
  const env = opts.env ?? process.env;
  const errors: SetupError[] = [];

  if (opts.profile.command !== undefined && !commandExistsOnPath(opts.profile.command, env)) {
    const line = findTomlLine(opts.rawText, {
      server: opts.server,
      profile: opts.profileName,
      field: "command",
    });
    errors.push(
      commandNotFoundError({
        configPath: opts.configPath,
        server: opts.server,
        profile: opts.profileName,
        command: opts.profile.command,
        ...(line !== undefined ? { line } : {}),
      }),
    );
  }

  const expanded = expandProfileTemplates(opts.profile, {
    env,
    ...(opts.repoEnv ? { repoEnv: opts.repoEnv } : {}),
    ...(opts.globalEnv ? { globalEnv: opts.globalEnv } : {}),
    ...(opts.settings ? { settings: opts.settings } : {}),
    ...(opts.overrides ? { overrides: opts.overrides } : {}),
  });
  if (!expanded.ok) {
    const seen = new Set<string>();
    for (const m of expanded.missing) {
      const key = `var:${m.field}:${m.variable}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const line = findTomlLine(opts.rawText, {
        server: opts.server,
        profile: opts.profileName,
        field: m.field,
      });
      errors.push(
        missingEnvVarError({
          configPath: opts.configPath,
          server: opts.server,
          profile: opts.profileName,
          field: m.field,
          variable: m.variable,
          ...(line !== undefined ? { line } : {}),
        }),
      );
    }
    for (const ms of expanded.missingSettings) {
      const key = `setting:${ms.field}:${ms.setting}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const line = findTomlLine(opts.rawText, {
        server: opts.server,
        profile: opts.profileName,
        field: ms.field,
      });
      errors.push(
        missingSettingError({
          configPath: opts.configPath,
          server: opts.server,
          profile: opts.profileName,
          field: ms.field,
          setting: ms.setting,
          ...(ms.definition.description ? { description: ms.definition.description } : {}),
          ...(ms.definition.env ? { envVar: ms.definition.env } : {}),
          secret: ms.definition.secret,
          agentSettable: isSettingAgentSettable(ms.definition),
          ...(line !== undefined ? { line } : {}),
        }),
      );
    }
    for (const inv of expanded.invalidSettings) {
      const key = `invalid:${inv.setting}`;
      if (seen.has(key)) continue;
      seen.add(key);
      errors.push(
        invalidSettingError({
          configPath: opts.configPath,
          server: opts.server,
          profile: opts.profileName,
          setting: inv.setting,
          reason: inv.reason,
          ...(inv.definition.env ? { envVar: inv.definition.env } : {}),
          secret: inv.definition.secret,
          agentSettable: isSettingAgentSettable(inv.definition),
          source: inv.source,
        }),
      );
    }
    if (expanded.invalidUrl) {
      const line = findTomlLine(opts.rawText, {
        server: opts.server,
        profile: opts.profileName,
        field: "url",
      });
      errors.push(
        invalidUrlError({
          configPath: opts.configPath,
          server: opts.server,
          profile: opts.profileName,
          reason: expanded.invalidUrl,
          ...(line !== undefined ? { line } : {}),
        }),
      );
    }
    for (const invHeader of expanded.invalidHeaders ?? []) {
      const line = findTomlLine(opts.rawText, {
        server: opts.server,
        profile: opts.profileName,
        field: "headers",
      });
      errors.push(
        invalidHeaderError({
          configPath: opts.configPath,
          server: opts.server,
          profile: opts.profileName,
          headerName: invHeader.headerName,
          reason: invHeader.reason,
          ...(line !== undefined ? { line } : {}),
        }),
      );
    }
  }

  return errors;
}

/**
 * Validate a config file and report every problem at once without starting any server:
 * file/syntax/schema issues, unknown keys, unset required env vars/settings, and missing commands.
 */
export async function checkConfig(
  configPath: string,
  env: NodeJS.ProcessEnv = process.env,
  opts?: LoadConfigOptions,
): Promise<CheckResult> {
  const loaded = await loadConfigLenient(configPath, opts);
  const siblingEnvPath = repoEnvPath(configPath);
  const siblingEnv = siblingEnvPath ? await loadEnvFile(siblingEnvPath) : undefined;
  const errors: SetupError[] = [
    ...loaded.fileErrors,
    ...(siblingEnv?.errors ?? []),
    ...Object.values(loaded.serverErrors).flat(),
  ];

  for (const [serverName, srv] of Object.entries(loaded.config.servers)) {
    for (const [profileName, profile] of Object.entries(srv.profiles)) {
      errors.push(
        ...checkProfileSetup({
          configPath,
          server: serverName,
          profileName,
          profile,
          ...(srv.settings ? { settings: srv.settings } : {}),
          ...(loaded.rawText !== undefined ? { rawText: loaded.rawText } : {}),
          env,
          ...(siblingEnv?.found ? { repoEnv: siblingEnv.values } : {}),
        }),
      );
    }
  }

  return {
    ok: errors.length === 0,
    configPath,
    errors,
    formatted: errors.map((e) => formatSetupError(e)),
  };
}

export type LayeredCheckResult = CheckResult & {
  globalConfig: { path: string; exists: boolean };
  repoConfig?: { path: string; exists: boolean };
  globalEnv: { path: string; exists: boolean };
  repoEnv?: { path: string; exists: boolean };
  useGlobal: boolean;
  useGlobalSource?: string;
  warnings: string[];
  /** What was checked: every server with its profiles and descriptions. */
  servers: CheckedServer[];
};

export type CheckedServer = {
  name: string;
  scope?: "global" | "repo";
  description?: string;
  defaultProfile: string;
  profiles: { name: string; description?: string }[];
};

/**
 * Validate both the global config and the optional repo config without starting any server.
 * Reports every problem at once, naming the file behind each problem.
 */
export async function checkLayeredConfig(
  explicit?: string,
  opts?: ResolveConfigOptions,
): Promise<LayeredCheckResult> {
  const env = opts?.env ?? process.env;
  const loaded = await loadLayeredConfig(explicit, opts);
  const envFiles = loaded.envFiles;

  const errors: SetupError[] = [...loaded.fileErrors, ...Object.values(loaded.serverErrors).flat()];
  const warnings: string[] = [];

  if (envFiles.repoFound && envFiles.repoPath) {
    const gitStatus = await checkRepoEnvGitignore(envFiles.repoPath);
    if (gitStatus.inGitRepo && gitStatus.tracked) {
      warnings.push(
        `${envFiles.repoPath} is tracked by git. Remove it from git (\`git rm --cached ${envFiles.repoPath}\`) and add \`.simple-mcp/.env\` to \`.gitignore\` so secrets are never committed.`,
      );
    } else if (gitStatus.inGitRepo && !gitStatus.ignored) {
      warnings.push(
        `${envFiles.repoPath} is not in .gitignore. Add \`.simple-mcp/.env\` to \`.gitignore\` so secrets are not accidentally committed.`,
      );
    }
  }

  for (const [serverName, srv] of Object.entries(loaded.config.servers)) {
    const source = loaded.serverSources[serverName];
    const srvConfigPath = source?.configPath ?? loaded.configPath;
    const rawText =
      source?.scope === "global"
        ? loaded.globalConfig.rawText
        : source?.scope === "repo"
          ? loaded.repoConfig?.rawText
          : loaded.rawText;

    for (const [profileName, profile] of Object.entries(srv.profiles)) {
      errors.push(
        ...checkProfileSetup({
          configPath: srvConfigPath,
          server: serverName,
          profileName,
          profile,
          ...(srv.settings ? { settings: srv.settings } : {}),
          ...(rawText !== undefined ? { rawText } : {}),
          env,
          repoEnv: envFiles.repoValues,
          globalEnv: envFiles.globalValues,
        }),
      );
    }
  }

  return {
    ok: errors.length === 0,
    configPath: loaded.configPath,
    globalConfig: { path: loaded.globalPath, exists: loaded.globalFound },
    ...(loaded.repoPath ? { repoConfig: { path: loaded.repoPath, exists: loaded.repoFound } } : {}),
    globalEnv: { path: envFiles.globalPath, exists: envFiles.globalFound },
    ...(envFiles.repoPath
      ? { repoEnv: { path: envFiles.repoPath, exists: envFiles.repoFound } }
      : {}),
    useGlobal: loaded.useGlobal,
    ...(loaded.useGlobalSource ? { useGlobalSource: loaded.useGlobalSource } : {}),
    warnings,
    servers: Object.entries(loaded.config.servers).map(([name, srv]) => ({
      name,
      ...(loaded.serverSources[name]?.scope ? { scope: loaded.serverSources[name].scope } : {}),
      ...(srv.description ? { description: srv.description } : {}),
      defaultProfile: srv.default,
      profiles: Object.entries(srv.profiles).map(([p, prof]) => ({
        name: p,
        ...(prof.description ? { description: prof.description } : {}),
      })),
    })),
    errors,
    formatted: errors.map((e) => formatSetupError(e)),
  };
}

/** Format a `LayeredCheckResult` for readable terminal output. */
export function formatCheckResult(result: LayeredCheckResult, st: Style = plainStyle): string {
  const warningBlock =
    result.warnings.length > 0
      ? `${result.warnings.map((w) => `${st.warn("Warning:")} ${w}`).join("\n")}\n\n`
      : "";
  if (!result.ok) {
    // `formatted` keeps the agent wording (it matches the gateway); people get commands to run.
    return `${warningBlock}${result.errors
      .map((e) => formatSetupError(e, "user"))
      .map((f) => highlightCommands(f.replace(/^Error:/, st.fail("Error:")), st))
      .join("\n\n")}`;
  }
  const checked: string[] = [];
  if (result.useGlobal && result.globalConfig.exists) {
    checked.push(`global: ${result.globalConfig.path}`);
  }
  if (result.repoConfig?.exists) checked.push(`repo: ${result.repoConfig.path}`);
  if (result.globalEnv.exists) checked.push(`global env: ${result.globalEnv.path}`);
  if (result.repoEnv?.exists) checked.push(`repo env: ${result.repoEnv.path}`);
  const suffix = !result.useGlobal
    ? ` (global servers turned off by useGlobal = false in ${result.useGlobalSource ?? result.repoConfig?.path ?? "repo config"})`
    : "";
  if (checked.length === 0) {
    return `${warningBlock}OK: no config files found (global or repo)${suffix}`;
  }
  const profileCount = result.servers.reduce((n, s) => n + s.profiles.length, 0);
  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
  const lines = [
    `${warningBlock}${st.ok("OK:")} ${plural(result.servers.length, "server")}, ${plural(profileCount, "profile")} (${checked.join(", ")})${suffix}`,
  ];
  const undocumented: string[] = [];
  for (const srv of result.servers) {
    lines.push(`  ${st.name(srv.name)}${srv.description ? st.dim(` — ${srv.description}`) : ""}`);
    if (!srv.description) undocumented.push(srv.name);
    for (const p of srv.profiles) {
      const mark = p.name === srv.defaultProfile ? " (default)" : "";
      lines.push(`    ${p.name}${mark}${p.description ? st.dim(` — ${p.description}`) : ""}`);
      if (!p.description) undocumented.push(`${srv.name}/${p.name}`);
    }
  }
  if (undocumented.length > 0) {
    lines.push(
      `${st.warn("Tip:")} add a description to ${undocumented.join(", ")}. Agents read descriptions to pick the right server and profile.`,
    );
  }
  lines.push(
    st.dim(`Checked config only; run "${st.cmd("simple-mcp test")}" to start each server.`),
  );
  return lines.join("\n");
}
