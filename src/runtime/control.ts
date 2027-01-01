import { mkdir, rm } from "node:fs/promises";
import { createConnection, createServer, type Server } from "node:net";
import { dirname } from "node:path";
import { z } from "zod";

// Local management channel: newline-delimited JSON over a Unix socket.
// One request per connection. Not exposed to the agent as an MCP tool.

export const RequestSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("status"), server: z.string().min(1).optional() }),
  z.object({
    op: z.literal("switch"),
    server: z.string().min(1).optional(),
    profile: z.string().min(1),
    settings: z.record(z.string(), z.string().nullable()).optional(),
  }),
  z.object({
    op: z.literal("configure"),
    server: z.string().min(1),
    settings: z.record(z.string(), z.string().nullable()),
  }),
  z.object({ op: z.literal("shutdown") }),
]);
export type ControlRequest = z.infer<typeof RequestSchema>;
export type ControlResponse = { ok: true; result: unknown } | { ok: false; error: string };

export async function listenControlSocket(
  path: string,
  handle: (req: ControlRequest, afterResponse: (fn: () => void) => void) => Promise<unknown>,
): Promise<Server> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await rm(path, { force: true });

  const srv = createServer((sock) => {
    let buf = "";
    sock.setEncoding("utf8");
    sock.on("data", async (chunk) => {
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl === -1) return;
      const callbacks: Array<() => void> = [];
      let res: ControlResponse;
      try {
        const req = RequestSchema.parse(JSON.parse(buf.slice(0, nl)));
        res = {
          ok: true,
          result: await handle(req, (fn) => {
            callbacks.push(fn);
          }),
        };
      } catch (err) {
        res = { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
      let ran = false;
      const runCallbacks = () => {
        if (ran) return;
        ran = true;
        for (const fn of callbacks) fn();
      };
      sock.once("close", runCallbacks);
      sock.end(`${JSON.stringify(res)}\n`, runCallbacks);
    });
    sock.on("error", () => {});
  });
  await new Promise<void>((ok, fail) => {
    srv.once("error", fail);
    srv.listen(path, () => ok());
  });
  return srv;
}

export function sendControlToSocket(path: string, req: ControlRequest): Promise<ControlResponse> {
  return new Promise((ok, fail) => {
    const sock = createConnection(path);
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
        fail(new Error(`Could not connect to simple-mcp session socket (${path})`));
      } else fail(err);
    });
  });
}
