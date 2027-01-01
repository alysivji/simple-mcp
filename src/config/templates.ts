import {
  isSettingAgentSettable,
  type McpProfile,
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

export type TemplateField = "args" | "env" | "url" | "headers";

export type MissingVar = {
  variable: string;
  field: TemplateField;
  envKey?: string;
  argIndex?: number;
  headerName?: string;
};

export type MissingSetting = {
  setting: string;
  field: TemplateField;
  envKey?: string;
  argIndex?: number;
  headerName?: string;
  definition: SettingDefinition;
};

export type InvalidSetting = {
  setting: string;
  reason: string;
  definition: SettingDefinition;
  /** Where the invalid value came from. */
  source: EnvValueSource;
};

export type InvalidHeader = {
  headerName: string;
  reason: string;
};

export type DefaultedVar = {
  variable: string;
  defaultValue: string;
  field: TemplateField;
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

export type ResolvedPublicSetting = {
  key: string;
  value: string;
  source: ResolvedSetting["source"];
  env?: string;
};

export type ExpandedProfile = {
  args: string[];
  env: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  defaulted: DefaultedVar[];
  /** Non-secret declared settings that resolved to a value, with their source. */
  resolvedSettings: ResolvedPublicSetting[];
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
      invalidUrl?: string;
      invalidHeaders?: InvalidHeader[];
    };

export class MissingTemplateVariablesError extends Error {
  readonly missing: MissingVar[];
  readonly missingSettings: MissingSetting[];
  readonly invalidSettings: InvalidSetting[];
  readonly invalidUrl?: string;
  readonly invalidHeaders: InvalidHeader[];
  constructor(
    missing: MissingVar[],
    message?: string,
    extra?: {
      missingSettings?: MissingSetting[];
      invalidSettings?: InvalidSetting[];
      invalidUrl?: string;
      invalidHeaders?: InvalidHeader[];
    },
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
    if (extra?.invalidUrl) {
      parts.push(`Invalid URL: ${extra.invalidUrl}`);
    }
    const invHeaders = extra?.invalidHeaders ?? [];
    if (invHeaders.length > 0) {
      parts.push(
        `Invalid header(s): ${invHeaders.map((h) => `${h.headerName} (${h.reason})`).join(", ")}`,
      );
    }
    super(message ?? (parts.join("; ") || "Template expansion failed"));
    this.name = "MissingTemplateVariablesError";
    this.missing = missing;
    this.missingSettings = ms;
    this.invalidSettings = inv;
    if (extra?.invalidUrl !== undefined) {
      this.invalidUrl = extra.invalidUrl;
    }
    this.invalidHeaders = invHeaders;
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

const LOCALHOST_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const SECRET_HEADER_NAME_RE =
  /(?:key|token|secret|pass|pwd|auth|cred|private|cookie|session|jwt|bearer|pat|sig)/i;

function collectSensitiveUrlQueryValues(expandedUrl: string, out: string[]): void {
  let parsed: URL;
  try {
    parsed = new URL(expandedUrl);
  } catch {
    return;
  }
  for (const [key, val] of parsed.searchParams.entries()) {
    if (val.length > 0 && SECRET_HEADER_NAME_RE.test(key)) {
      out.push(val);
      const encoded = encodeURIComponent(val);
      if (encoded !== val) out.push(encoded);
    }
  }
  if (parsed.search.length > 1) {
    for (const part of parsed.search.slice(1).split("&")) {
      const eqIdx = part.indexOf("=");
      if (eqIdx > 0) {
        const rawKey = part.slice(0, eqIdx);
        const rawVal = part.slice(eqIdx + 1);
        if (rawVal.length > 0 && SECRET_HEADER_NAME_RE.test(rawKey)) {
          out.push(rawVal);
        }
      }
    }
  }
}

function collectSensitiveHeaderValues(
  headerName: string,
  expandedVal: string,
  out: string[],
): void {
  if (!SECRET_HEADER_NAME_RE.test(headerName)) return;
  const trimmed = expandedVal.trim();
  if (trimmed.length === 0) return;
  out.push(expandedVal);
  if (/cookie/i.test(headerName)) {
    for (const pair of trimmed.split(";")) {
      const eqIdx = pair.indexOf("=");
      if (eqIdx > 0) {
        const cookieVal = pair.slice(eqIdx + 1).trim();
        if (cookieVal.length > 0) {
          out.push(cookieVal);
        }
      }
    }
    return;
  }
  const spaceIdx = trimmed.indexOf(" ");
  if (spaceIdx > 0) {
    const credential = trimmed.slice(spaceIdx + 1).trim();
    if (credential.length > 0) {
      out.push(credential);
    }
  }
}

/**
 * Validate an expanded remote profile URL.
 * Requires `https://`, except `http://` is allowed for localhost (`localhost`, `127.0.0.1`, `[::1]`).
 * Rejects embedded credentials (`user:pass@`).
 * Returns a human-readable error message or null if valid.
 */
export function validateExpandedRemoteUrl(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "must be a valid URL";
  }

  if (parsed.username !== "" || parsed.password !== "") {
    return "must not contain embedded credentials (user:pass@); use headers instead";
  }

  if (parsed.protocol === "https:") {
    return null;
  }

  if (parsed.protocol === "http:") {
    if (LOCALHOST_HOSTS.has(parsed.hostname.toLowerCase())) {
      return null;
    }
    return `plain http:// is only allowed for localhost, 127.0.0.1, or [::1] (got host "${parsed.hostname}"); use https://`;
  }

  return `unsupported URL scheme "${parsed.protocol}"; use https://`;
}

/** Validate an HTTP header name and expanded value without ever echoing the value in errors. */
export function validateExpandedHeader(name: string, value: string): string | null {
  if (!HEADER_NAME_RE.test(name)) {
    return "header name contains invalid characters";
  }
  if (/[\r\n\0]/.test(value)) {
    return "header value contains invalid control characters (CR, LF, or NUL)";
  }
  return null;
}

function expandString(
  input: string,
  opts: Required<Pick<ExpandOptions, "env">> & Omit<ExpandOptions, "env">,
  resolvedSettings: Record<string, ResolvedSetting>,
  field: TemplateField,
  meta: { argIndex?: number; envKey?: string; headerName?: string },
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
          ...(meta.headerName !== undefined ? { headerName: meta.headerName } : {}),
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
          ...(meta.headerName !== undefined ? { headerName: meta.headerName } : {}),
          definition: resolved.definition,
        });
        continue;
      }
      if (resolved.validationError) {
        invalidSettings.push({
          setting: token.key,
          reason: resolved.validationError,
          definition: resolved.definition,
          source: resolved.source,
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
        ...(meta.headerName !== undefined ? { headerName: meta.headerName } : {}),
      });
    }
  }

  return parts.join("");
}

