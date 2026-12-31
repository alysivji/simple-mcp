import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { findGitRoot, globalConfigPath, type ResolveConfigOptions } from "./config.js";
import type { SetupError } from "./errors.js";
import type { PlannedFileChange } from "./safe-write.js";

const execFileAsync = promisify(execFile);

export const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export type EnvValueSource = "override" | "env" | "repo_env" | "global_env" | "default" | "unset";

export type LoadedSingleEnvFile = {
  path: string;
  found: boolean;
  values: Record<string, string>;
  rawText?: string;
  errors: SetupError[];
};

export type LoadedEnvFiles = {
  globalPath: string;
  globalFound: boolean;
  globalValues: Record<string, string>;
  globalRawText?: string;
  repoPath?: string;
  repoFound: boolean;
  repoValues: Record<string, string>;
  repoRawText?: string;
  errors: SetupError[];
};

/** Global `.env` path (`~/.simple-mcp/.env`). */
export function globalEnvPath(opts?: ResolveConfigOptions): string {
  return join(dirname(globalConfigPath(opts)), ".env");
}

/** Repo `.env` path (`.simple-mcp/.env` alongside `.simple-mcp/config.toml`). */
export function repoEnvPath(repoConfigPath?: string): string | undefined {
  if (!repoConfigPath) return undefined;
  return join(dirname(repoConfigPath), ".env");
}

function unescapeDoubleQuoted(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "\\" && i + 1 < raw.length) {
      const next = raw[i + 1];
      if (next === "n") {
        out += "\n";
        i++;
        continue;
      }
      if (next === "r") {
        out += "\r";
        i++;
        continue;
      }
      if (next === "t") {
        out += "\t";
        i++;
        continue;
      }
      if (next === '"' || next === "\\") {
        out += next;
        i++;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

function parseEnvValue(
  rawValue: string,
): { ok: true; value: string } | { ok: false; error: string } {
  const trimmedStart = rawValue.trimStart();
  if (trimmedStart.length === 0) {
    return { ok: true, value: "" };
  }

  const quote = trimmedStart[0];
  if (quote === '"' || quote === "'") {
    let endIdx = -1;
    for (let i = 1; i < trimmedStart.length; i++) {
      if (quote === '"' && trimmedStart[i] === "\\") {
        i++;
        continue;
      }
      if (trimmedStart[i] === quote) {
        endIdx = i;
        break;
      }
    }
    if (endIdx === -1) {
      return {
        ok: false,
        error: `unterminated ${quote === '"' ? "double" : "single"}-quoted value`,
      };
    }
    const trailing = trimmedStart.slice(endIdx + 1).trim();
    if (trailing.length > 0 && !trailing.startsWith("#")) {
      return { ok: false, error: "unexpected characters after closing quote" };
    }
    const inner = trimmedStart.slice(1, endIdx);
    return {
      ok: true,
      value: quote === '"' ? unescapeDoubleQuoted(inner) : inner,
    };
  }

  // Unquoted value: strip inline comment preceded by whitespace.
  let val = trimmedStart;
  const commentIdx = val.search(/\s+#/);
  if (commentIdx !== -1) {
    val = val.slice(0, commentIdx);
  }
  return { ok: true, value: val.trimEnd() };
}

/**
 * Parse a `.env` file into key/value pairs without throwing.
 * Supports `#` comments, optional `export ` prefix, and quoted/unquoted values.
 */
export function parseEnvFile(
  content: string,
  filePath: string,
): { values: Record<string, string>; errors: SetupError[] } {
  const values: Record<string, string> = {};
  const errors: SetupError[] = [];
  const lines = content.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i] ?? "";
    const trimmed = rawLine.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;

    let body = trimmed;
    if (body.startsWith("export ") || body.startsWith("export\t")) {
      body = body.slice("export".length).trimStart();
    }

    const eqIdx = body.indexOf("=");
    if (eqIdx === -1) {
      errors.push({
        code: "config_invalid",
        subject: "env file",
        problem: `invalid .env line (expected KEY=VALUE).`,
        configPath: filePath,
        line: i + 1,
        fix: `fix line ${i + 1} in ${filePath} to use KEY=VALUE syntax (or prefix comments with #).`,
      });
      continue;
    }

    const key = body.slice(0, eqIdx).trim();
    if (!ENV_KEY_RE.test(key)) {
      errors.push({
        code: "config_invalid",
        subject: "env file",
        problem: `invalid environment variable name "${key}".`,
        configPath: filePath,
        line: i + 1,
        fix: `use a valid variable name (letters, digits, underscores; cannot start with a digit) on line ${i + 1} of ${filePath}.`,
      });
      continue;
    }

    const parsedVal = parseEnvValue(body.slice(eqIdx + 1));
    if (!parsedVal.ok) {
      errors.push({
        code: "config_invalid",
        subject: "env file",
        problem: `${parsedVal.error} for "${key}".`,
        configPath: filePath,
        line: i + 1,
        fix: `fix the value for ${key} on line ${i + 1} of ${filePath}.`,
      });
      continue;
    }

    values[key] = parsedVal.value;
  }

  return { values, errors };
}

export async function loadEnvFile(filePath: string): Promise<LoadedSingleEnvFile> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return { path: filePath, found: false, values: {}, errors: [] };
    }
    return {
      path: filePath,
      found: true,
      values: {},
      errors: [
        {
          code: "config_unreadable",
          subject: "env file",
          problem: `could not read .env file: ${err instanceof Error ? err.message : String(err)}.`,
          configPath: filePath,
          fix: `check file permissions on ${filePath}.`,
        },
      ],
    };
  }

  const parsed = parseEnvFile(raw, filePath);
  return {
    path: filePath,
    found: true,
    values: parsed.values,
    rawText: raw,
    errors: parsed.errors,
  };
}

