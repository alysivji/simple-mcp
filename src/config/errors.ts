export type SetupErrorCode =
  | "config_missing"
  | "config_unreadable"
  | "toml_syntax"
  | "config_invalid"
  | "missing_env_var"
  | "missing_setting"
  | "invalid_setting"
  | "command_not_found"
  | "launch_exit"
  | "launch_timeout"
  | "launch_error";

export type SetupError = {
  code: SetupErrorCode;
  subject: string;
  problem: string;
  configPath: string;
  line?: number;
  server?: string;
  profile?: string;
  field?: string;
  fix: string;
  /** Fix wording for a person at a terminal (CLI), when it differs from the agent-facing `fix`. */
  userFix?: string;
  /** True when the agent itself can resolve this via `configure(...)` at runtime. */
  agentActionable?: boolean;
};

/**
 * Who reads the error: an agent through a gateway tool, or a person running the CLI.
 * Agents get guidance on what to do next; people get commands they can run.
 */
export type ErrorAudience = "agent" | "user";

/** Single source of truth for formatting setup errors across gateway, check, and status. */
export function formatSetupError(err: SetupError, audience: ErrorAudience = "agent"): string {
  const locPath = err.line !== undefined ? `${err.configPath}:${err.line}` : err.configPath;
  const fieldParts = [
    err.server ? `servers.${err.server}` : undefined,
    err.profile ? `profiles.${err.profile}` : undefined,
    err.field,
  ].filter(Boolean);
  const where = fieldParts.length > 0 ? `${locPath} (${fieldParts.join(".")})` : locPath;
  const reloadHint =
    err.code === "config_missing" || err.code === "toml_syntax" || err.code === "config_invalid"
      ? " Edits to .simple-mcp/config.toml reload automatically on the next call (no restart needed)."
      : "";
  const guidance = err.agentActionable
    ? "You can set this at runtime using the configure tool if you know the value, or ask the user for it."
    : "Retrying will not help. Tell the user what is wrong and how to fix it before changing anything; do not work around it by switching profile or using another tool.";
  if (audience === "user") {
    return [
      `Error: ${err.subject} is not set up correctly.`,
      `Problem: ${err.problem}`,
      `Where:   ${where}`,
      `Fix:     ${err.userFix ?? err.fix}${reloadHint}`,
    ].join("\n");
  }
  return [
    `SIMPLE-MCP SETUP ERROR: ${err.subject} is not set up correctly.`,
    `Problem: ${err.problem}`,
    `Where:   ${where}`,
    `Fix:     ${err.fix}${reloadHint}`,
    guidance,
  ].join("\n");
}

export function formatSetupErrors(errors: SetupError[], audience: ErrorAudience = "agent"): string {
  return errors.map((e) => formatSetupError(e, audience)).join("\n\n");
}

/** An Error whose message is the agent-facing text, carrying the structured error for other audiences. */
export type SetupFailure = Error & { setupError: SetupError };

export function setupFailure(err: SetupError): SetupFailure {
  return Object.assign(new Error(formatSetupError(err)), { setupError: err });
}

/** Format any thrown value for the given audience, using the structured setup error when present. */
export function formatErrorFor(err: unknown, audience: ErrorAudience): string {
  const setupError = (err as Partial<SetupFailure> | null)?.setupError;
  if (setupError) return formatSetupError(setupError, audience);
  return err instanceof Error ? err.message : String(err);
}

/** Plain-language description of where a setting's value came from. */
export function describeValueSource(source: string, envVar?: string): string | undefined {
  const name = envVar ?? "the variable";
  switch (source) {
    case "override":
      return "a runtime override (simple-mcp set / configure)";
    case "env":
      return `${name} in the shell environment`;
    case "repo_env":
      return `${name} in .simple-mcp/.env`;
    case "global_env":
      return `${name} in ~/.simple-mcp/.env`;
    case "default":
      return "the setting's default in the config";
    default:
      return undefined;
  }
}

export function configMissingError(
  configPath: string,
  opts?: { searchedDirs?: string[]; repoRoot?: string },
): SetupError {
  const searched =
    opts?.searchedDirs && opts.searchedDirs.length > 0 ? opts.searchedDirs : undefined;
  const problem = searched
    ? `config file not found at ${configPath} (searched: ${searched.join(", ")}).`
    : `config file not found at ${configPath}.`;
  const initDir = opts?.repoRoot ?? (searched && searched.length === 1 ? searched[0] : undefined);
  const fix = initDir
    ? `run "simple-mcp init" in ${initDir} to create ${configPath}, or pass --config <path>.`
    : 'run "simple-mcp init" in the repository root to create .simple-mcp/config.toml, or pass --config <path>.';
  return {
    code: "config_missing",
    subject: "config",
    problem,
    configPath,
    fix,
  };
}

