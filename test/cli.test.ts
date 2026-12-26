import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { beforeAll, describe, expect, it } from "vitest";

const run = promisify(execFile);
const root = fileURLToPath(new URL("..", import.meta.url));
const bin = fileURLToPath(new URL("../dist/cli/main.js", import.meta.url));

describe("simple-mcp CLI (built executable)", () => {
  let pkgVersion: string;

  beforeAll(async () => {
    await run("npm", ["run", "build"], { cwd: root });
    const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
    pkgVersion = pkg.version;
  }, 60_000);

  it("prints the package version", async () => {
    const { stdout } = await run(process.execPath, [bin, "version"]);
    expect(stdout.trim()).toBe(pkgVersion);
  });

  it("prints usage with --help", async () => {
    const { stdout } = await run(process.execPath, [bin, "--help"]);
    expect(stdout).toContain("simple-mcp");
    expect(stdout).toContain("version");
  });
});