export async function loadLayeredEnvFiles(opts: {
  globalPath: string;
  repoPath?: string;
}): Promise<LoadedEnvFiles> {
  const globalLoaded = await loadEnvFile(opts.globalPath);
  const samePath =
    opts.repoPath !== undefined && resolve(opts.repoPath) === resolve(opts.globalPath);
  const repoLoaded =
    opts.repoPath !== undefined && !samePath ? await loadEnvFile(opts.repoPath) : undefined;

  return {
    globalPath: opts.globalPath,
    globalFound: globalLoaded.found,
    globalValues: globalLoaded.values,
    ...(globalLoaded.rawText !== undefined ? { globalRawText: globalLoaded.rawText } : {}),
    ...(opts.repoPath && !samePath ? { repoPath: opts.repoPath } : {}),
    repoFound: repoLoaded?.found ?? false,
    repoValues: repoLoaded?.values ?? {},
    ...(repoLoaded?.rawText !== undefined ? { repoRawText: repoLoaded.rawText } : {}),
    errors: [...globalLoaded.errors, ...(repoLoaded?.errors ?? [])],
  };
}

export function envFilesKey(loaded: LoadedEnvFiles): string {
  const g = loaded.globalFound ? `found:${loaded.globalRawText ?? "err"}` : "missing";
  const r = loaded.repoFound ? `found:${loaded.repoRawText ?? "err"}` : "missing";
  return `${loaded.globalPath}:${g}||${loaded.repoPath ?? ""}:${r}`;
}

/**
 * Look up an environment variable with precedence:
 * processEnv > repoEnv > globalEnv.
 */
export function lookupEnvValue(
  varName: string,
  opts: {
    processEnv?: NodeJS.ProcessEnv;
    repoEnv?: Record<string, string>;
    globalEnv?: Record<string, string>;
  },
): { value: string; source: "env" | "repo_env" | "global_env" } | undefined {
  const pVal = opts.processEnv?.[varName];
  if (pVal !== undefined && pVal !== "") {
    return { value: pVal, source: "env" };
  }
  const rVal = opts.repoEnv?.[varName];
  if (rVal !== undefined && rVal !== "") {
    return { value: rVal, source: "repo_env" };
  }
  const gVal = opts.globalEnv?.[varName];
  if (gVal !== undefined && gVal !== "") {
    return { value: gVal, source: "global_env" };
  }
  return undefined;
}

/** Collect all non-empty values from repo and global `.env` files for log/error redaction. */
export function collectEnvFileValues(opts: {
  repoEnv?: Record<string, string>;
  globalEnv?: Record<string, string>;
}): string[] {
  const out: string[] = [];
  for (const map of [opts.repoEnv, opts.globalEnv]) {
    if (!map) continue;
    for (const val of Object.values(map)) {
      if (val.length > 0) out.push(val);
    }
  }
  return out;
}