export function configUnreadableError(configPath: string, reason: string): SetupError {
  return {
    code: "config_unreadable",
    subject: "config",
    problem: `could not read config file: ${reason}.`,
    configPath,
    fix: `check file permissions on ${configPath}.`,
  };
}

export function tomlSyntaxError(configPath: string, message: string, line?: number): SetupError {
  const firstLine = message.split("\n")[0] ?? message;
  return {
    code: "toml_syntax",
    subject: "config",
    problem: `TOML syntax error: ${firstLine}.`,
    configPath,
    ...(line !== undefined ? { line } : {}),
    fix: "fix the TOML syntax error at the indicated line and save the file.",
  };
}

export function missingEnvVarError(opts: {
  configPath: string;
  server: string;
  profile: string;
  field: string;
  variable: string;
  line?: number;
}): SetupError {
  return {
    code: "missing_env_var",
    subject: `"${opts.server}"`,
    problem: `profile "${opts.profile}" needs ${opts.variable}, which did not reach simple-mcp.`,
    configPath: opts.configPath,
    ...(opts.line !== undefined ? { line: opts.line } : {}),
    server: opts.server,
    profile: opts.profile,
    field: opts.field,
    fix: `run "simple-mcp env set ${opts.variable}=<value>" (or add --global for ~/.simple-mcp/.env; reloads automatically without restarting), or set ${opts.variable} in your shell and restart the agent. In Codex, shell variables also need env_vars — run "simple-mcp install codex".`,
  };
}

export function missingSettingError(opts: {
  configPath: string;
  server: string;
  profile: string;
  field: string;
  setting: string;
  description?: string;
  envVar?: string;
  secret: boolean;
  agentSettable: boolean;
  line?: number;
}): SetupError {
  const desc = opts.description ? ` (${opts.description})` : "";
  const envHint = opts.envVar
    ? `run "simple-mcp env set ${opts.envVar}=<value>" (or --global for ~/.simple-mcp/.env) or set ${opts.envVar} in your shell`
    : `set "${opts.setting}" in ${opts.configPath}`;
  const fix = opts.agentSettable
    ? `call configure(server="${opts.server}", settings={ "${opts.setting}": "<value>" })${opts.envVar ? `, or ${envHint}` : ""}.`
    : opts.secret
      ? `${envHint} (secret setting; never pass secrets to the agent).`
      : `run "simple-mcp set ${opts.server} ${opts.setting}=<value>"${opts.envVar ? `, or ${envHint}` : ""}.`;
  const userFix = opts.envVar
    ? `run "simple-mcp env set ${opts.envVar}=<value> --global" to save it for every folder (drop --global for just this repo), or "simple-mcp set ${opts.server} ${opts.setting}=<value>" for a running session only.`
    : `add default = "<value>" under [servers.${opts.server}.settings.${opts.setting}] in ${opts.configPath}, or run "simple-mcp set ${opts.server} ${opts.setting}=<value>" for a running session.`;
  return {
    code: "missing_setting",
    subject: `"${opts.server}"`,
    problem: `profile "${opts.profile}" needs setting "${opts.setting}"${desc}, which is not set.`,
    configPath: opts.configPath,
    ...(opts.line !== undefined ? { line: opts.line } : {}),
    server: opts.server,
    profile: opts.profile,
    field: opts.field,
    fix,
    ...(opts.secret && opts.envVar
      ? {
          userFix: `run "simple-mcp env set ${opts.envVar}=<value> --global" (stored with mode 0600; never commit it).`,
        }
      : { userFix }),
    agentActionable: opts.agentSettable,
  };
}

export function invalidSettingError(opts: {
  configPath: string;
  server: string;
  profile?: string;
  setting: string;
  reason: string;
  envVar?: string;
  secret: boolean;
  agentSettable: boolean;
  /** Where the invalid value came from (override, env, repo_env, global_env, default). */
  source?: string;
  line?: number;
}): SetupError {
  const from = opts.source ? describeValueSource(opts.source, opts.envVar) : undefined;
  const envHint = opts.envVar
    ? `update ${opts.envVar} in .simple-mcp/.env, ~/.simple-mcp/.env, or your shell`
    : `fix setting "${opts.setting}" in ${opts.configPath}`;
  const fix = opts.agentSettable
    ? `call configure(server="${opts.server}", settings={ "${opts.setting}": "<valid-value>" })${opts.envVar ? `, or ${envHint}` : ""}.`
    : `${envHint}.`;
  return {
    code: "invalid_setting",
    subject: `"${opts.server}"`,
    problem: `setting "${opts.setting}"${opts.profile ? ` (used by profile "${opts.profile}")` : ""} is invalid: ${opts.reason}${from ? `. The value comes from ${from}` : ""}.`,
    configPath: opts.configPath,
    ...(opts.line !== undefined ? { line: opts.line } : {}),
    server: opts.server,
    // Settings are declared per server, so point at the declaration, not the profile.
    field: `settings.${opts.setting}`,
    fix,
    userFix: invalidSettingUserFix(opts, from),
    agentActionable: opts.agentSettable,
  };
}

