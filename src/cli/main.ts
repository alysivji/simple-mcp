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
    description:
      "MCP configuration made easy and dynamic. Set up your MCP servers once, use them in every agent, and change them without restarting.",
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
    setup: defineCommand({
      meta: {
        description:
          "Import existing MCP servers from Claude Code, Codex, and Antigravity and configure each agent to use simple-mcp",
      },
      args: {
        agents: {
          type: "string",
          description: "Comma-separated agents to configure (claude-code,codex,agy)",
        },
        "folder-servers": {
          type: "string",
          description:
            "Placement for folder-specific servers: global, repo, or skip (default: skip with --yes)",
        },
        yes: {
          type: "boolean",
          alias: "y",
          description: "Apply changes without prompting",
          default: false,
        },
      },
      async run({ args }) {
        const { runSetupCli } = await import("./setup.js");
        try {
          const code = await runSetupCli({
            ...(args.agents ? { agents: args.agents } : {}),
            ...(args["folder-servers"] ? { folderServers: args["folder-servers"] } : {}),
            yes: args.yes,
          });
          if (code !== 0) {
            process.exitCode = code;
          }
        } catch (err) {
          console.error(err instanceof Error ? err.message : String(err));
          process.exitCode = 1;
        }
      },
    }),
    install: defineCommand({
      meta: {
        description:
          "Install simple-mcp as a user-level MCP server in one harness (claude-code, codex, or agy)",
      },
      args: {
        harness: {
          type: "positional",
          required: false,
          description: "Harness name: claude-code, codex, or agy",
        },
        ...configArg,
        yes: {
          type: "boolean",
          alias: "y",
          description: "Apply changes without prompting",
          default: false,
        },
      },
      async run({ args }) {
        const { formatInstallWarnings, planInstall } = await import("../config/install.js");
        const { applyPlannedChanges, formatChangePreview } = await import(
          "../config/safe-write.js"
        );
        const { confirmAction } = await import("./confirm.js");

        try {
          const plan = await planInstall({
            harness: args.harness,
            ...(args.config ? { config: args.config } : {}),
          });

          const warningsText = formatInstallWarnings(plan);
          if (warningsText) {
            console.log(warningsText);
            console.log("");
          }

          if (plan.changes.length === 0) {
            console.log(
              `Already configured for ${plan.harness} (${plan.harnessConfigPath}). No changes needed.`,
            );
            return;
          }

          for (const change of plan.changes) {
            console.log(formatChangePreview(change));
            console.log("");
          }

          const decision = await confirmAction({
            yes: args.yes,
            prompt: `Apply these changes for ${plan.harness}? [y/N] `,
          });
          if (!decision.confirmed) {
            console.error(decision.message);
            process.exitCode = 1;
            return;
          }

          await applyPlannedChanges(plan.changes);
          console.log(`Installed simple-mcp for ${plan.harness} (${plan.harnessConfigPath}).`);
        } catch (err) {
          console.error(err instanceof Error ? err.message : String(err));
          process.exitCode = 1;
        }
      },
    }),
    add: defineCommand({
      meta: {
        description:
          "Add an MCP server to the closest repo config or global config (`simple-mcp add <name> -- <command...>`)",
      },
      args: {
        name: {
          type: "positional",
          required: true,
          description: "Logical server name",
        },
        ...configArg,
        global: {
          type: "boolean",
          description: "Add to the global config at ~/.simple-mcp/config.toml",
          default: false,
        },
        profile: {
          type: "string",
          description: "Profile name (default: default)",
        },
        description: {
          type: "string",
          description: "Short description of the server",
        },
        yes: {
          type: "boolean",
          alias: "y",
          description: "Apply changes without prompting",
          default: false,
        },
      },
      async run({ args, rawArgs }) {
        const { planAddServer } = await import("../config/add.js");
        const { applyPlannedChange, formatChangePreview } = await import("../config/safe-write.js");
        const { confirmAction } = await import("./confirm.js");

        const sepIdx = rawArgs.indexOf("--");
        const cmdParts = sepIdx >= 0 ? rawArgs.slice(sepIdx + 1) : [];
        if (cmdParts.length === 0) {
          console.error(
            "Missing command. Usage: simple-mcp add <name> [--global] [--yes] -- <command...>",
          );
          process.exitCode = 1;
          return;
        }

        const [command, ...cmdArgs] = cmdParts;
        try {
          const plan = await planAddServer({
            name: args.name,
            command: command ?? "",
            args: cmdArgs,
            global: args.global,
            ...(args.config ? { config: args.config } : {}),
            ...(args.profile ? { profile: args.profile } : {}),
            ...(args.description ? { description: args.description } : {}),
          });

          const action = plan.creatingFile ? "Create" : "Update";
          console.log(`${action} ${plan.scope} config: ${plan.targetPath}`);
          if (plan.replacesGlobal) {
            console.log(
              `Note: "${args.name}" in this repo config will replace the global "${args.name}" server (${plan.globalPath}).`,
            );
          }
          console.log("");
          console.log(formatChangePreview(plan.change));
          console.log("");

          const decision = await confirmAction({
            yes: args.yes,
            prompt: plan.creatingFile
              ? `Create ${plan.targetPath}? [y/N] `
              : `Update ${plan.targetPath}? [y/N] `,
          });
          if (!decision.confirmed) {
            console.error(decision.message);
            process.exitCode = 1;
            return;
          }

          await applyPlannedChange(plan.change);
          console.log(`Added "${args.name}" to ${plan.targetPath}`);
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
