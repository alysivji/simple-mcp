import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { formatValidHarnessNames, type HarnessName, isHarnessName } from "../config/install.js";
import { formatChangePreview } from "../config/safe-write.js";
import {
  agentLabel,
  applySetupPlan,
  type DiscoveredServer,
  discoverAgents,
  type FolderPlacement,
  folderServerKey,
  type PlannedServerImport,
  planSetup,
  type SetupPlan,
} from "../config/setup.js";
import { confirmAction } from "./confirm.js";

export interface RunSetupCliOptions {
  agents?: string;
  folderServers?: string;
  saveSecrets?: boolean;
  yes?: boolean;
  isTTY?: boolean;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}

function parseAgentsFlag(raw: string): HarnessName[] {
  const parts = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new Error(`Invalid --agents value. Valid names: ${formatValidHarnessNames()}`);
  }
  const result: HarnessName[] = [];
  for (const part of parts) {
    if (!isHarnessName(part)) {
      throw new Error(`Unknown agent "${part}". Valid names: ${formatValidHarnessNames()}`);
    }
    if (!result.includes(part)) result.push(part);
  }
  return result;
}

function parseFolderPlacementFlag(raw: string): FolderPlacement {
  const normalized = raw.trim().toLowerCase();
  if (normalized === "global" || normalized === "repo" || normalized === "skip") {
    return normalized;
  }
  throw new Error(`Invalid --folder-servers value "${raw}". Expected one of: global, repo, skip.`);
}

function tildify(path: string, homeDir: string): string {
  return path === homeDir || path.startsWith(`${homeDir}/`)
    ? `~${path.slice(homeDir.length)}`
    : path;
}

function listAgents(harnesses: readonly HarnessName[]): string {
  const labels = [...new Set(harnesses)].map(agentLabel);
  if (labels.length <= 1) return labels.join("");
  return `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}`;
}

function describeFolderServer(srv: DiscoveredServer, homeDir: string): string {
  return `Claude Code local scope, under projects["${tildify(srv.directory ?? "", homeDir)}"] in ${tildify(srv.configPath, homeDir)}`;
}

/**
 * Plain-language summary printed before any prompt or diff: what was found,
 * what is imported (and when several agents share one definition), what is left
 * alone and why, and where backups go.
 */
export function formatSetupSummary(plan: SetupPlan, options: { backupDir?: string } = {}): string {
  const home = plan.homeDir;
  const selected = new Set(plan.selectedAgents);
  const found = plan.discoveredAgents
    .filter((a) => selected.has(a.harness) && !a.parseError)
    .flatMap((a) => a.servers);
  const lines: string[] = [];
  for (const w of plan.warnings) lines.push(`Warning: ${w}`);

  const foundNames = new Set(found.map((s) => `${s.name}\0${s.directory ?? ""}`));
  lines.push(
    `Found ${foundNames.size} MCP server${foundNames.size === 1 ? "" : "s"} in ${listAgents(plan.selectedAgents)}.`,
  );

  const fresh = plan.imports.filter((i) => !i.alreadyInConfig);
  const byTarget = new Map<string, PlannedServerImport[]>();
  for (const imp of fresh) {
    const list = byTarget.get(imp.targetPath) ?? [];
    list.push(imp);
    byTarget.set(imp.targetPath, list);
  }
  for (const [target, imps] of byTarget) {
    lines.push(`Import ${imps.length} into ${tildify(target, home)}:`);
    for (const imp of imps) {
      const agents = [...new Set(imp.sources.map((s) => s.harness))];
      const origin =
        agents.length > 1
          ? `same in ${listAgents(agents)}, imported once`
          : `from ${listAgents(agents)}${imp.directory ? ` (folder-specific, ${tildify(imp.directory, home)})` : ""}`;
      lines.push(`  - ${imp.name}: ${origin}`);
    }
  }
  const already = plan.imports.filter((i) => i.alreadyInConfig);
  if (already.length > 0) {
    lines.push(
      `Already in simple-mcp (removed from the agents): ${already.map((i) => i.name).join(", ")}`,
    );
  }

  if (plan.unimported.length > 0) {
    lines.push(`Leave ${plan.unimported.length} alone (they stay in the agent's own config):`);
    for (const u of plan.unimported) {
      const where =
        u.kind === "stale"
          ? `folder-specific for ${tildify(u.directory ?? "", home)}, folder deleted (stale)`
          : u.directory
            ? `${u.reason.replace(/^folder-specific, /, "")}; folder-specific for ${tildify(u.directory, home)}`
            : `${agentLabel(u.harness)}: ${u.reason}`;
      lines.push(`  - ${u.name}: ${where.replace(/^skipped; /, "")}`);
    }
  }
  const folderFound = found.filter((s) => s.scope === "local");
  if (folderFound.length > 0) {
    const first = folderFound[0] as DiscoveredServer;
    lines.push(
      `Folder-specific servers are ${describeFolderServer(first, home).replace(/projects\["[^"]*"\]/, 'projects["<folder>"]')}. \`claude mcp list\` shows them only in that folder.`,
    );
  }

  lines.push(
    `${listAgents(plan.selectedAgents)} ${plan.selectedAgents.length > 1 ? "each end" : "ends"} up with one simple-mcp entry; imported servers are removed from ${plan.selectedAgents.length > 1 ? "them" : "it"}.`,
  );
  lines.push(
    `Backups: ${options.backupDir ? tildify(options.backupDir, home) : "~/.simple-mcp/backups/<timestamp>/"} (written before anything changes).`,
  );
  return lines.join("\n");
}

