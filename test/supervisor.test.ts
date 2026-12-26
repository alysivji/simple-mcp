import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ProcessCleanup, ServerConfig } from "../src/config/config.js";
import { createServerSupervisor, type ServerSupervisor } from "../src/proxy/supervisor.js";
import { reapTrackedProcesses, signalVerifiedProcesses } from "../src/proxy/upstream.js";
import { isPidAlive } from "../src/runtime/sessions.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const profileFixture = join(root, "test/fixtures/profile-server.ts");

function makeProfile(profileId: string, ...flags: string[]): ServerConfig["profiles"][string] {
  return {
    command: process.execPath,
    args: [profileFixture, profileId, ...flags],
    agentSelectable: true,
    processCleanup: "tree",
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

  it("cleans up grandchildren after a crash in tree mode", async () => {
    const gcPidFile = join(dir, "grandchild-crash-tree.pid");
    const config: ServerConfig = {
      default: "a",
      profiles: {
        a: makeProfile("A", `--spawn-grandchild=${gcPidFile}`, "--crash-after=2"),
      },
    };
    const sup = createServerSupervisor("fx", config, { shutdownGraceMs: 150 });
    supervisors.push(sup);

    const childPid = Number(toolText(await sup.callTool("pid", {})));
    const gcPid = Number((await readFile(gcPidFile, "utf8")).trim());

    expect(isPidAlive(childPid)).toBe(true);
    expect(isPidAlive(gcPid)).toBe(true);

    // Second call crashes the upstream; tracked grandchild must be cleaned up.
    await expect(sup.callTool("whoami", {})).rejects.toThrow();
    await expect.poll(() => isPidAlive(gcPid), { timeout: 2000 }).toBe(false);
    expect(isPidAlive(childPid)).toBe(false);
  });

  it("leaves grandchildren running on close and crash in child mode", async () => {
    const cleanup = (pid: number) => {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already exited.
      }
    };

    // 1. Close in child mode
    const gcCloseFile = join(dir, "grandchild-child-close.pid");
    const closeConfig: ServerConfig = {
      default: "a",
      profiles: {
        a: {
          ...makeProfile("A", `--spawn-grandchild=${gcCloseFile}`),
          processCleanup: "child" as ProcessCleanup,
        },
      },
    };
    const supClose = createServerSupervisor("fx", closeConfig, { shutdownGraceMs: 150 });
    supervisors.push(supClose);

    const childPid1 = Number(toolText(await supClose.callTool("pid", {})));
    const gcPid1 = Number((await readFile(gcCloseFile, "utf8")).trim());
    try {
      expect(isPidAlive(childPid1)).toBe(true);
      expect(isPidAlive(gcPid1)).toBe(true);

      await supClose.close();

      expect(isPidAlive(childPid1)).toBe(false);
      expect(isPidAlive(gcPid1)).toBe(true);
    } finally {
      cleanup(gcPid1);
    }

    // 2. Crash in child mode
    const gcCrashFile = join(dir, "grandchild-child-crash.pid");
    const crashConfig: ServerConfig = {
      default: "a",
      profiles: {
        a: {
          ...makeProfile("A", `--spawn-grandchild=${gcCrashFile}`, "--crash-after=2"),
          processCleanup: "child" as ProcessCleanup,
        },
      },
    };
    const supCrash = createServerSupervisor("fx", crashConfig, { shutdownGraceMs: 150 });
    supervisors.push(supCrash);

    const childPid2 = Number(toolText(await supCrash.callTool("pid", {})));
    const gcPid2 = Number((await readFile(gcCrashFile, "utf8")).trim());
    try {
      expect(isPidAlive(childPid2)).toBe(true);
      expect(isPidAlive(gcPid2)).toBe(true);

      await expect(supCrash.callTool("whoami", {})).rejects.toThrow();
      await expect.poll(() => isPidAlive(childPid2), { timeout: 2000 }).toBe(false);
      // Give crash handler a moment to run, then verify grandchild was NOT signaled.
      await new Promise((r) => setTimeout(r, 150));
      expect(isPidAlive(gcPid2)).toBe(true);
    } finally {
      cleanup(gcPid2);
    }
  });

  it("never signals a reused or mismatched PID when start time differs", async () => {
    const signaled: { pid: number; signal: NodeJS.Signals }[] = [];
    const lookupStartTime = async (pid: number): Promise<string | null> => {
      if (pid === 101) return "Fri Dec 25 22:00:00 2026"; // matches
      if (pid === 202) return "Fri Dec 25 22:05:00 2026"; // PID reused (different start time)
      return null; // exited
    };
    const kill = (pid: number, signal: NodeJS.Signals) => {
      signaled.push({ pid, signal });
    };

    const tracked = [
      { pid: 101, startTime: "Fri Dec 25 22:00:00 2026" },
      { pid: 202, startTime: "Fri Dec 25 21:00:00 2026" },
      { pid: 303, startTime: "Fri Dec 25 21:00:00 2026" },
    ];

    const verified = await signalVerifiedProcesses(tracked, "SIGTERM", { lookupStartTime, kill });
    expect(verified).toEqual([{ pid: 101, startTime: "Fri Dec 25 22:00:00 2026" }]);
    expect(signaled).toEqual([{ pid: 101, signal: "SIGTERM" }]);

    // Also verify reapTrackedProcesses skips mismatched PIDs completely.
    const reaped: { pid: number; signal: NodeJS.Signals }[] = [];
    await reapTrackedProcesses([{ pid: 202, startTime: "Fri Dec 25 21:00:00 2026" }], 50, {
      lookupStartTime,
      kill: (pid, signal) => reaped.push({ pid, signal }),
    });
    expect(reaped).toEqual([]);
  });

  it("honors a longer per-profile shutdownGraceMs before SIGKILL", async () => {
    const config: ServerConfig = {
      default: "stubborn",
      profiles: {
        stubborn: {
          ...makeProfile("STUBBORN", "--ignore-sigterm"),
          shutdownGraceMs: 600,
        },
      },
    };
    const sup = createServerSupervisor("fx", config, { shutdownGraceMs: 100 });
    supervisors.push(sup);

    const pid = Number(toolText(await sup.callTool("pid", {})));
    expect(isPidAlive(pid)).toBe(true);

    const start = Date.now();
    await sup.close();
    const elapsed = Date.now() - start;

    expect(isPidAlive(pid)).toBe(false);
    // Must wait at least the profile's 600ms grace period before SIGKILL.
    expect(elapsed).toBeGreaterThanOrEqual(550);
  });
});
