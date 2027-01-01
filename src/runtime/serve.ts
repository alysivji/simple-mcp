import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { getServer, loadLayeredConfig } from "../config/config.js";
import { formatSetupErrors } from "../config/errors.js";
import { createGateway } from "../proxy/gateway.js";
import { createProxy } from "../proxy/proxy.js";
import { listenControlSocket } from "./control.js";
import { registerSession } from "./sessions.js";

/** stdout belongs to the MCP transport; all diagnostics go to stderr. */
export async function serveServer(serverName: string, configPath?: string): Promise<void> {
  const loaded = await loadLayeredConfig(configPath);
  const allErrors = [...loaded.fileErrors, ...Object.values(loaded.serverErrors).flat()];
  if (allErrors.length > 0) {
    throw new Error(formatSetupErrors(allErrors));
  }
  const proxy = await createProxy(serverName, getServer(loaded.config, serverName));
  const session = await registerSession({
    mode: "server",
    server: serverName,
    configPath: loaded.configPath,
  });

  proxy.server.oninitialized = () => {
    const client = proxy.server.getClientVersion();
    void session.updateClient(client?.name, client?.version);
  };

  const control = await listenControlSocket(
    session.record.socketPath,
    async (req, afterResponse) => {
      if (req.op === "shutdown") {
        afterResponse(() => {
          void stop();
        });
        return { session: session.record.id, shuttingDown: true };
      }
      if (req.op === "switch") return proxy.switchProfile(req.profile);
      return proxy.status();
    },
  );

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
  const loaded = await loadLayeredConfig(configPath);
  const session = await registerSession({ mode: "gateway", configPath: loaded.configPath });
  const gateway = createGateway(loaded, {
    ...(configPath !== undefined ? { explicitConfigPath: configPath } : {}),
    onTrackedProcessesChange: (upstreams) => {
      void session.updateTrackedUpstreams(upstreams);
    },
  });

  gateway.server.oninitialized = () => {
    const client = gateway.server.getClientVersion();
    void session.updateClient(client?.name, client?.version);
  };

  const control = await listenControlSocket(
    session.record.socketPath,
    async (req, afterResponse) => {
      if (req.op === "shutdown") {
        afterResponse(() => {
          void stop();
        });
        return { session: session.record.id, shuttingDown: true };
      }
      if (req.op === "switch") {
        if (!req.server) throw new Error("Server name is required to switch a gateway session");
        return gateway.switchProfile(req.server, req.profile, req.settings);
      }
      if (req.op === "configure") {
        return gateway.configureServer(req.server, req.settings);
      }
      return gateway.status(req.server);
    },
  );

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
