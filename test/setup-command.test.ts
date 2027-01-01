import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { formatSetupSummary, runSetupCli } from "../src/cli/setup.js";
import { planAddServer } from "../src/config/add.js";
import { planInstall } from "../src/config/install.js";
import {
  applySetupPlan,
  convertDiscoveredServer,
  discoverAgents,
  folderServerKey,
  planServerConversions,
  planSetup,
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
    const remoteReason = result.unimported.find((u) => u.name === "remote-srv")?.reason;
    expect(remoteReason).toMatch(/importing remote\/HTTP servers is not supported yet/i);
    expect(remoteReason).toContain("simple-mcp add <name> --url <url>");
    expect(result.unimported.find((u) => u.name === "cwd-srv")?.reason).toMatch(/cwd/i);
  });

  it("places live folder-specific servers into global, repo, or skip; never imports stale ones; repo needs a git repo", async () => {
    const home = await makeTempHome();
    const existingRepo = join(home, "repos", "app");
    const plainFolder = join(home, ".claude");
    const missingRepo = join(home, "repos", "gone");
    await mkdir(join(existingRepo, ".git"), { recursive: true });
    await mkdir(join(existingRepo, "packages", "web"), { recursive: true });
    await mkdir(plainFolder, { recursive: true });

    await writeFile(
      join(home, ".claude.json"),
      JSON.stringify(
        {
          projects: {
            [join(existingRepo, "packages", "web")]: {
              mcpServers: {
                firefox: { type: "stdio", command: "npx", args: ["-y", "firefox-mcp"] },
              },
            },
            [plainFolder]: {
              mcpServers: {
                notes: { type: "stdio", command: "npx", args: ["-y", "notes-mcp"] },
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
    const subdir = join(existingRepo, "packages", "web");
    expect(allServers.find((s) => s.name === "firefox")?.repoRoot).toBe(existingRepo);
    expect(allServers.find((s) => s.name === "notes")?.repoRoot).toBeUndefined();

    // Default (no placements): all left alone; the missing folder is reported as stale
    const skipped = await planServerConversions({ homeDir: home, servers: allServers });
    expect(skipped.imports).toHaveLength(0);
    expect(Object.fromEntries(skipped.unimported.map((u) => [u.name, u.kind]))).toEqual({
      firefox: "folder",
      notes: "folder",
      tilt: "stale",
    });

    // firefox -> repo lands at the git root; notes -> global; stale tilt -> global is still refused
    const placed = await planServerConversions({
      homeDir: home,
      servers: allServers,
      folderPlacements: {
        [folderServerKey(subdir, "firefox")]: "repo",
        [folderServerKey(plainFolder, "notes")]: "global",
        [folderServerKey(missingRepo, "tilt")]: "global",
      },
    });
    expect(placed.imports.map((i) => i.name).sort()).toEqual(["firefox", "notes"]);
    expect(placed.imports.find((i) => i.name === "firefox")?.targetPath).toBe(
      join(existingRepo, ".simple-mcp", "config.toml"),
    );
    expect(placed.imports.find((i) => i.name === "notes")?.targetPath).toBe(
      join(home, ".simple-mcp", "config.toml"),
    );
    expect(placed.unimported.find((u) => u.name === "tilt")?.reason).toMatch(/no longer exists/i);

    // A repo config created by setup gets the repo header, without the starter examples
    const repoChange = placed.configChanges.find((c) => c.path.startsWith(existingRepo));
    expect(repoChange?.after).toContain("Commit this file to the repository root");
    expect(repoChange?.after).not.toContain("# Example:");

    // repo for a folder outside any git repo leaves it in the agent
    const notRepo = await planServerConversions({
      homeDir: home,
      servers: allServers,
      folderPlacements: { [folderServerKey(plainFolder, "notes")]: "repo" },
    });
    expect(notRepo.imports).toHaveLength(0);
    expect(notRepo.unimported.find((u) => u.name === "notes")?.reason).toMatch(
      /not inside a git repo/,
    );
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

describe("setup agent edits and idempotency", () => {
  const tempDirs: string[] = [];

  async function makeTempHome(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "simple-mcp-plan-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("removes imported servers, adds pinned simple-mcp, preserves unrelated text, and keeps secrets out of previews", async () => {
    const home = await makeTempHome();
    const repoDir = join(home, "repos", "app");
    await mkdir(join(repoDir, ".git"), { recursive: true });
    const fakeSecret = "sk-do-not-leak-in-preview-987654";

    await writeFile(
      join(home, ".claude.json"),
      JSON.stringify(
        {
          theme: "dark",
          mcpServers: {
            "chrome-devtools": {
              type: "stdio",
              command: "npx",
              args: ["-y", "chrome-devtools-mcp@latest"],
            },
            "secret-srv": {
              type: "stdio",
              command: "my-mcp",
              env: { MY_TOKEN: fakeSecret },
            },
            "remote-srv": {
              type: "http",
              url: "https://example.com/mcp",
            },
          },
          projects: {
            [repoDir]: {
              allowedTools: ["Read"],
              mcpServers: {
                firefox: {
                  type: "stdio",
                  command: "npx",
                  args: ["-y", "firefox-devtools-mcp"],
                },
              },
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
        "# User Codex settings",
        'model = "o3"',
        "",
        "[mcp_servers.chrome-devtools]",
        'command = "npx"',
        'args = ["-y", "chrome-devtools-mcp@latest"]',
        "",
      ].join("\n"),
    );

    const plan = await planSetup({
      homeDir: home,
      env: { PATH: "" },
      folderPlacements: { [folderServerKey(repoDir, "firefox")]: "repo" },
      pkgVersion: "0.1.0",
    });

    // Previews must never contain the fake secret
    const allPreviews = [...plan.configChanges, ...plan.agentChanges]
      .map((c) => c.preview ?? c.after)
      .join("\n");
    expect(allPreviews).not.toContain(fakeSecret);

    // Claude Code: imported servers removed, remote-srv kept, unrelated keys kept, simple-mcp added
    const claudeChange = plan.agentChanges.find((c) => c.path === join(home, ".claude.json"));
    expect(claudeChange).toBeDefined();
    const claudeAfter = JSON.parse(claudeChange?.after ?? "{}") as Record<string, unknown>;
    expect(claudeAfter.theme).toBe("dark");
    const claudeMcp = claudeAfter.mcpServers as Record<string, unknown>;
    expect(claudeMcp["chrome-devtools"]).toBeUndefined();
    expect(claudeMcp["secret-srv"]).toBeUndefined();
    expect(claudeMcp["remote-srv"]).toBeDefined();
    expect(claudeMcp["simple-mcp"]).toMatchObject({
      type: "stdio",
      command: "npx",
      args: ["-y", "@simple-mcp/cli@0.1.0", "serve"],
    });
    const proj = (claudeAfter.projects as Record<string, Record<string, unknown>>)[repoDir];
    expect(proj?.allowedTools).toEqual(["Read"]);
    expect(proj?.mcpServers).toEqual({});

    // Codex: comment & model preserved, chrome-devtools removed, simple-mcp added with MY_TOKEN in env_vars
    const codexChange = plan.agentChanges.find(
      (c) => c.path === join(home, ".codex", "config.toml"),
    );
    expect(codexChange).toBeDefined();
    expect(codexChange?.after).toContain("# User Codex settings");
    expect(codexChange?.after).toContain('model = "o3"');
    expect(codexChange?.after).not.toContain("chrome-devtools");
    expect(codexChange?.after).toContain('env_vars = ["MY_TOKEN"]');

    // Apply changes manually to test idempotency and version bump
    for (const c of [...plan.configChanges, ...plan.agentChanges]) {
      await mkdir(join(c.path, ".."), { recursive: true });
      await writeFile(c.path, c.after);
    }

    // Running planSetup again at same version makes no changes
    const secondPlan = await planSetup({
      homeDir: home,
      env: { PATH: "" },
      pkgVersion: "0.1.0",
    });
    expect(secondPlan.configChanges).toHaveLength(0);
    expect(secondPlan.agentChanges).toHaveLength(0);

    // Running planSetup at a newer version updates only the pinned version
    const upgradePlan = await planSetup({
      homeDir: home,
      env: { PATH: "" },
      pkgVersion: "0.2.0",
    });
    expect(upgradePlan.configChanges).toHaveLength(0);
    expect(upgradePlan.agentChanges).toHaveLength(2);
    for (const change of upgradePlan.agentChanges) {
      expect(change.after).toContain("@simple-mcp/cli@0.2.0");
    }
  });
});

describe("setup backups, write order, and rollback", () => {
  const tempDirs: string[] = [];

  async function makeTempHome(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "simple-mcp-apply-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("writes user-only backups, writes simple-mcp configs before agent configs, and rolls back on failure", async () => {
    const home = await makeTempHome();
    const claudePath = join(home, ".claude.json");
    const originalClaude = JSON.stringify(
      {
        mcpServers: {
          "chrome-devtools": {
            type: "stdio",
            command: "npx",
            args: ["-y", "chrome-devtools-mcp@latest"],
          },
        },
      },
      null,
      2,
    );
    await writeFile(claudePath, originalClaude);

    const plan = await planSetup({ homeDir: home, env: { PATH: "" }, pkgVersion: "0.1.0" });
    const writeOrder: string[] = [];

    // Simulate failure when writing the agent config (second write)
    await expect(
      applySetupPlan(plan, {
        beforeWrite: (change) => {
          writeOrder.push(change.path);
          if (change.path === claudePath) {
            throw new Error("simulated disk full");
          }
        },
      }),
    ).rejects.toThrow(/Restored original files/);

    // simple-mcp config was attempted before agent config
    expect(writeOrder).toEqual([join(home, ".simple-mcp", "config.toml"), claudePath]);

    // Rollback removed the newly created simple-mcp config and kept original claude config
    await expect(readFile(join(home, ".simple-mcp", "config.toml"), "utf8")).rejects.toThrow();
    expect(await readFile(claudePath, "utf8")).toBe(originalClaude);

    // Now apply cleanly and verify backup permissions (0700 dir, 0600 file)
    const result = await applySetupPlan(plan);
    expect(result.backupDir).toBeTruthy();
    expect(result.backups).toHaveLength(1);
    const dirStat = await stat(result.backupDir ?? "");
    expect(dirStat.mode & 0o777).toBe(0o700);
    const fileStat = await stat(result.backups[0]?.backupPath ?? "");
    expect(fileStat.mode & 0o777).toBe(0o600);
    expect(await readFile(result.backups[0]?.backupPath ?? "", "utf8")).toBe(originalClaude);
  });
});

describe("setup regression fixes", () => {
  const tempDirs: string[] = [];

  async function makeTempHome(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "simple-mcp-reg-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("1. reports conflict when same server has different secrets across agents, and disambiguates shared env names across servers and existing config", async () => {
    const home = await makeTempHome();
    const secretOne = "FAKE_SECRET_ONE_111";
    const secretThree = "FAKE_SECRET_THREE_333";
    const secretAlpha = "FAKE_ALPHA_KEY_AAA";
    const secretBeta = "FAKE_BETA_KEY_BBB";
    const secretGamma = "FAKE_GAMMA_KEY_CCC";

    // Pre-existing global config already uses ${SHARED_TOKEN}
    await mkdir(join(home, ".simple-mcp"), { recursive: true });
    await writeFile(
      join(home, ".simple-mcp", "config.toml"),
      [
        "version = 1",
        "",
        "[servers.existing]",
        'default = "default"',
        "",
        "[servers.existing.profiles.default]",
        'command = "existing-bin"',
        "",
        "[servers.existing.profiles.default.env]",
        'SHARED_TOKEN = "${SHARED_TOKEN}"',
        "",
      ].join("\n"),
    );

    await writeFile(
      join(home, ".claude.json"),
      JSON.stringify(
        {
          mcpServers: {
            svc: { type: "stdio", command: "svc-bin", env: { API_KEY: secretOne } },
            alpha: { type: "stdio", command: "alpha-bin", env: { API_KEY: secretAlpha } },
            beta: { type: "stdio", command: "beta-bin", env: { API_KEY: secretBeta } },
            gamma: { type: "stdio", command: "gamma-bin", env: { SHARED_TOKEN: secretGamma } },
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
        "[mcp_servers.svc]",
        'command = "svc-bin"',
        "",
        "[mcp_servers.svc.env]",
        `API_KEY = "${secretThree}"`,
        "",
      ].join("\n"),
    );

    const plan = await planSetup({ homeDir: home, env: { PATH: "" }, pkgVersion: "0.1.0" });

    // svc has different secret values across Claude Code and Codex -> conflict, both left untouched
    expect(plan.imports.find((i) => i.name === "svc")).toBeUndefined();
    const svcConflicts = plan.unimported.filter((u) => u.name === "svc");
    expect(svcConflicts).toHaveLength(2);
    expect(svcConflicts[0]?.reason).toMatch(/conflicting/i);

    // alpha and beta each get distinct variables for API_KEY
    const alpha = plan.imports.find((i) => i.name === "alpha");
    const beta = plan.imports.find((i) => i.name === "beta");
    expect(alpha?.converted.env.API_KEY).toBe("${ALPHA_API_KEY}");
    expect(beta?.converted.env.API_KEY).toBe("${BETA_API_KEY}");

    // gamma avoids clashing with existing ${SHARED_TOKEN} in global config
    const gamma = plan.imports.find((i) => i.name === "gamma");
    expect(gamma?.converted.env.SHARED_TOKEN).toBe("${GAMMA_SHARED_TOKEN}");

    // No fake secret appears in any generated config, preview, or unimported reason
    const allText = [
      ...plan.configChanges.map((c) => c.after),
      ...plan.agentChanges.map((c) => c.preview ?? ""),
      ...plan.unimported.map((u) => u.reason),
    ].join("\n");
    for (const s of [secretOne, secretThree, secretAlpha, secretBeta, secretGamma]) {
      expect(allText).not.toContain(s);
    }
  });

  it("2. leaves disabled, tool-limited, tool_timeout_sec, and malformed servers untouched, and converts startup_timeout_sec to startTimeout ms", async () => {
    const home = await makeTempHome();

    await writeFile(
      join(home, ".claude.json"),
      JSON.stringify(
        {
          mcpServers: {
            "disabled-claude": { type: "stdio", command: "x", disabled: true },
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
        "[mcp_servers.disabled-codex]",
        'command = "x"',
        "enabled = false",
        "",
        "[mcp_servers.limited]",
        'command = "x"',
        'disabled_tools = ["delete_all"]',
        "",
        "[mcp_servers.tool-timeout]",
        'command = "x"',
        "tool_timeout_sec = 30",
        "",
        "[mcp_servers.bad-env-vars]",
        'command = "x"',
        'env_vars = "NOT_AN_ARRAY"',
        "",
        "[mcp_servers.slow-start]",
        'command = "x"',
        "startup_timeout_sec = 15",
        "",
      ].join("\n"),
    );

    const plan = await planSetup({ homeDir: home, env: { PATH: "" }, pkgVersion: "0.1.0" });

    expect(plan.imports.map((i) => i.name)).toEqual(["slow-start"]);
    expect(plan.imports[0]?.converted.startTimeout).toBe(15000);
    expect(plan.configChanges[0]?.after).toContain("startTimeout = 15000");

    expect(plan.unimported.find((u) => u.name === "disabled-claude")?.reason).toMatch(/disabled/i);
    expect(plan.unimported.find((u) => u.name === "disabled-codex")?.reason).toMatch(/disabled/i);
    expect(plan.unimported.find((u) => u.name === "limited")?.reason).toMatch(/disabled_tools/i);
    expect(plan.unimported.find((u) => u.name === "tool-timeout")?.reason).toMatch(
      /tool_timeout_sec/i,
    );
    expect(plan.unimported.find((u) => u.name === "bad-env-vars")?.reason).toMatch(/env_vars/i);
  });

  it("3. redacts NAME=value and --env=NAME=value args, and leaves inline shell secret assignments untouched without leaking", async () => {
    const home = await makeTempHome();
    const fakeDockerSecret = "FAKEsecret9";
    const fakeEnvFlagSecret = "FAKEenvflag8";
    const fakeShellSecret = "FAKEshell9";

    await writeFile(
      join(home, ".claude.json"),
      JSON.stringify(
        {
          mcpServers: {
            docker: {
              type: "stdio",
              command: "docker",
              args: [
                "run",
                "-e",
                `API_TOKEN=${fakeDockerSecret}`,
                `--env=DB_PASS=${fakeEnvFlagSecret}`,
                "-e",
                "PORT=8080",
                "img",
              ],
            },
            shell: {
              type: "stdio",
              command: "sh",
              args: ["-c", `API_KEY=${fakeShellSecret} npx x`],
            },
          },
        },
        null,
        2,
      ),
    );

    const plan = await planSetup({ homeDir: home, env: { PATH: "" }, pkgVersion: "0.1.0" });

    // docker imported with only secret values replaced; PORT=8080 kept
    const docker = plan.imports.find((i) => i.name === "docker");
    expect(docker).toBeDefined();
    expect(docker?.converted.args).toEqual([
      "run",
      "-e",
      "API_TOKEN=${API_TOKEN}",
      "--env=DB_PASS=${DB_PASS}",
      "-e",
      "PORT=8080",
      "img",
    ]);

    // shell left untouched with generic reason
    expect(plan.imports.find((i) => i.name === "shell")).toBeUndefined();
    const shellUnimported = plan.unimported.find((u) => u.name === "shell");
    expect(shellUnimported).toBeDefined();
    expect(shellUnimported?.reason).toMatch(/inline secret/i);

    // No fake secrets appear anywhere
    const allText = [
      ...plan.configChanges.map((c) => c.after),
      ...plan.agentChanges.map((c) => c.preview ?? ""),
      ...plan.unimported.map((u) => u.reason),
    ].join("\n");
    for (const s of [fakeDockerSecret, fakeEnvFlagSecret, fakeShellSecret]) {
      expect(allText).not.toContain(s);
    }
  });

  it("4. does not redact file paths or long npm package names, while still redacting known prefixes, secret flags, and URL credentials", () => {
    const converted = convertDiscoveredServer({
      name: "pkg-srv",
      harness: "claude-code",
      scope: "user",
      configPath: "/tmp/.claude.json",
      transport: "stdio",
      command: "npx",
      args: [
        "-y",
        "my-company-long-name-mcp-server2",
        "/Users/someone/projects/server1/index",
        "--token",
        "FAKE_FLAG_VAL",
        "ghp_FAKEgithubtoken12345",
      ],
      env: {},
      envVars: [],
    });

    expect(converted.args).toEqual([
      "-y",
      "my-company-long-name-mcp-server2",
      "/Users/someone/projects/server1/index",
      "--token",
      "${PKG_SRV_TOKEN}",
      "${PKG_SRV_SECRET}",
    ]);
  });

  it("5. preserves comments and blank line belonging to the next unrelated Codex table", async () => {
    const home = await makeTempHome();
    await mkdir(join(home, ".codex"), { recursive: true });
    await writeFile(
      join(home, ".codex", "config.toml"),
      [
        'model = "o3"',
        "",
        "[mcp_servers.chrome-devtools]",
        'command = "npx"',
        'args = ["-y", "chrome-devtools-mcp@latest"]',
        "",
        "# Keep this comment for profiles",
        "[profiles.fast]",
        'model = "o4-mini"',
        "",
      ].join("\n"),
    );

    const plan = await planSetup({ homeDir: home, env: { PATH: "" }, pkgVersion: "0.1.0" });
    const codexChange = plan.agentChanges.find(
      (c) => c.path === join(home, ".codex", "config.toml"),
    );
    expect(codexChange?.after).toContain(
      'model = "o3"\n\n# Keep this comment for profiles\n[profiles.fast]\nmodel = "o4-mini"',
    );
  });

  it("6. never leaks secrets in parse errors for broken TOML/JSON across setup, install, and add", async () => {
    const home = await makeTempHome();
    const fakeBrokenSecret = "FAKEbrokenSECRET777";

    // Broken Claude JSON with secret
    await writeFile(join(home, ".claude.json"), `{ "API_KEY": "${fakeBrokenSecret}" oops }`);

    // Broken Codex TOML with secret
    await mkdir(join(home, ".codex"), { recursive: true });
    await writeFile(
      join(home, ".codex", "config.toml"),
      `[mcp_servers.x]\nAPI_KEY = "${fakeBrokenSecret}" oops\n`,
    );

    // Broken simple-mcp global config with secret
    await mkdir(join(home, ".simple-mcp"), { recursive: true });
    await writeFile(
      join(home, ".simple-mcp", "config.toml"),
      `version = 1\nAPI_KEY = "${fakeBrokenSecret}" oops\n`,
    );

    // setup warnings must not leak the secret
    const plan = await planSetup({ homeDir: home, env: { PATH: "" }, pkgVersion: "0.1.0" });
    expect(plan.warnings).toHaveLength(2);
    const warningsText = plan.warnings.join("\n");
    expect(warningsText).toContain("not valid JSON");
    expect(warningsText).toContain("not valid TOML");
    expect(warningsText).not.toContain(fakeBrokenSecret);

    // install errors must not leak the secret
    let claudeInstallErr = "";
    try {
      await planInstall({ harness: "claude-code", homeDir: home, env: { PATH: "" } });
    } catch (err) {
      claudeInstallErr = err instanceof Error ? err.message : String(err);
    }
    expect(claudeInstallErr).toContain("not valid JSON");
    expect(claudeInstallErr).not.toContain(fakeBrokenSecret);

    let codexInstallErr = "";
    try {
      await planInstall({ harness: "codex", homeDir: home, env: { PATH: "" } });
    } catch (err) {
      codexInstallErr = err instanceof Error ? err.message : String(err);
    }
    expect(codexInstallErr).toContain("not valid TOML");
    expect(codexInstallErr).not.toContain(fakeBrokenSecret);

    // add error must not leak the secret
    let addErr = "";
    try {
      await planAddServer({
        name: "demo",
        command: "demo",
        args: [],
        global: true,
        env: { SIMPLE_MCP_HOME: home },
      });
    } catch (err) {
      addErr = err instanceof Error ? err.message : String(err);
    }
    expect(addErr).toContain("not valid TOML");
    expect(addErr).not.toContain(fakeBrokenSecret);
  });

  it("imports shared chrome-devtools and tilt (TILT_PORT=10350) across Claude Code and Codex plus folder-specific firefox, and is idempotent", async () => {
    const home = await makeTempHome();
    const repoDir = join(home, "repos", "web");
    await mkdir(join(repoDir, ".git"), { recursive: true });

    await writeFile(
      join(home, ".claude.json"),
      JSON.stringify(
        {
          mcpServers: {
            "chrome-devtools": {
              type: "stdio",
              command: "npx",
              args: ["-y", "chrome-devtools-mcp@latest", "--autoConnect", "--no-usage-statistics"],
            },
            tilt: {
              type: "stdio",
              command: "npx",
              args: ["-y", "@0xbigboss/tilt-mcp"],
              env: { TILT_PORT: "10350" },
            },
          },
          projects: {
            [repoDir]: {
              mcpServers: {
                firefox: {
                  type: "stdio",
                  command: "npx",
                  args: ["-y", "firefox-devtools-mcp"],
                },
              },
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
        'args = ["-y", "chrome-devtools-mcp@latest", "--autoConnect", "--no-usage-statistics"]',
        "",
        "[mcp_servers.tilt]",
        'command = "npx"',
        'args = ["-y", "@0xbigboss/tilt-mcp"]',
        "",
        "[mcp_servers.tilt.env]",
        'TILT_PORT = "10350"',
        "",
      ].join("\n"),
    );

    const plan = await planSetup({
      homeDir: home,
      env: { PATH: "" },
      folderPlacements: { [folderServerKey(repoDir, "firefox")]: "repo" },
      pkgVersion: "0.1.0",
    });

    expect(plan.unimported).toEqual([]);
    expect(plan.imports.map((i) => i.name).sort()).toEqual(["chrome-devtools", "firefox", "tilt"]);
    const tilt = plan.imports.find((i) => i.name === "tilt");
    expect(tilt?.converted.env.TILT_PORT).toBe("10350");

    // Global config: global header, no starter examples, described servers and profiles,
    // an `imported` profile, and the literal port as a declared setting with that default.
    const globalChange = plan.configChanges.find(
      (c) =>
        c.path.endsWith(join(".simple-mcp", "config.toml")) &&
        c.path.startsWith(join(home, ".simple-mcp")),
    );
    const globalToml = globalChange?.after ?? "";
    expect(globalToml).toContain("simple-mcp global configuration");
    expect(globalToml).not.toContain("Commit this file");
    expect(globalToml).not.toContain("# Example:");
    expect(globalToml).toContain('description = "Chrome browser automation and debugging"');
    expect(globalToml).toContain('default = "imported"');
    expect(globalToml).toContain(
      'description = "As configured in Claude Code and Codex before simple-mcp setup"',
    );
    expect(globalToml).toContain(
      '[servers.tilt.settings.port]\ndescription = "Sets TILT_PORT. Override with the TILT_PORT environment variable or at runtime."\nenv = "TILT_PORT"\ndefault = "10350"',
    );
    expect(globalToml).toContain('TILT_PORT = "${settings.port}"');
    // Codex passes TILT_PORT through so the setting can be overridden from the shell
    const codexChange = plan.agentChanges.find((c) => c.path.endsWith("config.toml"));
    expect(codexChange?.after).toContain('env_vars = ["TILT_PORT"]');

    await applySetupPlan(plan);

    const secondPlan = await planSetup({
      homeDir: home,
      env: { PATH: "" },
      pkgVersion: "0.1.0",
    });
    expect(secondPlan.configChanges).toEqual([]);
    expect(secondPlan.agentChanges).toEqual([]);
  });

  it("opens with a plain summary, skips stale folders without asking, and --yes matches pressing Enter", async () => {
    async function makeFixture(): Promise<string> {
      const home = await makeTempHome();
      const repo = join(home, "code", "app");
      await mkdir(join(repo, ".git"), { recursive: true });
      await mkdir(join(home, ".claude"), { recursive: true });
      const chrome = ["-y", "chrome-devtools-mcp@latest", "--autoConnect"];
      await writeFile(
        join(home, ".claude.json"),
        JSON.stringify({
          mcpServers: { "chrome-devtools": { type: "stdio", command: "npx", args: chrome } },
          projects: {
            [join(home, "gone")]: {
              mcpServers: { tilt: { type: "stdio", command: "npx", args: ["-y", "tilt-x"] } },
            },
            [join(home, ".claude")]: {
              mcpServers: { firefox: { type: "stdio", command: "npx", args: ["-y", "ff"] } },
            },
            [repo]: {
              mcpServers: { playwright: { type: "stdio", command: "npx", args: ["-y", "pw"] } },
            },
          },
        }),
      );
      await mkdir(join(home, ".codex"), { recursive: true });
      await writeFile(
        join(home, ".codex", "config.toml"),
        `[mcp_servers.chrome-devtools]\ncommand = "npx"\nargs = ${JSON.stringify(chrome)}\n`,
      );
      return home;
    }

    async function drive(home: string, answers: string[] | "yes"): Promise<string> {
      const input = new PassThrough();
      const queue = answers === "yes" ? [] : [...answers];
      let text = "";
      const output = new Writable({
        write(chunk, _enc, cb) {
          const s = chunk.toString();
          text += s;
          if (/\] $|\]: $/.test(s)) {
            const next = queue.shift() ?? "";
            setImmediate(() => input.write(`${next}\n`));
          }
          cb();
        },
      });
      const code = await runSetupCli({
        homeDir: home,
        env: { PATH: "", SIMPLE_MCP_HOME: home },
        agents: "claude-code,codex",
        isTTY: true,
        input,
        output,
        ...(answers === "yes" ? { yes: true } : {}),
      });
      expect(code).toBe(0);
      return text.replaceAll(home, "~");
    }

    const interactiveHome = await makeFixture();
    // firefox (not in a git repo) offers no [r]epo; Enter skips it and playwright, then
    // Enter keeps the suggested description, then confirm.
    const interactive = await drive(interactiveHome, ["", "", "", "y"]);
    const summaryEnd = interactive.indexOf("Backups:");
    expect(summaryEnd).toBeGreaterThan(0);
    expect(interactive.indexOf("[g]lobal")).toBeGreaterThan(summaryEnd);
    expect(interactive).toContain("Found 4 MCP servers in Claude Code and Codex.");
    expect(interactive).toContain("Import 1 into ~/.simple-mcp/config.toml:");
    expect(interactive).toContain("chrome-devtools: same in Claude Code and Codex, imported once");
    expect(interactive).toContain("tilt: folder-specific for ~/gone, folder deleted (stale)");
    expect(interactive).toContain('under projects["<folder>"] in ~/.claude.json');
    expect(interactive).toContain("each end up with one simple-mcp entry");
    expect(interactive).not.toMatch(/tilt \(~\/gone/); // no prompt for the stale server
    expect(interactive).toMatch(/firefox \(~\/\.claude; npx -y ff\): \[g\]lobal or \[s\]kip\?/);
    expect(interactive).toMatch(
      /playwright \(~\/code\/app; npx -y pw\): \[g\]lobal, \[r\]epo, or \[s\]kip\?/,
    );

    const yesHome = await makeFixture();
    await drive(yesHome, "yes");
    const read = (h: string) => readFile(join(h, ".simple-mcp", "config.toml"), "utf8");
    expect(await read(yesHome)).toBe(await read(interactiveHome));

    const plan = await planSetup({ homeDir: yesHome, env: { PATH: "" } });
    expect(formatSetupSummary(plan)).toContain("Backups: ~/.simple-mcp/backups/<timestamp>/");
  });

  it("init writes a global header for the global config and the repo header otherwise", async () => {
    const { initConfigFile } = await import("../src/config/init.js");
    const home = await makeTempHome();
    await initConfigFile(join(home, "g.toml"), "global");
    await initConfigFile(join(home, "r.toml"));
    const g = await readFile(join(home, "g.toml"), "utf8");
    const r = await readFile(join(home, "r.toml"), "utf8");
    expect(g).toContain("simple-mcp global configuration");
    expect(g).not.toContain("Commit this file");
    expect(r).toContain("Commit this file to the repository root");
    expect(g).toContain("# Example:");
  });
});
