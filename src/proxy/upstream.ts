import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Profile } from "../config/config.js";
import { version } from "../version.js";

export type Upstream = {
  profile: string;
  client: Client;
  inFlight: number;
  retired: boolean;
};

export async function connectUpstream(name: string, profile: Profile): Promise<Upstream> {
  const transport = new StdioClientTransport({
    command: profile.command,
    args: profile.args,
    // Only a safe default environment plus explicitly configured variables.
    env: { ...getDefaultEnvironment(), ...profile.env },
    stderr: "inherit",
  });
  const client = new Client({ name: "simple-mcp", version });
  await client.connect(transport);
  return { profile: name, client, inFlight: 0, retired: false };
}

export async function closeWhenIdle(upstream: Upstream): Promise<void> {
  upstream.retired = true;
  if (upstream.inFlight === 0) await upstream.client.close().catch(() => {});
}
