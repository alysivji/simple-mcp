import {
  isSettingAgentSettable,
  type Profile,
  type SettingDefinition,
  validateSettingValue,
} from "./config.js";
import { collectEnvFileValues, type EnvValueSource, lookupEnvValue } from "./env-file.js";

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

/** Check whether `name` is a valid environment variable identifier (`[A-Za-z_][A-Za-z0-9_]*`). */
export function isValidEnvName(name: string): boolean {
  if (name.length === 0) return false;
  const first = name.charCodeAt(0);
  if (!isAsciiLetter(first) && first !== 95 /* _ */) return false;
  for (let i = 1; i < name.length; i++) {
    const c = name.charCodeAt(i);
    if (!isAsciiLetter(c) && !isAsciiDigit(c) && c !== 95 /* _ */) return false;
  }
  return true;
}

/** Check whether `key` is a valid declared setting key (`[A-Za-z_][A-Za-z0-9_-]*`). */
export function isValidSettingKey(key: string): boolean {
  if (key.length === 0) return false;
  const first = key.charCodeAt(0);
  if (!isAsciiLetter(first) && first !== 95 /* _ */) return false;
  for (let i = 1; i < key.length; i++) {
    const c = key.charCodeAt(i);
    if (!isAsciiLetter(c) && !isAsciiDigit(c) && c !== 95 /* _ */ && c !== 45 /* - */) {
      return false;
    }
  }
  return true;
}

export type TemplateToken =
  | { kind: "text"; value: string }
  | { kind: "setting"; key: string }
  | { kind: "env"; name: string; defaultValue?: string };

/**
 * Parse a template string into a flat list of literal text and `${...}` tokens in a single pass.
 * Recognizes:
 * - `${settings.<key>}`
 * - `${VAR}`
 * - `${VAR:-default}`
 * Unrecognized or unclosed `${...` sequences are preserved verbatim as text.
 */
export function parseTemplate(input: string): TemplateToken[] {
  const tokens: TemplateToken[] = [];
  let cursor = 0;

  while (cursor < input.length) {
    const start = input.indexOf("${", cursor);
    if (start === -1) {
      tokens.push({ kind: "text", value: input.slice(cursor) });
      break;
    }

    if (start > cursor) {
      tokens.push({ kind: "text", value: input.slice(cursor, start) });
    }

    const end = input.indexOf("}", start + 2);
    if (end === -1) {
      tokens.push({ kind: "text", value: input.slice(start) });
      break;
    }

    const body = input.slice(start + 2, end);
    const token = parseTemplateBody(body);
    if (token) {
      tokens.push(token);
      cursor = end + 1;
    } else {
      // Not a valid placeholder; emit `${` as literal text and keep scanning right after it.
      tokens.push({ kind: "text", value: "${" });
      cursor = start + 2;
    }
  }

  return tokens;
}

function parseTemplateBody(body: string): TemplateToken | null {
  if (body.startsWith("settings.")) {
    const key = body.slice("settings.".length);
    if (isValidSettingKey(key)) {
      return { kind: "setting", key };
    }
    return null;
  }

  const defaultIdx = body.indexOf(":-");
  if (defaultIdx !== -1) {
    const name = body.slice(0, defaultIdx);
    const defaultValue = body.slice(defaultIdx + 2);
    if (isValidEnvName(name)) {
      return { kind: "env", name, defaultValue };
    }
    return null;
  }

  if (isValidEnvName(body)) {
    return { kind: "env", name: body };
  }

  return null;
}

/** Extract all `${VAR}` and `${VAR:-default}` environment variable names referenced in a string. */
export function extractTemplateVarNames(input: string): string[] {
  const names = new Set<string>();
  for (const token of parseTemplate(input)) {
    if (token.kind === "env") names.add(token.name);
  }
  return [...names];
}

/** Extract all `${settings.<key>}` setting names referenced in a string. */
export function extractSettingRefNames(input: string): string[] {
  const names = new Set<string>();
  for (const token of parseTemplate(input)) {
    if (token.kind === "setting") names.add(token.key);
  }
  return [...names];
}

export type MissingVar = {
  variable: string;
  field: "args" | "env";
  envKey?: string;
  argIndex?: number;
};

export type MissingSetting = {
  setting: string;
  field: "args" | "env";
  envKey?: string;
  argIndex?: number;
  definition: SettingDefinition;
};

export type InvalidSetting = {
  setting: string;
  reason: string;
  definition: SettingDefinition;
};

export type DefaultedVar = {
  variable: string;
  defaultValue: string;
  field: "args" | "env";
};

export type ResolvedSetting = {
  key: string;
  definition: SettingDefinition;
  value?: string;
  source: EnvValueSource;
  agentSettable: boolean;
  validationError?: string;
};

export type ExpandOptions = {
  env?: NodeJS.ProcessEnv;
  repoEnv?: Record<string, string>;
  globalEnv?: Record<string, string>;
  settings?: Record<string, SettingDefinition>;
  overrides?: Record<string, string>;
};

