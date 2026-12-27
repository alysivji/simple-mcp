import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  convertDiscoveredServer,
  discoverAgents,
  folderServerKey,
  planServerConversions,
} from "../src/config/setup.js";

describe("setup discovery", () => {
  const tempDirs: string[] = [];

  async function makeTempHome(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "simple-mcp-setup-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("discovers all three agents, user-level servers, folder-specific servers, and missing folders", async () => {
    const home = await makeTempHome();
    const existingRepo = join(home, "repos", "web-app");
    const missingRepo = join(home, "repos", "deleted-app");
    await mkdir(existingRepo, { recursive: true });

    // Claude Code: shared chrome-devtools, folder-specific firefox (exists) and tilt (missing)
    await writeFile(
      join(home, ".claude.json"),
      JSON.stringify(
        {
          mcpServers: {
            "chrome-devtools": {
              type: "stdio",
              command: "npx",
              args: ["-y", "chrome-devtools-mcp@latest"],
            },
            "remote-docs": {
              type: "http",
              url: "https://example.com/mcp",
            },
          },
          projects: {
            [existingRepo]: {
              mcpServers: {
                firefox: {
                  type: "stdio",
                  command: "npx",
                  args: ["-y", "firefox-devtools-mcp"],
                },
              },
            },
            [missingRepo]: {
              mcpServers: {
                tilt: {
                  type: "stdio",
                  command: "tilt",
                  args: ["mcp", "start"],
                },
              },
            },
          },
        },
        null,
        2,
      ),
    );

    // Codex: shared chrome-devtools
    await mkdir(join(home, ".codex"), { recursive: true });
    await writeFile(
      join(home, ".codex", "config.toml"),
      [
        "[mcp_servers.chrome-devtools]",
        'command = "npx"',
        'args = ["-y", "chrome-devtools-mcp@latest"]',
        "",
      ].join("\n"),
    );

    // Antigravity: empty mcpServers
    await mkdir(join(home, ".gemini", "config"), { recursive: true });
    await writeFile(
      join(home, ".gemini", "config", "mcp_config.json"),
      JSON.stringify({ mcpServers: {} }, null, 2),
    );

    const result = await discoverAgents({ homeDir: home, env: { PATH: "" } });
    expect(result.agents.map((a) => [a.harness, a.installed])).toEqual([
      ["claude-code", true],
      ["codex", true],
      ["agy", true],
    ]);

    const claude = result.agents.find((a) => a.harness === "claude-code")!;
    expect(claude.servers).toHaveLength(4);
    expect(claude.servers.find((s) => s.name === "chrome-devtools")).toMatchObject({
      scope: "user",
      transport: "stdio",
      command: "npx",
      args: ["-y", "chrome-devtools-mcp@latest"],
    });
    expect(claude.servers.find((s) => s.name === "remote-docs")).toMatchObject({
      scope: "user",
      transport: "remote",
    });
    expect(claude.servers.find((s) => s.name === "firefox")).toMatchObject({
      scope: "local",
      directory: existingRepo,
      folderExists: true,
      transport: "stdio",
    });
    expect(claude.servers.find((s) => s.name === "tilt")).toMatchObject({
      scope: "local",
      directory: missingRepo,
      folderExists: false,
      transport: "stdio",
    });

    const codex = result.agents.find((a) => a.harness === "codex")!;
    expect(codex.servers).toHaveLength(1);
    expect(codex.servers[0]).toMatchObject({
      name: "chrome-devtools",
      scope: "user",
      transport: "stdio",
      command: "npx",
      args: ["-y", "chrome-devtools-mcp@latest"],
    });

    const agy = result.agents.find((a) => a.harness === "agy")!;
    expect(agy.servers).toEqual([]);
  });
});

