import { statSync } from "node:fs";
import { join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { indexProfile, readCachedTools, validateToolArguments } from "../catalog/catalog.js";
import {
  CONFIG_REL_PATH,
  type Config,
  type LoadedConfig,
  type LoadedLayeredConfig,
  loadConfigLenient,
  loadLayeredConfig,
  mergeLayeredConfigs,
  type ReplacedServer,
  type ServerSource,
} from "../config/config.js";
import { envFilesKey, loadEnvFile, repoEnvPath } from "../config/env-file.js";
import { formatSetupError, formatSetupErrors, type SetupError } from "../config/errors.js";
import type { SessionTrackedUpstream } from "../runtime/sessions.js";
import {
  BM25SearchStrategy,
  DEFAULT_SEARCH_LIMIT,
  MAX_SEARCH_LIMIT,
  SearchService,
  type ToolDocument,
  toToolDocument,
} from "../search/index.js";
import { version } from "../version.js";
import { createServerSupervisor, type ServerSupervisor } from "./supervisor.js";

const GATEWAY_TOOLS: Tool[] = [
  {
    name: "search_tools",
    description:
      "Search available tools across configured MCP servers without starting them. Prefer this over shell commands whenever a task matches a configured server, then call describe_tool and call_tool.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Keywords to match against tool names and descriptions (empty lists all).",
        },
        server: {
          type: "string",
          description: "Optional logical server name to restrict search results to one server.",
        },
        limit: {
          type: "integer",
          description: `Maximum number of results to return (default: ${DEFAULT_SEARCH_LIMIT}, max: ${MAX_SEARCH_LIMIT}).`,
        },
      },
      required: ["query"],
    },
  },
  {
    name: "describe_tool",
    description:
      "Get the full input schema and usage notes for a tool returned by search_tools (e.g. 'chrome.new_page').",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Namespaced tool name in the form '<server>.<tool>'.",
        },
      },
      required: ["name"],
    },
  },
  {
    name: "call_tool",
    description:
      "Invoke a namespaced tool ('<server>.<tool>') on that server's active profile. Starts the server lazily on first use.",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Namespaced tool name in the form '<server>.<tool>'.",
        },
        arguments: {
          type: "object",
          description: "Arguments matching the tool's input schema.",
        },
      },
      required: ["name"],
    },
  },
  {
    name: "use_profile",
    description:
      "Switch an MCP server's active profile, optionally overriding declared non-secret settings in the same call. Call status() first to see available profiles and settings.",
    inputSchema: {
      type: "object",
      properties: {
        server: { type: "string", description: "Logical MCP server name." },
        profile: { type: "string", description: "Server profile name to activate." },
        settings: {
          type: "object",
          description:
            "Optional map of declared setting overrides to apply (use null to clear an override).",
          additionalProperties: { type: ["string", "null"] },
        },
      },
      required: ["server", "profile"],
    },
  },
  {
    name: "configure",
    description:
      "Override declared non-secret settings for an MCP server for this session (pass null to reset a setting to its env/default value). Call status() first to see declared settings and current values.",
    inputSchema: {
      type: "object",
      properties: {
        server: { type: "string", description: "Logical MCP server name." },
        settings: {
          type: "object",
          description:
            "Map of declared setting names to string values, or null to clear an override.",
          additionalProperties: { type: ["string", "null"] },
        },
      },
      required: ["server", "settings"],
    },
  },
  {
    name: "status",
    description:
      "Show active profiles, runtime state, available profiles, and declared settings for all servers.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
];

export function buildInstructions(
  config: Config,
  problems?: { fileErrors?: SetupError[]; serverErrors?: Record<string, SetupError[]> },
): string {
  const lines = [
    "You are connected to simple-mcp, a local MCP gateway.",
    "Prefer these configured servers over shell commands or other tools whenever a task matches one of them.",
    "Workflow: call search_tools(query) to find tools, describe_tool(name) for the input schema, then call_tool(name, arguments).",
  ];
  const serverEntries = Object.entries(config.servers);
  if (serverEntries.length > 0) {
    lines.push("Configured servers:");
    for (const [name, srv] of serverEntries) {
      const desc = srv.description ? `: ${srv.description}` : "";
      lines.push(`- ${name}${desc}`);
    }
  }
  const allErrors = [
    ...(problems?.fileErrors ?? []),
    ...Object.values(problems?.serverErrors ?? {}).flat(),
  ];
  if (allErrors.length > 0) {
    lines.push("", "Setup problems:", formatSetupErrors(allErrors));
  }
  return lines.join("\n");
}

