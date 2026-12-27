import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { confirmAction } from "../src/cli/confirm.js";
import {
  applyPlannedChange,
  applyPlannedChanges,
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
});
