#!/usr/bin/env node
import { defineCommand, runMain } from "citty";
import { version } from "../version.js";

const configArg = {
  config: {
    type: "string",
    description: "Path to a repo folder or config file (default ./.simple-mcp/config.toml)",
  },
} as const;
const serverArg = {
  server: { type: "positional", required: true, description: "Logical server name" },
} as const;
const optionalServerArg = {
  server: {
    type: "positional",
    required: false,
    description: "Logical server name (omit for gateway mode)",
  },
} as const;
const sessionArg = {
  session: {
    type: "string",
    description: "Target session ID (optional when only one session is running)",
  },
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
    schema: defineCommand({
      meta: { description: "Print the JSON Schema for .simple-mcp/config.toml" },
      async run() {
        const { renderConfigJsonSchema } = await import("../config/schema.js");
        process.stdout.write(renderConfigJsonSchema());
      },
    }),
    init: defineCommand({
      meta: { description: "Create a starter .simple-mcp/config.toml (never overwrites)" },
      args: {
        ...configArg,
        global: {
          type: "boolean",
          description: "Create the global config at ~/.simple-mcp/config.toml",
          default: false,
        },
      },
      async run({ args }) {
        const { globalConfigPath, resolveConfigPath } = await import("../config/config.js");
        const { initConfigFile } = await import("../config/init.js");
        const target = args.global ? globalConfigPath() : resolveConfigPath(args.config);
        try {
          await initConfigFile(target);
          console.log(`Created ${target}`);
        } catch (err) {
          console.error(err instanceof Error ? err.message : String(err));
          process.exitCode = 1;
        }
      },
    }),
    list: defineCommand({
      meta: {
        description:
          "Show config files in use, each server's source, and any replaced global servers",
      },
      args: {
        ...configArg,
        json: {
          type: "boolean",
          description: "Output machine-readable JSON",
          default: false,
        },
      },
      async run({ args }) {
        const { formatListResult, listConfigs } = await import("../config/list.js");
        const result = await listConfigs(args.config);
        if (args.json) {
          console.log(JSON.stringify(result, null, 2));
        } else {
          console.log(formatListResult(result));
        }
      },
    }),
    check: defineCommand({
      meta: {
        description:
          "Validate global and repo .simple-mcp/config.toml files without starting servers",
      },
      args: {
        ...configArg,
        json: {
          type: "boolean",
          description: "Output machine-readable JSON",
          default: false,
        },
      },
      async run({ args }) {
        const { checkLayeredConfig, formatCheckResult } = await import("../config/check.js");
        const result = await checkLayeredConfig(args.config);
        if (args.json) {
          console.log(JSON.stringify(result, null, 2));
        } else {
          console.log(formatCheckResult(result));
        }
        if (!result.ok) {
          process.exitCode = 1;
        }
      },
    }),
    serve: defineCommand({
      meta: {
        description: "Run the MCP gateway (no server arg) or a single logical server over stdio",
      },
      args: { ...optionalServerArg, ...configArg },
      async run({ args }) {
        const { serveGateway, serveServer } = await import("../runtime/serve.js");
        if (args.server) {
          await serveServer(args.server, args.config);
        } else {
          await serveGateway(args.config);
        }
      },
    }),
    index: defineCommand({
      meta: { description: "Populate the on-disk tool catalog for configured servers" },
      args: { ...optionalServerArg, ...configArg },
      async run({ args }) {
        const { loadLayeredConfig } = await import("../config/config.js");
        const { formatSetupErrors } = await import("../config/errors.js");
        const { indexConfig } = await import("../catalog/catalog.js");
        const loaded = await loadLayeredConfig(args.config);
        const allErrors = [...loaded.fileErrors, ...Object.values(loaded.serverErrors).flat()];
        if (allErrors.length > 0) {
          throw new Error(formatSetupErrors(allErrors));
        }
        const summary = await indexConfig(loaded.config, args.server);
        console.log(JSON.stringify(summary));
      },
    }),
    sessions: defineCommand({
      meta: { description: "List active simple-mcp serve sessions (JSON)" },
      async run() {
        const { listSessions } = await import("../runtime/sessions.js");
        console.log(JSON.stringify(await listSessions()));
      },
    }),
    profiles: defineCommand({
      meta: { description: "List a server's configured profiles" },
      args: { ...serverArg, ...configArg },
      async run({ args }) {
        const { getServer, loadLayeredConfig } = await import("../config/config.js");
        const { formatSetupErrors } = await import("../config/errors.js");
        const loaded = await loadLayeredConfig(args.config);
        const allErrors = [...loaded.fileErrors, ...Object.values(loaded.serverErrors).flat()];
        if (allErrors.length > 0) {
          throw new Error(formatSetupErrors(allErrors));
        }
        const server = getServer(loaded.config, args.server);
        for (const [name, p] of Object.entries(server.profiles)) {
          const mark = name === server.default ? " (default)" : "";
          console.log(`${name}${mark}${p.description ? ` - ${p.description}` : ""}`);
        }
      },
    }),
    status: defineCommand({
      meta: { description: "Show the active profile(s) of a running session (JSON)" },
      args: { ...optionalServerArg, ...sessionArg },
      async run({ args }) {
        await control(
          args.server,
          { op: "status", ...(args.server ? { server: args.server } : {}) },
          args.session,
        );
      },
    }),
    switch: defineCommand({
      meta: { description: "Switch a running session's server to another profile" },
      args: {
        ...serverArg,
        profile: { type: "positional", required: true, description: "Profile name" },
        ...sessionArg,
      },
      async run({ args }) {
        await control(
          args.server,
          { op: "switch", server: args.server, profile: args.profile },
          args.session,
        );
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
