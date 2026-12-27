/**
 * Minimal, zero-dependency surgical JSON editor for updating `mcpServers["simple-mcp"]`
 * without reformatting or touching any unrelated bytes in the file.
 */

interface JsonPropertySpan {
  name: string;
  keyStart: number;
  valueStart: number;
  valueEnd: number;
}

function skipWhitespace(text: string, pos: number): number {
  let i = pos;
  while (i < text.length) {
    const ch = text[i];
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i++;
    } else {
      break;
    }
  }
  return i;
}

function scanStringEnd(text: string, start: number): number {
  // Assumes text[start] === '"'
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === '"') {
      return i + 1;
    }
    i++;
  }
  throw new Error("Unterminated JSON string");
}

function scanValueEnd(text: string, start: number): number {
  const ch = text[start];
  if (ch === '"') {
    return scanStringEnd(text, start);
  }
  if (ch === "{" || ch === "[") {
    const close = ch === "{" ? "}" : "]";
    let i = start + 1;
    let depth = 1;
    while (i < text.length && depth > 0) {
      const c = text[i];
      if (c === '"') {
        i = scanStringEnd(text, i);
        continue;
      }
      if (c === ch) {
        depth++;
      } else if (c === close) {
        depth--;
      }
      i++;
    }
    if (depth !== 0) {
      throw new Error("Unterminated JSON container");
    }
    return i;
  }
  // Primitive (number, boolean, null)
  let i = start;
  while (i < text.length) {
    const c = text[i];
    if (
      c === "," ||
      c === "}" ||
      c === "]" ||
      c === " " ||
      c === "\t" ||
      c === "\r" ||
      c === "\n"
    ) {
      break;
    }
    i++;
  }
  return i;
}

function scanObjectProperties(text: string, objStart: number, objEnd: number): JsonPropertySpan[] {
  const props: JsonPropertySpan[] = [];
  let i = skipWhitespace(text, objStart + 1);
  if (i >= objEnd - 1) return props;

  while (i < objEnd - 1) {
    i = skipWhitespace(text, i);
    if (i >= objEnd - 1 || text[i] === "}") break;
    if (text[i] !== '"') {
      throw new Error("Expected JSON property name");
    }
    const keyStart = i;
    const keyEnd = scanStringEnd(text, keyStart);
    const name = JSON.parse(text.slice(keyStart, keyEnd)) as string;
    i = skipWhitespace(text, keyEnd);
    if (text[i] !== ":") {
      throw new Error("Expected ':' after JSON property name");
    }
    const valueStart = skipWhitespace(text, i + 1);
    const valueEnd = scanValueEnd(text, valueStart);
    props.push({ name, keyStart, valueStart, valueEnd });
    i = skipWhitespace(text, valueEnd);
    if (text[i] === ",") {
      i++;
    }
  }
  return props;
}

