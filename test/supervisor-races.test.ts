import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ServerConfig } from "../src/config/config.js";
import { createServerSupervisor } from "../src/proxy/supervisor.js";
import { isPidAlive } from "../src/runtime/sessions.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const profileFixture = join(root, "test/fixtures/profile-server.ts");

function makeProfile(profileId: string, ...flags: string[]): ServerConfig["profiles"][string] {
  return {
    command: process.execPath,
    args: [profileFixture, profileId, ...flags],
    agentSelectable: true,
  };
}

// Races between concurrent supervisor operations. See ADR 004.
// Both are known bugs in the current supervisor and are marked `it.fails`;
// flip them to `it` when the actor-based supervisor lands.
describe("supervisor races", () => {
  let dir: string;
  const leaked: number[] = [];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "smcp-race-"));
    process.env.SIMPLE_MCP_CACHE_DIR = join(dir, "cache");
  });

  afterEach(async () => {
    for (const pid of leaked.splice(0)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    await rm(dir, { recursive: true, force: true });
  });

  it.fails("close() during an in-progress switch does not leak the new upstream", async () => {
    const gcFile = join(dir, "b-grandchild.pid");
    const sup = createServerSupervisor(
      "fx",
      {
        default: "a",
        profiles: { a: makeProfile("A"), b: makeProfile("B", `--spawn-grandchild=${gcFile}`) },
      },
      { shutdownGraceMs: 150 },
    );
    await sup.callTool("pid", {}); // a is running, so switch must spawn b

    const switching = sup.switchProfile("b"); // awaits startProfile("b")
    // Let the switch get past its queue and into startProfile("b") (spawn + MCP
    // initialize takes far longer than 20ms), then close mid-start.
    await new Promise((r) => setTimeout(r, 20));
    const closing = sup.close();
    await Promise.allSettled([switching, closing]);

    const gcPid = Number(await readFile(gcFile, "utf8"));
    leaked.push(gcPid);
    expect(sup.status().state).toBe("stopped");
    await expect.poll(() => isPidAlive(gcPid), { timeout: 2000 }).toBe(false);
  });

  it.fails("a switch requested right after close() is rejected", async () => {
    const sup = createServerSupervisor("fx", {
      default: "a",
      profiles: { a: makeProfile("A"), b: makeProfile("B") },
    });
    const closing = sup.close();
    await expect(sup.switchProfile("b")).rejects.toThrow(/closed/);
    await closing;
    expect(sup.status().active).toBe("a");
  });
});