/** The file diffs (and variables to set) shown after the summary. */
export function formatSetupPreview(plan: SetupPlan): string {
  const lines: string[] = [];
  const allChanges = [
    ...plan.configChanges,
    ...(plan.envChange ? [plan.envChange] : []),
    ...plan.agentChanges,
  ];
  for (const change of allChanges) {
    lines.push(formatChangePreview(change));
    lines.push("");
  }

  if (plan.createdEnvVars.length > 0 && !plan.envChange) {
    lines.push(
      "Environment variables to set (secret values were not copied; set in ~/.simple-mcp/.env or your shell):",
    );
    for (const v of plan.createdEnvVars) {
      lines.push(`  - ${v}`);
    }
    lines.push("");
  }

  return lines.join("\n").trimEnd();
}

async function ask(
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
  questions: readonly string[],
): Promise<string[]> {
  const rl = createInterface({ input, output });
  try {
    const answers: string[] = [];
    for (const q of questions) answers.push((await rl.question(q)).trim());
    return answers;
  } finally {
    rl.close();
  }
}

export async function runSetupCli(options: RunSetupCliOptions = {}): Promise<number> {
  const isTTY = options.isTTY ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const interactive = isTTY && !options.yes;
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const writeOut = (text: string) => {
    output.write(`${text}\n`);
  };

  const discovery = await discoverAgents({
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    ...(options.env ? { env: options.env } : {}),
  });

  const installedAgents = discovery.agents.filter((a) => a.installed);
  if (installedAgents.length === 0) {
    writeOut(
      `No supported agents found (${formatValidHarnessNames()}). Install an agent first, then re-run \`simple-mcp setup\`.`,
    );
    return 0;
  }

  // 1. Choose which agents to configure
  let selectedAgents: HarnessName[];
  if (options.agents) {
    selectedAgents = parseAgentsFlag(options.agents);
  } else if (!interactive) {
    selectedAgents = installedAgents.map((a) => a.harness);
  } else {
    const names = installedAgents.map((a) => a.harness);
    const [answer = ""] = await ask(input, output, [
      `Agents to configure [${names.join(", ")}] (comma-separated, Enter for all): `,
    ]);
    selectedAgents = answer === "" ? names : parseAgentsFlag(answer);
  }

  // 2. Folder-specific servers start from the flag (or skip). Stale ones are always left alone.
  const folderPlacements: Record<string, FolderPlacement> = {};
  const defaultFolderPlacement = options.folderServers
    ? parseFolderPlacementFlag(options.folderServers)
    : "skip";
  const selectedSet = new Set<HarnessName>(selectedAgents);
  const liveFolderServers = discovery.agents
    .filter((a) => selectedSet.has(a.harness) && !a.parseError)
    .flatMap((a) => a.servers)
    .filter((s) => s.scope === "local" && s.transport === "stdio" && s.folderExists !== false);
  for (const srv of liveFolderServers) {
    folderPlacements[folderServerKey(srv.directory ?? "", srv.name)] = defaultFolderPlacement;
  }

  const descriptions: Record<string, string> = {};
  let saveSecretsToEnv = options.saveSecrets ?? false;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupDir = join(discovery.homeDir, ".simple-mcp", "backups", stamp);
  const replan = () =>
    planSetup({
      ...(options.homeDir ? { homeDir: options.homeDir } : {}),
      ...(options.env ? { env: options.env } : {}),
      selectedAgents,
      folderPlacements,
      descriptions,
      saveSecretsToEnv,
    });

  // 3. Summary first, before any question about individual servers or any diff.
  let plan = await replan();
  writeOut(formatSetupSummary(plan, { backupDir }));
  writeOut("");

  if (interactive) {
    // 4. Ask about live folder-specific servers, with context, only when no flag decided it.
    if (!options.folderServers && liveFolderServers.length > 0) {
      writeOut(
        "Folder-specific servers: [g]lobal imports into ~/.simple-mcp/config.toml (every folder), [r]epo into the repo's .simple-mcp/config.toml, [s]kip leaves it in Claude Code.",
      );
      let changed = false;
      for (const srv of liveFolderServers) {
        const key = folderServerKey(srv.directory ?? "", srv.name);
        const command = [srv.command ?? "", ...srv.args].join(" ");
        const choices = srv.repoRoot ? "[g]lobal, [r]epo, or [s]kip" : "[g]lobal or [s]kip";
        const [raw = ""] = await ask(input, output, [
          `${srv.name} (${tildify(srv.directory ?? "", discovery.homeDir)}; ${command}): ${choices}? [s] `,
        ]);
        const answer = raw.toLowerCase();
        if (answer === "g" || answer === "global") {
          folderPlacements[key] = "global";
          changed = true;
        } else if ((answer === "r" || answer === "repo") && srv.repoRoot) {
          folderPlacements[key] = "repo";
          changed = true;
        }
      }
      if (changed) {
        plan = await replan();
        writeOut("");
        writeOut(formatSetupSummary(plan, { backupDir }));
        writeOut("");
      }
    }

    // 5. Descriptions: agents read them to choose a server. Enter keeps the suggestion (same as --yes).
    const fresh = plan.imports.filter((i) => !i.alreadyInConfig);
    if (fresh.length > 0) {
      writeOut("Describe each imported server in a few words (agents read this to pick a server).");
      const answers = await ask(
        input,
        output,
        fresh.map((imp) => `${imp.name} [${imp.description}]: `),
      );
      fresh.forEach((imp, idx) => {
        const text = answers[idx];
        if (text) descriptions[imp.name] = text;
      });
      if (Object.keys(descriptions).length > 0) plan = await replan();
    }

    // 6. Offer to save extracted secrets.
    if (options.saveSecrets === undefined && Object.keys(plan.extractedSecrets).length > 0) {
      const count = Object.keys(plan.extractedSecrets).length;
      const [raw = ""] = await ask(input, output, [
        `Save ${count} imported secret(s) to ~/.simple-mcp/.env (mode 0600) so servers keep working without shell exports? [Y/n] `,
      ]);
      const answer = raw.toLowerCase();
      if (answer === "" || answer === "y" || answer === "yes") {
        saveSecretsToEnv = true;
        plan = await replan();
      }
    }
    writeOut("");
  }

  // 7. Show one redacted preview of the file changes
  const previewText = formatSetupPreview(plan);
  if (previewText) {
    writeOut(previewText);
    writeOut("");
  }

  const totalChanges =
    plan.configChanges.length + (plan.envChange ? 1 : 0) + plan.agentChanges.length;
  if (totalChanges === 0) {
    writeOut("Everything is already up to date. No changes needed.");
    return 0;
  }

  // 8. Confirm once
  const decision = await confirmAction({
    ...(options.yes !== undefined ? { yes: options.yes } : {}),
    isTTY,
    input,
    output,
    prompt: "Apply these changes? [y/N] ",
  });
  if (!decision.confirmed) {
    console.error(decision.message);
    return 1;
  }

  // 9. Write backups, simple-mcp configs, optional .env, then agent configs
  const applied = await applySetupPlan(plan, { backupDir });
  writeOut(`Configured: ${plan.selectedAgents.map(agentLabel).join(", ")}.`);
  if (applied.backupDir) {
    writeOut(`Backups saved to: ${applied.backupDir}`);
  }
  if (plan.envChange) {
    writeOut(`Saved imported secrets to ${plan.envChange.path} (mode 0600).`);
  } else if (plan.createdEnvVars.length > 0) {
    writeOut(
      `Set these variables via \`simple-mcp env set VAR=<value> --global\` or in your shell: ${plan.createdEnvVars.join(", ")}`,
    );
  }
  return 0;
}
