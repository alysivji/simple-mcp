import {
  chmod,
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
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
  /** File mode to use when creating a new file (e.g. 0o600 for agent configs). */
  newFileMode?: number;
  /** Optional custom preview text (used to avoid leaking unrelated settings or secrets). */
  preview?: string;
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

  if (change.preview !== undefined) {
    return change.preview;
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

async function resolveWriteTarget(
  path: string,
): Promise<{ targetPath: string; existingMode?: number }> {
  try {
    const ls = await lstat(path);
    if (ls.isSymbolicLink()) {
      let resolved: string;
      try {
        resolved = await realpath(path);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          throw new Error(`Refusing to write ${path}: dangling symlink (target does not exist).`);
        }
        throw err;
      }
      const targetStat = await stat(resolved);
      return { targetPath: resolved, existingMode: targetStat.mode & 0o777 };
    }
    return { targetPath: path, existingMode: ls.mode & 0o777 };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { targetPath: path };
    }
    throw err;
  }
}

async function readIfExists(path: string): Promise<string | null> {
  // Check for dangling symlink before treating ENOENT as a missing file.
  try {
    const ls = await lstat(path);
    if (ls.isSymbolicLink()) {
      try {
        await realpath(path);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          throw new Error(`Refusing to read ${path}: dangling symlink (target does not exist).`);
        }
        throw err;
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }

  try {
    return await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

async function assertUnchangedSincePreview(change: PlannedFileChange): Promise<void> {
  const current = await readIfExists(change.path);
  if (current !== change.before) {
    throw new Error(
      `Refusing to write ${change.path}: file changed after preview. Re-run the command to review the latest contents.`,
    );
  }
}

/**
 * Safely apply a planned change: re-verifies the file has not changed since preview,
 * preserves symlinks and file permissions, and writes atomically via a temporary file.
 */
export async function applyPlannedChange(change: PlannedFileChange): Promise<void> {
  if (!hasChanges(change)) return;
  await assertUnchangedSincePreview(change);
  await atomicWrite(change.path, change.after, change.newFileMode);
}

export interface ApplyPlannedChangesOptions {
  /** Optional hook invoked immediately before each file write (used in tests). */
  beforeWrite?: (change: PlannedFileChange) => Promise<void> | void;
}

/**
 * Safely apply multiple planned changes. Verifies all files match their previewed
 * contents before writing any file, and rechecks each target immediately before replacing it.
 */
export async function applyPlannedChanges(
  changes: PlannedFileChange[],
  options: ApplyPlannedChangesOptions = {},
): Promise<void> {
  const actionable = changes.filter(hasChanges);
  for (const change of actionable) {
    await assertUnchangedSincePreview(change);
  }
  for (const change of actionable) {
    if (options.beforeWrite) {
      await options.beforeWrite(change);
    }
    await assertUnchangedSincePreview(change);
    await atomicWrite(change.path, change.after, change.newFileMode);
  }
}

async function atomicWrite(path: string, content: string, newFileMode?: number): Promise<void> {
  const { targetPath, existingMode } = await resolveWriteTarget(path);
  const finalMode = existingMode ?? newFileMode;
  // Never create the temp file more readable than the original (or 0600 for new files with restricted mode).
  const createMode = finalMode !== undefined ? finalMode & 0o600 : 0o600;

  await mkdir(dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    await writeFile(tmpPath, content, { encoding: "utf8", mode: createMode });
    if (finalMode !== undefined) {
      await chmod(tmpPath, finalMode);
    }
    await rename(tmpPath, targetPath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

export interface BackupEntry {
  originalPath: string;
  backupPath: string;
}

export interface ApplyWithBackupResult {
  backupDir: string | null;
  backups: BackupEntry[];
}

function makeBackupFileName(originalPath: string, index: number): string {
  const sanitized = originalPath
    .replace(/^[/\\]+/, "")
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .slice(-120);
  return `${String(index + 1).padStart(2, "0")}-${sanitized || "file"}`;
}

/**
 * Apply planned changes in order with user-only (0700/0600) backups written before
 * any modification, and automatic rollback of already-written files if a write fails.
 */
export async function applyPlannedChangesWithBackup(
  changes: PlannedFileChange[],
  options: {
    backupDir: string;
    /** Optional hook invoked before each write (used in tests to simulate mid-write edits or failures). */
    beforeWrite?: (change: PlannedFileChange) => Promise<void> | void;
    /** Optional hook invoked before rolling back each already-written file (used in tests). */
    beforeRollback?: (change: PlannedFileChange) => Promise<void> | void;
  },
): Promise<ApplyWithBackupResult> {
  const actionable = changes.filter(hasChanges);
  if (actionable.length === 0) {
    return { backupDir: null, backups: [] };
  }

  for (const change of actionable) {
    await assertUnchangedSincePreview(change);
  }

  // Create user-only backup directory and write 0600 backups before any change
  const backups: BackupEntry[] = [];
  const backupPathByOriginal = new Map<string, string>();
  let createdBackupDir = false;
  for (let i = 0; i < actionable.length; i++) {
    const change = actionable[i];
    if (!change || change.before === null) continue;
    if (!createdBackupDir) {
      await mkdir(options.backupDir, { recursive: true, mode: 0o700 });
      await chmod(options.backupDir, 0o700);
      createdBackupDir = true;
    }
    const backupPath = `${options.backupDir}/${makeBackupFileName(change.path, i)}`;
    await writeFile(backupPath, change.before, { encoding: "utf8", mode: 0o600 });
    await chmod(backupPath, 0o600);
    backups.push({ originalPath: change.path, backupPath });
    backupPathByOriginal.set(change.path, backupPath);
  }

  const applied: PlannedFileChange[] = [];
  try {
    for (const change of actionable) {
      if (options.beforeWrite) {
        await options.beforeWrite(change);
      }
      await assertUnchangedSincePreview(change);
      await atomicWrite(change.path, change.after, change.newFileMode);
      applied.push(change);
    }
  } catch (err) {
    const restored: string[] = [];
    const manualRecovery: { path: string; reason: string; backupPath?: string }[] = [];

    for (let i = applied.length - 1; i >= 0; i--) {
      const prev = applied[i];
      if (!prev) continue;
      const backupPath = backupPathByOriginal.get(prev.path);
      try {
        if (options.beforeRollback) {
          await options.beforeRollback(prev);
        }
        const current = await readIfExists(prev.path);
        if (current !== prev.after) {
          manualRecovery.push({
            path: prev.path,
            reason: "changed after write",
            ...(backupPath ? { backupPath } : {}),
          });
          continue;
        }
        if (prev.before === null) {
          await rm(prev.path, { force: true });
        } else {
          await atomicWrite(prev.path, prev.before, prev.newFileMode);
        }
        restored.push(prev.path);
      } catch (rollbackErr) {
        const reason = rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
        manualRecovery.push({
          path: prev.path,
          reason: `rollback failed: ${reason}`,
          ...(backupPath ? { backupPath } : {}),
        });
      }
    }

    const msg = err instanceof Error ? err.message : String(err);
    const parts: string[] = [`Write failed (${msg}).`];
    if (applied.length === 0) {
      parts.push("No files were modified.");
    } else {
      if (restored.length > 0) {
        parts.push(`Restored original files: ${restored.join(", ")}.`);
      }
      if (manualRecovery.length > 0) {
        const details = manualRecovery.map((item) =>
          item.backupPath
            ? `${item.path} (${item.reason}; backup: ${item.backupPath})`
            : `${item.path} (${item.reason}; newly created file)`,
        );
        parts.push(`Needs manual recovery: ${details.join(", ")}.`);
      }
    }
    if (createdBackupDir) {
      parts.push(`Backups are kept at ${options.backupDir}.`);
    }
    throw new Error(parts.join(" "));
  }

  return {
    backupDir: createdBackupDir ? options.backupDir : null,
    backups,
  };
}