describe("setup conversion and secret redaction", () => {
  const tempDirs: string[] = [];

  async function makeTempHome(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "simple-mcp-convert-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("merges identical servers, reports conflicts/remote/unsupported, and redacts secrets in args and env", async () => {
    const home = await makeTempHome();
    const fakeEnvSecret = "super-secret-env-token-99999";
    const fakeArgSecret = "sk-fake-secret-arg-value-123456";
    const fakeUrlSecret = "https://alice:hunter2secret@db.example.com/mcp";

    await writeFile(
      join(home, ".claude.json"),
      JSON.stringify(
        {
          mcpServers: {
            "chrome-devtools": {
              type: "stdio",
              command: "npx",
              args: ["-y", "chrome-devtools-mcp@latest"],
            },
            conflict: {
              type: "stdio",
              command: "node",
              args: ["server-a.js"],
            },
            "secret-srv": {
              type: "stdio",
              command: "my-mcp",
              args: ["--token", fakeArgSecret, fakeUrlSecret],
              env: {
                PORT: "9222",
                DEBUG: "true",
                API_KEY: fakeEnvSecret,
              },
            },
            "remote-srv": {
              type: "http",
              url: "https://example.com/mcp",
            },
            "cwd-srv": {
              type: "stdio",
              command: "my-tool",
              cwd: "/tmp",
            },
          },
        },
        null,
        2,
      ),
    );

    await mkdir(join(home, ".codex"), { recursive: true });
    await writeFile(
      join(home, ".codex", "config.toml"),
      [
        "[mcp_servers.chrome-devtools]",
        'command = "npx"',
        'args = ["-y", "chrome-devtools-mcp@latest"]',
        "",
        "[mcp_servers.conflict]",
        'command = "node"',
        'args = ["server-b.js"]',
        "",
      ].join("\n"),
    );

    const discovered = await discoverAgents({ homeDir: home, env: { PATH: "" } });
    const allServers = discovered.agents.flatMap((a) => a.servers);
    const result = await planServerConversions({ homeDir: home, servers: allServers });

    // chrome-devtools merged into one import with two sources
    const chrome = result.imports.find((i) => i.name === "chrome-devtools");
    expect(chrome).toBeDefined();
    expect(chrome?.sources).toHaveLength(2);

    // secret-srv imported with secrets replaced by ${VAR} and harmless values kept
    const secretSrv = result.imports.find((i) => i.name === "secret-srv");
    expect(secretSrv).toBeDefined();
    expect(secretSrv?.converted.env.PORT).toBe("9222");
    expect(secretSrv?.converted.env.DEBUG).toBe("true");
    expect(secretSrv?.converted.env.API_KEY).toBe("${API_KEY}");
    expect(secretSrv?.converted.args[1]).toBe("${SECRET_SRV_TOKEN}");
    expect(secretSrv?.converted.args[2]).toBe("${SECRET_SRV_SECRET}");
    expect(result.createdEnvVars).toEqual(["API_KEY", "SECRET_SRV_SECRET", "SECRET_SRV_TOKEN"]);

    // Verify fake secrets NEVER appear in generated TOML
    const configText = result.configChanges.map((c) => c.after).join("\n");
    expect(configText).not.toContain(fakeEnvSecret);
    expect(configText).not.toContain(fakeArgSecret);
    expect(configText).not.toContain(fakeUrlSecret);

    // Conflicts, remote, and unsupported are reported in unimported
    expect(result.unimported.filter((u) => u.name === "conflict")).toHaveLength(2);
    expect(result.unimported.find((u) => u.name === "remote-srv")?.reason).toMatch(/remote/i);
    expect(result.unimported.find((u) => u.name === "cwd-srv")?.reason).toMatch(/cwd/i);
  });

  it("places folder-specific servers into global, repo, or skip, and refuses repo for missing folders", async () => {
    const home = await makeTempHome();
    const existingRepo = join(home, "repos", "app");
    const missingRepo = join(home, "repos", "gone");
    await mkdir(existingRepo, { recursive: true });

    await writeFile(
      join(home, ".claude.json"),
      JSON.stringify(
        {
          projects: {
            [existingRepo]: {
              mcpServers: {
                firefox: { type: "stdio", command: "npx", args: ["-y", "firefox-mcp"] },
              },
            },
            [missingRepo]: {
              mcpServers: {
                tilt: { type: "stdio", command: "tilt", args: ["mcp", "start"] },
              },
            },
          },
        },
        null,
        2,
      ),
    );

    const discovered = await discoverAgents({ homeDir: home, env: { PATH: "" } });
    const allServers = discovered.agents.flatMap((a) => a.servers);

    // Default (no placements): both skipped
    const skipped = await planServerConversions({ homeDir: home, servers: allServers });
    expect(skipped.imports).toHaveLength(0);
    expect(skipped.unimported).toHaveLength(2);

    // Place firefox -> repo, tilt -> global
    const placed = await planServerConversions({
      homeDir: home,
      servers: allServers,
      folderPlacements: {
        [folderServerKey(existingRepo, "firefox")]: "repo",
        [folderServerKey(missingRepo, "tilt")]: "global",
      },
    });
    expect(placed.imports).toHaveLength(2);
    expect(placed.imports.find((i) => i.name === "firefox")?.targetPath).toBe(
      join(existingRepo, ".simple-mcp", "config.toml"),
    );
    expect(placed.imports.find((i) => i.name === "tilt")?.targetPath).toBe(
      join(home, ".simple-mcp", "config.toml"),
    );

    // Attempting repo for missing folder leaves it unimported
    const badRepo = await planServerConversions({
      homeDir: home,
      servers: allServers,
      folderPlacements: {
        [folderServerKey(missingRepo, "tilt")]: "repo",
      },
    });
    expect(badRepo.imports).toHaveLength(0);
    expect(badRepo.unimported.find((u) => u.name === "tilt")?.reason).toMatch(/no longer exists/i);
  });

  it("preserves existing ${VAR} references without flagging them as newly created", () => {
    const converted = convertDiscoveredServer({
      name: "demo",
      harness: "claude-code",
      scope: "user",
      configPath: "/tmp/.claude.json",
      transport: "stdio",
      command: "demo",
      args: ["--token", "${EXISTING_TOKEN}"],
      env: { API_KEY: "${EXISTING_KEY}" },
      envVars: [],
    });
    expect(converted.createdEnvVars).toEqual([]);
    expect(converted.referencedEnvVars).toEqual(["EXISTING_KEY", "EXISTING_TOKEN"]);
  });
});
