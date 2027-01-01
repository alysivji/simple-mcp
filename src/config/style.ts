import { styleText } from "node:util";

/**
 * Semantic text styles for human-readable CLI output. Formatters take a
 * `Style` so they stay pure: tests and `--json` use `plainStyle`, and the CLI
 * passes `terminalStyle()`.
 */
export type Style = {
  ok: (s: string) => string;
  fail: (s: string) => string;
  warn: (s: string) => string;
  name: (s: string) => string;
  dim: (s: string) => string;
  cmd: (s: string) => string;
};

const identity = (s: string) => s;

export const plainStyle: Style = {
  ok: identity,
  fail: identity,
  warn: identity,
  name: identity,
  dim: identity,
  cmd: identity,
};

/**
 * Styles for a stream. Uses only the 16 basic ANSI colours, so the terminal's
 * own light or dark theme decides the actual shades. Node's `styleText` turns
 * colour off when the stream is not a TTY and honours NO_COLOR and FORCE_COLOR.
 */
export function terminalStyle(stream: NodeJS.WriteStream = process.stdout): Style {
  const opts = { stream };
  return {
    ok: (s) => styleText("green", s, opts),
    fail: (s) => styleText("red", s, opts),
    warn: (s) => styleText("yellow", s, opts),
    name: (s) => styleText("bold", s, opts),
    dim: (s) => styleText("dim", s, opts),
    cmd: (s) => styleText("cyan", s, opts),
  };
}

/** Colour quoted `simple-mcp …` commands inside a message so they stand out. */
export function highlightCommands(text: string, style: Style): string {
  return text.replace(/"(simple-mcp [^"]+)"/g, (_m, c: string) => `"${style.cmd(c)}"`);
}