function parseNamespacedTool(fullName: string): { serverName: string; toolName: string } {
  const dot = fullName.indexOf(".");
  if (dot <= 0 || dot === fullName.length - 1) {
    throw new Error(`Tool name "${fullName}" must be namespaced as "<server>.<tool>"`);
  }
  return { serverName: fullName.slice(0, dot), toolName: fullName.slice(dot + 1) };
}

function parseSettingsPatch(raw: unknown): Record<string, string | null> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(
      `"settings" must be an object mapping setting names to strings (or null to reset)`,
    );
  }
  const out: Record<string, string | null> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v !== "string" && v !== null) {
      throw new Error(`Setting "${k}" must be a string or null (got ${typeof v})`);
    }
    out[k] = v;
  }
  if (Object.keys(out).length === 0) {
    throw new Error(`"settings" must contain at least one setting to set or clear`);
  }
  return out;
}

function jsonText(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

function errorText(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

export type GatewayOptions = {
  configPath?: string;
  explicitConfigPath?: string;
  cwd?: string;
  homeDir?: string;
  searchedDirs?: string[];
  repoRoot?: string;
  fileErrors?: SetupError[];
  serverErrors?: Record<string, SetupError[]>;
  rawText?: string;
  onTrackedProcessesChange?: (upstreams: Record<string, SessionTrackedUpstream>) => void;
};

function isLoadedConfig(input: Config | LoadedConfig | LoadedLayeredConfig): input is LoadedConfig {
  return "fileErrors" in input && "serverErrors" in input;
}

function isLayeredConfig(
  input: Config | LoadedConfig | LoadedLayeredConfig,
): input is LoadedLayeredConfig {
  return isLoadedConfig(input) && "serverSources" in input && "globalPath" in input;
}

export type ReloadNotice = {
  reloaded: true;
  profileFallbacks: { server: string; from: string; to: string }[];
};

function configFileKey(loaded: { rawText?: string; fileErrors: SetupError[] }): string {
  if (loaded.rawText !== undefined) return `ok:${loaded.rawText}`;
  return `err:${loaded.fileErrors.map((e) => `${e.code}:${e.problem}`).join("|")}`;
}

function isUnparseable(loaded: LoadedConfig): boolean {
  return (
    loaded.fileErrors.length > 0 &&
    Object.keys(loaded.config.servers).length === 0 &&
    Object.keys(loaded.serverErrors).length === 0
  );
}

function layeredFileKey(loaded: LoadedLayeredConfig): string {
  const gKey =
    loaded.useGlobal && loaded.globalFound ? configFileKey(loaded.globalConfig) : "disabled";
  const rKey = loaded.repoConfig ? configFileKey(loaded.repoConfig) : "missing";
  const eKey = envFilesKey(loaded.envFiles);
  return `${loaded.useGlobal}:${loaded.globalPath}:${gKey}||${loaded.repoPath ?? ""}:${rKey}||${eKey}`;
}

export function createGateway(
  configOrLoaded: Config | LoadedConfig | LoadedLayeredConfig,
  opts?: GatewayOptions,
) {
  let config = isLoadedConfig(configOrLoaded) ? configOrLoaded.config : configOrLoaded;
  let configPath =
    opts?.configPath ?? (isLoadedConfig(configOrLoaded) ? configOrLoaded.configPath : undefined);
  const searchedDirs = opts?.searchedDirs ?? [];
  const repoRoot = opts?.repoRoot;
  let fileErrors =
    opts?.fileErrors ?? (isLoadedConfig(configOrLoaded) ? configOrLoaded.fileErrors : []);
  let configPathLocked = !(
    searchedDirs.length > 0 && fileErrors.some((e) => e.code === "config_missing")
  );
  let serverErrors =
    opts?.serverErrors ?? (isLoadedConfig(configOrLoaded) ? configOrLoaded.serverErrors : {});
  let serverSources: Record<string, ServerSource> = isLayeredConfig(configOrLoaded)
    ? { ...configOrLoaded.serverSources }
    : {};
  let replacedServers: ReplacedServer[] = isLayeredConfig(configOrLoaded)
    ? [...configOrLoaded.replacedServers]
    : [];
  let globalConfigPath = isLayeredConfig(configOrLoaded) ? configOrLoaded.globalPath : undefined;
  let globalFound = isLayeredConfig(configOrLoaded) ? configOrLoaded.globalFound : false;
  let repoConfigPath = isLayeredConfig(configOrLoaded) ? configOrLoaded.repoPath : undefined;
  let repoFound = isLayeredConfig(configOrLoaded) ? configOrLoaded.repoFound : false;
  let useGlobal = isLayeredConfig(configOrLoaded) ? configOrLoaded.useGlobal : true;
  let useGlobalSource = isLayeredConfig(configOrLoaded)
    ? configOrLoaded.useGlobalSource
    : undefined;
  let globalRawText = isLayeredConfig(configOrLoaded)
    ? configOrLoaded.globalConfig.rawText
    : undefined;
  let repoRawText = isLayeredConfig(configOrLoaded)
    ? configOrLoaded.repoConfig?.rawText
    : undefined;
  let globalEnv: Record<string, string> = isLayeredConfig(configOrLoaded)
    ? configOrLoaded.envFiles.globalValues
    : {};
  let repoEnv: Record<string, string> = isLayeredConfig(configOrLoaded)
    ? configOrLoaded.envFiles.repoValues
    : {};
  let globalEnvFilePath = isLayeredConfig(configOrLoaded)
    ? configOrLoaded.envFiles.globalPath
    : undefined;
  let globalEnvFound = isLayeredConfig(configOrLoaded)
    ? configOrLoaded.envFiles.globalFound
    : false;
  let repoEnvFilePath = isLayeredConfig(configOrLoaded)
    ? configOrLoaded.envFiles.repoPath
    : undefined;
  let repoEnvFound = isLayeredConfig(configOrLoaded) ? configOrLoaded.envFiles.repoFound : false;
  let singleFileEnvKey: string | undefined;

  const layered = isLayeredConfig(configOrLoaded);
  const explicitConfigPath = opts?.explicitConfigPath;
  const reloadOpts = {
    ...(opts?.cwd ? { cwd: opts.cwd } : {}),
    ...(opts?.homeDir ? { homeDir: opts.homeDir } : {}),
  };
  let lastValidGlobal: LoadedConfig | undefined =
    layered &&
    configOrLoaded.useGlobal &&
    configOrLoaded.globalFound &&
    !isUnparseable(configOrLoaded.globalConfig)
      ? configOrLoaded.globalConfig
      : undefined;
  let lastValidRepo: LoadedConfig | undefined =
    layered && configOrLoaded.repoConfig && !isUnparseable(configOrLoaded.repoConfig)
      ? configOrLoaded.repoConfig
      : undefined;

  let rawText =
    opts?.rawText ?? (isLoadedConfig(configOrLoaded) ? configOrLoaded.rawText : undefined);
  let lastFileKey = layered
    ? layeredFileKey(configOrLoaded)
    : configFileKey({ ...(rawText !== undefined ? { rawText } : {}), fileErrors });
  let loadedAt = new Date().toISOString();
  /** Non-empty when the file became unreadable/unparseable mid-session while servers keep running. */
  let staleFileErrors: SetupError[] = [];

  const trackedUpstreams: Record<string, SessionTrackedUpstream> = {};
  const trackedIndexers = new Map<
    string,
    { serverName: string; tracked: SessionTrackedUpstream }
  >();

  function publishTrackedProcesses() {
    if (!opts?.onTrackedProcessesChange) return;
    const combined = { ...trackedUpstreams };
    for (const { serverName, tracked } of trackedIndexers.values()) {
      combined[serverName] = {
        processes: [...(combined[serverName]?.processes ?? []), ...tracked.processes],
      };
    }
    opts.onTrackedProcessesChange(combined);
  }

  const supervisors = new Map<string, ServerSupervisor>();

  function rawTextForServer(name: string): string | undefined {
    const src = serverSources[name];
    if (src?.scope === "global") return globalRawText;
    if (src?.scope === "repo") return repoRawText;
    return rawText;
  }

  function addSupervisor(name: string, srvConfig: Config["servers"][string]) {
    const srvConfigPath = serverSources[name]?.configPath ?? configPath;
    const srvRawText = rawTextForServer(name);
    supervisors.set(
      name,
      createServerSupervisor(name, srvConfig, {
        ...(srvConfigPath ? { configPath: srvConfigPath } : {}),
        ...(srvRawText !== undefined ? { rawText: srvRawText } : {}),
        repoEnv,
        globalEnv,
        onTrackedProcessesChange: (tracked) => {
          if (tracked && tracked.processes.length > 0) {
            trackedUpstreams[name] = tracked;
          } else {
            delete trackedUpstreams[name];
          }
          publishTrackedProcesses();
        },
      }),
    );
  }

  for (const [name, srvConfig] of Object.entries(config.servers)) {
    addSupervisor(name, srvConfig);
  }

  const indexing = new Set<string>();
  const indexJobs = new Set<Promise<void>>();
  const activeIndexers = new Map<string, AbortController>();
  const searchService = new SearchService(new BM25SearchStrategy());
  let closed = false;
  let reloadInFlight: Promise<ReloadNotice | null> | null = null;
  let reloadCount = 0;

  const instructions = buildInstructions(config, { fileErrors, serverErrors });
  const server = new Server(
    { name: "simple-mcp", version },
    { capabilities: { tools: {} }, instructions },
  );

  async function applyLayeredReload(): Promise<ReloadNotice | null> {
    if (closed) return null;
    const next = await loadLayeredConfig(explicitConfigPath, reloadOpts);
    const nextKey = layeredFileKey(next);
    if (nextKey === lastFileKey) return null;
    lastFileKey = nextKey;
    reloadCount++;

    const staleErrors: SetupError[] = [];
    let effectiveRepo: LoadedConfig | undefined = next.repoConfig;
    let repoKeptStale = false;
    if (next.repoConfig && next.repoFound && isUnparseable(next.repoConfig)) {
      if (lastValidRepo) {
        effectiveRepo = lastValidRepo;
        staleErrors.push(...next.repoConfig.fileErrors);
        repoKeptStale = true;
      }
    } else {
      lastValidRepo = next.repoFound ? next.repoConfig : undefined;
    }

    const effectiveUseGlobal = effectiveRepo?.config.useGlobal ?? true;
    const effectiveUseGlobalSource = effectiveUseGlobal ? undefined : effectiveRepo?.configPath;

    let effectiveGlobal: LoadedConfig;
    let globalKeptStale = false;
    if (!effectiveUseGlobal) {
      effectiveGlobal = {
        configPath: next.globalPath,
        config: { version: 1, useGlobal: true, servers: {} },
        fileErrors: [],
        serverErrors: {},
      };
    } else {
      effectiveGlobal = next.globalConfig;
      if (next.globalFound && isUnparseable(next.globalConfig)) {
        if (lastValidGlobal) {
          effectiveGlobal = lastValidGlobal;
          staleErrors.push(...next.globalConfig.fileErrors);
          globalKeptStale = true;
        }
      } else {
        lastValidGlobal = next.globalFound ? next.globalConfig : undefined;
      }
    }

    const merged = mergeLayeredConfigs(next.globalPath, effectiveGlobal, effectiveRepo);
    const allFileErrors = [
      ...merged.fileErrors,
      ...next.envFiles.errors,
      ...staleErrors.filter((e) => !merged.fileErrors.includes(e)),
    ];

    const envChanged =
      JSON.stringify(next.envFiles.repoValues) !== JSON.stringify(repoEnv) ||
      JSON.stringify(next.envFiles.globalValues) !== JSON.stringify(globalEnv);

    // If the only change was a file becoming unparseable and we kept its last valid version,
    // keep running servers untouched and surface the stale error on every response.
    if (
      (globalKeptStale || repoKeptStale) &&
      !envChanged &&
      supervisors.size > 0 &&
      JSON.stringify(merged.config) === JSON.stringify(config) &&
      JSON.stringify(merged.serverErrors) === JSON.stringify(serverErrors)
    ) {
      fileErrors = allFileErrors;
      staleFileErrors = staleErrors;
      return null;
    }

    config = merged.config;
    configPath = next.configPath;
    globalConfigPath = next.globalPath;
    globalFound = next.globalFound;
    repoConfigPath = next.repoPath;
    repoFound = next.repoFound;
    useGlobal = effectiveUseGlobal;
    useGlobalSource = effectiveUseGlobalSource;
    fileErrors = allFileErrors;
    staleFileErrors = staleErrors;
    serverErrors = merged.serverErrors;
    serverSources = merged.serverSources;
    replacedServers = merged.replacedServers;
    globalRawText = effectiveGlobal.rawText;
    repoRawText = effectiveRepo?.rawText;
    globalEnv = next.envFiles.globalValues;
    repoEnv = next.envFiles.repoValues;
    globalEnvFilePath = next.envFiles.globalPath;
    globalEnvFound = next.envFiles.globalFound;
    repoEnvFilePath = next.envFiles.repoPath;
    repoEnvFound = next.envFiles.repoFound;
    rawText = next.rawText;
    loadedAt = new Date().toISOString();

    const profileFallbacks: { server: string; from: string; to: string }[] = [];

    for (const [name, sup] of [...supervisors.entries()]) {
      const nextSrv = merged.config.servers[name];
      if (nextSrv) {
        const res = await sup.updateConfig(nextSrv, rawTextForServer(name), {
          repoEnv,
          globalEnv,
        });
        if (res.profileFallback) {
          profileFallbacks.push({ server: name, ...res.profileFallback });
        }
      } else if (merged.serverErrors[name]) {
        await sup.markConfigBroken();
      } else {
        supervisors.delete(name);
        await sup.close();
      }
    }

    for (const [name, srvConfig] of Object.entries(merged.config.servers)) {
      if (!supervisors.has(name)) {
        addSupervisor(name, srvConfig);
      }
    }

    indexProfiles(merged.config);
    return { reloaded: true, profileFallbacks };
  }

  async function applyReload(): Promise<ReloadNotice | null> {
    if (layered) return applyLayeredReload();
    if (!configPath || closed) return null;
    if (!configPathLocked && searchedDirs.length > 0) {
      for (const dir of searchedDirs) {
        const candidate = join(dir, CONFIG_REL_PATH);
        try {
          if (statSync(candidate).isFile()) {
            configPath = candidate;
            configPathLocked = true;
            break;
          }
        } catch {
          // Not created yet
        }
      }
    }
    const loaded = await loadConfigLenient(
      configPath,
      !configPathLocked && searchedDirs.length > 0
        ? { searchedDirs, ...(repoRoot ? { repoRoot } : {}) }
        : undefined,
    );
    const siblingEnvPath = repoEnvPath(configPath);
    const siblingEnv = siblingEnvPath ? await loadEnvFile(siblingEnvPath) : undefined;
    const nextEnvKey = siblingEnv?.found ? `found:${siblingEnv.rawText ?? "err"}` : "missing";
    if (singleFileEnvKey === undefined) {
      singleFileEnvKey = nextEnvKey;
      if (siblingEnv?.found) {
        repoEnv = siblingEnv.values;
        repoEnvFilePath = siblingEnvPath;
        repoEnvFound = true;
      }
    }
    const nextKey = configFileKey(loaded);
    if (nextKey === lastFileKey && nextEnvKey === singleFileEnvKey) return null;
    lastFileKey = nextKey;
    singleFileEnvKey = nextEnvKey;
    reloadCount++;

    // Unreadable or unparseable file: keep running servers on last valid config,
    // and surface the file error on every gateway response until fixed.
    const unparseable =
      loaded.fileErrors.length > 0 &&
      Object.keys(loaded.config.servers).length === 0 &&
      Object.keys(loaded.serverErrors).length === 0;
    if (unparseable) {
      fileErrors = loaded.fileErrors;
      if (supervisors.size > 0) {
        staleFileErrors = loaded.fileErrors;
      }
      return null;
    }

    config = loaded.config;
    fileErrors = [...loaded.fileErrors, ...(siblingEnv?.errors ?? [])];
    staleFileErrors = [];
    serverErrors = loaded.serverErrors;
    rawText = loaded.rawText;
    repoEnv = siblingEnv?.values ?? {};
    repoEnvFilePath = siblingEnvPath;
    repoEnvFound = siblingEnv?.found ?? false;
    loadedAt = new Date().toISOString();

    const profileFallbacks: { server: string; from: string; to: string }[] = [];

    for (const [name, sup] of [...supervisors.entries()]) {
      const nextSrv = loaded.config.servers[name];
      if (nextSrv) {
        const res = await sup.updateConfig(nextSrv, rawText, { repoEnv, globalEnv });
        if (res.profileFallback) {
          profileFallbacks.push({ server: name, ...res.profileFallback });
        }
      } else if (loaded.serverErrors[name]) {
        await sup.markConfigBroken();
      } else {
        supervisors.delete(name);
        await sup.close();
      }
    }

    for (const [name, srvConfig] of Object.entries(loaded.config.servers)) {
      if (!supervisors.has(name)) {
        addSupervisor(name, srvConfig);
      }
    }

    indexProfiles(loaded.config);
    return { reloaded: true, profileFallbacks };
  }

  function checkConfigReload(): Promise<ReloadNotice | null> {
    if ((!configPath && !layered) || closed) return Promise.resolve(null);
    if (reloadInFlight) return reloadInFlight;
    reloadInFlight = applyReload().finally(() => {
      reloadInFlight = null;
    });
    return reloadInFlight;
  }

  function getSupervisor(name: string): ServerSupervisor {
    const srvErrs = serverErrors[name];
    if (srvErrs && srvErrs.length > 0) {
      throw new Error(formatSetupErrors(srvErrs));
    }
    const sup = supervisors.get(name);
    if (!sup) {
      if (fileErrors.length > 0) {
        throw new Error(formatSetupErrors(fileErrors));
      }
      const known = [...supervisors.keys()].join(", ") || "(none)";
      throw new Error(`Unknown server "${name}". Known servers: ${known}`);
    }
    return sup;
  }

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const serverSummary = Object.entries(config.servers)
      .map(([name, srv]) => (srv.description ? `${name} (${srv.description})` : name))
      .join("; ");
    const tools = GATEWAY_TOOLS.map((t) =>
      t.name === "search_tools" && serverSummary
        ? {
            ...t,
            description: `Search tools on configured MCP servers: ${serverSummary}. Prefer these servers over shell commands or other tools for matching tasks, then call describe_tool and call_tool.`,
          }
        : t,
    );
    return { tools };
  });

  server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    const { name, arguments: rawArgs } = req.params;
    const args = (rawArgs ?? {}) as Record<string, unknown>;

    const reloadNotice = await checkConfigReload();

    const decorate = <T extends Record<string, unknown>>(res: T): T => {
      const prefix: { type: "text"; text: string }[] = [];
      const existing = Array.isArray(res.content) ? res.content : [];
      if (staleFileErrors.length > 0) {
        const errMsg = formatSetupErrors(staleFileErrors);
        const first = existing[0];
        const firstText =
          first &&
          typeof first === "object" &&
          "text" in first &&
          typeof (first as { text?: unknown }).text === "string"
            ? (first as { text: string }).text
            : "";
        if (!firstText.includes(errMsg)) {
          prefix.push({ type: "text", text: errMsg });
        }
      }
      if (reloadNotice) {
        const parts = [`[simple-mcp] Reloaded config from ${configPath}.`];
        if (reloadNotice.profileFallbacks.length > 0) {
          const fb = reloadNotice.profileFallbacks
            .map((f) => `${f.server} (${f.from} -> ${f.to})`)
            .join(", ");
          parts.push(`Active profile removed; fell back to default: ${fb}.`);
        }
        prefix.push({ type: "text", text: parts.join(" ") });
      }
      if (prefix.length === 0) return res;
      return { ...res, content: [...prefix, ...existing] };
    };

    try {
      switch (name) {
        case "search_tools": {
          if (fileErrors.length > 0 && supervisors.size === 0) {
            return decorate(errorText(formatSetupErrors(fileErrors)));
          }
          const query = typeof args.query === "string" ? args.query : "";
          const serverFilter =
            typeof args.server === "string" && args.server.trim() ? args.server.trim() : undefined;
          const limit =
            typeof args.limit === "number" && Number.isFinite(args.limit) ? args.limit : undefined;
          const documents: ToolDocument[] = [];
          const uncached: string[] = [];
          const stillIndexing: string[] = [];

          for (const [srvName, sup] of supervisors) {
            if (serverErrors[srvName]?.length) continue;
            if (serverFilter && srvName !== serverFilter) continue;
            const { name: profName, profile } = sup.getActiveProfile();
            const key = `${srvName}:${profName}`;
            const tools = await readCachedTools(profile);
            if (!tools) {
              if (indexing.has(key)) {
                stillIndexing.push(key);
              } else {
                uncached.push(key);
              }
              continue;
            }
            const usage = [sup.config.usage, profile.usage].filter(Boolean).join(" ") || undefined;
            for (const tool of tools) {
              documents.push(
                toToolDocument({
                  server: srvName,
                  profile: profName,
                  ...(sup.config.description ? { serverDescription: sup.config.description } : {}),
                  ...(usage ? { usage } : {}),
                  tool,
                }),
              );
            }
          }

          const searchResponse = searchService.search(documents, query, {
            ...(serverFilter ? { server: serverFilter } : {}),
            ...(limit !== undefined ? { limit } : {}),
          });
          const knownErrors = [...fileErrors, ...Object.values(serverErrors).flat()].map((e) =>
            formatSetupError(e),
          );
          return decorate(
            jsonText({
              results: searchResponse.results,
              ...(searchResponse.truncated
                ? { totalMatches: searchResponse.totalMatches, truncated: true }
                : {}),
              ...(knownErrors.length > 0 ? { errors: knownErrors } : {}),
              ...(stillIndexing.length > 0
                ? {
                    indexing: stillIndexing,
                    note: `Catalog is still being indexed for: ${stillIndexing.join(", ")}. Retry search_tools shortly.`,
                  }
                : {}),
              ...(uncached.length > 0 ? { uncached } : {}),
            }),
          );
        }

        case "describe_tool": {
          const fullName = typeof args.name === "string" ? args.name : "";
          const { serverName, toolName } = parseNamespacedTool(fullName);
          const sup = getSupervisor(serverName);
          const { name: profName, profile } = sup.getActiveProfile();
          const tools = await readCachedTools(profile);
          if (!tools) {
            const key = `${serverName}:${profName}`;
            if (indexing.has(key)) {
              return decorate(
                errorText(
                  `Tool catalog for ${key} is still being indexed. Retry describe_tool shortly.`,
                ),
              );
            }
            return decorate(
              errorText(`No cached tool catalog for ${key}. Run "simple-mcp index" first.`),
            );
          }
          const tool = tools.find((t) => t.name === toolName);
          if (!tool) {
            return decorate(
              errorText(`Tool "${fullName}" not found on active profile "${profName}".`),
            );
          }
          const usage = [sup.config.usage, profile.usage].filter(Boolean).join(" ") || undefined;
          return decorate(
            jsonText({
              name: fullName,
              description: tool.description ?? "",
              inputSchema: tool.inputSchema,
              server: serverName,
              profile: profName,
              ...(usage ? { usage } : {}),
            }),
          );
        }

        case "call_tool": {
          const fullName = typeof args.name === "string" ? args.name : "";
          const { serverName, toolName } = parseNamespacedTool(fullName);
          const sup = getSupervisor(serverName);
          const toolArgs = (args.arguments ?? {}) as Record<string, unknown>;
          if (typeof toolArgs !== "object" || toolArgs === null || Array.isArray(toolArgs)) {
            return decorate(errorText(`"arguments" must be an object`));
          }

          const { profile } = sup.getActiveProfile();
          const cached = await readCachedTools(profile);
          if (cached) {
            const tool = cached.find((t) => t.name === toolName);
            if (!tool) {
              return decorate(
                errorText(
                  `Tool "${fullName}" not found in catalog for active profile "${sup.getActiveProfile().name}".`,
                ),
              );
            }
            const errors = validateToolArguments(tool.inputSchema, toolArgs);
            if (errors.length > 0) {
              return decorate(
                errorText(`Invalid arguments for "${fullName}": ${errors.join("; ")}`),
              );
            }
          }

          return decorate(await sup.callTool(toolName, toolArgs, extra.signal));
        }

        case "use_profile": {
          const serverName = typeof args.server === "string" ? args.server : "";
          const profileName = typeof args.profile === "string" ? args.profile : "";
          const settingsPatch =
            args.settings !== undefined ? parseSettingsPatch(args.settings) : undefined;
          const sup = getSupervisor(serverName);
          const result = await sup.switchProfile(profileName, {
            fromAgent: true,
            ...(settingsPatch !== undefined ? { settings: settingsPatch } : {}),
          });
          return decorate(jsonText(result));
        }

        case "configure": {
          const serverName = typeof args.server === "string" ? args.server : "";
          const settingsPatch = parseSettingsPatch(args.settings);
          const sup = getSupervisor(serverName);
          const result = await sup.configure(settingsPatch, { fromAgent: true });
          return decorate(jsonText(result));
        }

        case "status": {
          return decorate(jsonText(status()));
        }

        default:
          return decorate(errorText(`Unknown gateway tool "${name}"`));
      }
    } catch (err) {
      return decorate(errorText(err instanceof Error ? err.message : String(err)));
    }
  });

  function status(serverName?: string) {
    if (serverName) {
      const source = serverSources[serverName];
      const srvErrs = serverErrors[serverName];
      if (srvErrs && srvErrs.length > 0) {
        return {
          server: serverName,
          state: "error",
          ...(source ? { source } : {}),
          errors: srvErrs.map((e) => formatSetupError(e)),
        };
      }
      return {
        ...getSupervisor(serverName).status(),
        ...(source ? { source } : {}),
      };
    }
    const servers: Record<string, unknown> = {};
    for (const [name, sup] of supervisors) {
      const source = serverSources[name];
      servers[name] = {
        ...sup.status(),
        ...(source ? { source } : {}),
      };
    }
    for (const [name, errs] of Object.entries(serverErrors)) {
      const source = serverSources[name];
      servers[name] = {
        server: name,
        state: "error",
        ...(source ? { source } : {}),
        errors: errs.map((e) => formatSetupError(e)),
      };
    }
    return {
      ...(configPath ? { configPath } : {}),
      ...(globalConfigPath && globalFound && useGlobal ? { globalConfigPath } : {}),
      ...(repoConfigPath && repoFound ? { repoConfigPath } : {}),
      ...(globalEnvFilePath && globalEnvFound ? { globalEnvPath: globalEnvFilePath } : {}),
      ...(repoEnvFilePath && repoEnvFound ? { repoEnvPath: repoEnvFilePath } : {}),
      ...(layered ? { useGlobal } : {}),
      ...(useGlobalSource ? { useGlobalSource } : {}),
      ...(replacedServers.length > 0 ? { replacedServers } : {}),
      configLoadedAt: loadedAt,
      ...(fileErrors.length > 0 ? { errors: fileErrors.map((e) => formatSetupError(e)) } : {}),
      servers,
    };
  }

  async function switchProfile(
    serverName: string,
    profileName: string,
    settings?: Record<string, string | null>,
  ) {
    await checkConfigReload();
    const sup = getSupervisor(serverName);
    return sup.switchProfile(profileName, {
      fromAgent: false,
      ...(settings !== undefined ? { settings } : {}),
    });
  }

  async function configureServer(serverName: string, settings: Record<string, string | null>) {
    await checkConfigReload();
    const sup = getSupervisor(serverName);
    return sup.configure(settings, { fromAgent: false });
  }

  function indexProfiles(targetConfig: Config): void {
    const targets: {
      key: string;
      serverName: string;
      profileName: string;
      profile: Config["servers"][string]["profiles"][string];
      settings: Config["servers"][string]["settings"];
    }[] = [];
    for (const [serverName, srvConfig] of Object.entries(targetConfig.servers)) {
      for (const [profileName, profile] of Object.entries(srvConfig.profiles)) {
        const key = `${serverName}:${profileName}`;
        if (indexing.has(key)) continue;
        indexing.add(key);
        targets.push({ key, serverName, profileName, profile, settings: srvConfig.settings });
      }
    }

    if (targets.length === 0) return;

    const job = (async () => {
      for (const { key, serverName, profileName, profile, settings } of targets) {
        if (closed) {
          indexing.delete(key);
          continue;
        }
        try {
          const cached = await readCachedTools(profile);
          if (!cached && !closed) {
            const controller = new AbortController();
            activeIndexers.set(key, controller);
            await indexProfile(profileName, profile, {
              signal: controller.signal,
              onTrackedProcesses: (processes) => {
                trackedIndexers.set(key, { serverName, tracked: { processes } });
                publishTrackedProcesses();
              },
              ...(settings ? { settings } : {}),
              repoEnv,
              globalEnv,
            });
          }
        } catch (err) {
          if (!closed) {
            const msg = err instanceof Error ? err.message : String(err);
            process.stderr.write(`[simple-mcp] background index failed for ${key}: ${msg}\n`);
          }
        } finally {
          activeIndexers.delete(key);
          if (trackedIndexers.delete(key)) publishTrackedProcesses();
          indexing.delete(key);
        }
      }
    })();
    indexJobs.add(job);
    void job.then(() => indexJobs.delete(job));
  }

  /** Index any uncached server/profile in the background without blocking startup. */
  function startBackgroundIndexing(): void {
    indexProfiles(config);
  }

  return {
    server,
    instructions,
    connect: (transport: Transport) => server.connect(transport),
    startBackgroundIndexing,
    checkConfigReload,
    getReloadCount: () => reloadCount,
    status,
    switchProfile,
    configureServer,
    close: async () => {
      closed = true;
      for (const controller of activeIndexers.values()) controller.abort();
      await server.close().catch(() => {});
      await reloadInFlight?.catch(() => {});
      const supervisorClosures = Array.from(supervisors.values(), (supervisor) =>
        supervisor.close(),
      );
      await Promise.all([...indexJobs, ...supervisorClosures]);
    },
  };
}

export type Gateway = ReturnType<typeof createGateway>;
