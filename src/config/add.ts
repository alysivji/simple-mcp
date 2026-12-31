import { readFile } from "node:fs/promises";
import { parse as parseToml } from "smol-toml";
import {
  ConfigSchema,
  discoverConfigPath,
  globalConfigPath,
  type ResolveConfigOptions,
} from "./config.js";
import { formatSafeParseError } from "./errors.js";
import { STARTER_CONFIG } from "./init.js";
import type { PlannedFileChange } from "./safe-write.js";
import {
  parseTemplate,
  type TemplateToken,
  validateExpandedHeader,
  validateExpandedRemoteUrl,
} from "./templates.js";

export interface AddServerOptions {
  name: string;
  command?: string;
  args?: string[];
  url?: string;
  headers?: Record<string, string>;
  global?: boolean;
  config?: string;
  profile?: string;
  description?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export interface PlannedAddResult {
  targetPath: string;
  scope: "global" | "repo";
  creatingFile: boolean;
  replacesGlobal: boolean;
  globalPath?: string;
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

function formatTomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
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
  const profileKey = formatTomlKey(options.profile);
  const lines: string[] = [
    `[servers.${serverKey}]`,
    `default = ${JSON.stringify(options.profile)}`,
  ];
  if (options.description) {
    lines.push(`description = ${JSON.stringify(options.description)}`);
  }
  lines.push("");
  lines.push(`[servers.${serverKey}.profiles.${profileKey}]`);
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

function hasServerName(rawToml: string, name: string): boolean {
  const parsed = parseToml(rawToml) as Record<string, unknown>;
  const servers = parsed.servers;
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) {
    return false;
  }
  return Object.hasOwn(servers, name);
}

/**
 * Plan adding a server entry to the closest repo config or the global config.
 * Preserves existing comments and formatting by appending the new TOML block.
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
  const profile = options.profile?.trim() || "default";
  const resolveOpts: ResolveConfigOptions = {
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.env ? { env: options.env } : {}),
  };

  let targetPath: string;
  let scope: "global" | "repo";

  if (options.global) {
    targetPath = globalConfigPath(resolveOpts);
    scope = "global";
  } else {
    const discovery = discoverConfigPath(options.config, resolveOpts);
    if (discovery.explicit || discovery.found) {
      targetPath = discovery.configPath;
      scope = "repo";
    } else if (discovery.repoRoot) {
      targetPath = discovery.configPath;
      scope = "repo";
    } else {
      throw new Error(
        "Not inside a git repository and no .simple-mcp/config.toml found in this folder. Pass --global to add to ~/.simple-mcp/config.toml, or --config <path>.",
      );
    }
  }

  const before = await readOptionalFile(targetPath);
  const creatingFile = before === null;

  if (before !== null) {
    let exists: boolean;
    try {
      exists = hasServerName(before, name);
    } catch (err) {
      throw new Error(
        `Cannot edit ${targetPath}: existing file has ${formatSafeParseError("TOML", err)}.`,
      );
    }
    if (exists) {
      throw new Error(
        `Server "${name}" already exists in ${targetPath}. Edit the file directly to change it.`,
      );
    }
  }

  let replacesGlobal = false;
  let globalPath: string | undefined;
  if (scope === "repo") {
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

  const block = renderServerBlock({
    name,
    profile,
    ...(url ? { url, ...(hasHeaders ? { headers } : {}) } : { command, args: options.args ?? [] }),
    ...(options.description ? { description: options.description } : {}),
  });

  let after: string;
  if (before === null) {
    after = `${STARTER_CONFIG.trimEnd()}\n\n${block}`;
  } else if (before.trim().length === 0) {
    after = `version = 1\n\n${block}`;
  } else {
    const normalized = before.endsWith("\n") ? before : `${before}\n`;
    after = `${normalized}\n${block}`;
  }

  // Validate the resulting TOML before returning the plan.
  const parsedAfter = parseToml(after);
  const validated = ConfigSchema.safeParse(parsedAfter);
  if (!validated.success) {
    throw new Error(
      `Generated config for ${targetPath} failed validation: ${validated.error.issues[0]?.message ?? "invalid config"}`,
    );
  }

  return {
    targetPath,
    scope,
    creatingFile,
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
