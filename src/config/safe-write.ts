import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export interface PlannedFileChange {
  path: string;
  /** File contents when the change was planned, or null if the file did not exist. */
  before: string | null;
  /** Desired file contents after applying the change. */
  after: string;
  /** Optional short label describing this file change. */
  description?: string;
  /** Number of unchanged context lines to show in diff previews (default 2). */
  contextLines?: number;
}

export function hasChanges(change: PlannedFileChange): boolean {
  return change.before !== change.after;
}

/**
 * Render a readable diff-style preview for a planned text change.
 * Shows added/removed lines with a few lines of surrounding context.
 */
export function formatChangePreview(change: PlannedFileChange): string {
  const header = change.description ? `${change.description} (${change.path})` : change.path;
  if (!hasChanges(change)) {
    return `${header}\n  (no changes)`;
  }

  if (change.before === null) {
    const lines = splitLines(change.after);
    const body = lines.map((line) => `+ ${line}`).join("\n");
    return `--- ${change.path} (new file)\n+++ ${change.path}\n${body}`;
  }

  const beforeLines = splitLines(change.before);
  const afterLines = splitLines(change.after);

  // Find common prefix and suffix to keep previews focused on the edited region.
  let prefix = 0;
  while (
    prefix < beforeLines.length &&
    prefix < afterLines.length &&
    beforeLines[prefix] === afterLines[prefix]
  ) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < beforeLines.length - prefix &&
    suffix < afterLines.length - prefix &&
    beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const context = change.contextLines ?? 2;
  const ctxBeforeStart = Math.max(0, prefix - context);
  const ctxAfterEnd = Math.min(afterLines.length, afterLines.length - suffix + context);

  const out: string[] = [`--- ${change.path}`, `+++ ${change.path}`];
  if (ctxBeforeStart > 0) {
    out.push("  ...");
  }
  for (let i = ctxBeforeStart; i < prefix; i++) {
    out.push(`  ${beforeLines[i]}`);
  }
  for (let i = prefix; i < beforeLines.length - suffix; i++) {
    out.push(`- ${beforeLines[i]}`);
  }
  for (let i = prefix; i < afterLines.length - suffix; i++) {
    out.push(`+ ${afterLines[i]}`);
  }
  for (let i = afterLines.length - suffix; i < ctxAfterEnd; i++) {
    out.push(`  ${afterLines[i]}`);
  }
  if (ctxAfterEnd < afterLines.length) {
    out.push("  ...");
  }

  return out.join("\n");
}

function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

async function readIfExists(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

/**
 * Safely apply a planned change: re-verifies the file has not changed since preview,
 * then writes atomically via a temporary file in the same directory.
 */
export async function applyPlannedChange(change: PlannedFileChange): Promise<void> {
  if (!hasChanges(change)) return;
  const current = await readIfExists(change.path);
  if (current !== change.before) {
    throw new Error(
      `Refusing to write ${change.path}: file changed after preview. Re-run the command to review the latest contents.`,
    );
  }
  await atomicWrite(change.path, change.after);
}

/**
 * Safely apply multiple planned changes. Verifies all files match their previewed
 * contents before writing any file.
 */
export async function applyPlannedChanges(changes: PlannedFileChange[]): Promise<void> {
  const actionable = changes.filter(hasChanges);
  for (const change of actionable) {
    const current = await readIfExists(change.path);
    if (current !== change.before) {
      throw new Error(
        `Refusing to write ${change.path}: file changed after preview. Re-run the command to review the latest contents.`,
      );
    }
  }
  for (const change of actionable) {
    await atomicWrite(change.path, change.after);
  }
}

async function atomicWrite(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmpPath = `${path}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    await writeFile(tmpPath, content, "utf8");
    await rename(tmpPath, path);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}
