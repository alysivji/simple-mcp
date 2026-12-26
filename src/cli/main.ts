#!/usr/bin/env node
import { defineCommand, runMain } from "citty";
import { version } from "../version.js";

const configArg = {
  config: { type: "string", description: "Path to config file (default ./simple-mcp.json)" },
} as const;
const serverArg = {
  server: { type: "positional", required: true, description: "Logical server name" },
} as const;

export const main = defineCommand({
  meta: {
    name: "simple-mcp",
    version,
    description: "Configure MCP servers once and switch their profiles at runtime.",
  },
  subCommands: {
    version: defineCommand({
      meta: { description: "Print the simple-mcp version" },
      run() {
        console.log(version);
      },
    }),
    serve: defineCommand({
      meta: { description: "Run a logical MCP server over stdio (point your agent at this)" },
      args: { ...serverArg, ...configArg },
      async run({ args }) {
        const { serveServer } = await import("../runtime/serve.js");
        await serveServer(args.server, args.config);
      },
    }),
    profiles: defineCommand({
      meta: { description: "List a server's configured profiles" },
      args: { ...serverArg, ...configArg },
      async run({ args }) {
        const { getServer, loadConfig, resolveConfigPath } = await import("../config/config.js");
        const server = getServer(await loadConfig(resolveConfigPath(args.config)), args.server);
        for (const [name, p] of Object.entries(server.profiles)) {
          const mark = name === server.default ? " (default)" : "";
          console.log(`${name}${mark}${p.description ? ` - ${p.description}` : ""}`);
        }
      },
    }),
    status: defineCommand({
      meta: { description: "Show the active profile of a running server (JSON)" },
      args: serverArg,
      async run({ args }) {
        await control(args.server, { op: "status" });
      },
    }),
    switch: defineCommand({
      meta: { description: "Switch a running server to another profile" },
      args: {
        ...serverArg,
        profile: { type: "positional", required: true, description: "Profile name" },
      },
      async run({ args }) {
        await control(args.server, { op: "switch", profile: args.profile });
      },
    }),
  },
});

async function control(
  server: string | undefined,
  req: import("../runtime/control.js").ControlRequest,
  sessionId?: string,
): Promise<void> {
  const { resolveSession } = await import("../runtime/sessions.js");
  const { sendControlToSocket } = await import("../runtime/control.js");
  const session = await resolveSession({ sessionId, server });
  const res = await sendControlToSocket(session.socketPath, req);
  if (!res.ok) {
    console.error(`error: ${res.error}`);
    process.exitCode = 1;
    return;
  }
  console.log(JSON.stringify(res.result));
}

runMain(main);
