import { randomUUID } from "node:crypto";
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

export type RecordedRequest = {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: unknown;
  mcpMethod?: string;
  toolName?: string;
};

export type FaultRule =
  | {
      kind: "status";
      status: number;
      body?: string | ((req: RecordedRequest) => string);
      headers?: Record<string, string>;
      match?: (req: RecordedRequest) => boolean;
      once?: boolean;
    }
  | {
      kind: "hang";
      match?: (req: RecordedRequest) => boolean;
      once?: boolean;
    }
  | {
      kind: "drop";
      match?: (req: RecordedRequest) => boolean;
      once?: boolean;
    }
  | {
      kind: "custom";
      handler: (
        req: IncomingMessage,
        res: ServerResponse,
        recorded: RecordedRequest,
      ) => void | Promise<void>;
      match?: (req: RecordedRequest) => boolean;
      once?: boolean;
    };

export type HttpMcpFixtureOptions = {
  profileId?: string;
  requiredAuth?: string;
};

export type HttpMcpFixture = {
  url: string;
  port: number;
  requests: RecordedRequest[];
  sessions: Map<string, StreamableHTTPServerTransport>;
  setFault: (fault: FaultRule | null) => void;
  setRequiredAuth: (auth: string | undefined) => void;
  expireSessions: () => Promise<void>;
  clearRequests: () => void;
  close: () => Promise<void>;
};

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw.trim()) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function extractMcpMeta(body: unknown): { mcpMethod?: string; toolName?: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) return {};
  const rec = body as Record<string, unknown>;
  const mcpMethod = typeof rec.method === "string" ? rec.method : undefined;
  let toolName: string | undefined;
  if (mcpMethod === "tools/call" && rec.params && typeof rec.params === "object") {
    const params = rec.params as Record<string, unknown>;
    if (typeof params.name === "string") toolName = params.name;
  }
  return {
    ...(mcpMethod ? { mcpMethod } : {}),
    ...(toolName ? { toolName } : {}),
  };
}

function createFixtureMcpServer(
  profileId: string,
  getLastHeaders: () => IncomingHttpHeaders,
): McpServer {
  const server = new McpServer({ name: "http-fixture", version: "0.0.0" });

  server.registerTool(
    "whoami",
    { description: "Return the remote fixture profile id" },
    async () => {
      return { content: [{ type: "text", text: profileId }] };
    },
  );

  server.registerTool(
    "echo_headers",
    { description: "Return the HTTP request headers received by the server" },
    async () => {
      return { content: [{ type: "text", text: JSON.stringify(getLastHeaders()) }] };
    },
  );

  server.registerTool(
    "echo_error",
    {
      description: "Return an MCP tool error echoing a header value",
      inputSchema: { header: z.string().optional(), message: z.string().optional() },
    },
    async ({ header, message }) => {
      const headers = getLastHeaders();
      const val = header ? headers[header.toLowerCase()] : undefined;
      const text =
        [message, val ? String(val) : undefined].filter(Boolean).join(": ") || "tool error";
      return { isError: true, content: [{ type: "text", text }] };
    },
  );

  server.registerTool(
    "add",
    {
      description: "Add two numbers",
      inputSchema: { a: z.number(), b: z.number() },
    },
    async ({ a, b }) => {
      return { content: [{ type: "text", text: String(a + b) }] };
    },
  );

  server.registerTool(
    "slow",
    {
      description: "Wait briefly and return the profile id",
      inputSchema: { ms: z.number().optional() },
    },
    async ({ ms }) => {
      await new Promise((r) => setTimeout(r, ms ?? 150));
      return { content: [{ type: "text", text: profileId }] };
    },
  );

  return server;
}

export async function startHttpMcpFixture(opts?: HttpMcpFixtureOptions): Promise<HttpMcpFixture> {
  const profileId = opts?.profileId ?? "remote";
  let requiredAuth = opts?.requiredAuth;
  let activeFault: FaultRule | null = null;
  const requests: RecordedRequest[] = [];
  const sessions = new Map<string, StreamableHTTPServerTransport>();
  const sessionHeaders = new Map<string, IncomingHttpHeaders>();
  const sockets = new Set<Socket>();

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const body = req.method === "POST" ? await readJsonBody(req) : undefined;
    const meta = extractMcpMeta(body);
    const recorded: RecordedRequest = {
      method: req.method ?? "GET",
      url: req.url ?? "/",
      headers: { ...req.headers },
      body,
      ...meta,
    };
    requests.push(recorded);

    if (activeFault && (!activeFault.match || activeFault.match(recorded))) {
      const fault = activeFault;
      if (fault.once) activeFault = null;
      if (fault.kind === "hang") {
        // Intentionally leave the connection open until client aborts or fixture closes.
        return;
      }
      if (fault.kind === "drop") {
        req.socket.destroy();
        return;
      }
      if (fault.kind === "custom") {
        await fault.handler(req, res, recorded);
        return;
      }
      const responseBody =
        typeof fault.body === "function" ? fault.body(recorded) : (fault.body ?? "");
      res.writeHead(fault.status, {
        "content-type": "text/plain",
        ...fault.headers,
      });
      res.end(responseBody);
      return;
    }

    if (requiredAuth !== undefined && req.headers.authorization !== requiredAuth) {
      res.writeHead(401, { "content-type": "text/plain" });
      res.end("Unauthorized");
      return;
    }

    const sessionIdHeader = req.headers["mcp-session-id"];
    const sessionId = typeof sessionIdHeader === "string" ? sessionIdHeader : undefined;

    if (sessionId) {
      const transport = sessions.get(sessionId);
      if (!transport) {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("Session not found");
        return;
      }
      sessionHeaders.set(sessionId, { ...req.headers });
      await transport.handleRequest(req, res, body);
      return;
    }

    if (req.method === "POST" && meta.mcpMethod === "initialize") {
      let currentSessionId = "";
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (sid) => {
          currentSessionId = sid;
          sessions.set(sid, transport);
          sessionHeaders.set(sid, { ...req.headers });
        },
        onsessionclosed: (sid) => {
          sessions.delete(sid);
          sessionHeaders.delete(sid);
        },
      });
      const mcpServer = createFixtureMcpServer(
        profileId,
        () => sessionHeaders.get(currentSessionId) ?? { ...req.headers },
      );
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, body);
      return;
    }

    res.writeHead(400, { "content-type": "text/plain" });
    res.end("Bad Request: missing session ID");
  });

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const addr = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${addr.port}/mcp`;

  return {
    url,
    port: addr.port,
    requests,
    sessions,
    setFault(fault) {
      activeFault = fault;
    },
    setRequiredAuth(auth) {
      requiredAuth = auth;
    },
    async expireSessions() {
      const all = [...sessions.values()];
      sessions.clear();
      sessionHeaders.clear();
      await Promise.allSettled(all.map((t) => t.close()));
    },
    clearRequests() {
      requests.length = 0;
    },
    async close() {
      const all = [...sessions.values()];
      sessions.clear();
      sessionHeaders.clear();
      await Promise.allSettled(all.map((t) => t.close()));
      for (const socket of sockets) {
        socket.destroy();
      }
      sockets.clear();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
