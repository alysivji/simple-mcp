import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { discoverAgents } from "../src/config/setup.js";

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
