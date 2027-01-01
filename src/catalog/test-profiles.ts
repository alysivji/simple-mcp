import type { LoadedLayeredConfig } from "../config/config.js";
import { describeValueSource, formatErrorFor, type SetupFailure } from "../config/errors.js";
import { highlightCommands, plainStyle, type Style } from "../config/style.js";
import { resolveServerSettings } from "../config/templates.js";
import { indexProfile } from "./catalog.js";

/** Matches the gateway's default when a server sets no `startTimeout`. */
const DEFAULT_START_TIMEOUT_MS = 30_000;

export type SettingSummary = {
  key: string;
  /** Omitted for secrets and for unset settings. */
  value?: string;
  secret: boolean;
  /** override, env, repo_env, global_env, default, or unset. */
  source: string;
};

export type ProfileTestResult = {
  server: string;
  serverDescription?: string;
  profile: string;
  profileDescription?: string;
  default: boolean;
  ok: boolean;
  durationMs: number;
  toolCount?: number;
  /** Tool names, in the order the server listed them. */
  tools?: string[];
  settings: SettingSummary[];
  /** Setup error code (for example `missing_setting`), when the failure was a setup error. */
  code?: string;
  error?: string;
};

export type TestProfilesOptions = {
  server?: string;
  profile?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
};

/**
 * Start each selected profile, list its tools, and stop it again. This is the
 * "did I connect this properly?" check: it never touches a running session.
 * A successful run also refreshes the on-disk tool catalog, like `index`.
 *
 * It proves the MCP server starts and answers. It does not prove that whatever
 * the server talks to (a browser, a dev server) is reachable; most servers only
 * connect to that on their first tool call.
 */
export async function testProfiles(
  loaded: LoadedLayeredConfig,
  opts: TestProfilesOptions = {},
): Promise<ProfileTestResult[]> {
  const now = opts.now ?? (() => Date.now());
  const env = opts.env ?? process.env;
  const { config } = loaded;
  const serverNames = opts.server ? [opts.server] : Object.keys(config.servers);
  const results: ProfileTestResult[] = [];

  for (const serverName of serverNames) {
    const server = config.servers[serverName];
    if (!server) {
      const known = Object.keys(config.servers).join(", ") || "none";
      throw new Error(`Unknown server "${serverName}" (servers: ${known}).`);
    }
    const profileNames = opts.profile ? [opts.profile] : Object.keys(server.profiles);
    const source = loaded.serverSources[serverName];
    const layer = source?.scope === "repo" ? loaded.repoConfig : loaded.globalConfig;
    const settings = summarizeSettings(
      resolveServerSettings(server.settings, {
        env,
        repoEnv: loaded.envFiles.repoValues,
        globalEnv: loaded.envFiles.globalValues,
      }),
    );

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
        ...(server.description ? { serverDescription: server.description } : {}),
        profile: profileName,
        ...(profile.description ? { profileDescription: profile.description } : {}),
        default: profileName === server.default,
        settings,
      };
      try {
        const tools = await indexProfile(profileName, profile, {
          startTimeoutMs: server.startTimeout ?? DEFAULT_START_TIMEOUT_MS,
          serverName,
          env,
          ...(source?.configPath ? { configPath: source.configPath } : {}),
          ...(layer?.rawText ? { rawText: layer.rawText } : {}),
          ...(server.settings ? { settings: server.settings } : {}),
          repoEnv: loaded.envFiles.repoValues,
          globalEnv: loaded.envFiles.globalValues,
        });
        results.push({
          ...base,
          ok: true,
          durationMs: now() - started,
          toolCount: tools.length,
          tools: tools.map((t) => t.name),
        });
      } catch (err) {
        const code = (err as Partial<SetupFailure>)?.setupError?.code;
        results.push({
          ...base,
          ok: false,
          durationMs: now() - started,
          ...(code ? { code } : {}),
          error: formatErrorFor(err, "user"),
        });
      }
    }
  }
  return results;
}

function summarizeSettings(resolved: ReturnType<typeof resolveServerSettings>): SettingSummary[] {
  return Object.values(resolved).map((r) => ({
    key: r.key,
    secret: r.definition.secret,
    source: r.source,
    ...(r.value !== undefined && !r.definition.secret ? { value: r.value } : {}),
  }));
}

function formatSetting(s: SettingSummary, envVar?: string): string {
  const shown = s.source === "unset" ? "(not set)" : s.secret ? "(secret)" : s.value;
  const from = describeValueSource(s.source, envVar);
  return `${s.key}=${shown}${from ? ` from ${from}` : ""}`;
}

export type FormatTestOptions = {
  /** List each tool's name under its profile. */
  showTools?: boolean;
  /** Setting key → env var name, for "from TILT_PORT in the shell environment". */
  envVars?: Record<string, Record<string, string>>;
  style?: Style;
};

/** Plain-text report grouped by server, so the config reads like documentation. */
export function formatProfileTestResults(
  results: ProfileTestResult[],
  opts: FormatTestOptions = {},
): string {
  if (results.length === 0) {
    return 'No servers configured. Add one with "simple-mcp add <name> -- <command...>".';
  }
  const st = opts.style ?? plainStyle;
  const lines: string[] = [];
  const missingDocs: string[] = [];
  let lastServer: string | undefined;
  for (const r of results) {
    if (r.server !== lastServer) {
      if (lastServer !== undefined) lines.push("");
      lastServer = r.server;
      lines.push(
        r.serverDescription
          ? `${st.name(r.server)} ${st.dim(`— ${r.serverDescription}`)}`
          : st.name(r.server),
      );
      if (!r.serverDescription) missingDocs.push(r.server);
      const envVars = opts.envVars?.[r.server] ?? {};
      if (r.settings.length > 0) {
        lines.push(
          st.dim(
            `  settings: ${r.settings.map((s) => formatSetting(s, envVars[s.key])).join(", ")}`,
          ),
        );
      }
    }
    if (!r.profileDescription) missingDocs.push(`${r.server}/${r.profile}`);
    const label = `${r.profile}${r.default ? " (default)" : ""}`;
    const desc = r.profileDescription ? st.dim(` — ${r.profileDescription}`) : "";
    const secs = (r.durationMs / 1000).toFixed(1);
    if (r.ok) {
      const n = r.toolCount ?? 0;
      lines.push(
        `  ${st.ok("✔")} ${label}${desc}  ${st.dim(`${n} tool${n === 1 ? "" : "s"} · ${secs}s`)}`,
      );
      if (opts.showTools && r.tools) {
        for (const tool of r.tools) lines.push(st.dim(`      ${tool}`));
      }
    } else {
      lines.push(`  ${st.fail("✘")} ${label}${desc}  ${st.fail(`failed after ${secs}s`)}`);
      for (const line of (r.error ?? "unknown error").split("\n")) {
        lines.push(`      ${highlightCommands(line, st)}`);
      }
    }
  }
  const failed = results.filter((r) => !r.ok).length;
  const n = results.length;
  lines.push("");
  lines.push(
    failed === 0
      ? st.ok(`All ${n} profile${n === 1 ? "" : "s"} started, listed tools, and stopped.`)
      : st.fail(`${failed} of ${n} profile${n === 1 ? "" : "s"} failed.`),
  );
  if (missingDocs.length > 0) {
    lines.push(
      `${st.warn("Tip:")} add a description to ${missingDocs.join(", ")}. Agents read descriptions to pick the right server and profile.`,
    );
  }
  return lines.join("\n");
}
