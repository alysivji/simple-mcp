import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { stringify as stringifyToml } from "smol-toml";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

const run = promisify(execFile);
const root = fileURLToPath(new URL("..", import.meta.url));
const bin = join(root, "dist/cli/main.js");
const fixture = join(root, "test/fixtures/profile-server.ts");

import { fixtureArgs } from "./fixtures/node-args.js";

const fixtureProfile = (...args: string[]) => ({
  command: process.execPath,
  args: fixtureArgs(fixture, ...args),
});

let dir: string;
let env: Record<string, string>;
let client: Client;

const cli = (...args: string[]) => run(process.execPath, [bin, ...args], { env });
const whoami = async (tool = "whoami") => {
  const res = (await client.callTool({ name: tool })) as { content: { text: string }[] };
  return res.content[0]?.text;
};

beforeAll(() => run("npm", ["run", "build"], { cwd: root }), 60_000);

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "smcp-"));
  env = { ...getDefaultEnvironment(), SIMPLE_MCP_RUNTIME_DIR: join(dir, "run") };
  const config = {
    version: 1,
    servers: {
      fx: {
        default: "a",
        profiles: {
          a: fixtureProfile("A"),
          b: fixtureProfile("B"),
          broken: fixtureProfile("X", "--fail"),
        },
      },
    },
  };
  await writeFile(join(dir, "config.toml"), stringifyToml(config));
  client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [bin, "serve", "fx", "--config", join(dir, "config.toml")],
      env,
      stderr: "ignore",
    }),
  );
});

afterEach(async () => {
  await client.close();
  await rm(dir, { recursive: true, force: true });
});

describe("profile switching through the proxy", () => {
  it("routes to the new profile without reconnecting the client", async () => {
    let listChanged = 0;
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      listChanged++;
    });
    expect(client.getServerVersion()?.name).toBe("fx");
    expect(await whoami()).toBe("A");

    const { stdout } = await cli("switch", "fx", "b");
    expect(JSON.parse(stdout)).toEqual({ from: "a", to: "b" });
    expect(await whoami()).toBe("B");
    expect(JSON.parse((await cli("status", "fx")).stdout).active).toBe("b");
    await expect.poll(() => listChanged).toBeGreaterThan(0);
  });

  it("keeps the old profile when the new one fails to start", async () => {
    await expect(cli("switch", "fx", "broken")).rejects.toThrow();
    await expect(cli("switch", "fx", "nope")).rejects.toThrow(/Unknown profile/);
    expect(await whoami()).toBe("A");
  });

  it("finishes an in-flight call on the profile it started on", async () => {
    const slow = whoami("slow");
    await new Promise((r) => setTimeout(r, 100));
    await cli("switch", "fx", "b");
    expect(await slow).toBe("A");
    expect(await whoami()).toBe("B");
  });
});
