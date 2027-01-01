import { execFile } from "node:child_process";
import { access, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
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

async function connectServe(...serveArgs: string[]): Promise<Client> {
  const client = new Client({ name: "shutdown-test", version: "0.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [bin, "serve", ...serveArgs, "--config", configPath],
      env,
      stderr: "ignore",
    }),
  );
  openClients.push(client);
  return client;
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
    const client1 = await connectServe();
    const client2 = await connectServe();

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
      .poll(async () => {
        sessions = await listSessionsCli();
        return (
          sessions.length === 2 &&
          sessions.every((s) => (s.trackedUpstreams?.fx?.processes.length ?? 0) > 0)
        );
      })
      .toBe(true);

    const [target, survivor] = sessions;
    expect(target).toBeDefined();
    expect(survivor).toBeDefined();
    if (!target || !survivor) return;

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
  });

  it("shuts down a single-server session gracefully", async () => {
    const client = await connectServe("fx");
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
