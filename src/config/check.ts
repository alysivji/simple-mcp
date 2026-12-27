import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import {
  type LoadConfigOptions,
  loadConfigLenient,
  loadLayeredConfig,
  type Profile,
  type ResolveConfigOptions,
} from "./config.js";
import {
  commandNotFoundError,
  findTomlLine,
  formatSetupError,
  missingEnvVarError,
  type SetupError,
} from "./errors.js";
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
 * Check a single profile for static setup problems (missing command on PATH or unset required env vars).
 */
export function checkProfileSetup(opts: {
  configPath: string;
  server: string;
  profileName: string;
  profile: Profile;
  rawText?: string;
  env?: NodeJS.ProcessEnv;
}): SetupError[] {
  const env = opts.env ?? process.env;
  const errors: SetupError[] = [];

  if (!commandExistsOnPath(opts.profile.command, env)) {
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

  const expanded = expandProfileTemplates(opts.profile, env);
  if (!expanded.ok) {
    const seen = new Set<string>();
    for (const m of expanded.missing) {
      const key = `${m.field}:${m.variable}`;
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
  }

  return errors;
}

/**
 * Validate a config file and report every problem at once without starting any server:
 * file/syntax/schema issues, unknown keys, unset required env vars, and missing commands.
 */
export async function checkConfig(
  configPath: string,
  env: NodeJS.ProcessEnv = process.env,
  opts?: LoadConfigOptions,
): Promise<CheckResult> {
  const loaded = await loadConfigLenient(configPath, opts);
  const errors: SetupError[] = [...loaded.fileErrors, ...Object.values(loaded.serverErrors).flat()];

  for (const [serverName, srv] of Object.entries(loaded.config.servers)) {
    for (const [profileName, profile] of Object.entries(srv.profiles)) {
      errors.push(
        ...checkProfileSetup({
          configPath,
          server: serverName,
          profileName,
          profile,
          ...(loaded.rawText !== undefined ? { rawText: loaded.rawText } : {}),
          env,
        }),
      );
    }
  }

  return {
    ok: errors.length === 0,
    configPath,
    errors,
    formatted: errors.map(formatSetupError),
  };
}

export type LayeredCheckResult = CheckResult & {
  globalConfig: { path: string; exists: boolean };
  repoConfig?: { path: string; exists: boolean };
  useGlobal: boolean;
  useGlobalSource?: string;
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
  const errors: SetupError[] = [...loaded.fileErrors, ...Object.values(loaded.serverErrors).flat()];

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
          ...(rawText !== undefined ? { rawText } : {}),
          env,
        }),
      );
    }
  }

  return {
    ok: errors.length === 0,
    configPath: loaded.configPath,
    globalConfig: { path: loaded.globalPath, exists: loaded.globalFound },
    ...(loaded.repoPath ? { repoConfig: { path: loaded.repoPath, exists: loaded.repoFound } } : {}),
    useGlobal: loaded.useGlobal,
    ...(loaded.useGlobalSource ? { useGlobalSource: loaded.useGlobalSource } : {}),
    errors,
    formatted: errors.map(formatSetupError),
  };
}

/** Format a `LayeredCheckResult` for readable terminal output. */
export function formatCheckResult(result: LayeredCheckResult): string {
  if (!result.ok) {
    return result.formatted.join("\n\n");
  }
  const checked: string[] = [];
  if (result.useGlobal && result.globalConfig.exists) {
    checked.push(`global: ${result.globalConfig.path}`);
  }
  if (result.repoConfig?.exists) checked.push(`repo: ${result.repoConfig.path}`);
  const suffix = !result.useGlobal
    ? ` (global servers turned off by useGlobal = false in ${result.useGlobalSource ?? result.repoConfig?.path ?? "repo config"})`
    : "";
  if (checked.length === 0) {
    return `OK: no config files found (global or repo)${suffix}`;
  }
  return `OK (${checked.join(", ")})${suffix}`;
}