function invalidSettingUserFix(
  opts: { server: string; setting: string; envVar?: string; source?: string; configPath: string },
  from: string | undefined,
): string {
  const v = opts.envVar;
  switch (opts.source) {
    case "env":
      return `fix or unset ${v} in your shell (for example "unset ${v}"), then run the command again.`;
    case "repo_env":
      return `run "simple-mcp env set ${v}=<value>" in this repo, or "simple-mcp env unset ${v}".`;
    case "global_env":
      return `run "simple-mcp env set ${v}=<value> --global", or "simple-mcp env unset ${v} --global".`;
    case "override":
      return `run "simple-mcp set ${opts.server} ${opts.setting}=<value>", or "simple-mcp set ${opts.server} --unset ${opts.setting}".`;
    case "default":
      return `fix the default under [servers.${opts.server}.settings.${opts.setting}] in ${opts.configPath}.`;
    default:
      return v
        ? `set ${v} to a valid value with "simple-mcp env set ${v}=<value>"${from ? "" : " or in your shell"}.`
        : `fix setting "${opts.setting}" in ${opts.configPath}.`;
  }
}

export function invalidUrlError(opts: {
  configPath: string;
  server: string;
  profile: string;
  reason: string;
  line?: number;
}): SetupError {
  return {
    code: "config_invalid",
    subject: `"${opts.server}"`,
    problem: `profile "${opts.profile}" has an invalid URL: ${opts.reason}.`,
    configPath: opts.configPath,
    ...(opts.line !== undefined ? { line: opts.line } : {}),
    server: opts.server,
    profile: opts.profile,
    field: "url",
    fix: `update the "url" for profile "${opts.profile}" in ${opts.configPath}.`,
  };
}

export function invalidHeaderError(opts: {
  configPath: string;
  server: string;
  profile: string;
  headerName: string;
  reason: string;
  line?: number;
}): SetupError {
  return {
    code: "config_invalid",
    subject: `"${opts.server}"`,
    problem: `profile "${opts.profile}" has an invalid header "${opts.headerName}": ${opts.reason}.`,
    configPath: opts.configPath,
    ...(opts.line !== undefined ? { line: opts.line } : {}),
    server: opts.server,
    profile: opts.profile,
    field: "headers",
    fix: `fix header "${opts.headerName}" for profile "${opts.profile}" in ${opts.configPath} (or the environment variable/setting it references).`,
  };
}

export function commandNotFoundError(opts: {
  configPath: string;
  server: string;
  profile: string;
  command: string;
  line?: number;
}): SetupError {
  return {
    code: "command_not_found",
    subject: `"${opts.server}"`,
    problem: `command "${opts.command}" for profile "${opts.profile}" was not found on PATH.`,
    configPath: opts.configPath,
    ...(opts.line !== undefined ? { line: opts.line } : {}),
    server: opts.server,
    profile: opts.profile,
    field: "command",
    fix: `install "${opts.command}" or update the command path for profile "${opts.profile}" in ${opts.configPath}.`,
    userFix: `check the spelling of "${opts.command}" on the reported line, or install it (it must be on the PATH the agent starts with).`,
  };
}

