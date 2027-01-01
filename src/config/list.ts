import {
  loadLayeredConfig,
  type ReplacedServer,
  type ResolveConfigOptions,
  type ServerSource,
} from "./config.js";
import { formatSetupError } from "./errors.js";

export type ListServerEntry = {
  name: string;
  source: ServerSource;
  defaultProfile?: string;
  profiles: string[];
  description?: string;
  replacedGlobal?: string;
  errors?: string[];
};

export type ListResult = {
  globalConfig: { path: string; exists: boolean };
  repoConfig?: { path: string; exists: boolean };
  useGlobal: boolean;
  useGlobalSource?: string;
  servers: ListServerEntry[];
  replacedServers: ReplacedServer[];
  errors: string[];
};

/**
 * Inspect the effective configuration for a folder without starting a session.
 * Never returns `env` values.
 */
export async function listConfigs(
  explicit?: string,
  opts?: ResolveConfigOptions,
): Promise<ListResult> {
  const loaded = await loadLayeredConfig(explicit, opts);
  const replacedByName = new Map(loaded.replacedServers.map((r) => [r.name, r.globalPath]));

  const names = new Set([
    ...Object.keys(loaded.config.servers),
    ...Object.keys(loaded.serverErrors),
  ]);

  const servers: ListServerEntry[] = [];
  for (const name of [...names].sort()) {
    const source = loaded.serverSources[name] ?? {
      scope: "repo" as const,
      configPath: loaded.configPath,
    };
    const srv = loaded.config.servers[name];
    const errs = loaded.serverErrors[name];
    const replacedGlobal = replacedByName.get(name);

    servers.push({
      name,
      source,
      ...(srv ? { defaultProfile: srv.default } : {}),
      profiles: srv ? Object.keys(srv.profiles) : [],
      ...(srv?.description ? { description: srv.description } : {}),
      ...(replacedGlobal ? { replacedGlobal } : {}),
      ...(errs && errs.length > 0 ? { errors: errs.map((e) => formatSetupError(e)) } : {}),
    });
  }

  return {
    globalConfig: { path: loaded.globalPath, exists: loaded.globalFound },
    ...(loaded.repoPath ? { repoConfig: { path: loaded.repoPath, exists: loaded.repoFound } } : {}),
    useGlobal: loaded.useGlobal,
    ...(loaded.useGlobalSource ? { useGlobalSource: loaded.useGlobalSource } : {}),
    servers,
    replacedServers: loaded.replacedServers,
    errors: loaded.fileErrors.map((e) => formatSetupError(e)),
  };
}

/** Format a `ListResult` for readable terminal output. Never prints `env` values. */
export function formatListResult(result: ListResult): string {
  const lines: string[] = [];
  lines.push("Config files:");
  const globalNote = !result.useGlobal
    ? ` (ignored: useGlobal = false in ${result.useGlobalSource ?? result.repoConfig?.path ?? "repo config"})`
    : result.globalConfig.exists
      ? ""
      : " (not found)";
  lines.push(`  global: ${result.globalConfig.path}${globalNote}`);
  if (result.repoConfig) {
    lines.push(
      `  repo:   ${result.repoConfig.path}${result.repoConfig.exists ? "" : " (not found)"}`,
    );
  } else {
    lines.push("  repo:   (none)");
  }

  lines.push("");
  if (result.servers.length === 0) {
    lines.push("Servers: (none)");
  } else {
    lines.push("Servers:");
    for (const s of result.servers) {
      const profiles =
        s.profiles.length > 0
          ? s.profiles.map((p) => (p === s.defaultProfile ? `${p} (default)` : p)).join(", ")
          : "(invalid)";
      const replaced = s.replacedGlobal ? ` [replaces global: ${s.replacedGlobal}]` : "";
      const errTag = s.errors && s.errors.length > 0 ? " [ERROR]" : "";
      lines.push(`  ${s.name} (${s.source.scope}: ${s.source.configPath})${replaced}${errTag}`);
      lines.push(`    profiles: ${profiles}`);
      if (s.description) {
        lines.push(`    ${s.description}`);
      }
      if (s.errors) {
        for (const err of s.errors) {
          lines.push(`    error: ${err}`);
        }
      }
    }
  }

  if (result.errors.length > 0) {
    lines.push("", "Errors:", ...result.errors);
  }

  return lines.join("\n");
}
