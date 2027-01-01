import { readFile } from "node:fs/promises";
import { parse as parseToml } from "smol-toml";
import {
  ConfigSchema,
  discoverConfigPath,
  globalConfigPath,
  type ResolveConfigOptions,
} from "./config.js";
import { formatSafeParseError } from "./errors.js";
import { newConfigWithServers } from "./init.js";
import type { PlannedFileChange } from "./safe-write.js";
import {
  parseTemplate,
  type TemplateToken,
  validateExpandedHeader,
  validateExpandedRemoteUrl,
} from "./templates.js";

import {
  formatTomlKey,
  removeSectionsByPrefix,
  renameProfileInToml,
  setServerDefaultInToml,
  upsertProfileInToml,
} from "./toml-edit.js";

export interface AddServerOptions {
  name: string;
  command?: string;
  args?: string[];
  url?: string;
  headers?: Record<string, string>;
  global?: boolean;
  config?: string;
  profile?: string;
  replace?: boolean;
  setDefault?: boolean;
  description?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export type PlannedAddAction = "add-server" | "add-profile" | "replace-profile";

export interface PlannedAddResult {
  targetPath: string;
  scope: "global" | "repo";
  creatingFile: boolean;
  action: PlannedAddAction;
  profile: string;
  setDefault: boolean;
  replacesGlobal: boolean;
  globalPath?: string;
  change: PlannedFileChange;
}

export interface ConfigTargetOptions {
  global?: boolean;
  config?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export interface PlannedConfigEditResult {
  targetPath: string;
  scope: "global" | "repo";
  change: PlannedFileChange;
}

const SECRET_NAME_RE =
  /(?:key|token|secret|pass|pwd|auth|cred|private|cookie|session|jwt|bearer|pat|sig)/i;

const KNOWN_SECRET_VALUE_RE =
  /^(?:sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{10,}|gho_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[A-Za-z0-9_-]{10,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|glpat-[A-Za-z0-9_-]{10,}|npm_[A-Za-z0-9]{10,}|(?:[A-Za-z0-9_-]+-)?Bearer\s+\S+|Basic\s+\S+)/i;

const URL_EMBEDDED_CREDENTIALS_RE = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i;
const KNOWN_AUTH_SCHEME_RE =
  /^(?:Bearer|Basic|Token|ApiKey|Api-Key|Digest|[A-Za-z0-9_-]+-Bearer)$/i;
const LEADING_SCHEME_WORD_RE = /^([A-Za-z0-9_-]+)\s+$/;
const COOKIE_TEMPLATE_RE =
  /^\s*[A-Za-z0-9_.-]+\s*=\s*__T__(?:\s*;\s*[A-Za-z0-9_.-]+\s*=\s*__T__)*\s*;?\s*$/;

function isKnownAuthScheme(word: string): boolean {
  return KNOWN_AUTH_SCHEME_RE.test(word);
}

function hasTemplateExpression(value: string): boolean {
  return parseTemplate(value).some((t) => t.kind !== "text");
}

function hasNonEmptyTemplateDefault(tokens: TemplateToken[]): boolean {
  return tokens.some(
    (t) => t.kind === "env" && t.defaultValue !== undefined && t.defaultValue !== "",
  );
}

function isAllowedCredentialHeaderTemplate(headerName: string, tokens: TemplateToken[]): boolean {
  if (hasNonEmptyTemplateDefault(tokens)) return false;
  if (!tokens.some((t) => t.kind !== "text")) return false;

  if (headerName.toLowerCase() === "cookie") {
    const rendered = tokens.map((t) => (t.kind === "text" ? t.value : "__T__")).join("");
    return COOKIE_TEMPLATE_RE.test(rendered);
  }

  if (tokens.length === 1 && tokens[0]?.kind !== "text") {
    return true;
  }
  if (tokens.length === 2 && tokens[0]?.kind === "text" && tokens[1]?.kind !== "text") {
    const leadingMatch = LEADING_SCHEME_WORD_RE.exec(tokens[0].value);
    if (leadingMatch?.[1] && isKnownAuthScheme(leadingMatch[1])) {
      return true;
    }
  }
  return false;
}

function isAllowedSecretQueryTemplate(tokens: TemplateToken[]): boolean {
  if (hasNonEmptyTemplateDefault(tokens)) return false;
  return tokens.length === 1 && tokens[0]?.kind !== "text";
}

function toEnvVarName(raw: string): string {
  const cleaned = raw
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!cleaned) return "SECRET";
  return /^[0-9]/.test(cleaned) ? `_${cleaned}` : cleaned;
}

function renderProfileBlock(options: {
  name: string;
  profile: string;
  command?: string;
  args?: string[];
  url?: string;
  headers?: Record<string, string>;
  description?: string;
}): string {
  const serverKey = formatTomlKey(options.name);
  const profileKey = formatTomlKey(options.profile);
  const lines: string[] = [`[servers.${serverKey}.profiles.${profileKey}]`];
  if (options.description) {
    lines.push(`description = ${JSON.stringify(options.description)}`);
  }
  if (options.url !== undefined) {
    lines.push(`url = ${JSON.stringify(options.url)}`);
    const headerEntries = Object.entries(options.headers ?? {});
    if (headerEntries.length > 0) {
      const pairs = headerEntries.map(([k, v]) => `${formatTomlKey(k)} = ${JSON.stringify(v)}`);
      lines.push(`headers = { ${pairs.join(", ")} }`);
    }
  } else {
    lines.push(`command = ${JSON.stringify(options.command ?? "")}`);
    if (options.args && options.args.length > 0) {
      lines.push(`args = [${options.args.map((a) => JSON.stringify(a)).join(", ")}]`);
    }
  }
  return `${lines.join("\n")}\n`;
}

function renderServerBlock(options: {
  name: string;
  profile: string;
  command?: string;
  args?: string[];
  url?: string;
  headers?: Record<string, string>;
  description?: string;
}): string {
  const serverKey = formatTomlKey(options.name);
  const lines: string[] = [
    `[servers.${serverKey}]`,
    `default = ${JSON.stringify(options.profile)}`,
  ];
  if (options.description) {
    lines.push(`description = ${JSON.stringify(options.description)}`);
  }
  lines.push("");
  const profileBlock = renderProfileBlock({
    name: options.name,
    profile: options.profile,
    ...(options.url !== undefined
      ? { url: options.url, ...(options.headers ? { headers: options.headers } : {}) }
      : {
          command: options.command ?? "",
          ...(options.args ? { args: options.args } : {}),
        }),
  });
  return `${lines.join("\n")}\n${profileBlock}`;
}

/**
 * Parse a CLI `--header "Name: value"` argument into a header name and value.
 * Never echoes the header value in error messages.
 */
export function parseHeaderArg(raw: string): { name: string; value: string } {
  const colonIdx = raw.indexOf(":");
  if (colonIdx === -1) {
    throw new Error('Invalid --header format. Expected "Name: value".');
  }
  const name = raw.slice(0, colonIdx).trim();
  const value = raw.slice(colonIdx + 1).trim();
  if (!name) {
    throw new Error('Invalid --header: header name cannot be empty. Expected "Name: value".');
  }
  const err = validateExpandedHeader(name, value);
  if (err) {
    throw new Error(`Invalid --header "${name}": ${err}.`);
  }
  return { name, value };
}

function assertNoLiteralSecretsInRemote(
  serverName: string,
  url: string,
  headers: Record<string, string>,
  isGlobal: boolean,
): void {
  const prefix = toEnvVarName(serverName);
  const envSetPrefix = isGlobal ? "simple-mcp env set --global" : "simple-mcp env set";

  // Check URL query parameters for literal secrets.
  const queryStart = url.indexOf("?");
  if (queryStart >= 0) {
    const hashIdx = url.indexOf("#", queryStart);
    const queryStr = hashIdx >= 0 ? url.slice(queryStart + 1, hashIdx) : url.slice(queryStart + 1);
    for (const pair of queryStr.split("&")) {
      if (!pair) continue;
      const eqIdx = pair.indexOf("=");
      if (eqIdx <= 0) continue;
      const rawKey = pair.slice(0, eqIdx);
      const rawVal = pair.slice(eqIdx + 1);
      let key = rawKey;
      let val = rawVal;
      try {
        key = decodeURIComponent(rawKey);
      } catch {
        // Keep raw key if not valid percent-encoding.
      }
      try {
        val = decodeURIComponent(rawVal);
      } catch {
        // Keep raw value if not valid percent-encoding.
      }
      if (!val) continue;
      const tokens = parseTemplate(val);
      const isSecretParam = SECRET_NAME_RE.test(key) || KNOWN_SECRET_VALUE_RE.test(val);
      if (isSecretParam && !isAllowedSecretQueryTemplate(tokens)) {
        const varName = `${prefix}_${toEnvVarName(key)}`;
        throw new Error(
          `Refusing to write a literal secret for URL query parameter "${key}" into config.toml. Save it first with \`${envSetPrefix} ${varName}=<value>\` and pass \`--url '...${key}=\${${varName}}...'\` using single quotes so the shell does not expand \`\${${varName}}\`.`,
        );
      }
    }
  }

  // Check header values for literal secrets.
  for (const [headerName, headerValue] of Object.entries(headers)) {
    const headerErr = validateExpandedHeader(headerName, headerValue);
    if (headerErr) {
      throw new Error(`Invalid header "${headerName}": ${headerErr}.`);
    }
    const lowerName = headerName.toLowerCase();
    const isSecretHeader = SECRET_NAME_RE.test(headerName);
    const varName =
      lowerName === "authorization" ? `${prefix}_TOKEN` : `${prefix}_${toEnvVarName(headerName)}`;
    const trimmed = headerValue.trim();

    if (
      isSecretHeader &&
      (trimmed === "" ||
        ((lowerName === "authorization" || lowerName === "proxy-authorization") &&
          isKnownAuthScheme(trimmed)))
    ) {
      const exampleVal =
        trimmed !== ""
          ? `${trimmed} \${${varName}}`
          : lowerName === "authorization" || lowerName === "proxy-authorization"
            ? `Bearer \${${varName}}`
            : `\${${varName}}`;
      throw new Error(
        `Header "${headerName}" is missing a token (the shell probably expanded an unset variable). Save it first with \`${envSetPrefix} ${varName}=<value>\` and pass \`--header '${headerName}: ${exampleVal}'\` using single quotes so the shell does not expand \`\${${varName}}\`.`,
      );
    }

    const tokens = parseTemplate(headerValue);
    const looksSecret = isSecretHeader || KNOWN_SECRET_VALUE_RE.test(headerValue);
    if (looksSecret && !isAllowedCredentialHeaderTemplate(headerName, tokens)) {
      const schemeMatch = /^([A-Za-z0-9_-]+)\s+\S+/.exec(trimmed);
      const scheme = schemeMatch?.[1];
      const exampleVal =
        scheme && isKnownAuthScheme(scheme) ? `${scheme} \${${varName}}` : `\${${varName}}`;
      throw new Error(
        `Refusing to write a literal secret for header "${headerName}" into config.toml. Save it first with \`${envSetPrefix} ${varName}=<value>\` and pass \`--header '${headerName}: ${exampleVal}'\` using single quotes so the shell does not expand \`\${${varName}}\`.`,
      );
    }
  }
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

interface ParsedServerInfo {
  defaultProfile?: string;
  profiles: string[];
}

function getParsedServer(rawToml: string, name: string): ParsedServerInfo | null {
  const parsed = parseToml(rawToml) as Record<string, unknown>;
  const servers = parsed.servers;
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) {
    return null;
  }
  if (!Object.hasOwn(servers, name)) {
    return null;
  }
  const server = (servers as Record<string, unknown>)[name];
  if (!server || typeof server !== "object" || Array.isArray(server)) {
    return { profiles: [] };
  }
  const record = server as Record<string, unknown>;
  const profilesObj = record.profiles;
  const profiles =
    profilesObj && typeof profilesObj === "object" && !Array.isArray(profilesObj)
      ? Object.keys(profilesObj as Record<string, unknown>)
      : [];
  return {
    ...(typeof record.default === "string" ? { defaultProfile: record.default } : {}),
    profiles,
  };
}

function hasServerName(rawToml: string, name: string): boolean {
  return getParsedServer(rawToml, name) !== null;
}

function resolveEditTarget(
  options: ConfigTargetOptions,
  actionHint: string,
): { targetPath: string; scope: "global" | "repo"; resolveOpts: ResolveConfigOptions } {
  const resolveOpts: ResolveConfigOptions = {
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.env ? { env: options.env } : {}),
  };

