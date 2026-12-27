import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const root = fileURLToPath(new URL("..", import.meta.url));

/**
 * Build `dist/` once before all test files run so parallel test workers never
 * overwrite `dist/cli/main.js` while another test is spawning it.
 */
export async function setup(): Promise<void> {
  await run("npm", ["run", "build"], { cwd: root });
}
