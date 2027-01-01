import type { LoadedLayeredConfig } from "../config/config.js";
import { indexProfile } from "./catalog.js";

/** Matches the gateway's default when a server sets no `startTimeout`. */
const DEFAULT_START_TIMEOUT_MS = 30_000;

export type ProfileTestResult = {
  server: string;
  profile: string;
  default: boolean;
  ok: boolean;
  durationMs: number;
  toolCount?: number;
  error?: string;
};

export type TestProfilesOptions = {
  server?: string;
  profile?: string;
  now?: () => number;
};

/**
 * Start each selected profile, list its tools, and stop it again. This is the
 * "did I connect this properly?" check: it never touches a running session.
 * A successful run also refreshes the on-disk tool catalog, like `index`.
 */
export async function testProfiles(
  loaded: LoadedLayeredConfig,
  opts: TestProfilesOptions = {},
): Promise<ProfileTestResult[]> {
  const now = opts.now ?? (() => Date.now());
  const { config } = loaded;
  const serverNames = opts.server ? [opts.server] : Object.keys(config.servers);
  const results: ProfileTestResult[] = [];

  for (const serverName of serverNames) {
    const server = config.servers[serverName];
    if (!server) {
      throw new Error(
        `Unknown server "${serverName}". Run "simple-mcp list" to see configured servers.`,
      );
    }
    const profileNames = opts.profile ? [opts.profile] : Object.keys(server.profiles);
    const source = loaded.serverSources[serverName];
    const layer = source?.scope === "repo" ? loaded.repoConfig : loaded.globalConfig;

    for (const profileName of profileNames) {
      const profile = server.profiles[profileName];
      if (!profile) {
        const known = Object.keys(server.profiles).join(", ");
        throw new Error(
          `Unknown profile "${profileName}" for server "${serverName}" (profiles: ${known}).`,
        );
      }
      const started = now();
      const base = {
        server: serverName,
        profile: profileName,
        default: profileName === server.default,
      };
      try {
        const tools = await indexProfile(profileName, profile, {
          startTimeoutMs: server.startTimeout ?? DEFAULT_START_TIMEOUT_MS,
          serverName,
          ...(source?.configPath ? { configPath: source.configPath } : {}),
          ...(layer?.rawText ? { rawText: layer.rawText } : {}),
          ...(server.settings ? { settings: server.settings } : {}),
          ...(loaded.envFiles.repoValues ? { repoEnv: loaded.envFiles.repoValues } : {}),
          ...(loaded.envFiles.globalValues ? { globalEnv: loaded.envFiles.globalValues } : {}),
        });
        results.push({ ...base, ok: true, durationMs: now() - started, toolCount: tools.length });
      } catch (err) {
        results.push({
          ...base,
          ok: false,
          durationMs: now() - started,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
  return results;
}

/** Plain-text report: one line per profile, failure details indented below. */
export function formatProfileTestResults(results: ProfileTestResult[]): string {
  if (results.length === 0) {
    return 'No servers configured. Add one with "simple-mcp add <name> -- <command...>".';
  }
  const lines: string[] = [];
  for (const r of results) {
    const label = `${r.server}/${r.profile}${r.default ? " (default)" : ""}`;
    const secs = (r.durationMs / 1000).toFixed(1);
    if (r.ok) {
      const n = r.toolCount ?? 0;
      lines.push(`✔ ${label}: connected, ${n} tool${n === 1 ? "" : "s"} in ${secs}s (stopped)`);
    } else {
      lines.push(`✘ ${label}: failed after ${secs}s`);
      for (const line of (r.error ?? "unknown error").split("\n")) {
        lines.push(`    ${line}`);
      }
    }
  }
  const failed = results.filter((r) => !r.ok).length;
  lines.push(
    failed === 0
      ? `All ${results.length} profile${results.length === 1 ? "" : "s"} connected.`
      : `${failed} of ${results.length} profile${results.length === 1 ? "" : "s"} failed.`,
  );
  return lines.join("\n");
}