function detectIndentUnit(text: string): string | null {
  const newlineIdx = text.indexOf("\n");
  if (newlineIdx === -1) return null; // compact single-line JSON
  const match = text.match(/\n([ \t]+)"/);
  if (match?.[1]) {
    return match[1];
  }
  return "  ";
}

function lineIndentAt(text: string, pos: number): string {
  const lastNl = text.lastIndexOf("\n", pos - 1);
  if (lastNl === -1) return "";
  const slice = text.slice(lastNl + 1, pos);
  const match = slice.match(/^([ \t]*)/);
  return match?.[1] ?? "";
}

function formatJsonValue(value: unknown, indentUnit: string | null, baseIndent: string): string {
  if (indentUnit === null) {
    return JSON.stringify(value);
  }
  const raw = JSON.stringify(value, null, indentUnit);
  if (!baseIndent) return raw;
  return raw.replace(/\n/g, `\n${baseIndent}`);
}

/**
 * Surgically insert or replace `mcpServers["simple-mcp"]` in a valid JSON object string,
 * preserving all unrelated bytes, formatting, and indentation.
 */
export function spliceMcpServerEntry(
  before: string,
  serverName: string,
  desiredEntry: Record<string, unknown>,
): string {
  const rootStart = skipWhitespace(before, 0);
  if (before[rootStart] !== "{") {
    throw new Error("Expected a JSON object at top level");
  }
  const rootEnd = scanValueEnd(before, rootStart);
  const indentUnit = detectIndentUnit(before);
  const topProps = scanObjectProperties(before, rootStart, rootEnd);
  const mcpProp = topProps.find((p) => p.name === "mcpServers");

  if (mcpProp && before[mcpProp.valueStart] === "{") {
    const mcpProps = scanObjectProperties(before, mcpProp.valueStart, mcpProp.valueEnd);
    const existing = mcpProps.find((p) => p.name === serverName);
    if (existing) {
      const entryIndent = indentUnit !== null ? lineIndentAt(before, existing.keyStart) : "";
      const formatted = formatJsonValue(desiredEntry, indentUnit, entryIndent);
      return before.slice(0, existing.valueStart) + formatted + before.slice(existing.valueEnd);
    }

    // Insert new server entry before closing '}' of mcpServers
    const closeBraceIdx = mcpProp.valueEnd - 1;
    if (indentUnit === null) {
      const sep = mcpProps.length > 0 ? "," : "";
      const insertion = `${sep}${JSON.stringify(serverName)}:${JSON.stringify(desiredEntry)}`;
      return before.slice(0, closeBraceIdx) + insertion + before.slice(closeBraceIdx);
    }

    const parentIndent = lineIndentAt(before, mcpProp.keyStart);
    const entryIndent =
      mcpProps.length > 0
        ? lineIndentAt(before, mcpProps[mcpProps.length - 1]!.keyStart)
        : `${parentIndent}${indentUnit}`;
    const formatted = formatJsonValue(desiredEntry, indentUnit, entryIndent);

    if (mcpProps.length === 0) {
      const insertion = `\n${entryIndent}${JSON.stringify(serverName)}: ${formatted}\n${parentIndent}`;
      return before.slice(0, mcpProp.valueStart + 1) + insertion + before.slice(closeBraceIdx);
    }

    const lastProp = mcpProps[mcpProps.length - 1]!;
    const insertion = `,\n${entryIndent}${JSON.stringify(serverName)}: ${formatted}`;
    return before.slice(0, lastProp.valueEnd) + insertion + before.slice(lastProp.valueEnd);
  }

  // No top-level "mcpServers" object: insert it before the top-level closing '}'
  const closeBraceIdx = rootEnd - 1;
  const mcpObj = { [serverName]: desiredEntry };
  if (indentUnit === null) {
    const sep = topProps.length > 0 ? "," : "";
    const insertion = `${sep}"mcpServers":${JSON.stringify(mcpObj)}`;
    return before.slice(0, closeBraceIdx) + insertion + before.slice(closeBraceIdx);
  }

  const rootIndent = lineIndentAt(before, rootStart);
  const propIndent =
    topProps.length > 0
      ? lineIndentAt(before, topProps[topProps.length - 1]!.keyStart)
      : `${rootIndent}${indentUnit}`;
  const formatted = formatJsonValue(mcpObj, indentUnit, propIndent);

  if (topProps.length === 0) {
    const insertion = `\n${propIndent}"mcpServers": ${formatted}\n${rootIndent}`;
    return before.slice(0, rootStart + 1) + insertion + before.slice(closeBraceIdx);
  }

  const lastProp = topProps[topProps.length - 1]!;
  const insertion = `,\n${propIndent}"mcpServers": ${formatted}`;
  return before.slice(0, lastProp.valueEnd) + insertion + before.slice(lastProp.valueEnd);
}

function removePropertyFromObject(
  before: string,
  objStart: number,
  objEnd: number,
  propName: string,
): string {
  const props = scanObjectProperties(before, objStart, objEnd);
  const idx = props.findIndex((p) => p.name === propName);
  if (idx === -1) return before;

  if (props.length === 1) {
    return `${before.slice(0, objStart + 1)}${before.slice(objEnd - 1)}`;
  }

  const target = props[idx];
  if (!target) return before;

  if (idx < props.length - 1) {
    const next = props[idx + 1];
    if (!next) return before;
    return before.slice(0, target.keyStart) + before.slice(next.keyStart);
  }

  const prev = props[idx - 1];
  if (!prev) return before;
  return before.slice(0, prev.valueEnd) + before.slice(target.valueEnd);
}

/**
 * Surgically remove `mcpServers[serverName]` from a valid JSON object string,
 * preserving all unrelated bytes, formatting, and indentation.
 */
export function removeMcpServerEntry(before: string, serverName: string): string {
  const rootStart = skipWhitespace(before, 0);
  if (before[rootStart] !== "{") {
    throw new Error("Expected a JSON object at top level");
  }
  const rootEnd = scanValueEnd(before, rootStart);
  const topProps = scanObjectProperties(before, rootStart, rootEnd);
  const mcpProp = topProps.find((p) => p.name === "mcpServers");
  if (!mcpProp || before[mcpProp.valueStart] !== "{") {
    return before;
  }
  return removePropertyFromObject(before, mcpProp.valueStart, mcpProp.valueEnd, serverName);
}

/**
 * Surgically remove `projects[projectPath].mcpServers[serverName]` from a Claude Code
 * `.claude.json` string, preserving all unrelated bytes, formatting, and indentation.
 */
export function removeProjectMcpServerEntry(
  before: string,
  projectPath: string,
  serverName: string,
): string {
  const rootStart = skipWhitespace(before, 0);
  if (before[rootStart] !== "{") {
    throw new Error("Expected a JSON object at top level");
  }
  const rootEnd = scanValueEnd(before, rootStart);
  const topProps = scanObjectProperties(before, rootStart, rootEnd);
  const projectsProp = topProps.find((p) => p.name === "projects");
  if (!projectsProp || before[projectsProp.valueStart] !== "{") {
    return before;
  }
  const projectProps = scanObjectProperties(before, projectsProp.valueStart, projectsProp.valueEnd);
  const projProp = projectProps.find((p) => p.name === projectPath);
  if (!projProp || before[projProp.valueStart] !== "{") {
    return before;
  }
  const projFields = scanObjectProperties(before, projProp.valueStart, projProp.valueEnd);
  const mcpProp = projFields.find((p) => p.name === "mcpServers");
  if (!mcpProp || before[mcpProp.valueStart] !== "{") {
    return before;
  }
  return removePropertyFromObject(before, mcpProp.valueStart, mcpProp.valueEnd, serverName);
}
