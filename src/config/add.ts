import { readFile } from "node:fs/promises";
import { parse as parseToml } from "smol-toml";
import {
  ConfigSchema,
  discoverConfigPath,
  globalConfigPath,
  type ResolveConfigOptions,
} from "./config.js";
import { formatSafeParseError } from "./errors.js";
import { STARTER_CONFIG } from "./init.js";
import type { PlannedFileChange } from "./safe-write.js";

export interface AddServerOptions {
  name: string;
  command: string;
  args: string[];
  global?: boolean;
  config?: string;
  profile?: string;
  description?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export interface PlannedAddResult {
  targetPath: string;
  scope: "global" | "repo";
  creatingFile: boolean;
  replacesGlobal: boolean;
  globalPath?: string;
  change: PlannedFileChange;
}

function formatTomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
}

function renderServerBlock(options: {
  name: string;
  profile: string;
  command: string;
  args: string[];
  description?: string;
}): string {
  const serverKey = formatTomlKey(options.name);
  const profileKey = formatTomlKey(options.profile);
  const lines: string[] = [
    `[servers.${serverKey}]`,
    `default = ${JSON.stringify(options.profile)}`,
  ];
  if (options.description) {
    lines.push(`description = ${JSON.stringify(options.description)}`);
  }
  lines.push("");
  lines.push(`[servers.${serverKey}.profiles.${profileKey}]`);
  lines.push(`command = ${JSON.stringify(options.command)}`);
  if (options.args.length > 0) {
    lines.push(`args = [${options.args.map((a) => JSON.stringify(a)).join(", ")}]`);
  }
  return `${lines.join("\n")}\n`;
}

async function readOptionalFile(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

function hasServerName(rawToml: string, name: string): boolean {
  const parsed = parseToml(rawToml) as Record<string, unknown>;
  const servers = parsed.servers;
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) {
    return false;
  }
  return Object.hasOwn(servers, name);
}

/**
 * Plan adding a server entry to the closest repo config or the global config.
 * Preserves existing comments and formatting by appending the new TOML block.
 * Never executes the server command and never writes to disk.
 */
export async function planAddServer(options: AddServerOptions): Promise<PlannedAddResult> {
  const name = options.name.trim();
  if (!name) {
    throw new Error("Server name is required.");
  }
  const command = options.command.trim();
  if (!command) {
    throw new Error("Server command is required after `--`.");
  }
  const profile = options.profile?.trim() || "default";
  const resolveOpts: ResolveConfigOptions = {
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.env ? { env: options.env } : {}),
  };

  let targetPath: string;
  let scope: "global" | "repo";

  if (options.global) {
    targetPath = globalConfigPath(resolveOpts);
    scope = "global";
  } else {
    const discovery = discoverConfigPath(options.config, resolveOpts);
    if (discovery.explicit || discovery.found) {
      targetPath = discovery.configPath;
      scope = "repo";
    } else if (discovery.repoRoot) {
      targetPath = discovery.configPath;
      scope = "repo";
    } else {
      throw new Error(
        "Not inside a git repository and no .simple-mcp/config.toml found in this folder. Pass --global to add to ~/.simple-mcp/config.toml, or --config <path>.",
      );
    }
  }

  const before = await readOptionalFile(targetPath);
  const creatingFile = before === null;

  if (before !== null) {
    let exists: boolean;
    try {
      exists = hasServerName(before, name);
    } catch (err) {
      throw new Error(
        `Cannot edit ${targetPath}: existing file has ${formatSafeParseError("TOML", err)}.`,
      );
    }
    if (exists) {
      throw new Error(
        `Server "${name}" already exists in ${targetPath}. Edit the file directly to change it.`,
      );
    }
  }

  let replacesGlobal = false;
  let globalPath: string | undefined;
  if (scope === "repo") {
    const gPath = globalConfigPath(resolveOpts);
    if (gPath !== targetPath) {
      const globalRaw = await readOptionalFile(gPath);
      if (globalRaw !== null) {
        try {
          if (hasServerName(globalRaw, name)) {
            replacesGlobal = true;
            globalPath = gPath;
          }
        } catch {
          // Ignore broken global config here; `simple-mcp check` reports it.
        }
      }
    }
  }

  const block = renderServerBlock({
    name,
    profile,
    command,
    args: options.args,
    ...(options.description ? { description: options.description } : {}),
  });

  let after: string;
  if (before === null) {
    after = `${STARTER_CONFIG.trimEnd()}\n\n${block}`;
  } else if (before.trim().length === 0) {
    after = `version = 1\n\n${block}`;
  } else {
    const normalized = before.endsWith("\n") ? before : `${before}\n`;
    after = `${normalized}\n${block}`;
  }

  // Validate the resulting TOML before returning the plan.
  const parsedAfter = parseToml(after);
  const validated = ConfigSchema.safeParse(parsedAfter);
  if (!validated.success) {
    throw new Error(
      `Generated config for ${targetPath} failed validation: ${validated.error.issues[0]?.message ?? "invalid config"}`,
    );
  }

  return {
    targetPath,
    scope,
    creatingFile,
    replacesGlobal,
    ...(globalPath ? { globalPath } : {}),
    change: {
      path: targetPath,
      before,
      after,
      description: creatingFile ? `Create ${scope} config` : `Update ${scope} config`,
    },
  };
}
