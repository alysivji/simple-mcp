import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfigLenient } from "../src/config/config.js";
import { createGateway } from "../src/proxy/gateway.js";

const run = promisify(execFile);
const root = fileURLToPath(new URL("..", import.meta.url));
const bin = join(root, "dist/cli/main.js");
const profileFixture = join(root, "test/fixtures/profile-server.ts");

import { fixtureArgs } from "./fixtures/node-args.js";

let dir: string;
let env: Record<string, string>;
const clients: Client[] = [];

async function connectGateway(configArg: string, extraEnv?: Record<string, string>) {
  const client = new Client({ name: "test-agent", version: "1.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [bin, "serve", "--config", configArg],
      env: { ...env, ...extraEnv },
      stderr: "ignore",
    }),
  );
  clients.push(client);
  return client;
}

async function callGateway(client: Client, name: string, args: Record<string, unknown> = {}) {
  const res = (await client.callTool({ name, arguments: args })) as {
    isError?: boolean;
    content: { type: string; text: string }[];
  };
  return {
    isError: Boolean(res.isError),
    blocks: res.content.map((c) => c.text),
    text: res.content.map((c) => c.text).join("\n"),
  };
}

function profileBlock(server: string, profile: string, label: string, extraArgs: string[] = []) {
  const args = fixtureArgs(profileFixture, label, ...extraArgs)
    .map((a) => JSON.stringify(a))
    .join(", ");
  return `[servers.${server}.profiles.${profile}]\ncommand = ${JSON.stringify(process.execPath)}\nargs = [${args}]\n`;
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "smcp-reload-"));
  env = {
    ...getDefaultEnvironment(),
    // Keep children on the isolated home from test/setup.ts, not the real ~/.simple-mcp.
    SIMPLE_MCP_HOME: process.env.SIMPLE_MCP_HOME as string,
    SIMPLE_MCP_RUNTIME_DIR: join(dir, "run"),
    SIMPLE_MCP_CACHE_DIR: join(dir, "cache"),
  };
});

afterEach(async () => {
  while (clients.length > 0) {
    const c = clients.pop();
    await c?.close().catch(() => {});
  }
  await rm(dir, { recursive: true, force: true });
});

