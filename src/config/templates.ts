import {
  isSettingAgentSettable,
  type Profile,
  type SettingDefinition,
  validateSettingValue,
} from "./config.js";
import { collectEnvFileValues, type EnvValueSource, lookupEnvValue } from "./env-file.js";

const ENV_TEMPLATE_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;
const SETTINGS_TEMPLATE_RE = /\$\{settings\.([A-Za-z_][A-Za-z0-9_-]*)\}/g;
const COMBINED_TEMPLATE_RE =
  /\$\{(?:settings\.([A-Za-z_][A-Za-z0-9_-]*)|([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?)\}/g;

/** Extract all `${VAR}` and `${VAR:-default}` environment variable names referenced in a string. */
export function extractTemplateVarNames(input: string): string[] {
  const names = new Set<string>();
  for (const match of input.matchAll(ENV_TEMPLATE_RE)) {
    const varName = match[1];
    if (varName) names.add(varName);
  }
  return [...names];
}

/** Extract all `${settings.<key>}` setting names referenced in a string. */
export function extractSettingRefNames(input: string): string[] {
  const names = new Set<string>();
  for (const match of input.matchAll(SETTINGS_TEMPLATE_RE)) {
    const key = match[1];
    if (key) names.add(key);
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
  // Single-pass expansion so setting values containing `${...}` are never re-expanded.
  return input.replace(
    COMBINED_TEMPLATE_RE,
    (
      _match,
      settingKey: string | undefined,
      varName: string | undefined,
      defaultVal: string | undefined,
    ) => {
      if (settingKey !== undefined) {
        const resolved = resolvedSettings[settingKey];
        if (!resolved) {
          // Should already be rejected by ServerSchema; fail loudly if bypassed.
          missingSettings.push({
            setting: settingKey,
            field,
            ...(meta.argIndex !== undefined ? { argIndex: meta.argIndex } : {}),
            ...(meta.envKey !== undefined ? { envKey: meta.envKey } : {}),
            definition: { type: "string", secret: false },
          });
          return "";
        }
        if (resolved.value === undefined) {
          missingSettings.push({
            setting: settingKey,
            field,
            ...(meta.argIndex !== undefined ? { argIndex: meta.argIndex } : {}),
            ...(meta.envKey !== undefined ? { envKey: meta.envKey } : {}),
            definition: resolved.definition,
          });
          return "";
        }
        if (resolved.validationError) {
          invalidSettings.push({
            setting: settingKey,
            reason: resolved.validationError,
            definition: resolved.definition,
          });
          return "";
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
            variable: `settings.${settingKey}`,
            defaultValue: resolved.value,
            field,
          });
        }
        return resolved.value;
      }

      if (varName !== undefined) {
        const hit = lookupEnvValue(varName, {
          processEnv: opts.env,
          ...(opts.repoEnv ? { repoEnv: opts.repoEnv } : {}),
          ...(opts.globalEnv ? { globalEnv: opts.globalEnv } : {}),
        });
        if (hit) {
          envValues.push(hit.value);
          return hit.value;
        }
        if (defaultVal !== undefined) {
          defaulted.push({ variable: varName, defaultValue: defaultVal, field });
          return defaultVal;
        }
        missing.push({
          variable: varName,
          field,
          ...(meta.argIndex !== undefined ? { argIndex: meta.argIndex } : {}),
          ...(meta.envKey !== undefined ? { envKey: meta.envKey } : {}),
        });
      }
      return "";
    },
  );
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

  const args = profile.args.map((arg, argIndex) =>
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
