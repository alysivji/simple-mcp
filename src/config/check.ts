import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import { type LoadConfigOptions, loadConfigLenient, type Profile } from "./config.js";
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