export type ExpandedProfile = {
  args: string[];
  env: Record<string, string>;
  defaulted: DefaultedVar[];
  /** Sensitive values read from environment / `.env` / secret settings, used to redact logs/errors. */
  envValues: string[];
};

export type TemplateResolution =
  | ({ ok: true } & ExpandedProfile)
  | {
      ok: false;
      missing: MissingVar[];
      missingSettings: MissingSetting[];
      invalidSettings: InvalidSetting[];
    };

export class MissingTemplateVariablesError extends Error {
  readonly missing: MissingVar[];
  readonly missingSettings: MissingSetting[];
  readonly invalidSettings: InvalidSetting[];
  constructor(
    missing: MissingVar[],
    message?: string,
    extra?: { missingSettings?: MissingSetting[]; invalidSettings?: InvalidSetting[] },
  ) {
    const parts: string[] = [];
    if (missing.length > 0) {
      parts.push(
        `Missing required environment variable(s): ${[...new Set(missing.map((m) => m.variable))].join(", ")}`,
      );
    }
    const ms = extra?.missingSettings ?? [];
    if (ms.length > 0) {
      parts.push(
        `Missing required setting(s): ${[...new Set(ms.map((m) => m.setting))].join(", ")}`,
      );
    }
    const inv = extra?.invalidSettings ?? [];
    if (inv.length > 0) {
      parts.push(`Invalid setting(s): ${inv.map((i) => `${i.setting} (${i.reason})`).join(", ")}`);
    }
    super(message ?? (parts.join("; ") || "Template expansion failed"));
    this.name = "MissingTemplateVariablesError";
    this.missing = missing;
    this.missingSettings = ms;
    this.invalidSettings = inv;
  }
}

function normalizeExpandOptions(
  envOrOpts?: NodeJS.ProcessEnv | ExpandOptions,
): Required<Pick<ExpandOptions, "env">> & Omit<ExpandOptions, "env"> {
  if (!envOrOpts) {
    return { env: process.env };
  }
  if (
    "env" in envOrOpts ||
    "repoEnv" in envOrOpts ||
    "globalEnv" in envOrOpts ||
    "settings" in envOrOpts ||
    "overrides" in envOrOpts
  ) {
    const opts = envOrOpts as ExpandOptions;
    return {
      env: opts.env ?? process.env,
      ...(opts.repoEnv ? { repoEnv: opts.repoEnv } : {}),
      ...(opts.globalEnv ? { globalEnv: opts.globalEnv } : {}),
      ...(opts.settings ? { settings: opts.settings } : {}),
      ...(opts.overrides ? { overrides: opts.overrides } : {}),
    };
  }
  return { env: envOrOpts as NodeJS.ProcessEnv };
}

/**
 * Resolve all declared settings for a server using the precedence:
 * runtime override > process env > repo .env > global .env > config default.
 */
export function resolveServerSettings(
  settings: Record<string, SettingDefinition> | undefined,
  opts?: {
    env?: NodeJS.ProcessEnv;
    repoEnv?: Record<string, string>;
    globalEnv?: Record<string, string>;
    overrides?: Record<string, string>;
  },
): Record<string, ResolvedSetting> {
  const result: Record<string, ResolvedSetting> = {};
  if (!settings) return result;
  const processEnv = opts?.env ?? process.env;

  for (const [key, def] of Object.entries(settings)) {
    const agentSettable = isSettingAgentSettable(def);
    let value: string | undefined;
    let source: EnvValueSource = "unset";

    const overrideVal = opts?.overrides?.[key];
    if (overrideVal !== undefined) {
      value = overrideVal;
      source = "override";
    } else if (def.env) {
      const envHit = lookupEnvValue(def.env, {
        processEnv,
        ...(opts?.repoEnv ? { repoEnv: opts.repoEnv } : {}),
        ...(opts?.globalEnv ? { globalEnv: opts.globalEnv } : {}),
      });
      if (envHit) {
        value = envHit.value;
        source = envHit.source;
      }
    }

    if (value === undefined && def.default !== undefined) {
      value = def.default;
      source = "default";
    }

    const validationError =
      value !== undefined ? (validateSettingValue(def, value) ?? undefined) : undefined;

    result[key] = {
      key,
      definition: def,
      ...(value !== undefined ? { value } : {}),
      source,
      agentSettable,
      ...(validationError ? { validationError } : {}),
    };
  }

  return result;
}