export function launchExitError(opts: {
  configPath: string;
  server: string;
  profile: string;
  reason: string;
  output?: string;
  line?: number;
}): SetupError {
  const detail = opts.output ? `${opts.reason}\nLast output:\n${opts.output}` : opts.reason;
  const missingPackage = opts.output ? findMissingNpmPackage(opts.output) : undefined;
  if (missingPackage) {
    return {
      code: "launch_exit",
      subject: `"${opts.server}"`,
      problem: `npm package "${missingPackage}" for profile "${opts.profile}" was not found (npm returned 404).`,
      configPath: opts.configPath,
      ...(opts.line !== undefined ? { line: opts.line } : {}),
      server: opts.server,
      profile: opts.profile,
      field: "args",
      fix: `check the package name and version in "args" for profile "${opts.profile}" in ${opts.configPath}.`,
      userFix: `check the spelling of "${missingPackage}" in "args" for profile "${opts.profile}" (search npm: "npm search ${missingPackage.replace(/@[^@/]*$/, "")}").`,
    };
  }
  return {
    code: "launch_exit",
    subject: `"${opts.server}"`,
    problem: `profile "${opts.profile}" exited during startup: ${detail}`,
    configPath: opts.configPath,
    ...(opts.line !== undefined ? { line: opts.line } : {}),
    server: opts.server,
    profile: opts.profile,
    fix: `check the command, args, and env for profile "${opts.profile}" in ${opts.configPath}.`,
  };
}

/** Recognise npx/npm "package not found" output and return the package spec it failed on. */
export function findMissingNpmPackage(output: string): string | undefined {
  if (!/npm (error|ERR!) (code )?E404/.test(output) && !/404 Not Found/.test(output)) {
    return undefined;
  }
  const quoted = output.match(/'([^'\s]+)' (is not in this registry|could not be found)/);
  if (quoted?.[1]) return quoted[1].replace(/@\*$/, "");
  const url = output.match(/404 Not Found - GET https?:\/\/\S+?\/(@?[^\s/]+(?:%2[fF][^\s/]+)?)\b/);
  if (url?.[1]) return decodeURIComponent(url[1]);
  return undefined;
}

export function launchTimeoutError(opts: {
  configPath: string;
  server: string;
  profile: string;
  timeoutMs: number;
  output?: string;
  line?: number;
}): SetupError {
  const detail = opts.output
    ? `did not become ready within ${opts.timeoutMs}ms.\nLast output:\n${opts.output}`
    : `did not become ready within ${opts.timeoutMs}ms.`;
  return {
    code: "launch_timeout",
    subject: `"${opts.server}"`,
    problem: `profile "${opts.profile}" timed out during startup: ${detail}`,
    configPath: opts.configPath,
    ...(opts.line !== undefined ? { line: opts.line } : {}),
    server: opts.server,
    profile: opts.profile,
    fix: `verify the server starts cleanly or increase startTimeout for "${opts.server}" in ${opts.configPath}.`,
  };
}

/** Find a 1-based line number in raw TOML text for a server/profile/field if present. */
export function findTomlLine(
  rawText: string | undefined,
  opts: { server?: string; profile?: string; field?: string },
): number | undefined {
  if (!rawText) return undefined;
  const lines = rawText.split("\n");
  let startIdx = 0;

  if (opts.server && opts.profile) {
    const header = `[servers.${opts.server}.profiles.${opts.profile}]`;
    const idx = lines.findIndex((l) => l.trim() === header);
    if (idx !== -1) startIdx = idx;
  } else if (opts.server) {
    const header = `[servers.${opts.server}]`;
    const idx = lines.findIndex((l) => l.trim() === header);
    if (idx !== -1) startIdx = idx;
  }

  if (opts.field) {
    const key = opts.field.split(".")[0];
    if (key) {
      for (let i = startIdx; i < lines.length; i++) {
        const trimmed = lines[i]?.trim() ?? "";
        if (i > startIdx && trimmed.startsWith("[")) break;
        if (new RegExp(`^${key}\\s*=`).test(trimmed)) {
          return i + 1;
        }
      }
    }
  }

  return startIdx > 0 ? startIdx + 1 : undefined;
}

/**
 * Format a JSON or TOML parse error safely without including raw source snippets
 * that could leak secrets. Includes line and column numbers when available.
 */
export function formatSafeParseError(format: "JSON" | "TOML", err: unknown): string {
  let line: number | undefined;
  let column: number | undefined;

  if (typeof err === "object" && err !== null) {
    const rec = err as Record<string, unknown>;
    if (typeof rec.line === "number" && Number.isFinite(rec.line)) {
      line = rec.line;
    }
    if (typeof rec.column === "number" && Number.isFinite(rec.column)) {
      column = rec.column;
    }
  }

  if (line === undefined && err instanceof Error) {
    const match = /\bline\s+(\d+)(?:[,\s]+column\s+(\d+))?/i.exec(err.message);
    if (match?.[1]) {
      line = Number(match[1]);
      if (match[2]) column = Number(match[2]);
    }
  }

  if (line !== undefined) {
    const loc = column !== undefined ? `line ${line}, column ${column}` : `line ${line}`;
    return `not valid ${format} (${loc})`;
  }
  return `not valid ${format}`;
}
