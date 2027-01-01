import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  planAddServer,
  planRemoveServerOrProfile,
  planRenameProfile,
  planSetDefaultProfile,
} from "../src/config/add.js";
import { loadConfig } from "../src/config/config.js";

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve("dist/cli/main.js");

const SAMPLE_CONFIG = `# My config header
version = 1

[servers.chrome]
default = "desktop" # current default
description = "Chrome DevTools"

[servers.chrome.profiles.desktop]
description = "My desktop Chrome"
command = "npx"
args = ["-y", "chrome-devtools-mcp@1.17.0", "--autoConnect"]

[servers.chrome.profiles.desktop.env]
FOO = "bar"

[servers.tilt]
default = "local"
description = "Tilt dev server"

[servers.tilt.profiles.local]
command = "tilt"
args = ["mcp"]
`;

describe("profile and server editing", () => {
  const dirs: string[] = [];

  async function makeTempConfig(
    content = SAMPLE_CONFIG,
  ): Promise<{ dir: string; cfgPath: string }> {
    const dir = await mkdtemp(path.join(tmpdir(), "simple-mcp-edit-"));
    dirs.push(dir);
    const cfgPath = path.join(dir, "config.toml");
    await writeFile(cfgPath, content, "utf8");
    return { dir, cfgPath };
  }

  afterEach(async () => {
    for (const dir of dirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  beforeAll(async () => {
    await execFileAsync("npm", ["run", "build"]);
  }, 30_000);

  it("adds a new profile to an existing server and preserves comments", async () => {
    const { cfgPath } = await makeTempConfig();
    const plan = await planAddServer({
      name: "chrome",
      profile: "headless",
      description: "Headless Chrome for automated checks",
      command: "npx",
      args: ["-y", "chrome-devtools-mcp@1.17.0", "--headless"],
      config: cfgPath,
    });

    expect(plan.action).toBe("add-profile");
    expect(plan.setDefault).toBe(false);
    expect(plan.change.after).toContain("# My config header");
    expect(plan.change.after).toContain("[servers.chrome.profiles.headless]");
    expect(plan.change.after).toContain('description = "Headless Chrome for automated checks"');
    // Inserted next to chrome, before tilt
    expect(plan.change.after.indexOf("[servers.chrome.profiles.headless]")).toBeLessThan(
      plan.change.after.indexOf("[servers.tilt]"),
    );

    await writeFile(cfgPath, plan.change.after, "utf8");
    const loaded = await loadConfig(cfgPath);
    expect(Object.keys(loaded.servers.chrome?.profiles ?? {})).toEqual(["desktop", "headless"]);
    expect(loaded.servers.chrome?.default).toBe("desktop");
  });

  it("adds a profile and sets it as default when --default is passed", async () => {
    const { cfgPath } = await makeTempConfig();
    const plan = await planAddServer({
      name: "chrome",
      profile: "headless",
      setDefault: true,
      command: "npx",
      args: ["-y", "chrome-devtools-mcp@1.17.0", "--headless"],
      config: cfgPath,
    });

    expect(plan.action).toBe("add-profile");
    expect(plan.setDefault).toBe(true);
    expect(plan.change.after).toContain('default = "headless" # current default');
  });

  it("errors with actionable guidance when server exists without --profile", async () => {
    const { cfgPath } = await makeTempConfig();
    await expect(
      planAddServer({
        name: "chrome",
        command: "npx",
        args: ["-y", "chrome-devtools-mcp"],
        config: cfgPath,
      }),
    ).rejects.toThrow(/Pass --profile <name> to add a profile/);
  });

  it("errors when profile exists without --replace, and replaces with --replace", async () => {
    const { cfgPath } = await makeTempConfig();
    await expect(
      planAddServer({
        name: "chrome",
        profile: "desktop",
        command: "npx",
        args: ["-y", "chrome-devtools-mcp@2.0.0"],
        config: cfgPath,
      }),
    ).rejects.toThrow(/Pass --replace to overwrite it/);

    const plan = await planAddServer({
      name: "chrome",
      profile: "desktop",
      replace: true,
      description: "Updated desktop",
      command: "npx",
      args: ["-y", "chrome-devtools-mcp@2.0.0"],
      config: cfgPath,
    });

    expect(plan.action).toBe("replace-profile");
    expect(plan.change.after).toContain('args = ["-y", "chrome-devtools-mcp@2.0.0"]');
    expect(plan.change.after).not.toContain("FOO =");
    expect(plan.change.after).toContain("[servers.tilt]");
  });

  it("renames a profile, its sub-tables, and updates default if needed", async () => {
    const { cfgPath } = await makeTempConfig();
    const plan = await planRenameProfile({
      server: "chrome",
      from: "desktop",
      to: "my-chrome",
      config: cfgPath,
    });

    expect(plan.updatedDefault).toBe(true);
    expect(plan.change.after).toContain('default = "my-chrome" # current default');
    expect(plan.change.after).toContain("[servers.chrome.profiles.my-chrome]");
    expect(plan.change.after).toContain("[servers.chrome.profiles.my-chrome.env]");
    expect(plan.change.after).not.toContain("profiles.desktop");

    await writeFile(cfgPath, plan.change.after, "utf8");
    const loaded = await loadConfig(cfgPath);
    expect(loaded.servers.chrome?.default).toBe("my-chrome");
    expect(Object.keys(loaded.servers.chrome?.profiles ?? {})).toEqual(["my-chrome"]);
  });

  it("sets the default profile and rejects invalid or already-default profiles", async () => {
    const { cfgPath } = await makeTempConfig();
    const added = await planAddServer({
      name: "chrome",
      profile: "headless",
      command: "npx",
      args: ["-y", "chrome-devtools-mcp@1.17.0", "--headless"],
      config: cfgPath,
    });
    await writeFile(cfgPath, added.change.after, "utf8");

    const plan = await planSetDefaultProfile({
      server: "chrome",
      profile: "headless",
      config: cfgPath,
    });
    expect(plan.previousDefault).toBe("desktop");
    expect(plan.change.after).toContain('default = "headless" # current default');

    await expect(
      planSetDefaultProfile({ server: "chrome", profile: "desktop", config: cfgPath }),
    ).rejects.toThrow(/already the default/);

    await expect(
      planSetDefaultProfile({ server: "chrome", profile: "missing", config: cfgPath }),
    ).rejects.toThrow(/not found on server "chrome"/);
  });

  it("removes a non-default profile and refuses to remove default or last profile", async () => {
    const { cfgPath } = await makeTempConfig();

    // Only profile -> refused
    await expect(
      planRemoveServerOrProfile({ server: "chrome", profile: "desktop", config: cfgPath }),
    ).rejects.toThrow(/Cannot remove the only profile/);

    // Add a second profile
    const added = await planAddServer({
      name: "chrome",
      profile: "headless",
      command: "npx",
      args: ["-y", "chrome-devtools-mcp@1.17.0", "--headless"],
      config: cfgPath,
    });
    await writeFile(cfgPath, added.change.after, "utf8");

    // Removing default profile -> refused
    await expect(
      planRemoveServerOrProfile({ server: "chrome", profile: "desktop", config: cfgPath }),
    ).rejects.toThrow(/Cannot remove the default profile/);

    // Removing non-default profile -> succeeds
    const removedProfile = await planRemoveServerOrProfile({
      server: "chrome",
      profile: "headless",
      config: cfgPath,
    });
    expect(removedProfile.removedKind).toBe("profile");
    expect(removedProfile.change.after).not.toContain("profiles.headless");
    expect(removedProfile.change.after).toContain("[servers.chrome.profiles.desktop]");

    // Removing entire server -> succeeds
    const removedServer = await planRemoveServerOrProfile({
      server: "chrome",
      config: cfgPath,
    });
    expect(removedServer.removedKind).toBe("server");
    expect(removedServer.change.after).not.toContain("servers.chrome");
    expect(removedServer.change.after).toContain("[servers.tilt]");
  });

  it("drives add --profile, profile rename, profile default, and remove through the CLI", async () => {
    const { dir, cfgPath } = await makeTempConfig();
    const env = {
      ...process.env,
      SIMPLE_MCP_HOME: dir,
    };

    const runCli = (args: string[]) =>
      execFileAsync(process.execPath, [CLI_PATH, ...args], { env });

    const addOut = await runCli([
      "add",
      "chrome",
      "--profile",
      "headless",
      "--config",
      cfgPath,
      "--yes",
      "--",
      "npx",
      "-y",
      "chrome-devtools-mcp@1.17.0",
      "--headless",
    ]);
    expect(addOut.stdout).toContain('Added profile "headless" on "chrome"');

    const defaultOut = await runCli([
      "profile",
      "default",
      "chrome",
      "headless",
      "--config",
      cfgPath,
      "--yes",
    ]);
    expect(defaultOut.stdout).toContain('Set default profile of "chrome" to "headless"');

    const renameOut = await runCli([
      "profile",
      "rename",
      "chrome",
      "desktop",
      "my-chrome",
      "--config",
      cfgPath,
      "--yes",
    ]);
    expect(renameOut.stdout).toContain('Renamed profile "desktop" to "my-chrome" on "chrome"');

    const removeProfileOut = await runCli([
      "profile",
      "remove",
      "chrome",
      "my-chrome",
      "--config",
      cfgPath,
      "--yes",
    ]);
    expect(removeProfileOut.stdout).toContain('Removed profile "my-chrome" from "chrome"');

    const removeServerOut = await runCli(["remove", "tilt", "--config", cfgPath, "--yes"]);
    expect(removeServerOut.stdout).toContain('Removed "tilt"');

    const finalText = await readFile(cfgPath, "utf8");
    expect(finalText).toContain("[servers.chrome.profiles.headless]");
    expect(finalText).not.toContain("[servers.tilt]");
  }, 20_000);
});
