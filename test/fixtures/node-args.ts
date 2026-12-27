const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);

/**
 * Node 22.6–22.17 needs `--experimental-strip-types` to execute `.ts` fixtures
 * directly (enabled by default in 22.18+ and 24+).
 */
export const nodeTsFlags: readonly string[] =
  major === 22 && minor < 18 ? ["--experimental-strip-types", "--no-warnings"] : [];

export function fixtureArgs(fixturePath: string, ...args: string[]): string[] {
  return [...nodeTsFlags, fixturePath, ...args];
}