/**
 * Expand `${settings.<key>}`, `${VAR}`, and `${VAR:-default}` in a profile's `args`, `env`, `url`,
 * and `headers` values. `command` and header names are never expanded.
 * Each arg remains a single argument (no shell splitting).
 */
export function expandProfileTemplates(
  profile: McpProfile,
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

  let resolvedUrl: string | undefined;
  let invalidUrl: string | undefined;
  if (profile.url !== undefined) {
    const missingBefore = missing.length + missingSettings.length + invalidSettings.length;
    resolvedUrl = expandString(
      profile.url,
      opts,
      resolvedSettings,
      "url",
      {},
      missing,
      missingSettings,
      invalidSettings,
      defaulted,
      envValues,
    );
    const missingAfter = missing.length + missingSettings.length + invalidSettings.length;
    if (missingAfter === missingBefore) {
      invalidUrl = validateExpandedRemoteUrl(resolvedUrl) ?? undefined;
      if (invalidUrl === undefined) {
        collectSensitiveUrlQueryValues(resolvedUrl, envValues);
      }
    }
  }

  let resolvedHeaders: Record<string, string> | undefined;
  const invalidHeaders: InvalidHeader[] = [];
  if (profile.headers !== undefined) {
    resolvedHeaders = {};
    for (const [headerName, val] of Object.entries(profile.headers)) {
      const missingBefore = missing.length + missingSettings.length + invalidSettings.length;
      const expandedVal = expandString(
        val,
        opts,
        resolvedSettings,
        "headers",
        { headerName },
        missing,
        missingSettings,
        invalidSettings,
        defaulted,
        envValues,
      );
      const missingAfter = missing.length + missingSettings.length + invalidSettings.length;
      if (missingAfter === missingBefore) {
        const err = validateExpandedHeader(headerName, expandedVal);
        if (err) {
          invalidHeaders.push({ headerName, reason: err });
        } else {
          resolvedHeaders[headerName] = expandedVal;
          collectSensitiveHeaderValues(headerName, expandedVal, envValues);
        }
      }
    }
  }

  if (
    missing.length > 0 ||
    missingSettings.length > 0 ||
    invalidSettings.length > 0 ||
    invalidUrl !== undefined ||
    invalidHeaders.length > 0
  ) {
    return {
      ok: false,
      missing,
      missingSettings,
      invalidSettings,
      ...(invalidUrl !== undefined ? { invalidUrl } : {}),
      ...(invalidHeaders.length > 0 ? { invalidHeaders } : {}),
    };
  }

  const publicSettings: ResolvedPublicSetting[] = [];
  for (const [key, resolved] of Object.entries(resolvedSettings)) {
    if (resolved.definition.secret) continue;
    if (resolved.value === undefined || resolved.validationError) continue;
    publicSettings.push({
      key,
      value: resolved.value,
      source: resolved.source,
      ...(resolved.definition.env ? { env: resolved.definition.env } : {}),
    });
  }

  return {
    ok: true,
    args,
    env: resolvedEnv,
    ...(resolvedUrl !== undefined ? { url: resolvedUrl } : {}),
    ...(resolvedHeaders !== undefined ? { headers: resolvedHeaders } : {}),
    defaulted,
    resolvedSettings: publicSettings,
    envValues,
  };
}

/**
 * Compare two profiles' final launch settings (command/args/env or expanded url/headers).
 * Reusable by live reload, runtime configure, and persistent servers; returns only a boolean
 * so resolved environment/secret values are never exposed.
 */
export function sameLaunchSettings(
  a: McpProfile,
  b: McpProfile,
  envOrOptsA?: NodeJS.ProcessEnv | ExpandOptions,
  envOrOptsB?: NodeJS.ProcessEnv | ExpandOptions,
): boolean {
  if (a.command !== b.command) return false;
  if ((a.url !== undefined) !== (b.url !== undefined)) return false;
  const expA = expandProfileTemplates(a, envOrOptsA);
  const expB = expandProfileTemplates(b, envOrOptsB ?? envOrOptsA);
  if (!expA.ok || !expB.ok) return false;
  if (expA.url !== expB.url) return false;
  const headersA = expA.headers ?? {};
  const headersB = expB.headers ?? {};
  const hKeysA = Object.keys(headersA);
  const hKeysB = Object.keys(headersB);
  if (hKeysA.length !== hKeysB.length) return false;
  for (const k of hKeysA) {
    if (!(k in headersB) || headersA[k] !== headersB[k]) return false;
  }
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
