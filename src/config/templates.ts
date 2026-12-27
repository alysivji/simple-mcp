import type { Profile } from "./config.js";

const TEMPLATE_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

/** Extract all `${VAR}` and `${VAR:-default}` variable names referenced in a string. */
export function extractTemplateVarNames(input: string): string[] {
  const names = new Set<string>();
  for (const match of input.matchAll(TEMPLATE_RE)) {
    const varName = match[1];
    if (varName) names.add(varName);
  }
  return [...names];
}

export type MissingVar = {
  variable: string;
  field: "args" | "env";
  envKey?: string;
  argIndex?: number;
};

export type DefaultedVar = {
  variable: string;
  defaultValue: string;
  field: "args" | "env";
};

export type ExpandedProfile = {
  args: string[];
  env: Record<string, string>;
  defaulted: DefaultedVar[];
  /** Values read from the environment (excluding defaults), used to redact logs/errors. */
  envValues: string[];
};

export type TemplateResolution =
  ({ ok: true } & ExpandedProfile) | { ok: false; missing: MissingVar[] };

export class MissingTemplateVariablesError extends Error {
  readonly missing: MissingVar[];
  constructor(missing: MissingVar[], message?: string) {
    const names = [...new Set(missing.map((m) => m.variable))].join(", ");
    super(message ?? `Missing required environment variable(s): ${names}`);
    this.name = "MissingTemplateVariablesError";
    this.missing = missing;
  }
}

function expandString(
  input: string,
  env: NodeJS.ProcessEnv,
  field: "args" | "env",
  meta: { argIndex?: number; envKey?: string },
  missing: MissingVar[],
  defaulted: DefaultedVar[],
  envValues: string[],
): string {
  return input.replace(TEMPLATE_RE, (_match, varName: string, defaultVal: string | undefined) => {
    const val = env[varName];
    if (val !== undefined && val !== "") {
      envValues.push(val);
      return val;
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
    return "";
  });
}

/**
 * Expand `${VAR}` and `${VAR:-default}` in a profile's `args` and `env`.
 * `command` is never expanded. Each arg remains a single argument (no shell splitting).
 */
export function expandProfileTemplates(
  profile: Profile,
  env: NodeJS.ProcessEnv = process.env,
): TemplateResolution {
  const missing: MissingVar[] = [];
  const defaulted: DefaultedVar[] = [];
  const envValues: string[] = [];

  const args = profile.args.map((arg, argIndex) =>
    expandString(arg, env, "args", { argIndex }, missing, defaulted, envValues),
  );

  const resolvedEnv: Record<string, string> = {};
  if (profile.env) {
    for (const [key, val] of Object.entries(profile.env)) {
      resolvedEnv[key] = expandString(
        val,
        env,
        "env",
        { envKey: key },
        missing,
        defaulted,
        envValues,
      );
    }
  }

  if (missing.length > 0) {
    return { ok: false, missing };
  }

  return { ok: true, args, env: resolvedEnv, defaulted, envValues };
}

/**
 * Compare two profiles' final launch settings (command, expanded args, expanded env).
 * Reusable by live reload and (later) persistent servers; returns only a boolean so
 * resolved environment values are never exposed.
 */
export function sameLaunchSettings(
  a: Profile,
  b: Profile,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (a.command !== b.command) return false;
  const expA = expandProfileTemplates(a, env);
  const expB = expandProfileTemplates(b, env);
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
