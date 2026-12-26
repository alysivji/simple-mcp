import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { getServer, loadConfig, resolveConfigPath } from "../config/config.js";
import { createProxy } from "../proxy/proxy.js";
import { listenControlSocket } from "./control.js";
import { registerSession } from "./sessions.js";

/** stdout belongs to the MCP transport; all diagnostics go to stderr. */
export async function serveServer(serverName: string, configPath?: string): Promise<void> {
  const config = await loadConfig(resolveConfigPath(configPath));
  const proxy = await createProxy(serverName, getServer(config, serverName));
  const session = await registerSession({ mode: "server", server: serverName });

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