function expandString(
  input: string,
  opts: Required<Pick<ExpandOptions, "env">> & Omit<ExpandOptions, "env">,
  resolvedSettings: Record<string, ResolvedSetting>,
  field: "args" | "env",
  meta: { argIndex?: number; envKey?: string },
  missing: MissingVar[],
  missingSettings: MissingSetting[],
  invalidSettings: InvalidSetting[],
  defaulted: DefaultedVar[],
  envValues: string[],
): string {
  const parts: string[] = [];

  for (const token of parseTemplate(input)) {
    if (token.kind === "text") {
      parts.push(token.value);
      continue;
    }

    if (token.kind === "setting") {
      const resolved = resolvedSettings[token.key];
      if (!resolved) {
        missingSettings.push({
          setting: token.key,
          field,
          ...(meta.argIndex !== undefined ? { argIndex: meta.argIndex } : {}),
          ...(meta.envKey !== undefined ? { envKey: meta.envKey } : {}),
          definition: { type: "string", secret: false },
        });
        continue;
      }
      if (resolved.value === undefined) {
        missingSettings.push({
          setting: token.key,
          field,
          ...(meta.argIndex !== undefined ? { argIndex: meta.argIndex } : {}),
          ...(meta.envKey !== undefined ? { envKey: meta.envKey } : {}),
          definition: resolved.definition,
        });
        continue;
      }
      if (resolved.validationError) {
        invalidSettings.push({
          setting: token.key,
          reason: resolved.validationError,
          definition: resolved.definition,
        });
        continue;
      }
      if (
        resolved.definition.secret ||
        resolved.source === "env" ||
        resolved.source === "repo_env" ||
        resolved.source === "global_env"
      ) {
        envValues.push(resolved.value);
      }
      if (resolved.source === "default") {
        defaulted.push({
          variable: `settings.${token.key}`,
          defaultValue: resolved.value,
          field,
        });
      }
      parts.push(resolved.value);
      continue;
    }

    const hit = lookupEnvValue(token.name, {
      processEnv: opts.env,
      ...(opts.repoEnv ? { repoEnv: opts.repoEnv } : {}),
      ...(opts.globalEnv ? { globalEnv: opts.globalEnv } : {}),
    });
    if (hit) {
      envValues.push(hit.value);
      parts.push(hit.value);
    } else if (token.defaultValue !== undefined) {
      defaulted.push({ variable: token.name, defaultValue: token.defaultValue, field });
      parts.push(token.defaultValue);
    } else {
      missing.push({
        variable: token.name,
        field,
        ...(meta.argIndex !== undefined ? { argIndex: meta.argIndex } : {}),
        ...(meta.envKey !== undefined ? { envKey: meta.envKey } : {}),
      });
    }
  }

  return parts.join("");
}

/**
 * Expand `${settings.<key>}`, `${VAR}`, and `${VAR:-default}` in a profile's `args` and `env`.
 * `command` is never expanded. Each arg remains a single argument (no shell splitting).
 */
export function expandProfileTemplates(
  profile: Profile,
  envOrOpts?: NodeJS.ProcessEnv | ExpandOptions,
): TemplateResolution {
  const opts = normalizeExpandOptions(envOrOpts);
  const resolvedSettings = resolveServerSettings(opts.settings, {
    env: opts.env,
    ...(opts.repoEnv ? { repoEnv: opts.repoEnv } : {}),
    ...(opts.globalEnv ? { globalEnv: opts.globalEnv } : {}),
    ...(opts.overrides ? { overrides: opts.overrides } : {}),
  });

  const missing: MissingVar[] = [];
  const missingSettings: MissingSetting[] = [];
  const invalidSettings: InvalidSetting[] = [];
  const defaulted: DefaultedVar[] = [];
  const envValues: string[] = collectEnvFileValues({
    ...(opts.repoEnv ? { repoEnv: opts.repoEnv } : {}),
    ...(opts.globalEnv ? { globalEnv: opts.globalEnv } : {}),
  });

  const args = (profile.args ?? []).map((arg, argIndex) =>
    expandString(
      arg,
      opts,
      resolvedSettings,
      "args",
      { argIndex },
      missing,
      missingSettings,
      invalidSettings,
      defaulted,
      envValues,
    ),
  );

  const resolvedEnv: Record<string, string> = {};
  if (profile.env) {
    for (const [key, val] of Object.entries(profile.env)) {
      resolvedEnv[key] = expandString(
        val,
        opts,
        resolvedSettings,
        "env",
        { envKey: key },
        missing,
        missingSettings,
        invalidSettings,
        defaulted,
        envValues,
      );
    }
  }

  if (missing.length > 0 || missingSettings.length > 0 || invalidSettings.length > 0) {
    return { ok: false, missing, missingSettings, invalidSettings };
  }

  return { ok: true, args, env: resolvedEnv, defaulted, envValues };
}

/**
 * Compare two profiles' final launch settings (command, expanded args, expanded env).
 * Reusable by live reload, runtime configure, and persistent servers; returns only a boolean
 * so resolved environment/secret values are never exposed.
 */
export function sameLaunchSettings(
  a: Profile,
  b: Profile,
  envOrOptsA?: NodeJS.ProcessEnv | ExpandOptions,
  envOrOptsB?: NodeJS.ProcessEnv | ExpandOptions,
): boolean {
  if (a.command !== b.command) return false;
  const expA = expandProfileTemplates(a, envOrOptsA);
  const expB = expandProfileTemplates(b, envOrOptsB ?? envOrOptsA);
  if (!expA.ok || !expB.ok) return false;
  if (expA.args.length !== expB.args.length) return false;
  for (let i = 0; i < expA.args.length; i++) {
    if (expA.args[i] !== expB.args[i]) return false;
  }
  const keysA = Object.keys(expA.env);
  const keysB = Object.keys(expB.env);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    if (!(k in expB.env) || expA.env[k] !== expB.env[k]) return false;
  }
  return true;
}
