import { chmod, lstat, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { confirmAction } from "../src/cli/confirm.js";
import {
  applyPlannedChange,
  applyPlannedChanges,
  applyPlannedChangesWithBackup,
  formatChangePreview,
  hasChanges,
  type PlannedFileChange,
} from "../src/config/safe-write.js";

describe("confirmAction", () => {
  it("confirms immediately with --yes even without a TTY", async () => {
    const res = await confirmAction({ yes: true, isTTY: false });
    expect(res).toEqual({ confirmed: true });
  });

  it("refuses without a TTY and without --yes", async () => {
    const res = await confirmAction({ yes: false, isTTY: false });
    expect(res.confirmed).toBe(false);
    if (!res.confirmed) {
      expect(res.reason).toBe("non-interactive");
      expect(res.message).toContain("--yes");
    }
  });

  it("confirms when user answers y or yes in a TTY", async () => {
    for (const answer of ["y\n", "YES\n", "  Yes  \n"]) {
      const input = new PassThrough();
      const output = new PassThrough();
      input.end(answer);
      const res = await confirmAction({ isTTY: true, input, output });
      expect(res).toEqual({ confirmed: true });
    }
  });

  it("declines when user answers n or empty in a TTY", async () => {
    for (const answer of ["n\n", "no\n", "\n"]) {
      const input = new PassThrough();
      const output = new PassThrough();
      input.end(answer);
      const res = await confirmAction({ isTTY: true, input, output });
      expect(res.confirmed).toBe(false);
      if (!res.confirmed) {
        expect(res.reason).toBe("declined");
      }
    }
  });
});

describe("safe-write helpers", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "simple-mcp-safe-write-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("formats a preview for new files and edits", () => {
    const newFile: PlannedFileChange = {
      path: join(dir, "new.toml"),
      before: null,
      after: "version = 1\n",
    };
    expect(hasChanges(newFile)).toBe(true);
    expect(formatChangePreview(newFile)).toContain("(new file)");
    expect(formatChangePreview(newFile)).toContain("+ version = 1");

    const edit: PlannedFileChange = {
      path: join(dir, "edit.toml"),
      before: "a = 1\nb = 2\n",
      after: "a = 1\nb = 3\n",
    };
    const preview = formatChangePreview(edit);
    expect(preview).toContain("- b = 2");
    expect(preview).toContain("+ b = 3");
  });

  it("writes a new file and updates an unchanged file", async () => {
    const target = join(dir, "nested", "config.toml");
    await applyPlannedChange({ path: target, before: null, after: "version = 1\n" });
    expect(await readFile(target, "utf8")).toBe("version = 1\n");

    await applyPlannedChange({
      path: target,
      before: "version = 1\n",
      after: "version = 1\n[servers.demo]\n",
    });
    expect(await readFile(target, "utf8")).toBe("version = 1\n[servers.demo]\n");
  });

  it("refuses to write if the file changed after preview", async () => {
    const target = join(dir, "config.toml");
    await writeFile(target, "original\n", "utf8");

    const planned: PlannedFileChange = {
      path: target,
      before: "original\n",
      after: "updated\n",
    };

    // Simulate concurrent edit before apply
    await writeFile(target, "changed concurrently\n", "utf8");

    await expect(applyPlannedChange(planned)).rejects.toThrow(/changed after preview/);
    expect(await readFile(target, "utf8")).toBe("changed concurrently\n");
  });

  it("refuses all changes in a batch if any file changed after preview", async () => {
    const fileA = join(dir, "a.toml");
    const fileB = join(dir, "b.toml");
    await writeFile(fileA, "a1\n", "utf8");
    await writeFile(fileB, "b1\n", "utf8");

    const changes: PlannedFileChange[] = [
      { path: fileA, before: "a1\n", after: "a2\n" },
      { path: fileB, before: "b1\n", after: "b2\n" },
    ];

    await writeFile(fileB, "b-concurrent\n", "utf8");

    await expect(applyPlannedChanges(changes)).rejects.toThrow(/changed after preview/);
    // Neither file should have been modified
    expect(await readFile(fileA, "utf8")).toBe("a1\n");
    expect(await readFile(fileB, "utf8")).toBe("b-concurrent\n");
  });

  it("preserves existing file permissions (0600 and 0644) and creates new files with newFileMode", async () => {
    const secretFile = join(dir, "secret.json");
    await writeFile(secretFile, "{}\n", { encoding: "utf8", mode: 0o600 });
    await chmod(secretFile, 0o600);
    await applyPlannedChange({ path: secretFile, before: "{}\n", after: '{"a":1}\n' });
    expect((await stat(secretFile)).mode & 0o777).toBe(0o600);

    const normalFile = join(dir, "normal.toml");
    await writeFile(normalFile, "a = 1\n", { encoding: "utf8", mode: 0o644 });
    await chmod(normalFile, 0o644);
    await applyPlannedChange({ path: normalFile, before: "a = 1\n", after: "a = 2\n" });
    expect((await stat(normalFile)).mode & 0o777).toBe(0o644);

    const newSecret = join(dir, "new-secret.json");
    await applyPlannedChange({
      path: newSecret,
      before: null,
      after: "{}\n",
      newFileMode: 0o600,
    });
    expect((await stat(newSecret)).mode & 0o777).toBe(0o600);
  });

  it("writes through symlinks without replacing the link, and refuses dangling symlinks", async () => {
    const target = join(dir, "dotfiles-target.json");
    const link = join(dir, "config-link.json");
    await writeFile(target, "before\n", { encoding: "utf8", mode: 0o600 });
    await chmod(target, 0o600);
    await symlink(target, link);

    await applyPlannedChange({ path: link, before: "before\n", after: "after\n" });
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect(await readFile(target, "utf8")).toBe("after\n");
    expect((await stat(target)).mode & 0o777).toBe(0o600);

    // Dangling symlink must error clearly and stay untouched
    const dangling = join(dir, "dangling.json");
    await symlink(join(dir, "does-not-exist.json"), dangling);
    await expect(
      applyPlannedChange({ path: dangling, before: null, after: "nope\n" }),
    ).rejects.toThrow(/dangling symlink/);
    expect((await lstat(dangling)).isSymbolicLink()).toBe(true);
  });

  it("invokes beforeWrite and beforeRollback hooks deterministically", async () => {
    const fileA = join(dir, "a.toml");
    const fileB = join(dir, "b.toml");
    await writeFile(fileA, "a1\n", "utf8");
    await writeFile(fileB, "b1\n", "utf8");

    const batchOrder: string[] = [];
    await applyPlannedChanges(
      [
        { path: fileA, before: "a1\n", after: "a2\n" },
        { path: fileB, before: "b1\n", after: "b2\n" },
      ],
      {
        beforeWrite: (change) => {
          batchOrder.push(change.path);
        },
      },
    );
    expect(batchOrder).toEqual([fileA, fileB]);

    const backupOrder: string[] = [];
    const rollbackOrder: string[] = [];
    await expect(
      applyPlannedChangesWithBackup(
        [
          { path: fileA, before: "a2\n", after: "a3\n" },
          { path: fileB, before: "b2\n", after: "b3\n" },
        ],
        {
          backupDir: join(dir, "backups"),
          beforeWrite: (change) => {
            backupOrder.push(change.path);
            if (change.path === fileB) {
              throw new Error("simulated failure");
            }
          },
          beforeRollback: (change) => {
            rollbackOrder.push(change.path);
          },
        },
      ),
    ).rejects.toThrow(/simulated failure/);
    expect(backupOrder).toEqual([fileA, fileB]);
    expect(rollbackOrder).toEqual([fileA]);
  });

  it("aborts if a target changes between preflight and write in applyPlannedChanges", async () => {
    const fileA = join(dir, "a.toml");
    const fileB = join(dir, "b.toml");
    await writeFile(fileA, "a1\n", "utf8");
    await writeFile(fileB, "b1\n", "utf8");

    await expect(
      applyPlannedChanges(
        [
          { path: fileA, before: "a1\n", after: "a2\n" },
          { path: fileB, before: "b1\n", after: "b2\n" },
        ],
        {
          beforeWrite: async (change) => {
            if (change.path === fileB) {
              await writeFile(fileB, "b-edited-after-preflight\n", "utf8");
            }
          },
        },
      ),
    ).rejects.toThrow(/changed after preview/);

    expect(await readFile(fileB, "utf8")).toBe("b-edited-after-preflight\n");
  });

  it("rechecks each target before replacing in applyPlannedChangesWithBackup and rolls back earlier writes", async () => {
    const fileA = join(dir, "a.toml");
    const fileB = join(dir, "b.toml");
    await writeFile(fileA, "a1\n", "utf8");
    await writeFile(fileB, "b1\n", "utf8");

    await expect(
      applyPlannedChangesWithBackup(
        [
          { path: fileA, before: "a1\n", after: "a2\n" },
          { path: fileB, before: "b1\n", after: "b2\n" },
        ],
        {
          backupDir: join(dir, "backups"),
          beforeWrite: async (change) => {
            if (change.path === fileB) {
              await writeFile(fileB, "b-edited-after-preflight\n", "utf8");
            }
          },
        },
      ),
    ).rejects.toThrow(/changed after preview/);

    expect(await readFile(fileA, "utf8")).toBe("a1\n");
    expect(await readFile(fileB, "utf8")).toBe("b-edited-after-preflight\n");
  });
});
