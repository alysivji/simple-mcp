import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  discoverConfigPath,
  getServer,
  loadConfig,
  loadConfigLenient,
  resolveConfigPath,
} from "../config/config.js";
import { createGateway } from "../proxy/gateway.js";
import { createProxy } from "../proxy/proxy.js";
import { listenControlSocket } from "./control.js";
import { registerSession } from "./sessions.js";

/** stdout belongs to the MCP transport; all diagnostics go to stderr. */
export async function serveServer(serverName: string, configPath?: string): Promise<void> {
  const resolvedPath = resolveConfigPath(configPath);
  const config = await loadConfig(resolvedPath);
  const proxy = await createProxy(serverName, getServer(config, serverName));
  const session = await registerSession({
    mode: "server",
    server: serverName,
    configPath: resolvedPath,
  });

  proxy.server.oninitialized = () => {
    const client = proxy.server.getClientVersion();
    void session.updateClient(client?.name, client?.version);
  };

  const control = await listenControlSocket(session.record.socketPath, async (req) => {
    if (req.op === "switch") return proxy.switchProfile(req.profile);
    return proxy.status();
  });

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    control.close();
    await proxy.close();
    await session.cleanup();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  process.stdin.on("close", stop);

  await proxy.connect(new StdioServerTransport());
  process.stderr.write(
    `[simple-mcp] serving "${serverName}" (${proxy.status().active}) [session ${session.record.id}]\n`,
  );
}

/** Gateway mode: one MCP server exposing search, describe, call, use_profile, status. */
export async function serveGateway(configPath?: string): Promise<void> {
  const discovery = discoverConfigPath(configPath);
  const loaded = await loadConfigLenient(discovery.configPath, {
    searchedDirs: discovery.searchedDirs,
    ...(discovery.repoRoot ? { repoRoot: discovery.repoRoot } : {}),
  });
  const session = await registerSession({ mode: "gateway", configPath: discovery.configPath });
  const gateway = createGateway(loaded, {
    ...(!discovery.found && !discovery.explicit
      ? {
          searchedDirs: discovery.searchedDirs,
          ...(discovery.repoRoot ? { repoRoot: discovery.repoRoot } : {}),
        }
      : {}),
    onTrackedProcessesChange: (upstreams) => {
      void session.updateTrackedUpstreams(upstreams);
    },
  });

  gateway.server.oninitialized = () => {
    const client = gateway.server.getClientVersion();
    void session.updateClient(client?.name, client?.version);
  };

  const control = await listenControlSocket(session.record.socketPath, async (req) => {
    if (req.op === "switch") {
      if (!req.server) throw new Error("Server name is required to switch a gateway session");
      return gateway.switchProfile(req.server, req.profile);
    }
    return gateway.status(req.server);
  });

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    control.close();
    await gateway.close();
    await session.cleanup();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  process.stdin.on("close", stop);

  await gateway.connect(new StdioServerTransport());
  gateway.startBackgroundIndexing();
  const names = Object.keys(loaded.config.servers).join(", ") || "(none)";
  process.stderr.write(`[simple-mcp] serving gateway (${names}) [session ${session.record.id}]\n`);
}
