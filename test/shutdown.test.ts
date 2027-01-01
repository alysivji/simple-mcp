import { execFile } from "node:child_process";
import { access, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import { stringify as stringifyToml } from "smol-toml";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isPidAlive, type SessionRecord } from "../src/runtime/sessions.js";
import { fixtureArgs } from "./fixtures/node-args.js";

const run = promisify(execFile);
const root = fileURLToPath(new URL("..", import.meta.url));
const bin = join(root, "dist/cli/main.js");
const fixture = join(root, "test/fixtures/profile-server.ts");

const fixtureProfile = (...args: string[]) => ({
  command: process.execPath,
  args: fixtureArgs(fixture, ...args),
});

function hangingProfile(pidFile: string) {
  return {
    command: process.execPath,
    args: [
      "--input-type=module",
      "-e",
      `
        import { spawn } from "node:child_process";
        import { writeFileSync } from "node:fs";
        const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)"], {
          stdio: "ignore",
        });
        writeFileSync(process.argv[1], JSON.stringify([process.pid, child.pid]));
        process.on("SIGTERM", () => {});
        setInterval(() => {}, 60000);
      `,
      pidFile,
    ],
  };
}

async function waitForProcessTree(pidFile: string): Promise<number[]> {
  let pids: number[] = [];
  await expect
    .poll(
      async () => {
        pids = await readFile(pidFile, "utf8")
          .then((raw) => JSON.parse(raw) as number[])
          .catch(() => []);
        return pids.length === 2 && pids.every(isPidAlive);
      },
      { timeout: 5_000 },
    )
    .toBe(true);
  return pids;
}

function cleanUpProcesses(pids: number[]) {
  for (const pid of pids.filter(isPidAlive)) process.kill(pid, "SIGKILL");
}

let dir: string;
let runtimeDir: string;
let configPath: string;
let env: Record<string, string>;
const openClients: Client[] = [];

const cli = (...args: string[]) => run(process.execPath, [bin, ...args], { env });

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function connectServe(...serveArgs: string[]) {
  const client = new Client({ name: "shutdown-test", version: "0.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bin, "serve", ...serveArgs, "--config", configPath],
    env,
    stderr: "ignore",
  });
  openClients.push(client);
  await client.connect(transport);
  return { client, pid: transport.pid };
}

async function listSessionsCli(): Promise<SessionRecord[]> {
  const { stdout } = await cli("sessions");
  return JSON.parse(stdout) as SessionRecord[];
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "smcp-shutdown-"));
  runtimeDir = join(dir, "run");
  configPath = join(dir, "config.toml");
  env = {
    ...getDefaultEnvironment(),
    SIMPLE_MCP_HOME: process.env.SIMPLE_MCP_HOME as string,
    SIMPLE_MCP_RUNTIME_DIR: runtimeDir,
    SIMPLE_MCP_CACHE_DIR: join(dir, "cache"),
  };
  const config = {
    version: 1,
    servers: {
      fx: {
        default: "a",
        profiles: {
          a: fixtureProfile("A"),
        },
      },
    },
  };
  await writeFile(configPath, stringifyToml(config));
});

afterEach(async () => {
  while (openClients.length > 0) {
    const c = openClients.pop();
    await c?.close().catch(() => {});
  }
  await rm(dir, { recursive: true, force: true });
});

