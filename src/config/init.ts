import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { SCHEMA_URL } from "./schema.js";

export const STARTER_CONFIG = `#:schema ${SCHEMA_URL}

# simple-mcp repository configuration.
# Commit this file to the repository root. Keep machine-specific values and
# secrets in environment variables using \${VAR} or \${VAR:-default} in args/env.
# Run "simple-mcp check" to validate and "simple-mcp schema" for all fields.

version = 1

[servers]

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

/** Create a starter config file. Never overwrites an existing file. */
export async function initConfigFile(targetPath: string): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true });
  try {
    await writeFile(targetPath, STARTER_CONFIG, { encoding: "utf8", flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error(`Refusing to overwrite existing config file: ${targetPath}`);
    }
    throw err;
  }
}
