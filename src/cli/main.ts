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
          await initConfigFile(target, args.global ? "global" : "repo");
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
            "Where folder-specific servers (Claude Code local scope) go: global, repo (only for folders inside a git repo), or skip (default). Servers whose folder no longer exists are always left alone",
        },
        "save-secrets": {
          type: "boolean",
          description:
            "Save imported secret values to ~/.simple-mcp/.env (mode 0600) so servers keep working without shell exports",
        },
        yes: {
          type: "boolean",
          alias: "y",
          description:
            "Apply changes without prompting (uses the suggested server descriptions, same as pressing Enter)",
          default: false,
        },
      },
      async run({ args }) {
        const { runSetupCli } = await import("./setup.js");
        try {
          const code = await runSetupCli({
            ...(args.agents ? { agents: args.agents } : {}),
            ...(args["folder-servers"] ? { folderServers: args["folder-servers"] } : {}),
            ...(args["save-secrets"] !== undefined ? { saveSecrets: args["save-secrets"] } : {}),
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
          "Add an MCP server to the closest repo config or global config (`simple-mcp add <name> --url <url> [--header 'Name: value']` or `simple-mcp add <name> -- <command...>`)",
      },
      args: {
        name: {
          type: "positional",
          required: true,
          description: "Logical server name",
        },
        url: {
          type: "string",
          description: "Remote Streamable HTTP endpoint URL",
        },
        header: {
          type: "string",
          description:
            "HTTP header for a remote server ('Name: value', repeatable; use single quotes around ${VAR} so the shell does not expand it)",
        },
        ...configArg,
        global: {
          type: "boolean",
          description: "Add to the global config at ~/.simple-mcp/config.toml",
          default: false,
        },
        profile: {
          type: "string",
          description:
            "Profile name (default: default); adds a profile when the server already exists",
        },
        replace: {
          type: "boolean",
          description: "Replace an existing profile on an existing server",
          default: false,
        },
        default: {
          type: "boolean",
          description: "Set the added or replaced profile as the server's default",
          default: false,
        },
        description: {
          type: "string",
          description:
            "Short description (server description for a new server, profile description when adding a profile)",
        },
        yes: {
          type: "boolean",
          alias: "y",
          description: "Apply changes without prompting",
          default: false,
        },
      },
      async run({ args, rawArgs }) {
        const { parseHeaderArg, planAddServer } = await import("../config/add.js");
        const { applyPlannedChange, formatChangePreview } = await import("../config/safe-write.js");
        const { confirmAction } = await import("./confirm.js");

        const sepIdx = rawArgs.indexOf("--");
        const flagArgs = sepIdx >= 0 ? rawArgs.slice(0, sepIdx) : rawArgs;
        const cmdParts = sepIdx >= 0 ? rawArgs.slice(sepIdx + 1) : [];
        const url = args.url?.trim() ?? "";

        if (url && cmdParts.length > 0) {
          console.error(
            'Specify either --url or -- <command...>, not both. Usage: simple-mcp add <name> --url <url> [--header "Name: value"] | simple-mcp add <name> -- <command...>',
          );
          process.exitCode = 1;
          return;
        }
        if (!url && cmdParts.length === 0) {
          console.error(
            'Missing --url or command. Usage: simple-mcp add <name> --url <url> [--header "Name: value"] | simple-mcp add <name> -- <command...>',
          );
          process.exitCode = 1;
          return;
        }

        const rawHeaders: string[] = [];
        for (let i = 0; i < flagArgs.length; i++) {
          const tok = flagArgs[i] ?? "";
          if (tok === "--header") {
            const next = flagArgs[i + 1];
            if (next === undefined) {
              console.error('Missing value for --header. Expected "Name: value".');
              process.exitCode = 1;
              return;
            }
            rawHeaders.push(next);
            i++;
          } else if (tok.startsWith("--header=")) {
            rawHeaders.push(tok.slice("--header=".length));
          }
        }

        try {
          const headers: Record<string, string> = {};
          for (const rawHeader of rawHeaders) {
            const parsed = parseHeaderArg(rawHeader);
            headers[parsed.name] = parsed.value;
          }

          const [command, ...cmdArgs] = cmdParts;
          const plan = await planAddServer({
            name: args.name,
            ...(url
              ? { url, ...(Object.keys(headers).length > 0 ? { headers } : {}) }
              : {
                  command: command ?? "",
                  args: cmdArgs,
                  ...(Object.keys(headers).length > 0 ? { headers } : {}),
                }),
            global: args.global,
            ...(args.config ? { config: args.config } : {}),
            ...(args.profile ? { profile: args.profile } : {}),
            ...(args.replace ? { replace: true } : {}),
            ...(args.default ? { setDefault: true } : {}),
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
          if (plan.action === "add-server") {
            console.log(`Added "${args.name}" to ${plan.targetPath}`);
          } else {
            const verb = plan.action === "replace-profile" ? "Replaced" : "Added";
            const defaultNote = plan.setDefault ? " (set as default)" : "";
            console.log(
              `${verb} profile "${plan.profile}" on "${args.name}"${defaultNote} in ${plan.targetPath}`,
            );
          }
        } catch (err) {
          console.error(err instanceof Error ? err.message : String(err));
          process.exitCode = 1;
        }
      },
    }),
    remove: defineCommand({
      meta: {
        description:
          "Remove a server (or one of its profiles with --profile) from repo or global config",
      },
      args: {
        server: {
          type: "positional",
          required: true,
          description: "Logical server name",
        },
        profile: {
          type: "string",
          description: "Remove only this profile instead of the whole server",
        },
        ...configArg,
        global: {
          type: "boolean",
          description: "Edit the global config at ~/.simple-mcp/config.toml",
          default: false,
        },
        yes: {
          type: "boolean",
          alias: "y",
          description: "Apply changes without prompting",
          default: false,
        },
      },
      async run({ args }) {
        const { planRemoveServerOrProfile } = await import("../config/add.js");
        const { applyPlannedChange, formatChangePreview } = await import("../config/safe-write.js");
        const { confirmAction } = await import("./confirm.js");

        try {
          const plan = await planRemoveServerOrProfile({
            server: args.server,
            ...(args.profile ? { profile: args.profile } : {}),
            global: args.global,
            ...(args.config ? { config: args.config } : {}),
          });

          console.log(`Update ${plan.scope} config: ${plan.targetPath}`);
          console.log("");
          console.log(formatChangePreview(plan.change));
          console.log("");

          const decision = await confirmAction({
            yes: args.yes,
            prompt: `Update ${plan.targetPath}? [y/N] `,
          });
          if (!decision.confirmed) {
            console.error(decision.message);
            process.exitCode = 1;
            return;
          }

          await applyPlannedChange(plan.change);
          if (plan.removedKind === "profile") {
            console.log(
              `Removed profile "${args.profile}" from "${args.server}" in ${plan.targetPath}`,
            );
          } else {
            console.log(`Removed "${args.server}" from ${plan.targetPath}`);
          }
        } catch (err) {
          console.error(err instanceof Error ? err.message : String(err));
          process.exitCode = 1;
        }
      },
    }),
    profile: defineCommand({
      meta: {
        description: "Manage server profiles in config.toml (`rename`, `default`, `remove`)",
      },
      subCommands: {
        rename: defineCommand({
          meta: {
            description: "Rename a profile on a server (updates default if needed)",
          },
          args: {
            server: {
              type: "positional",
              required: true,
              description: "Logical server name",
            },
            from: {
              type: "positional",
              required: true,
              description: "Existing profile name",
            },
            to: {
              type: "positional",
              required: true,
              description: "New profile name",
            },
            ...configArg,
            global: {
              type: "boolean",
              description: "Edit the global config at ~/.simple-mcp/config.toml",
              default: false,
            },
            yes: {
              type: "boolean",
              alias: "y",
              description: "Apply changes without prompting",
              default: false,
            },
          },
          async run({ args }) {
            const { planRenameProfile } = await import("../config/add.js");
            const { applyPlannedChange, formatChangePreview } = await import(
              "../config/safe-write.js"
            );
            const { confirmAction } = await import("./confirm.js");

            try {
              const plan = await planRenameProfile({
                server: args.server,
                from: args.from,
                to: args.to,
                global: args.global,
                ...(args.config ? { config: args.config } : {}),
              });

              console.log(`Update ${plan.scope} config: ${plan.targetPath}`);
              console.log("");
              console.log(formatChangePreview(plan.change));
              console.log("");

              const decision = await confirmAction({
                yes: args.yes,
                prompt: `Update ${plan.targetPath}? [y/N] `,
              });
              if (!decision.confirmed) {
                console.error(decision.message);
                process.exitCode = 1;
                return;
              }

              await applyPlannedChange(plan.change);
              const defaultNote = plan.updatedDefault ? " (updated default)" : "";
              console.log(
                `Renamed profile "${args.from}" to "${args.to}" on "${args.server}"${defaultNote} in ${plan.targetPath}`,
              );
            } catch (err) {
              console.error(err instanceof Error ? err.message : String(err));
              process.exitCode = 1;
            }
          },
        }),
        default: defineCommand({
          meta: {
            description: "Set a server's default profile in config.toml",
          },
          args: {
            server: {
              type: "positional",
              required: true,
              description: "Logical server name",
            },
            profile: {
              type: "positional",
              required: true,
              description: "Profile name to make default",
            },
            ...configArg,
            global: {
              type: "boolean",
              description: "Edit the global config at ~/.simple-mcp/config.toml",
              default: false,
            },
            yes: {
              type: "boolean",
              alias: "y",
              description: "Apply changes without prompting",
              default: false,
            },
          },
          async run({ args }) {
            const { planSetDefaultProfile } = await import("../config/add.js");
            const { applyPlannedChange, formatChangePreview } = await import(
              "../config/safe-write.js"
            );
            const { confirmAction } = await import("./confirm.js");

            try {
              const plan = await planSetDefaultProfile({
                server: args.server,
                profile: args.profile,
                global: args.global,
                ...(args.config ? { config: args.config } : {}),
              });

              console.log(`Update ${plan.scope} config: ${plan.targetPath}`);
              console.log("");
              console.log(formatChangePreview(plan.change));
              console.log("");

              const decision = await confirmAction({
                yes: args.yes,
                prompt: `Update ${plan.targetPath}? [y/N] `,
              });
              if (!decision.confirmed) {
                console.error(decision.message);
                process.exitCode = 1;
                return;
              }

              await applyPlannedChange(plan.change);
              console.log(
                `Set default profile of "${args.server}" to "${args.profile}" in ${plan.targetPath}`,
              );
            } catch (err) {
              console.error(err instanceof Error ? err.message : String(err));
              process.exitCode = 1;
            }
          },
        }),
        remove: defineCommand({
          meta: {
            description: "Remove a profile from a server in config.toml",
          },
          args: {
            server: {
              type: "positional",
              required: true,
              description: "Logical server name",
            },
            profile: {
              type: "positional",
              required: true,
              description: "Profile name to remove",
            },
            ...configArg,
            global: {
              type: "boolean",
              description: "Edit the global config at ~/.simple-mcp/config.toml",
              default: false,
            },
            yes: {
              type: "boolean",
              alias: "y",
              description: "Apply changes without prompting",
              default: false,
            },
          },
          async run({ args }) {
            const { planRemoveServerOrProfile } = await import("../config/add.js");
            const { applyPlannedChange, formatChangePreview } = await import(
              "../config/safe-write.js"
            );
            const { confirmAction } = await import("./confirm.js");

            try {
              const plan = await planRemoveServerOrProfile({
                server: args.server,
                profile: args.profile,
                global: args.global,
                ...(args.config ? { config: args.config } : {}),
              });

              console.log(`Update ${plan.scope} config: ${plan.targetPath}`);
              console.log("");
              console.log(formatChangePreview(plan.change));
              console.log("");

              const decision = await confirmAction({
                yes: args.yes,
                prompt: `Update ${plan.targetPath}? [y/N] `,
              });
              if (!decision.confirmed) {
                console.error(decision.message);
                process.exitCode = 1;
                return;
              }

              await applyPlannedChange(plan.change);
              console.log(
                `Removed profile "${args.profile}" from "${args.server}" in ${plan.targetPath}`,
              );
            } catch (err) {
              console.error(err instanceof Error ? err.message : String(err));
              process.exitCode = 1;
            }
          },
        }),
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
          const { terminalStyle } = await import("../config/style.js");
          console.log(formatCheckResult(result, terminalStyle()));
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
          throw new Error(formatSetupErrors(allErrors, "user"));
        }
        const summary = await indexConfig(loaded.config, args.server, {
          repoEnv: loaded.envFiles.repoValues,
          globalEnv: loaded.envFiles.globalValues,
        });
        console.log(JSON.stringify(summary));
      },
    }),
    test: defineCommand({
      meta: {
        description:
          "Start each profile, list its tools, and stop it: checks that simple-mcp can start and talk to each server",
      },
      args: {
        server: {
          type: "positional",
          required: false,
          description: "Logical server name (omit to test every server)",
        },
        profile: { type: "string", description: "Only test this profile" },
        tools: { type: "boolean", description: "List each profile's tool names", default: false },
        json: { type: "boolean", description: "Print JSON instead of text", default: false },
        ...configArg,
      },
      async run({ args }) {
        const { loadLayeredConfig } = await import("../config/config.js");
        const { formatSetupErrors } = await import("../config/errors.js");
        const { formatProfileTestResults, testProfiles } = await import(
          "../catalog/test-profiles.js"
        );
        if (args.profile && !args.server) {
          throw new Error(
            "--profile needs a server name: simple-mcp test <server> --profile <name>",
          );
        }
        const loaded = await loadLayeredConfig(args.config);
        const selected = args.server ? [args.server] : Object.keys(loaded.serverErrors);
        const blocking = [
          ...loaded.fileErrors,
          ...selected.flatMap((name) => loaded.serverErrors[name] ?? []),
        ];
        if (blocking.length > 0) {
          throw new Error(formatSetupErrors(blocking, "user"));
        }
        const results = await testProfiles(loaded, {
          ...(args.server ? { server: args.server } : {}),
          ...(args.profile ? { profile: args.profile } : {}),
        });
        console.log(
          args.json
            ? JSON.stringify(results, null, 2)
            : formatProfileTestResults(results, {
                showTools: args.tools,
                style: (await import("../config/style.js")).terminalStyle(),
                envVars: Object.fromEntries(
                  Object.entries(loaded.config.servers).map(([name, srv]) => [
                    name,
                    Object.fromEntries(
                      Object.entries(srv.settings ?? {}).flatMap(([key, def]) =>
                        def.env ? [[key, def.env]] : [],
                      ),
                    ),
                  ]),
                ),
              }),
        );
        if (results.some((r) => !r.ok)) {
          process.exitCode = 1;
        }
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
          throw new Error(formatSetupErrors(allErrors, "user"));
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
    shutdown: defineCommand({
      meta: {
        description:
          "Gracefully shut down a running simple-mcp serve session and its owned upstreams",
      },
      args: { ...sessionArg },
      async run({ args }) {
        await control(undefined, { op: "shutdown" }, args.session);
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
    set: defineCommand({
      meta: {
        description:
          "Override declared settings on a running session's server (`simple-mcp set <server> key=value ...`)",
      },
      args: {
        ...serverArg,
        unset: {
          type: "string",
          description: "Comma-separated setting names to reset back to their env/default value",
        },
        ...sessionArg,
      },
      async run({ args, rawArgs }) {
        const settings: Record<string, string | null> = {};
        if (args.unset) {
          for (const key of args.unset
            .split(",")
            .map((k) => k.trim())
            .filter(Boolean)) {
            settings[key] = null;
          }
        }
        // Collect `key=value` positional assignments from rawArgs (after the server name).
        let seenServer = false;
        for (let i = 0; i < rawArgs.length; i++) {
          const tok = rawArgs[i] ?? "";
          if (tok === "--session" || tok === "--unset") {
            i++;
            continue;
          }
          if (tok.startsWith("--session=") || tok.startsWith("--unset=")) continue;
          if (tok.startsWith("-")) continue;
          if (!seenServer) {
            seenServer = true;
            continue;
          }
          const eq = tok.indexOf("=");
          if (eq <= 0) {
            console.error(
              `Invalid assignment "${tok}". Expected key=value (or use --unset key to clear).`,
            );
            process.exitCode = 1;
            return;
          }
          settings[tok.slice(0, eq)] = tok.slice(eq + 1);
        }
        if (Object.keys(settings).length === 0) {
          console.error(
            "Provide at least one key=value assignment or --unset <key>. Usage: simple-mcp set <server> key=value [--unset key]",
          );
          process.exitCode = 1;
          return;
        }
        await control(
          args.server,
          { op: "configure", server: args.server, settings },
          args.session,
        );
      },
    }),
    env: defineCommand({
      meta: {
        description:
          "Manage persistent local .env files (~/.simple-mcp/.env or .simple-mcp/.env, mode 0600)",
      },
      subCommands: {
        set: defineCommand({
          meta: {
            description: "Set one or more KEY=VALUE entries in .simple-mcp/.env (or --global)",
          },
          args: {
            ...configArg,
            global: {
              type: "boolean",
              description: "Write to ~/.simple-mcp/.env instead of repo .simple-mcp/.env",
              default: false,
            },
          },
          async run({ args, rawArgs }) {
            const { resolveConfigPath } = await import("../config/config.js");
            const { checkRepoEnvGitignore, globalEnvPath, planEnvFileUpdate, repoEnvPath } =
              await import("../config/env-file.js");
            const { applyPlannedChange } = await import("../config/safe-write.js");

            const updates: Record<string, string> = {};
            for (let i = 0; i < rawArgs.length; i++) {
              const tok = rawArgs[i] ?? "";
              if (tok === "--config") {
                i++;
                continue;
              }
              if (tok === "--global" || tok.startsWith("--config=")) continue;
              if (tok.startsWith("-")) continue;
              const eq = tok.indexOf("=");
              if (eq <= 0) {
                console.error(
                  `Invalid assignment "${tok}". Usage: simple-mcp env set KEY=VALUE [--global]`,
                );
                process.exitCode = 1;
                return;
              }
              updates[tok.slice(0, eq)] = tok.slice(eq + 1);
            }
            const keys = Object.keys(updates);
            if (keys.length === 0) {
              console.error("Usage: simple-mcp env set KEY=VALUE [...] [--global]");
              process.exitCode = 1;
              return;
            }

            try {
              const targetPath = args.global
                ? globalEnvPath()
                : (repoEnvPath(resolveConfigPath(args.config)) ?? globalEnvPath());
              const change = await planEnvFileUpdate(targetPath, updates);
              await applyPlannedChange(change);
              console.log(`Updated ${keys.join(", ")} in ${targetPath} (mode 0600).`);
              if (!args.global) {
                const gitStatus = await checkRepoEnvGitignore(targetPath);
                if (gitStatus.inGitRepo && gitStatus.tracked) {
                  console.error(
                    `Warning: ${targetPath} is tracked by git! Run \`git rm --cached ${targetPath}\` and add \`.simple-mcp/.env\` to \`.gitignore\`.`,
                  );
                } else if (gitStatus.inGitRepo && !gitStatus.ignored) {
                  console.error(
                    `Warning: ${targetPath} is not in .gitignore. Add \`.simple-mcp/.env\` to \`.gitignore\` so secrets are not accidentally committed.`,
                  );
                }
              }
            } catch (err) {
              console.error(err instanceof Error ? err.message : String(err));
              process.exitCode = 1;
            }
          },
        }),
        unset: defineCommand({
          meta: {
            description: "Remove one or more keys from .simple-mcp/.env (or --global)",
          },
          args: {
            ...configArg,
            global: {
              type: "boolean",
              description: "Edit ~/.simple-mcp/.env instead of repo .simple-mcp/.env",
              default: false,
            },
          },
          async run({ args, rawArgs }) {
            const { resolveConfigPath } = await import("../config/config.js");
            const { globalEnvPath, planEnvFileUpdate, repoEnvPath } = await import(
              "../config/env-file.js"
            );
            const { applyPlannedChange, hasChanges } = await import("../config/safe-write.js");

            const updates: Record<string, null> = {};
            for (let i = 0; i < rawArgs.length; i++) {
              const tok = rawArgs[i] ?? "";
              if (tok === "--config") {
                i++;
                continue;
              }
              if (tok === "--global" || tok.startsWith("--config=")) continue;
              if (tok.startsWith("-")) continue;
              updates[tok] = null;
            }
            const keys = Object.keys(updates);
            if (keys.length === 0) {
              console.error("Usage: simple-mcp env unset KEY [...] [--global]");
              process.exitCode = 1;
              return;
            }

            try {
              const targetPath = args.global
                ? globalEnvPath()
                : (repoEnvPath(resolveConfigPath(args.config)) ?? globalEnvPath());
              const change = await planEnvFileUpdate(targetPath, updates);
              if (change.before === null || !hasChanges(change)) {
                console.log(`No matching keys found in ${targetPath}.`);
                return;
              }
              await applyPlannedChange(change);
              console.log(`Removed ${keys.join(", ")} from ${targetPath}.`);
            } catch (err) {
              console.error(err instanceof Error ? err.message : String(err));
              process.exitCode = 1;
            }
          },
        }),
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

/**
 * Print errors as plain messages rather than Node stack traces: CLI errors are
 * written for the person at the terminal. Set SIMPLE_MCP_DEBUG=1 to see stacks.
 */
function withPlainErrors(cmd: CommandLike, name?: string): void {
  if (name && cmd.meta && !cmd.meta.name) {
    cmd.meta.name = name;
  }
  if (cmd.run) {
    const run = cmd.run;
    cmd.run = async (ctx) => {
      try {
        return await run(ctx);
      } catch (err) {
        if (process.env.SIMPLE_MCP_DEBUG) throw err;
        process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
        process.exit(1);
      }
    };
  }
  for (const [subName, sub] of Object.entries(cmd.subCommands ?? {})) {
    withPlainErrors(sub as CommandLike, subName);
  }
}

type CommandLike = {
  meta?: { name?: string };
  // biome-ignore lint/suspicious/noExplicitAny: citty's run context differs per command.
  run?: (ctx: any) => unknown;
  subCommands?: Record<string, unknown>;
};

withPlainErrors(main as CommandLike);
runMain(main);
