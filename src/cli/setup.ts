import { createInterface } from "node:readline/promises";
import { formatValidHarnessNames, type HarnessName, isHarnessName } from "../config/install.js";
import { formatChangePreview } from "../config/safe-write.js";
import {
  applySetupPlan,
  discoverAgents,
  type FolderPlacement,
  folderServerKey,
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

export function formatSetupPreview(plan: SetupPlan): string {
  const lines: string[] = [];

  for (const w of plan.warnings) {
    lines.push(`Warning: ${w}`);
  }

  if (plan.unimported.length > 0) {
    lines.push("Servers left untouched in agent configs:");
    for (const u of plan.unimported) {
      const loc = u.directory
        ? `${u.harness}, ${u.scope}: ${u.directory}`
        : `${u.harness}, ${u.scope}`;
      lines.push(`  - ${u.name} (${loc}): ${u.reason}`);
    }
    lines.push("");
  }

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

export async function runSetupCli(options: RunSetupCliOptions = {}): Promise<number> {
  const isTTY = options.isTTY ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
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
  } else if (options.yes || !isTTY) {
    selectedAgents = installedAgents.map((a) => a.harness);
  } else {
    const names = installedAgents.map((a) => a.harness);
    const rl = createInterface({ input, output });
    try {
      const answer = await rl.question(
        `Agents to configure [${names.join(", ")}] (comma-separated, Enter for all): `,
      );
      selectedAgents = answer.trim() === "" ? names : parseAgentsFlag(answer);
    } finally {
      rl.close();
    }
  }

  // 2. Choose placement for folder-specific stdio servers
  const folderPlacements: Record<string, FolderPlacement> = {};
  const defaultFolderPlacement = options.folderServers
    ? parseFolderPlacementFlag(options.folderServers)
    : undefined;

  const selectedSet = new Set<HarnessName>(selectedAgents);
  const folderServers = discovery.agents
    .filter((a) => selectedSet.has(a.harness) && !a.parseError)
    .flatMap((a) => a.servers)
    .filter((s) => s.scope === "local" && s.transport === "stdio");

  if (folderServers.length > 0) {
    if (defaultFolderPlacement) {
      for (const srv of folderServers) {
        const key = folderServerKey(srv.directory ?? "", srv.name);
        folderPlacements[key] =
          defaultFolderPlacement === "repo" && srv.folderExists === false
            ? "skip"
            : defaultFolderPlacement;
      }
    } else if (options.yes || !isTTY) {
      for (const srv of folderServers) {
        folderPlacements[folderServerKey(srv.directory ?? "", srv.name)] = "skip";
      }
    } else {
      const rl = createInterface({ input, output });
      try {
        for (const srv of folderServers) {
          const dir = srv.directory ?? "";
          const key = folderServerKey(dir, srv.name);
          const prompt =
            srv.folderExists === false
              ? `Folder-specific server "${srv.name}" in ${dir} (folder no longer exists): [g]lobal or [s]kip? [s] `
              : `Folder-specific server "${srv.name}" in ${dir}: [g]lobal, [r]epo, or [s]kip? [s] `;
          const raw = (await rl.question(prompt)).trim().toLowerCase();
          if (raw === "g" || raw === "global") {
            folderPlacements[key] = "global";
          } else if ((raw === "r" || raw === "repo") && srv.folderExists !== false) {
            folderPlacements[key] = "repo";
          } else {
            folderPlacements[key] = "skip";
          }
        }
      } finally {
        rl.close();
      }
    }
  }

  // 3. Plan everything (first without saving secrets, so we know if any were extracted)
  let saveSecretsToEnv = options.saveSecrets ?? false;
  let plan = await planSetup({
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    ...(options.env ? { env: options.env } : {}),
    selectedAgents,
    folderPlacements,
    saveSecretsToEnv,
  });

  if (
    options.saveSecrets === undefined &&
    !options.yes &&
    isTTY &&
    Object.keys(plan.extractedSecrets).length > 0
  ) {
    const count = Object.keys(plan.extractedSecrets).length;
    const rl = createInterface({ input, output });
    try {
      const answer = (
        await rl.question(
          `Save ${count} imported secret(s) to ~/.simple-mcp/.env (mode 0600) so servers keep working without shell exports? [Y/n] `,
        )
      )
        .trim()
        .toLowerCase();
      if (answer === "" || answer === "y" || answer === "yes") {
        saveSecretsToEnv = true;
        plan = await planSetup({
          ...(options.homeDir ? { homeDir: options.homeDir } : {}),
          ...(options.env ? { env: options.env } : {}),
          selectedAgents,
          folderPlacements,
          saveSecretsToEnv: true,
        });
      }
    } finally {
      rl.close();
    }
  }

  // 4. Show one redacted preview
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

  // 5. Confirm once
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

  // 6. Write backups, simple-mcp configs, optional .env, then agent configs
  const applied = await applySetupPlan(plan);
  writeOut(`Configured: ${plan.selectedAgents.join(", ")}.`);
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