describe("live config reload", () => {
  it("applies edited settings on the next call, keeps unrelated server PID, and reports reload + load time", async () => {
    const cfgPath = join(dir, "config.toml");
    await writeFile(
      cfgPath,
      [
        "version = 1",
        "",
        "[servers.a]",
        'default = "p1"',
        profileBlock("a", "p1", "a-v1"),
        "",
        "[servers.b]",
        'default = "p1"',
        profileBlock("b", "p1", "b-v1"),
      ].join("\n"),
    );

    const client = await connectGateway(cfgPath);

    const st1 = JSON.parse((await callGateway(client, "status")).blocks[0] ?? "{}") as {
      configLoadedAt: string;
    };
    expect(typeof st1.configLoadedAt).toBe("string");

    const a1 = (await callGateway(client, "call_tool", { name: "a.whoami" })).blocks[0];
    const a1Pid = (await callGateway(client, "call_tool", { name: "a.pid" })).blocks[0];
    const b1 = (await callGateway(client, "call_tool", { name: "b.whoami" })).blocks[0];
    const b1Pid = (await callGateway(client, "call_tool", { name: "b.pid" })).blocks[0];
    expect(a1).toBe("a-v1");
    expect(b1).toBe("b-v1");

    // Edit server a's launch settings; leave server b unchanged.
    await writeFile(
      cfgPath,
      [
        "version = 1",
        "",
        "[servers.a]",
        'default = "p1"',
        profileBlock("a", "p1", "a-v2"),
        "",
        "[servers.b]",
        'default = "p1"',
        profileBlock("b", "p1", "b-v1"),
      ].join("\n"),
    );

    const a2Res = await callGateway(client, "call_tool", { name: "a.whoami" });
    expect(a2Res.isError).toBe(false);
    expect(a2Res.blocks[0]).toContain("Reloaded config");
    expect(a2Res.blocks[1]).toBe("a-v2");
    const a2Pid = (await callGateway(client, "call_tool", { name: "a.pid" })).blocks[0];
    expect(a2Pid).not.toBe(a1Pid);

    // Unrelated server b kept the exact same process ID.
    const b2Res = await callGateway(client, "call_tool", { name: "b.pid" });
    expect(b2Res.blocks).toHaveLength(1);
    expect(b2Res.blocks[0]).toBe(b1Pid);

    const st2 = JSON.parse((await callGateway(client, "status")).blocks[0] ?? "{}") as {
      configLoadedAt: string;
    };
    expect(st2.configLoadedAt >= st1.configLoadedAt).toBe(true);
  }, 20_000);

  it("lets a call in progress finish on the old process before the next call uses new settings", async () => {
    const cfgPath = join(dir, "config.toml");
    await writeFile(
      cfgPath,
      ["version = 1", "", "[servers.a]", 'default = "p1"', profileBlock("a", "p1", "slow-v1")].join(
        "\n",
      ),
    );

    const client = await connectGateway(cfgPath);

    // Warm up server a.
    const warm = (await callGateway(client, "call_tool", { name: "a.whoami" })).blocks[0];
    expect(warm).toBe("slow-v1");

    // Start an in-flight slow call on slow-v1.
    const inFlight = callGateway(client, "call_tool", {
      name: "a.slow",
      arguments: { ms: 400 },
    });

    // Give the slow call a moment to enter the upstream, then edit config and trigger reload.
    await new Promise((r) => setTimeout(r, 80));
    await writeFile(
      cfgPath,
      ["version = 1", "", "[servers.a]", 'default = "p1"', profileBlock("a", "p1", "slow-v2")].join(
        "\n",
      ),
    );

    const nextCall = callGateway(client, "call_tool", { name: "a.whoami" });

    const [slowRes, nextRes] = await Promise.all([inFlight, nextCall]);
    expect(slowRes.isError).toBe(false);
    expect(slowRes.text).toContain("slow-v1");

    expect(nextRes.isError).toBe(false);
    expect(nextRes.text).toContain("Reloaded config");
    expect(nextRes.text).toContain("slow-v2");
  }, 20_000);

  it("falls back to the default profile when the active profile is removed and says so", async () => {
    const cfgPath = join(dir, "config.toml");
    await writeFile(
      cfgPath,
      [
        "version = 1",
        "",
        "[servers.a]",
        'default = "p1"',
        profileBlock("a", "p1", "one"),
        profileBlock("a", "p2", "two"),
      ].join("\n"),
    );

    const client = await connectGateway(cfgPath);
    await callGateway(client, "use_profile", { server: "a", profile: "p2" });
    const before = (await callGateway(client, "call_tool", { name: "a.whoami" })).blocks[0];
    expect(before).toBe("two");

    // Remove p2 from config.
    await writeFile(
      cfgPath,
      ["version = 1", "", "[servers.a]", 'default = "p1"', profileBlock("a", "p1", "one")].join(
        "\n",
      ),
    );

    const afterRes = await callGateway(client, "call_tool", { name: "a.whoami" });
    expect(afterRes.isError).toBe(false);
    expect(afterRes.blocks[0]).toContain("Reloaded config");
    expect(afterRes.blocks[0]).toContain("p2 -> p1");
    expect(afterRes.blocks[1]).toBe("one");
  }, 20_000);

  it("returns an error when new settings are bad instead of falling back to the old ones", async () => {
    const cfgPath = join(dir, "config.toml");
    await writeFile(
      cfgPath,
      ["version = 1", "", "[servers.a]", 'default = "p1"', profileBlock("a", "p1", "good")].join(
        "\n",
      ),
    );

    const client = await connectGateway(cfgPath);
    const ok = await callGateway(client, "call_tool", { name: "a.whoami" });
    expect(ok.isError).toBe(false);
    expect(ok.text).toContain("good");

    // Edit server a to use a command that does not exist.
    await writeFile(
      cfgPath,
      [
        "version = 1",
        "",
        "[servers.a]",
        'default = "p1"',
        "[servers.a.profiles.p1]",
        'command = "no-such-cmd-reload-xyz"',
        "args = []",
      ].join("\n"),
    );

    const bad = await callGateway(client, "call_tool", { name: "a.whoami" });
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain("SIMPLE-MCP SETUP ERROR");
    expect(bad.text).toContain("no-such-cmd-reload-xyz");
  }, 20_000);

  it("keeps running servers going when file becomes unparseable, prefixes every response with the error, and recovers when fixed", async () => {
    const cfgPath = join(dir, "config.toml");
    await writeFile(
      cfgPath,
      ["version = 1", "", "[servers.a]", 'default = "p1"', profileBlock("a", "p1", "v1")].join(
        "\n",
      ),
    );

    const client = await connectGateway(cfgPath);
    const first = (await callGateway(client, "call_tool", { name: "a.whoami" })).blocks[0];
    const firstPid = (await callGateway(client, "call_tool", { name: "a.pid" })).blocks[0];
    expect(first).toBe("v1");

    // Break the file with a TOML syntax error.
    await writeFile(cfgPath, "version = 1\n[servers.a\n");

    // Running server keeps working, and response starts with the setup error.
    const duringBroken = await callGateway(client, "call_tool", { name: "a.pid" });
    expect(duringBroken.isError).toBe(false);
    expect(duringBroken.blocks[0]).toContain("SIMPLE-MCP SETUP ERROR");
    expect(duringBroken.blocks[0]).toContain("TOML syntax error");
    expect(duringBroken.blocks[1]).toBe(firstPid);

    // Fix the file with updated settings.
    await writeFile(
      cfgPath,
      ["version = 1", "", "[servers.a]", 'default = "p1"', profileBlock("a", "p1", "v2")].join(
        "\n",
      ),
    );

    const recovered = await callGateway(client, "call_tool", { name: "a.whoami" });
    expect(recovered.isError).toBe(false);
    expect(recovered.blocks[0]).toContain("Reloaded config");
    expect(recovered.text).not.toContain("SIMPLE-MCP SETUP ERROR");
    expect(recovered.blocks[1]).toBe("v2");
  }, 20_000);

  it("recovers when a missing config file is created mid-session", async () => {
    const repoDir = join(dir, "repo");
    const cfgPath = join(repoDir, ".simple-mcp", "config.toml");
    await mkdir(repoDir, { recursive: true });

    const client = await connectGateway(repoDir);
    const missing = await callGateway(client, "call_tool", { name: "a.whoami" });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain("SIMPLE-MCP SETUP ERROR");

    // Create the config file mid-session.
    await mkdir(join(repoDir, ".simple-mcp"), { recursive: true });
    await writeFile(
      cfgPath,
      ["version = 1", "", "[servers.a]", 'default = "p1"', profileBlock("a", "p1", "created")].join(
        "\n",
      ),
    );

    const created = await callGateway(client, "call_tool", { name: "a.whoami" });
    expect(created.isError).toBe(false);
    expect(created.blocks[0]).toContain("Reloaded config");
    expect(created.text).toContain("created");
  }, 20_000);

  it("coalesces simultaneous calls into a single reload", async () => {
    const cfgPath = join(dir, "config.toml");
    await writeFile(
      cfgPath,
      ["version = 1", "", "[servers.a]", 'default = "p1"', profileBlock("a", "p1", "v1")].join(
        "\n",
      ),
    );

    const loaded = await loadConfigLenient(cfgPath);
    const gw = createGateway(loaded);
    try {
      await writeFile(
        cfgPath,
        ["version = 1", "", "[servers.a]", 'default = "p1"', profileBlock("a", "p1", "v2")].join(
          "\n",
        ),
      );

      const results = await Promise.all([
        gw.checkConfigReload(),
        gw.checkConfigReload(),
        gw.checkConfigReload(),
      ]);
      expect(gw.getReloadCount()).toBe(1);
      expect(results[0]?.reloaded).toBe(true);
    } finally {
      await gw.close();
    }
  });

  it("finds a config created mid-session from a subfolder and locks the path once found", async () => {
    const repoDir = join(dir, "repo-sub");
    const subDir = join(repoDir, "packages", "app");
    await mkdir(join(repoDir, ".git"), { recursive: true });
    await mkdir(subDir, { recursive: true });

    const { discoverConfigPath } = await import("../src/config/config.js");
    const { checkConfig } = await import("../src/config/check.js");

    const discovery = discoverConfigPath(undefined, { cwd: subDir, env: {} });
    const checkRes = await checkConfig(
      discovery.configPath,
      {},
      {
        searchedDirs: discovery.searchedDirs,
        ...(discovery.repoRoot ? { repoRoot: discovery.repoRoot } : {}),
      },
    );
    expect(checkRes.ok).toBe(false);
    expect(checkRes.formatted[0]).toContain(subDir);
    expect(checkRes.formatted[0]).toContain(repoDir);
    expect(checkRes.formatted[0]).toContain(`run "simple-mcp init" in ${repoDir}`);

    const loaded = await loadConfigLenient(discovery.configPath, {
      searchedDirs: discovery.searchedDirs,
      ...(discovery.repoRoot ? { repoRoot: discovery.repoRoot } : {}),
    });
    const gw = createGateway(loaded, {
      searchedDirs: discovery.searchedDirs,
      ...(discovery.repoRoot ? { repoRoot: discovery.repoRoot } : {}),
    });
    try {
      expect((gw.status() as { configPath?: string }).configPath).toBe(checkRes.configPath);

      // Create config at the repo root mid-session.
      const rootCfg = join(repoDir, ".simple-mcp", "config.toml");
      await mkdir(join(repoDir, ".simple-mcp"), { recursive: true });
      await writeFile(
        rootCfg,
        [
          "version = 1",
          "",
          "[servers.a]",
          'default = "p1"',
          profileBlock("a", "p1", "from-root"),
        ].join("\n"),
      );

      const notice = await gw.checkConfigReload();
      expect(notice?.reloaded).toBe(true);
      expect((gw.status() as { configPath?: string }).configPath).toBe(rootCfg);

      // Creating a closer config later does NOT switch the locked path.
      const subCfg = join(subDir, ".simple-mcp", "config.toml");
      await mkdir(join(subDir, ".simple-mcp"), { recursive: true });
      await writeFile(
        subCfg,
        [
          "version = 1",
          "",
          "[servers.b]",
          'default = "p1"',
          profileBlock("b", "p1", "from-sub"),
        ].join("\n"),
      );
      const second = await gw.checkConfigReload();
      expect(second).toBeNull();
      expect((gw.status() as { configPath?: string }).configPath).toBe(rootCfg);
    } finally {
      await gw.close();
    }
  });

  it("remembers the active profile while a server config is broken, and reports fallback if removed", async () => {
    const cfgPath = join(dir, "config.toml");
    await writeFile(
      cfgPath,
      [
        "version = 1",
        "",
        "[servers.chrome]",
        'default = "headless"',
        profileBlock("chrome", "headless", "h1"),
        profileBlock("chrome", "remote", "r1"),
      ].join("\n"),
    );

    const client = await connectGateway(cfgPath);
    // Switch chrome to remote.
    const sw = await callGateway(client, "use_profile", { server: "chrome", profile: "remote" });
    expect(sw.isError).toBe(false);
    const first = await callGateway(client, "call_tool", { name: "chrome.whoami" });
    expect(first.isError).toBe(false);
    expect(first.text).toContain("r1");

    // Break chrome's config with a bad default.
    await writeFile(
      cfgPath,
      [
        "version = 1",
        "",
        "[servers.chrome]",
        'default = "does_not_exist"',
        profileBlock("chrome", "headless", "h1"),
        profileBlock("chrome", "remote", "r1"),
      ].join("\n"),
    );
    const broken = await callGateway(client, "call_tool", { name: "chrome.whoami" });
    expect(broken.isError).toBe(true);
    expect(broken.text).toContain("default must name one of the profiles");

    // Fix chrome's config (default back to headless, remote still exists).
    await writeFile(
      cfgPath,
      [
        "version = 1",
        "",
        "[servers.chrome]",
        'default = "headless"',
        profileBlock("chrome", "headless", "h1"),
        profileBlock("chrome", "remote", "r1"),
      ].join("\n"),
    );
    const fixed = await callGateway(client, "call_tool", { name: "chrome.whoami" });
    expect(fixed.isError).toBe(false);
    expect(fixed.text).toContain("r1");

    // Break again, then fix with remote removed: should fall back to headless and say so.
    await writeFile(
      cfgPath,
      [
        "version = 1",
        "",
        "[servers.chrome]",
        'default = "still_bad"',
        profileBlock("chrome", "headless", "h1"),
      ].join("\n"),
    );
    await callGateway(client, "status");

    await writeFile(
      cfgPath,
      [
        "version = 1",
        "",
        "[servers.chrome]",
        'default = "headless"',
        profileBlock("chrome", "headless", "h1"),
      ].join("\n"),
    );
    const fallback = await callGateway(client, "call_tool", { name: "chrome.whoami" });
    expect(fallback.isError).toBe(false);
    expect(fallback.blocks[0]).toContain("chrome (remote -> headless)");
    expect(fallback.text).toContain("h1");
  }, 20_000);

  it("reloads when global or repo config is edited, added, removed, or becomes unparseable", async () => {
    const { loadLayeredConfig } = await import("../src/config/config.js");
    const homeDir = join(dir, "layered-home");
    const repoDir = join(dir, "layered-repo");
    await mkdir(join(homeDir, ".simple-mcp"), { recursive: true });
    await mkdir(join(repoDir, ".git"), { recursive: true });

    const globalPath = join(homeDir, ".simple-mcp", "config.toml");
    const repoPath = join(repoDir, ".simple-mcp", "config.toml");

    await writeFile(
      globalPath,
      [
        "version = 1",
        "",
        "[servers.chrome]",
        'default = "p1"',
        profileBlock("chrome", "p1", "global-v1"),
      ].join("\n"),
    );

    const loaded = await loadLayeredConfig(undefined, { cwd: repoDir, homeDir, env: {} });
    const gw = createGateway(loaded, { cwd: repoDir, homeDir });
    try {
      const initialStatus = gw.status() as {
        servers: Record<string, { source?: { scope: string; configPath: string } }>;
      };
      expect(initialStatus.servers.chrome?.source).toEqual({
        scope: "global",
        configPath: globalPath,
      });

      // Add a repo config mid-session that replaces chrome and adds repoOnly.
      await mkdir(join(repoDir, ".simple-mcp"), { recursive: true });
      await writeFile(
        repoPath,
        [
          "version = 1",
          "",
          "[servers.chrome]",
          'default = "p1"',
          profileBlock("chrome", "p1", "repo-v1"),
          "",
          "[servers.repoOnly]",
          'default = "p1"',
          profileBlock("repoOnly", "p1", "r1"),
        ].join("\n"),
      );
      const added = await gw.checkConfigReload();
      expect(added?.reloaded).toBe(true);
      const afterAdd = gw.status() as {
        replacedServers?: { name: string }[];
        servers: Record<string, { source?: { scope: string; configPath: string } }>;
      };
      expect(afterAdd.servers.chrome?.source).toEqual({ scope: "repo", configPath: repoPath });
      expect(afterAdd.servers.repoOnly?.source).toEqual({ scope: "repo", configPath: repoPath });
      expect(afterAdd.replacedServers?.map((r) => r.name)).toEqual(["chrome"]);

      // Make repo config unparseable mid-session: keeps last valid repo servers and surfaces error.
      await writeFile(repoPath, "version = 1\n[servers.broken\n");
      const unparseable = await gw.checkConfigReload();
      expect(unparseable).toBeNull();
      const afterBreak = gw.status() as {
        errors?: string[];
        servers: Record<string, unknown>;
      };
      expect(afterBreak.errors?.length).toBeGreaterThan(0);
      expect(Object.keys(afterBreak.servers).sort()).toEqual(["chrome", "repoOnly"]);

      // Remove repo config mid-session: falls back to global chrome and removes repoOnly.
      await rm(repoPath);
      const removed = await gw.checkConfigReload();
      expect(removed?.reloaded).toBe(true);
      const afterRemove = gw.status() as {
        errors?: string[];
        servers: Record<string, { source?: { scope: string; configPath: string } }>;
      };
      expect(afterRemove.errors).toBeUndefined();
      expect(Object.keys(afterRemove.servers)).toEqual(["chrome"]);
      expect(afterRemove.servers.chrome?.source).toEqual({
        scope: "global",
        configPath: globalPath,
      });
    } finally {
      await gw.close();
    }
  });

  it("toggles useGlobal = false/true live without restarting unchanged repo servers, and preserves last valid setting on syntax error", async () => {
    const homeDir = join(dir, "use-global-home");
    const repoDir = join(dir, "use-global-repo");
    await mkdir(join(homeDir, ".simple-mcp"), { recursive: true });
    await mkdir(join(repoDir, ".git"), { recursive: true });
    await mkdir(join(repoDir, ".simple-mcp"), { recursive: true });

    const globalPath = join(homeDir, ".simple-mcp", "config.toml");
    const repoPath = join(repoDir, ".simple-mcp", "config.toml");

    await writeFile(
      globalPath,
      [
        "version = 1",
        "",
        "[servers.globalSrv]",
        'default = "p1"',
        profileBlock("globalSrv", "p1", "global-v1"),
      ].join("\n"),
    );
    await writeFile(
      repoPath,
      [
        "version = 1",
        "",
        "[servers.repoSrv]",
        'default = "p1"',
        profileBlock("repoSrv", "p1", "repo-v1"),
      ].join("\n"),
    );

    const client = new Client({ name: "test-agent", version: "1.0.0" });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [bin, "serve"],
        cwd: repoDir,
        env: { ...env, SIMPLE_MCP_HOME: homeDir },
        stderr: "ignore",
      }),
    );
    clients.push(client);

    // Both servers work initially.
    const g1 = (await callGateway(client, "call_tool", { name: "globalSrv.whoami" })).blocks[0];
    const r1Pid = (await callGateway(client, "call_tool", { name: "repoSrv.pid" })).blocks[0];
    expect(g1).toBe("global-v1");

    // Turn off global servers mid-session.
    await writeFile(
      repoPath,
      [
        "version = 1",
        "useGlobal = false",
        "",
        "[servers.repoSrv]",
        'default = "p1"',
        profileBlock("repoSrv", "p1", "repo-v1"),
      ].join("\n"),
    );

    const stOffRes = await callGateway(client, "status");
    expect(stOffRes.blocks[0]).toContain("Reloaded config");
    const stOff = JSON.parse(stOffRes.blocks[1] ?? "{}") as {
      useGlobal?: boolean;
      useGlobalSource?: string;
      globalConfigPath?: string;
      servers: Record<string, unknown>;
    };
    expect(stOff.useGlobal).toBe(false);
    expect(stOff.useGlobalSource).toContain("use-global-repo/.simple-mcp/config.toml");
    expect(stOff.globalConfigPath).toBeUndefined();
    expect(Object.keys(stOff.servers)).toEqual(["repoSrv"]);

    // Repo server kept the exact same PID.
    const r2Pid = (await callGateway(client, "call_tool", { name: "repoSrv.pid" })).blocks[0];
    expect(r2Pid).toBe(r1Pid);

    // Global server is absent from search_tools and cannot be called.
    const searchOff = JSON.parse(
      (await callGateway(client, "search_tools", { query: "" })).blocks[0] ?? "{}",
    ) as { results: { server: string }[] };
    expect(searchOff.results.some((r) => r.server === "globalSrv")).toBe(false);
    const callGlobalOff = await callGateway(client, "call_tool", { name: "globalSrv.whoami" });
    expect(callGlobalOff.isError).toBe(true);

    // Break repo config mid-session: last valid setting (useGlobal = false) stays in force.
    await writeFile(repoPath, "version = 1\n[servers.broken\n");
    const stBrokenRes = await callGateway(client, "status");
    const stBroken = JSON.parse(stBrokenRes.blocks.at(-1) ?? "{}") as {
      useGlobal?: boolean;
      errors?: string[];
      servers: Record<string, unknown>;
    };
    expect(stBroken.useGlobal).toBe(false);
    expect(stBroken.errors?.length).toBeGreaterThan(0);
    expect(Object.keys(stBroken.servers)).toEqual(["repoSrv"]);

    // Turn global servers back on mid-session.
    await writeFile(
      repoPath,
      [
        "version = 1",
        "useGlobal = true",
        "",
        "[servers.repoSrv]",
        'default = "p1"',
        profileBlock("repoSrv", "p1", "repo-v1"),
      ].join("\n"),
    );

    const stOnRes = await callGateway(client, "status");
    expect(stOnRes.blocks[0]).toContain("Reloaded config");
    const stOn = JSON.parse(stOnRes.blocks[1] ?? "{}") as {
      useGlobal?: boolean;
      useGlobalSource?: string;
      globalConfigPath?: string;
      servers: Record<string, unknown>;
    };
    expect(stOn.useGlobal).toBe(true);
    expect(stOn.useGlobalSource).toBeUndefined();
    expect(stOn.globalConfigPath).toBe(globalPath);
    expect(Object.keys(stOn.servers).sort()).toEqual(["globalSrv", "repoSrv"]);

    // Unchanged repo server still kept the exact same PID, and global server works again.
    const r3Pid = (await callGateway(client, "call_tool", { name: "repoSrv.pid" })).blocks[0];
    expect(r3Pid).toBe(r1Pid);
    const g2 = (await callGateway(client, "call_tool", { name: "globalSrv.whoami" })).blocks[0];
    expect(g2).toBe("global-v1");
  }, 20_000);
});