  if (options.global) {
    return {
      targetPath: globalConfigPath(resolveOpts),
      scope: "global",
      resolveOpts,
    };
  }

  const discovery = discoverConfigPath(options.config, resolveOpts);
  if (discovery.explicit || discovery.found || discovery.repoRoot) {
    return {
      targetPath: discovery.configPath,
      scope: "repo",
      resolveOpts,
    };
  }

  throw new Error(
    `Not inside a git repository and no .simple-mcp/config.toml found in this folder. Pass --global to ${actionHint} ~/.simple-mcp/config.toml, or --config <path>.`,
  );
}

async function readExistingConfigForEdit(
  options: ConfigTargetOptions,
  actionHint: string,
): Promise<{ targetPath: string; scope: "global" | "repo"; before: string }> {
  const { targetPath, scope } = resolveEditTarget(options, actionHint);
  const before = await readOptionalFile(targetPath);
  if (before === null) {
    throw new Error(`Config file not found at ${targetPath}.`);
  }
  return { targetPath, scope, before };
}

function validateGeneratedToml(after: string, targetPath: string): void {
  const parsedAfter = parseToml(after);
  const validated = ConfigSchema.safeParse(parsedAfter);
  if (!validated.success) {
    throw new Error(
      `Generated config for ${targetPath} failed validation: ${validated.error.issues[0]?.message ?? "invalid config"}`,
    );
  }
}

/**
 * Plan adding a server entry (or adding/replacing a profile on an existing server)
 * in the closest repo config or the global config.
 * Preserves existing comments and formatting.
 * Never executes the server command and never writes to disk.
 */
export async function planAddServer(options: AddServerOptions): Promise<PlannedAddResult> {
  const name = options.name.trim();
  if (!name) {
    throw new Error("Server name is required.");
  }
  const command = options.command?.trim() ?? "";
  const url = options.url?.trim() ?? "";
  const headers = options.headers ?? {};
  const hasHeaders = Object.keys(headers).length > 0;

  if (command && url) {
    throw new Error("Specify either --url or -- <command...>, not both.");
  }
  if (!command && !url) {
    throw new Error("Specify either --url <url> or -- <command...>.");
  }
  if (!url && hasHeaders) {
    throw new Error("--header can only be used with --url.");
  }
  if (url) {
    if (URL_EMBEDDED_CREDENTIALS_RE.test(url)) {
      throw new Error(
        "Invalid --url: must not contain embedded credentials (user:pass@); use headers instead.",
      );
    }
    if (!hasTemplateExpression(url)) {
      const urlErr = validateExpandedRemoteUrl(url);
      if (urlErr) {
        throw new Error(`Invalid --url: ${urlErr}.`);
      }
    }
    assertNoLiteralSecretsInRemote(name, url, headers, Boolean(options.global));
  }
  const explicitProfile = options.profile?.trim();
  const profile = explicitProfile || "default";
  const { targetPath, scope, resolveOpts } = resolveEditTarget(options, "add to");

  const before = await readOptionalFile(targetPath);
  const creatingFile = before === null;

  let existingServer: ParsedServerInfo | null = null;
  if (before !== null) {
    try {
      existingServer = getParsedServer(before, name);
    } catch (err) {
      throw new Error(
        `Cannot edit ${targetPath}: existing file has ${formatSafeParseError("TOML", err)}.`,
      );
    }
  }

  const scopeFlag = scope === "global" ? " --global" : "";
  let action: PlannedAddAction;
  let after: string;

  if (existingServer !== null) {
    const profileExists = existingServer.profiles.includes(profile);
    if (!explicitProfile && !options.replace) {
      throw new Error(
        `Server "${name}" already exists in ${targetPath} (profiles: ${existingServer.profiles.join(", ") || "none"}). Pass --profile <name> to add a profile, or --profile <name> --replace to replace an existing one.`,
      );
    }
    if (profileExists && !options.replace) {
      throw new Error(
        `Profile "${profile}" already exists on server "${name}" in ${targetPath}. Pass --replace to overwrite it, or choose another name with --profile <name>.`,
      );
    }

    action = profileExists ? "replace-profile" : "add-profile";
    const profileBlock = renderProfileBlock({
      name,
      profile,
      ...(url
        ? { url, ...(hasHeaders ? { headers } : {}) }
        : { command, args: options.args ?? [] }),
      ...(options.description ? { description: options.description } : {}),
    });

    after = upsertProfileInToml(before ?? "", name, profile, profileBlock, profileExists);
    if (options.setDefault) {
      after = setServerDefaultInToml(after, name, profile);
    }
  } else {
    action = "add-server";
    const block = renderServerBlock({
      name,
      profile,
      ...(url
        ? { url, ...(hasHeaders ? { headers } : {}) }
        : { command, args: options.args ?? [] }),
      ...(options.description ? { description: options.description } : {}),
    });

    if (before === null) {
      after = newConfigWithServers(scope, block);
    } else if (before.trim().length === 0) {
      after = `version = 1\n\n${block}`;
    } else {
      const normalized = before.endsWith("\n") ? before : `${before}\n`;
      after = `${normalized}\n${block}`;
    }
  }

  let replacesGlobal = false;
  let globalPath: string | undefined;
  if (scope === "repo" && action === "add-server") {
    const gPath = globalConfigPath(resolveOpts);
    if (gPath !== targetPath) {
      const globalRaw = await readOptionalFile(gPath);
      if (globalRaw !== null) {
        try {
          if (hasServerName(globalRaw, name)) {
            replacesGlobal = true;
            globalPath = gPath;
          }
        } catch {
          // Ignore broken global config here; `simple-mcp check` reports it.
        }
      }
    }
  }

  void scopeFlag;
  validateGeneratedToml(after, targetPath);

  return {
    targetPath,
    scope,
    creatingFile,
    action,
    profile,
    setDefault: action === "add-server" || Boolean(options.setDefault),
    replacesGlobal,
    ...(globalPath ? { globalPath } : {}),
    change: {
      path: targetPath,
      before,
      after,
      description: creatingFile ? `Create ${scope} config` : `Update ${scope} config`,
    },
  };
}

export interface RenameProfileOptions extends ConfigTargetOptions {
  server: string;
  from: string;
  to: string;
}

export async function planRenameProfile(
  options: RenameProfileOptions,
): Promise<PlannedConfigEditResult & { updatedDefault: boolean }> {
  const server = options.server.trim();
  const from = options.from.trim();
  const to = options.to.trim();
  if (!server) throw new Error("Server name is required.");
  if (!from || !to) throw new Error("Both old and new profile names are required.");
  if (from === to) throw new Error(`Profile is already named "${to}".`);

  const { targetPath, scope, before } = await readExistingConfigForEdit(options, "edit");
  let info: ParsedServerInfo | null;
  try {
    info = getParsedServer(before, server);
  } catch (err) {
    throw new Error(
      `Cannot edit ${targetPath}: existing file has ${formatSafeParseError("TOML", err)}.`,
    );
  }
  if (!info) {
    throw new Error(`Server "${server}" not found in ${targetPath}.`);
  }
  if (!info.profiles.includes(from)) {
    throw new Error(
      `Profile "${from}" not found on server "${server}" in ${targetPath} (available: ${info.profiles.join(", ") || "none"}).`,
    );
  }
  if (info.profiles.includes(to)) {
    throw new Error(`Profile "${to}" already exists on server "${server}" in ${targetPath}.`);
  }

  const updatedDefault = info.defaultProfile === from;
  const after = renameProfileInToml(before, server, from, to, updatedDefault);
  validateGeneratedToml(after, targetPath);

  return {
    targetPath,
    scope,
    updatedDefault,
    change: {
      path: targetPath,
      before,
      after,
      description: `Rename profile ${server}.${from} -> ${to}`,
    },
  };
}

export interface SetDefaultProfileOptions extends ConfigTargetOptions {
  server: string;
  profile: string;
}

export async function planSetDefaultProfile(
  options: SetDefaultProfileOptions,
): Promise<PlannedConfigEditResult & { previousDefault?: string }> {
  const server = options.server.trim();
  const profile = options.profile.trim();
  if (!server) throw new Error("Server name is required.");
  if (!profile) throw new Error("Profile name is required.");

  const { targetPath, scope, before } = await readExistingConfigForEdit(options, "edit");
  let info: ParsedServerInfo | null;
  try {
    info = getParsedServer(before, server);
  } catch (err) {
    throw new Error(
      `Cannot edit ${targetPath}: existing file has ${formatSafeParseError("TOML", err)}.`,
    );
  }
  if (!info) {
    throw new Error(`Server "${server}" not found in ${targetPath}.`);
  }
  if (!info.profiles.includes(profile)) {
    throw new Error(
      `Profile "${profile}" not found on server "${server}" in ${targetPath} (available: ${info.profiles.join(", ") || "none"}).`,
    );
  }
  if (info.defaultProfile === profile) {
    throw new Error(`Profile "${profile}" is already the default for server "${server}".`);
  }

  const after = setServerDefaultInToml(before, server, profile);
  validateGeneratedToml(after, targetPath);

  return {
    targetPath,
    scope,
    ...(info.defaultProfile ? { previousDefault: info.defaultProfile } : {}),
    change: {
      path: targetPath,
      before,
      after,
      description: `Set default profile of ${server} to ${profile}`,
    },
  };
}

export interface RemoveServerOptions extends ConfigTargetOptions {
  server: string;
  profile?: string;
}

export async function planRemoveServerOrProfile(
  options: RemoveServerOptions,
): Promise<PlannedConfigEditResult & { removedKind: "server" | "profile" }> {
  const server = options.server.trim();
  const profile = options.profile?.trim();
  if (!server) throw new Error("Server name is required.");

  const { targetPath, scope, before } = await readExistingConfigForEdit(options, "edit");
  let info: ParsedServerInfo | null;
  try {
    info = getParsedServer(before, server);
  } catch (err) {
    throw new Error(
      `Cannot edit ${targetPath}: existing file has ${formatSafeParseError("TOML", err)}.`,
    );
  }
  if (!info) {
    throw new Error(`Server "${server}" not found in ${targetPath}.`);
  }

  const scopeFlag = scope === "global" ? " --global" : "";
  if (profile) {
    if (!info.profiles.includes(profile)) {
      throw new Error(
        `Profile "${profile}" not found on server "${server}" in ${targetPath} (available: ${info.profiles.join(", ") || "none"}).`,
      );
    }
    if (info.profiles.length <= 1) {
      throw new Error(
        `Cannot remove the only profile "${profile}" of server "${server}". To remove the whole server, run: simple-mcp remove ${server}${scopeFlag}`,
      );
    }
    if (info.defaultProfile === profile) {
      const other = info.profiles.find((p) => p !== profile) ?? "<other>";
      throw new Error(
        `Cannot remove the default profile "${profile}" of server "${server}". Set another default first: simple-mcp profile default ${server} ${other}${scopeFlag}`,
      );
    }

    const after = removeSectionsByPrefix(before, ["servers", server, "profiles", profile]);
    validateGeneratedToml(after, targetPath);

    return {
      targetPath,
      scope,
      removedKind: "profile",
      change: {
        path: targetPath,
        before,
        after,
        description: `Remove profile ${server}.${profile}`,
      },
    };
  }

  const after = removeSectionsByPrefix(before, ["servers", server]);
  validateGeneratedToml(after, targetPath);

  return {
    targetPath,
    scope,
    removedKind: "server",
    change: {
      path: targetPath,
      before,
      after,
      description: `Remove server ${server}`,
    },
  };
}