describe("simple-mcp shutdown", () => {
  it("shuts down one gateway session, reaps its upstreams and files, and leaves the other session serving", async () => {
    await cli("index", "--config", configPath);
    const { client: client1, pid: pid1 } = await connectServe();
    const { client: client2, pid: pid2 } = await connectServe();

    // Call a tool on both gateway sessions so each starts an owned upstream process.
    const res1 = (await client1.callTool({
      name: "call_tool",
      arguments: { name: "fx.whoami", arguments: {} },
    })) as { content: { text: string }[] };
    expect(res1.content[0]?.text).toBe("A");

    const res2 = (await client2.callTool({
      name: "call_tool",
      arguments: { name: "fx.whoami", arguments: {} },
    })) as { content: { text: string }[] };
    expect(res2.content[0]?.text).toBe("A");

    // Wait until both sessions record their tracked upstream PIDs.
    let sessions: SessionRecord[] = [];
    await expect
      .poll(
        async () => {
          sessions = await listSessionsCli();
          return (
            sessions.length === 2 &&
            sessions.every((s) => (s.trackedUpstreams?.fx?.processes.length ?? 0) > 0)
          );
        },
        { timeout: 5_000 },
      )
      .toBe(true);

    const target = sessions.find((session) => session.pid === pid1);
    const survivor = sessions.find((session) => session.pid === pid2);
    if (!target || !survivor) throw new Error("Could not associate clients with session records");

    const targetUpstreamPids = target.trackedUpstreams?.fx?.processes.map((p) => p.pid) ?? [];
    expect(targetUpstreamPids.length).toBeGreaterThan(0);
    for (const pid of targetUpstreamPids) {
      expect(isPidAlive(pid)).toBe(true);
    }

    // Shut down the first session and verify the CLI receives the acknowledgment.
    const { stdout } = await cli("shutdown", "--session", target.id);
    expect(JSON.parse(stdout)).toEqual({ session: target.id, shuttingDown: true });

    // Target session process, its upstream processes, and its session files should all be gone.
    await expect.poll(() => isPidAlive(target.pid)).toBe(false);
    for (const pid of targetUpstreamPids) {
      await expect.poll(() => isPidAlive(pid)).toBe(false);
    }
    const targetMetaPath = join(runtimeDir, `session-${target.id}.json`);
    await expect.poll(() => exists(targetMetaPath)).toBe(false);
    await expect.poll(() => exists(target.socketPath)).toBe(false);

    // Only the survivor session remains.
    const remaining = await listSessionsCli();
    expect(remaining.map((s) => s.id)).toEqual([survivor.id]);

    // Confirm the surviving session can still serve a tool call.
    const afterRes = (await client2.callTool({
      name: "call_tool",
      arguments: { name: "fx.whoami", arguments: {} },
    })) as { content: { text: string }[] };
    expect(afterRes.content[0]?.text).toBe("A");
  }, 15_000);

  it("shuts down a single-server session gracefully", async () => {
    const { client } = await connectServe("fx");
    const res = (await client.callTool({ name: "whoami" })) as { content: { text: string }[] };
    expect(res.content[0]?.text).toBe("A");

    const sessions = await listSessionsCli();
    expect(sessions).toHaveLength(1);
    const target = sessions[0];
    if (!target) return;

    const { stdout } = await cli("shutdown", "--session", target.id);
    expect(JSON.parse(stdout)).toEqual({ session: target.id, shuttingDown: true });

    await expect.poll(() => isPidAlive(target.pid)).toBe(false);
    await expect.poll(() => exists(join(runtimeDir, `session-${target.id}.json`))).toBe(false);
    await expect.poll(() => exists(target.socketPath)).toBe(false);
    expect(await listSessionsCli()).toEqual([]);
  });

  it.each(["shutdown", "SIGKILL"])(
    "reaps a cold gateway's indexer and its child after %s during initialization",
    async (mode) => {
      const pidFile = join(dir, "indexer-pids.json");
      await writeFile(
        configPath,
        stringifyToml({
          version: 1,
          servers: { fx: { default: "a", profiles: { a: hangingProfile(pidFile) } } },
        }),
      );

      const { pid: servePid } = await connectServe();
      const indexerPids = await waitForProcessTree(pidFile);
      try {
        const target = (await listSessionsCli()).find((session) => session.pid === servePid);
        if (!target) throw new Error("Could not find the cold gateway session");

        if (mode === "SIGKILL") {
          await expect
            .poll(
              async () => {
                const session = (await listSessionsCli()).find(({ pid }) => pid === target.pid);
                return session?.trackedUpstreams?.fx?.processes.map(({ pid }) => pid) ?? [];
              },
              { timeout: 5_000 },
            )
            .toEqual(expect.arrayContaining(indexerPids));
          process.kill(target.pid, "SIGKILL");
          await expect.poll(() => isPidAlive(target.pid), { timeout: 5_000 }).toBe(false);
          expect(await listSessionsCli()).toEqual([]);
        } else {
          const { stdout } = await cli("shutdown", "--session", target.id);
          expect(JSON.parse(stdout)).toEqual({ session: target.id, shuttingDown: true });
          await expect.poll(() => isPidAlive(target.pid), { timeout: 5_000 }).toBe(false);
        }
        expect(indexerPids.filter(isPidAlive)).toEqual([]);
      } finally {
        cleanUpProcesses(indexerPids);
      }
    },
    15_000,
  );

  it("cancels an initializing replacement when a single-server session shuts down", async () => {
    const pidFile = join(dir, "replacement-pids.json");
    await writeFile(
      configPath,
      stringifyToml({
        version: 1,
        servers: {
          fx: {
            default: "a",
            profiles: { a: fixtureProfile("A"), b: hangingProfile(pidFile) },
          },
        },
      }),
    );
    const { pid: servePid } = await connectServe("fx");
    const target = (await listSessionsCli()).find((session) => session.pid === servePid);
    if (!target) throw new Error("Could not find the single-server session");
    const switching = cli("switch", "fx", "b", "--session", target.id).catch(() => undefined);
    const replacementPids = await waitForProcessTree(pidFile);
    try {
      const { stdout } = await cli("shutdown", "--session", target.id);
      expect(JSON.parse(stdout)).toEqual({ session: target.id, shuttingDown: true });
      await expect.poll(() => isPidAlive(target.pid), { timeout: 5_000 }).toBe(false);
      expect(replacementPids.filter(isPidAlive)).toEqual([]);
      await switching;
    } finally {
      cleanUpProcesses(replacementPids);
    }
  }, 15_000);

  it("waits for a supervisor removed by a concurrent gateway config reload", async () => {
    await writeFile(
      configPath,
      stringifyToml({
        version: 1,
        servers: {
          fx: {
            default: "a",
            shutdownGraceMs: 3_000,
            profiles: { a: fixtureProfile("A", "--ignore-sigterm") },
          },
        },
      }),
    );
    await cli("index", "--config", configPath);
    const { client, pid: servePid } = await connectServe();
    const result = (await client.callTool({
      name: "call_tool",
      arguments: { name: "fx.pid" },
    })) as { content: { text: string }[] };
    const upstreamPid = Number(result.content[0]?.text);
    expect(isPidAlive(upstreamPid)).toBe(true);
    try {
      const target = (await listSessionsCli()).find((session) => session.pid === servePid);
      if (!target) throw new Error("Could not find the gateway session");
      await writeFile(configPath, stringifyToml({ version: 1, servers: {} }));
      const reloading = client.callTool({ name: "status" }).catch(() => undefined);

      // When management status stops finding fx, reload has detached the supervisor.
      await expect
        .poll(
          async () => {
            return cli("status", "fx", "--session", target.id).then(
              () => "",
              (err: Error) => err.message,
            );
          },
          { timeout: 5_000 },
        )
        .toContain('Unknown server "fx"');
      expect(isPidAlive(upstreamPid)).toBe(true);

      const { stdout } = await cli("shutdown", "--session", target.id);
      expect(JSON.parse(stdout)).toEqual({ session: target.id, shuttingDown: true });
      await expect.poll(() => isPidAlive(target.pid), { timeout: 10_000 }).toBe(false);
      expect(isPidAlive(upstreamPid)).toBe(false);
      await reloading;
    } finally {
      cleanUpProcesses([upstreamPid]);
    }
  }, 25_000);

  it("returns a clear error for an unknown or stale session ID", async () => {
    await expect(cli("shutdown", "--session", "doesnotexist")).rejects.toThrow(
      /No running simple-mcp session found matching "doesnotexist"/,
    );

    // Create a stale session record pointing to a dead PID.
    const staleId = "dead01";
    const staleMeta = join(runtimeDir, `session-${staleId}.json`);
    const staleSock = join(runtimeDir, `session-${staleId}.sock`);
    await rm(runtimeDir, { recursive: true, force: true });
    const { mkdir } = await import("node:fs/promises");
    await mkdir(runtimeDir, { recursive: true });
    await writeFile(
      staleMeta,
      JSON.stringify({
        id: staleId,
        pid: 999999,
        cwd: dir,
        mode: "gateway",
        startedAt: new Date().toISOString(),
        socketPath: staleSock,
      }),
    );
    await writeFile(staleSock, "");

    await expect(cli("shutdown", "--session", staleId)).rejects.toThrow(
      /No running simple-mcp session found matching "dead01"/,
    );

    // Stale files should have been pruned during lookup.
    expect(await readdir(runtimeDir)).toEqual([]);
  });
});
