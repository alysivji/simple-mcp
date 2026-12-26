import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { getServer, loadConfig, resolveConfigPath } from "../config/config.js";
import { createProxy } from "../proxy/proxy.js";
import { listenControl } from "./control.js";

/** stdout belongs to the MCP transport; all diagnostics go to stderr. */
export async function serve(serverName: string, configPath?: string): Promise<void> {
  const config = await loadConfig(resolveConfigPath(configPath));
  const proxy = await createProxy(serverName, getServer(config, serverName));
  const control = await listenControl(serverName, async (req) => {
    if (req.op === "switch") return proxy.switchProfile(req.profile);
    return proxy.status();
  });

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    control.close();
    await proxy.close();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  process.stdin.on("close", stop);

  await proxy.connect(new StdioServerTransport());
  process.stderr.write(`[simple-mcp] serving "${serverName}" (${proxy.status().active})\n`);
}
