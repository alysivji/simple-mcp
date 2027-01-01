/**
 * Comment-preserving TOML section editing helpers for `.simple-mcp/config.toml`.
 *
 * All edits operate on line-based table sections and are validated against
 * `ConfigSchema` by the caller before writing to disk.
 */

export interface TomlSection {
  /** Parsed key path for `[a.b."c"]` headers, or `null` for the file preamble. */
  path: string[] | null;
  /** Whether this is an array-of-tables header `[[...]]`. */
  isArrayHeader: boolean;
  /** Raw lines belonging to this section (including the header line, without `\n`). */
  lines: string[];
}

export function formatTomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
}

/**
 * Parse a TOML table header line such as `[servers."my.srv".profiles.headless] # comment`.
 * Returns `null` if the line is not a table header.
 */
export function parseTableHeader(
  line: string,
): { path: string[]; isArrayHeader: boolean; suffix: string } | null {
  const trimmed = line.trimStart();
  if (!trimmed.startsWith("[")) return null;

  const isArrayHeader = trimmed.startsWith("[[");
  let i = isArrayHeader ? 2 : 1;
  const path: string[] = [];

  while (i < trimmed.length) {
    // Skip whitespace
    while (i < trimmed.length && (trimmed[i] === " " || trimmed[i] === "\t")) i++;
    if (i >= trimmed.length) return null;

    const ch = trimmed[i];
    if (ch === '"') {
      // Basic quoted string
      i++;
      let key = "";
      let closed = false;
      while (i < trimmed.length) {
        const c = trimmed[i];
        if (c === "\\") {
          const next = trimmed[i + 1];
          if (next === undefined) return null;
          if (next === '"') key += '"';
          else if (next === "\\") key += "\\";
          else if (next === "n") key += "\n";
          else if (next === "t") key += "\t";
          else if (next === "r") key += "\r";
          else key += next;
          i += 2;
        } else if (c === '"') {
          i++;
          closed = true;
          break;
        } else {
          key += c;
          i++;
        }
      }
      if (!closed) return null;
      path.push(key);
    } else if (ch === "'") {
      // Literal quoted string
      i++;
      const end = trimmed.indexOf("'", i);
      if (end === -1) return null;
      path.push(trimmed.slice(i, end));
      i = end + 1;
    } else {
      // Bare key
      const start = i;
      while (i < trimmed.length && /[A-Za-z0-9_-]/.test(trimmed[i] ?? "")) i++;
      if (i === start) return null;
      path.push(trimmed.slice(start, i));
    }

    // Skip whitespace after key
    while (i < trimmed.length && (trimmed[i] === " " || trimmed[i] === "\t")) i++;

    if (trimmed[i] === ".") {
      i++;
      continue;
    }

    if (isArrayHeader) {
      if (trimmed.slice(i, i + 2) !== "]]") return null;
      i += 2;
    } else {
      if (trimmed[i] !== "]") return null;
      i += 1;
    }

    const suffix = trimmed.slice(i);
    const suffixTrimmed = suffix.trim();
    if (suffixTrimmed !== "" && !suffixTrimmed.startsWith("#")) {
      return null;
    }
    return { path, isArrayHeader, suffix };
  }

  return null;
}

export function splitTomlSections(content: string): TomlSection[] {
  const rawLines = content.replace(/\r\n/g, "\n").split("\n");
  // Drop a single trailing empty element produced by a trailing newline.
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }

  const sections: TomlSection[] = [{ path: null, isArrayHeader: false, lines: [] }];
  for (const line of rawLines) {
    const header = parseTableHeader(line);
    if (header) {
      sections.push({
        path: header.path,
        isArrayHeader: header.isArrayHeader,
        lines: [line],
      });
    } else {
      sections[sections.length - 1]?.lines.push(line);
    }
  }
  return sections;
}

export function joinTomlSections(sections: TomlSection[]): string {
  const out: string[] = [];
  for (const section of sections) {
    if (section.path === null && section.lines.length === 0) continue;
    // Trim leading blank lines on the very first emitted section.
    const lines = [...section.lines];
    if (out.length === 0) {
      while (lines.length > 0 && lines[0]?.trim() === "") {
        lines.shift();
      }
    } else if (section.path !== null && out[out.length - 1]?.trim() !== "") {
      out.push("");
    }
    // Collapse trailing blank lines within a section to at most one.
    while (
      lines.length > 1 &&
      lines[lines.length - 1]?.trim() === "" &&
      lines[lines.length - 2]?.trim() === ""
    ) {
      lines.pop();
    }
    out.push(...lines);
  }
  // Remove trailing blank lines and end with a single newline.
  while (out.length > 0 && out[out.length - 1]?.trim() === "") {
    out.pop();
  }
  return out.length > 0 ? `${out.join("\n")}\n` : "";
}

