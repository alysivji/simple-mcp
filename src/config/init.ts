import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { SCHEMA_URL } from "./schema.js";

export type ConfigScope = "global" | "repo";

const REPO_HEADER = `#:schema ${SCHEMA_URL}

# simple-mcp repository configuration.
# Commit this file to the repository root. Keep machine-specific values and
# secrets in environment variables using \${VAR} or \${VAR:-default} in args/env.
# Run "simple-mcp check" to validate and "simple-mcp schema" for all fields.
`;

const GLOBAL_HEADER = `#:schema ${SCHEMA_URL}

# simple-mcp global configuration (~/.simple-mcp/config.toml).
# These servers are available in every folder. A repo's .simple-mcp/config.toml
# replaces a global server with the same name. Keep secrets in ~/.simple-mcp/.env
# ("simple-mcp env set --global") or your shell, and reference them as \${VAR}.
# Run "simple-mcp check" to validate and "simple-mcp schema" for all fields.
`;

const STARTER_EXAMPLES = `[servers]

# Example: Tilt (uses TILT_PORT from the environment, defaulting to 10350)
# [servers.tilt]
# default = "local"
# description = "Local dev environment: service status and logs"
#
# [servers.tilt.profiles.local]
# command = "npx"
# args = ["-y", "@0xbigboss/tilt-mcp@0.1.0"]
# env = { TILT_PORT = "\${TILT_PORT:-10350}" }
#
# Example: Chrome DevTools with switchable profiles
# [servers.chrome]
# default = "headless"
# description = "Browser automation"
#
# [servers.chrome.profiles.headless]
# command = "npx"
# args = ["-y", "chrome-devtools-mcp@1.17.0", "--headless", "--isolated"]
`;

function header(scope: ConfigScope): string {
  return scope === "global" ? GLOBAL_HEADER : REPO_HEADER;
}

/** Starter config with commented examples (for a file with no servers yet). */
export function starterConfig(scope: ConfigScope): string {
  return `${header(scope)}\nversion = 1\n\n${STARTER_EXAMPLES}`;
}

/**
 * Content for a new config file that already has real servers. The commented
 * examples are left out so they don't read as duplicates of the real servers.
 */
export function newConfigWithServers(scope: ConfigScope, blocks: string): string {
  return `${header(scope)}\nversion = 1\n\n${blocks}`;
}

/** Repo starter config (what `simple-mcp init` writes). */
export const STARTER_CONFIG = starterConfig("repo");

/** Create a starter config file. Never overwrites an existing file. */
export async function initConfigFile(
  targetPath: string,
  scope: ConfigScope = "repo",
): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true });
  try {
    await writeFile(targetPath, starterConfig(scope), { encoding: "utf8", flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error(`Refusing to overwrite existing config file: ${targetPath}`);
    }
    throw err;
  }
}
