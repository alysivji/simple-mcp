// Deterministic upstream: reports which profile it was started with.
// Usage: node profile-server.ts <profileId> [--fail] [--spawn-grandchild=<pidFile>]
//   [--crash-after=<n>] [--exit-on-call] [--hang-on-start] [--ignore-sigterm]
//   [--attach-pid=<pid>]  (no-op marker: a process this server knows about but did not start)
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

const [profileId = "unknown", ...flags] = process.argv.slice(2);
const hasFlag = (name: string) => flags.includes(name);
const flagValue = (prefix: string) =>
  flags.find((f) => f.startsWith(`${prefix}=`))?.slice(prefix.length + 1);

if (hasFlag("--fail")) process.exit(3);
if (hasFlag("--ignore-sigterm")) {
  process.on("SIGTERM", () => {});
  // Stay alive even after stdin closes so shutdown must wait for the grace period and SIGKILL.
  setInterval(() => {}, 60_000);
}

const grandchildPidFile = flagValue("--spawn-grandchild");
if (grandchildPidFile) {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)"], {
    stdio: "ignore",
  });
  if (child.pid) {
    writeFileSync(grandchildPidFile, String(child.pid), "utf8");
  }
}

if (hasFlag("--hang-on-start")) {
  setInterval(() => {}, 60_000);
  await new Promise(() => {});
}

const crashAfterRaw = flagValue("--crash-after");
const crashAfter = crashAfterRaw ? Number(crashAfterRaw) : null;
const exitOnCall = hasFlag("--exit-on-call");
let callCount = 0;

function maybeCrash() {
  callCount++;
  if (exitOnCall) {
    process.exit(1);
  }
  if (crashAfter !== null && callCount >= crashAfter) {
    process.exit(1);
  }
}

const server = new McpServer({ name: "fixture", version: "0.0.0" });
server.registerTool("whoami", { description: "Return the active profile" }, async () => {
  maybeCrash();
  return { content: [{ type: "text", text: profileId }] };
});
server.registerTool("slow", { description: "Wait 500ms, then return the profile" }, async () => {
  if (exitOnCall) {
    setTimeout(() => process.exit(1), 50);
    await new Promise((r) => setTimeout(r, 500));
  } else {
    maybeCrash();
    await new Promise((r) => setTimeout(r, 500));
  }
  return { content: [{ type: "text", text: profileId }] };
});
server.registerTool("pid", { description: "Return the upstream process PID" }, async () => {
  maybeCrash();
  return { content: [{ type: "text", text: String(process.pid) }] };
});
await server.connect(new StdioServerTransport());