export function pathStartsWith(path: string[] | null, prefix: string[]): boolean {
  if (!path || path.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (path[i] !== prefix[i]) return false;
  }
  return true;
}

export function pathEquals(path: string[] | null, target: string[]): boolean {
  if (!path || path.length !== target.length) return false;
  return pathStartsWith(path, target);
}

/**
 * Update or insert `default = "<profile>"` inside `[servers.<server>]`.
 */
export function setServerDefaultInToml(content: string, server: string, profile: string): string {
  const sections = splitTomlSections(content);
  const serverPath = ["servers", server];
  const newLine = `default = ${JSON.stringify(profile)}`;
  let updated = false;

  for (const section of sections) {
    if (!pathEquals(section.path, serverPath)) continue;
    for (let i = 1; i < section.lines.length; i++) {
      const line = section.lines[i] ?? "";
      const match = /^(\s*)default\s*=\s*[^#\n]*?(?:\s*(#.*))?$/.exec(line);
      if (match) {
        const indent = match[1] ?? "";
        const comment = match[2] ? ` ${match[2]}` : "";
        section.lines[i] = `${indent}${newLine}${comment}`;
        updated = true;
        break;
      }
    }
    if (!updated) {
      section.lines.splice(1, 0, newLine);
      updated = true;
    }
    break;
  }

  if (!updated) {
    throw new Error(`Could not find [servers.${formatTomlKey(server)}] section to update default.`);
  }

  return joinTomlSections(sections);
}

/**
 * Insert or replace a profile block under `[servers.<server>]`.
 */
export function upsertProfileInToml(
  content: string,
  server: string,
  profile: string,
  profileBlock: string,
  replace: boolean,
): string {
  const sections = splitTomlSections(content);
  const serverPrefix = ["servers", server];
  const profilePrefix = ["servers", server, "profiles", profile];
  const newSections = splitTomlSections(profileBlock).filter((s) => s.path !== null);

  if (replace) {
    const firstMatchIdx = sections.findIndex((s) => pathStartsWith(s.path, profilePrefix));
    if (firstMatchIdx >= 0) {
      const kept: TomlSection[] = [];
      let inserted = false;
      for (const section of sections) {
        if (pathStartsWith(section.path, profilePrefix)) {
          if (!inserted) {
            kept.push(...newSections);
            inserted = true;
          }
          continue;
        }
        kept.push(section);
      }
      return joinTomlSections(kept);
    }
  }

  // Insert after the last section belonging to this server.
  let lastServerIdx = -1;
  for (let i = 0; i < sections.length; i++) {
    if (pathStartsWith(sections[i]?.path ?? null, serverPrefix)) {
      lastServerIdx = i;
    }
  }
  if (lastServerIdx >= 0) {
    sections.splice(lastServerIdx + 1, 0, ...newSections);
  } else {
    sections.push(...newSections);
  }
  return joinTomlSections(sections);
}

/**
 * Rename `[servers.<server>.profiles.<oldProfile>]` (and its sub-tables) to `<newProfile>`.
 * Also updates `default` on `[servers.<server>]` if it pointed to `<oldProfile>`.
 */
export function renameProfileInToml(
  content: string,
  server: string,
  oldProfile: string,
  newProfile: string,
  updateDefault: boolean,
): string {
  const sections = splitTomlSections(content);
  const oldPrefix = ["servers", server, "profiles", oldProfile];

  for (const section of sections) {
    if (!pathStartsWith(section.path, oldPrefix)) continue;
    const headerLine = section.lines[0] ?? "";
    const parsed = parseTableHeader(headerLine);
    if (!parsed) continue;
    const leadingWs = /^(\s*)/.exec(headerLine)?.[1] ?? "";
    const nextPath = [...parsed.path];
    nextPath[3] = newProfile;
    const formattedPath = nextPath.map(formatTomlKey).join(".");
    const open = parsed.isArrayHeader ? "[[" : "[";
    const close = parsed.isArrayHeader ? "]]" : "]";
    section.lines[0] = `${leadingWs}${open}${formattedPath}${close}${parsed.suffix}`;
    section.path = nextPath;
  }

  let result = joinTomlSections(sections);
  if (updateDefault) {
    result = setServerDefaultInToml(result, server, newProfile);
  }
  return result;
}

/**
 * Remove all sections whose path starts with `prefix`.
 */
export function removeSectionsByPrefix(content: string, prefix: string[]): string {
  const sections = splitTomlSections(content);
  const kept = sections.filter((s) => !pathStartsWith(s.path, prefix));
  return joinTomlSections(kept);
}
