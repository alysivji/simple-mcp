import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ServerConfig } from "../src/config/config.js";
import { createServerSupervisor, type ServerSupervisor } from "../src/proxy/supervisor.js";
import { isPidAlive } from "../src/runtime/sessions.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const profileFixture = join(root, "test/fixtures/profile-server.ts");

function makeProfile(profileId: string, ...flags: string[]) {
  return {
    command: process.execPath,
    args: [profileFixture, profileId, ...flags],
    agentSelectable: true,
  };
}

function toolText(res: unknown): string {
  const content = (res as { content?: { type: string; text?: string }[] }).content;
  return content?.[0]?.text ?? "";
}

describe("server supervisor", () => {
  let dir: string;
  const supervisors: ServerSupervisor[] = [];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "smcp-sup-"));
    process.env.SIMPLE_MCP_CACHE_DIR = join(dir, "cache");
  });

  afterEach(async () => {
    while (supervisors.length > 0) {
      const sup = supervisors.pop();
      await sup?.close().catch(() => {});
    }
    await rm(dir, { recursive: true, force: true });
  });

  it("handles crash during an in-flight call and restarts on the next call after backoff", async () => {
    let clock = 10_000;
    const config: ServerConfig = {
      default: "a",
      profiles: {
        a: makeProfile("A", "--crash-after=2"),
      },
    };
    const sup = createServerSupervisor("fx", config, {
      now: () => clock,
      shutdownGraceMs: 150,
    });
    supervisors.push(sup);

    // First call succeeds and gives us the initial PID.
    const pid1 = Number(toolText(await sup.callTool("pid", {})));
    expect(pid1).toBeGreaterThan(0);
    expect(sup.status().state).toBe("ready");

    // Second call triggers a crash mid-call.
    await expect(sup.callTool("whoami", {})).rejects.toThrow();
    expect(sup.status().state).toBe("failed");
    expect(sup.status().restarts).toBe(1);
    expect(sup.status().summary).toMatch(/^failed:.*\(1 restart\)$/);

    // During 500ms backoff, calls fail fast without spawning.
    await expect(sup.callTool("whoami", {})).rejects.toThrow(/fx is restarting, retry in 1s/);

    // Advance clock past backoff; next call restarts with a new PID.
    clock += 500;
    const pid2 = Number(toolText(await sup.callTool("pid", {})));
    expect(pid2).toBeGreaterThan(0);
    expect(pid2).not.toBe(pid1);
    expect(sup.status().state).toBe("ready");
  });

  it("applies exponential backoff (0.5s, 1s, 2s...) and resets after a successful call", async () => {
    let clock = 10_000;
    const config: ServerConfig = {
      default: "bad",
      profiles: {
        bad: makeProfile("BAD", "--fail"),
        good: makeProfile("GOOD"),
      },
    };
    const sup = createServerSupervisor("fx", config, {
      now: () => clock,
      shutdownGraceMs: 150,
    });
    supervisors.push(sup);

    // Failure 1 -> 500ms backoff
    await expect(sup.callTool("whoami", {})).rejects.toThrow();
    expect(sup.status().state).toBe("failed");
    expect(sup.status().restarts).toBe(1);
    clock += 400;
    await expect(sup.callTool("whoami", {})).rejects.toThrow(/fx is restarting, retry in 1s/);

    // Failure 2 -> 1000ms backoff
    clock += 100;
    await expect(sup.callTool("whoami", {})).rejects.toThrow();
    expect(sup.status().restarts).toBe(2);
    expect(sup.status().summary).toMatch(/^failed:.*\(2 restarts\)$/);
    clock += 900;
    await expect(sup.callTool("whoami", {})).rejects.toThrow(/fx is restarting, retry in 1s/);

    // Failure 3 -> 2000ms backoff
    clock += 100;
    await expect(sup.callTool("whoami", {})).rejects.toThrow();
    expect(sup.status().restarts).toBe(3);
    clock += 1500;
    await expect(sup.callTool("whoami", {})).rejects.toThrow(/fx is restarting, retry in 1s/);

    // Switching to a healthy profile clears backoff and succeeds.
    await sup.switchProfile("good");
    expect(toolText(await sup.callTool("whoami", {}))).toBe("GOOD");
    expect(sup.status().state).toBe("ready");
  });

  it("enforces startTimeout and kills a hanging upstream", async () => {
    const config: ServerConfig = {
      default: "hang",
      startTimeout: 250,
      profiles: {
        hang: makeProfile("HANG", "--hang-on-start"),
      },
    };
    const sup = createServerSupervisor("fx", config, { shutdownGraceMs: 150 });
    supervisors.push(sup);

    await expect(sup.callTool("whoami", {})).rejects.toThrow(/Start timed out after 250ms/);
    const st = sup.status();
    expect(st.state).toBe("failed");
    expect(st.reason).toContain("Start timed out");
  });

  it("shares a single start across concurrent calls during a restart", async () => {
    let clock = 10_000;
    const config: ServerConfig = {
      default: "a",
      profiles: {
        a: makeProfile("A", "--crash-after=4"),
      },
    };
    const sup = createServerSupervisor("fx", config, {
      now: () => clock,
      shutdownGraceMs: 150,
    });
    supervisors.push(sup);

    const pid1 = Number(toolText(await sup.callTool("pid", {})));
    await sup.callTool("whoami", {});
    await sup.callTool("whoami", {});
    await expect(sup.callTool("whoami", {})).rejects.toThrow();

    // Advance past backoff and fire 3 concurrent calls during restart.
    clock += 600;
    const [r1, r2, r3] = await Promise.all([
      sup.callTool("pid", {}),
      sup.callTool("pid", {}),
      sup.callTool("pid", {}),
    ]);
    const pid2 = Number(toolText(r1));
    expect(pid2).not.toBe(pid1);
    expect(toolText(r2)).toBe(String(pid2));
    expect(toolText(r3)).toBe(String(pid2));
  });

  it("handles a profile switch during a restart", async () => {
    let clock = 10_000;
    const config: ServerConfig = {
      default: "a",
      profiles: {
        a: makeProfile("A", "--crash-after=2"),
        b: makeProfile("B"),
      },
    };
    const sup = createServerSupervisor("fx", config, {
      now: () => clock,
      shutdownGraceMs: 150,
    });
    supervisors.push(sup);

    await sup.callTool("whoami", {});
    await expect(sup.callTool("whoami", {})).rejects.toThrow();

    // Advance past backoff, trigger a restart and a concurrent switch to B.
    clock += 600;
    const restartCall = sup.callTool("whoami", {});
    const switchCall = sup.switchProfile("b");
    const [, switched] = await Promise.all([restartCall, switchCall]);
    expect(switched).toEqual({ from: "a", to: "b" });
    expect(toolText(await sup.callTool("whoami", {}))).toBe("B");
  });

  it("stops an idle upstream after idleTimeout and cold-starts on the next call", async () => {
    const config: ServerConfig = {
      default: "a",
      idleTimeout: 200,
      profiles: {
        a: makeProfile("A"),
      },
    };
    const sup = createServerSupervisor("fx", config, { shutdownGraceMs: 150 });
    supervisors.push(sup);

    const pid1 = Number(toolText(await sup.callTool("pid", {})));
    expect(isPidAlive(pid1)).toBe(true);
    expect(sup.status().state).toBe("ready");

    await expect.poll(() => sup.status().state, { timeout: 2000 }).toBe("stopped");
    expect(isPidAlive(pid1)).toBe(false);

    const pid2 = Number(toolText(await sup.callTool("pid", {})));
    expect(pid2).not.toBe(pid1);
    expect(sup.status().state).toBe("ready");
  });

  it("kills a stubborn child that ignores SIGTERM via SIGKILL", async () => {
    const config: ServerConfig = {
      default: "stubborn",
      profiles: {
        stubborn: makeProfile("STUBBORN", "--ignore-sigterm"),
      },
    };
    const sup = createServerSupervisor("fx", config, { shutdownGraceMs: 150 });
    supervisors.push(sup);

    const pid = Number(toolText(await sup.callTool("pid", {})));
    expect(isPidAlive(pid)).toBe(true);

    const start = Date.now();
    await sup.close();
    const elapsed = Date.now() - start;

    expect(isPidAlive(pid)).toBe(false);
    expect(elapsed).toBeLessThan(2000);
  });

  it("leaves no orphaned grandchildren on close", async () => {
    const gcPidFile = join(dir, "grandchild.pid");
    const config: ServerConfig = {
      default: "a",
      profiles: {
        a: makeProfile("A", `--spawn-grandchild=${gcPidFile}`),
      },
    };
    const sup = createServerSupervisor("fx", config, { shutdownGraceMs: 150 });
    supervisors.push(sup);

    const childPid = Number(toolText(await sup.callTool("pid", {})));
    const gcPid = Number((await readFile(gcPidFile, "utf8")).trim());

    expect(isPidAlive(childPid)).toBe(true);
    expect(isPidAlive(gcPid)).toBe(true);

    await sup.close();

    expect(isPidAlive(childPid)).toBe(false);
    expect(isPidAlive(gcPid)).toBe(false);
  });
});