/** Format a value for writing into a `.env` file. */
export function formatEnvValue(value: string): string {
  if (value === "" || /[\s#"'=\\]|\r|\n|\t/.test(value)) {
    const escaped = value
      .replace(/\\/g, "\\\\")
      .replace(/"/g, '\\"')
      .replace(/\n/g, "\\n")
      .replace(/\r/g, "\\r")
      .replace(/\t/g, "\\t");
    return `"${escaped}"`;
  }
  return value;
}

/**
 * Update `.env` file text while preserving comments and unrelated entries.
 * Values set to `null` are removed; string values are updated in place or appended.
 */
export function updateEnvFileContent(
  existing: string | null,
  updates: Record<string, string | null>,
): string {
  const remaining = new Map<string, string | null>(Object.entries(updates));
  const outLines: string[] = [];

  if (existing !== null) {
    const lines = existing.split(/\r?\n/);
    // Drop trailing empty element from final newline so we don't double-newline.
    if (lines.length > 0 && lines[lines.length - 1] === "") {
      lines.pop();
    }

    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed === "" || trimmed.startsWith("#")) {
        outLines.push(line);
        continue;
      }
      let body = trimmed;
      let prefix = "";
      if (body.startsWith("export ") || body.startsWith("export\t")) {
        prefix = "export ";
        body = body.slice("export".length).trimStart();
      }
      const eqIdx = body.indexOf("=");
      if (eqIdx === -1) {
        outLines.push(line);
        continue;
      }
      const key = body.slice(0, eqIdx).trim();
      if (remaining.has(key)) {
        const nextVal = remaining.get(key);
        remaining.delete(key);
        if (nextVal !== null && nextVal !== undefined) {
          outLines.push(`${prefix}${key}=${formatEnvValue(nextVal)}`);
        }
        // If nextVal === null, omit the line to unset the key.
      } else {
        outLines.push(line);
      }
    }
  }

  for (const [key, val] of remaining.entries()) {
    if (val !== null) {
      outLines.push(`${key}=${formatEnvValue(val)}`);
    }
  }

  if (outLines.length === 0) return "";
  return `${outLines.join("\n")}\n`;
}

/** Plan a `0600` `.env` file update with a redacted preview (never displays secret values). */
export async function planEnvFileUpdate(
  filePath: string,
  updates: Record<string, string | null>,
): Promise<PlannedFileChange> {
  for (const key of Object.keys(updates)) {
    if (!ENV_KEY_RE.test(key)) {
      throw new Error(
        `Invalid environment variable name "${key}". Use letters, digits, and underscores (cannot start with a digit).`,
      );
    }
  }

  let before: string | null = null;
  try {
    before = await readFile(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }

  const after = updateEnvFileContent(before, updates);
  const previewLines = [
    before === null ? `--- ${filePath} (new file, mode 0600)` : `--- ${filePath}`,
    `+++ ${filePath}`,
  ];
  for (const [key, val] of Object.entries(updates)) {
    if (val === null) {
      previewLines.push(`- ${key}=[REDACTED]`);
    } else {
      previewLines.push(`+ ${key}=[REDACTED]`);
    }
  }

  return {
    path: filePath,
    before,
    after,
    description: `Update env file`,
    newFileMode: 0o600,
    preview: previewLines.join("\n"),
  };
}

export type RepoEnvGitStatus = {
  inGitRepo: boolean;
  tracked: boolean;
  ignored: boolean;
};

/**
 * Check whether a repo `.simple-mcp/.env` file is tracked by git or ignored by `.gitignore`.
 * Returns `{ inGitRepo: false, tracked: false, ignored: false }` when outside a git repo or if git is unavailable.
 */
export async function checkRepoEnvGitignore(envFilePath: string): Promise<RepoEnvGitStatus> {
  const fullPath = resolve(envFilePath);
  const gitRoot = findGitRoot(dirname(fullPath));
  if (!gitRoot) {
    return { inGitRepo: false, tracked: false, ignored: false };
  }

  let tracked = false;
  try {
    await execFileAsync("git", ["ls-files", "--error-unmatch", "--", fullPath], { cwd: gitRoot });
    tracked = true;
  } catch {
    tracked = false;
  }

  let ignored = false;
  try {
    await execFileAsync("git", ["check-ignore", "-q", "--", fullPath], { cwd: gitRoot });
    ignored = true;
  } catch {
    ignored = false;
  }

  return { inGitRepo: true, tracked, ignored };
}
