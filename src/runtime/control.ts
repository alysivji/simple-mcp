import { mkdir, rm } from "node:fs/promises";
import { createConnection, createServer, type Server } from "node:net";
import { join } from "node:path";
import { z } from "zod";
import { runtimeDir } from "../config/config.js";

// Local management channel: newline-delimited JSON over a Unix socket.
// One request per connection. Not exposed to the agent as an MCP tool.

export const RequestSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("status") }),
  z.object({ op: z.literal("switch"), profile: z.string().min(1) }),
]);
export type ControlRequest = z.infer<typeof RequestSchema>;
export type ControlResponse = { ok: true; result: unknown } | { ok: false; error: string };

export function socketPath(server: string): string {
  return join(runtimeDir(), `${server}.sock`);
}

export async function listenControl(
  server: string,
  handle: (req: ControlRequest) => Promise<unknown>,
): Promise<Server> {
  const path = socketPath(server);
  await mkdir(runtimeDir(), { recursive: true, mode: 0o700 });
  if (await isListening(path)) throw new Error(`simple-mcp is already serving "${server}"`);
  await rm(path, { force: true });

  const srv = createServer((sock) => {
    let buf = "";
    sock.setEncoding("utf8");
    sock.on("data", async (chunk) => {
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl === -1) return;
      let res: ControlResponse;
      try {
        const req = RequestSchema.parse(JSON.parse(buf.slice(0, nl)));
        res = { ok: true, result: await handle(req) };
      } catch (err) {
        res = { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
      sock.end(`${JSON.stringify(res)}\n`);
    });
    sock.on("error", () => {});
  });
  await new Promise<void>((ok, fail) => {
    srv.once("error", fail);
    srv.listen(path, () => ok());
  });
  return srv;
}

export function sendControl(server: string, req: ControlRequest): Promise<ControlResponse> {
  return new Promise((ok, fail) => {
    const sock = createConnection(socketPath(server));
    let buf = "";
    sock.setEncoding("utf8");
    sock.on("connect", () => sock.write(`${JSON.stringify(req)}\n`));
    sock.on("data", (c) => {
      buf += c;
    });
    sock.on("end", () => {
      try {
        ok(JSON.parse(buf) as ControlResponse);
      } catch {
        fail(new Error("Malformed response from simple-mcp serve"));
      }
    });
    sock.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT" || err.code === "ECONNREFUSED") {
        fail(new Error(`No running "simple-mcp serve ${server}" found (${socketPath(server)})`));
      } else fail(err);
    });
  });
}

function isListening(path: string): Promise<boolean> {
  return new Promise((ok) => {
    const sock = createConnection(path);
    sock.on("connect", () => {
      sock.destroy();
      ok(true);
    });
    sock.on("error", () => ok(false));
  });
}
