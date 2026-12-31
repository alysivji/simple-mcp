import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cacheFilePath, profileCacheKey, writeCachedTools } from "../src/catalog/catalog.js";
import type { Profile } from "../src/config/config.js";
import { expandProfileTemplates, sameLaunchSettings } from "../src/config/templates.js";
import { redactEnvValues } from "../src/proxy/upstream.js";

let dir: string;
const origCacheDir = process.env.SIMPLE_MCP_CACHE_DIR;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "smcp-tpl-"));
  process.env.SIMPLE_MCP_CACHE_DIR = join(dir, "cache");
});

afterEach(async () => {
  if (origCacheDir === undefined) delete process.env.SIMPLE_MCP_CACHE_DIR;
  else process.env.SIMPLE_MCP_CACHE_DIR = origCacheDir;
  await rm(dir, { recursive: true, force: true });
});

describe("expandProfileTemplates", () => {
  it("expands ${VAR} and ${VAR:-default} in args and env while keeping each arg as one element", () => {
    const profile: Profile = {
      command: "${SHOULD_NOT_EXPAND}",
      args: ["--url", "${CHROME_URL}", "--label", "hello ${LABEL:-world}"],
      env: {
        TILT_PORT: "${TILT_PORT:-10350}",
        API_KEY: "${SECRET_TOKEN}",
      },
      agentSelectable: true,
    };

    const res = expandProfileTemplates(profile, {
      CHROME_URL: "http://localhost:9222/with spaces",
      SECRET_TOKEN: "super-secret-value",
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.args).toEqual([
      "--url",
      "http://localhost:9222/with spaces",
      "--label",
      "hello world",
    ]);
    expect(res.env).toEqual({
      TILT_PORT: "10350",
      API_KEY: "super-secret-value",
    });
    expect(res.defaulted).toEqual([
      { variable: "LABEL", defaultValue: "world", field: "args" },
      { variable: "TILT_PORT", defaultValue: "10350", field: "env" },
    ]);
    expect(res.envValues).toEqual(["http://localhost:9222/with spaces", "super-secret-value"]);
  });

  it("fails only when a required variable is missing or empty", () => {
    const profile: Profile = {
      command: "npx",
      args: ["--browserUrl", "${CHROME_BROWSER_URL}"],
      agentSelectable: true,
    };

    const missing = expandProfileTemplates(profile, {});
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.missing).toEqual([
        { variable: "CHROME_BROWSER_URL", field: "args", argIndex: 1 },
      ]);
    }

    const empty = expandProfileTemplates(profile, { CHROME_BROWSER_URL: "" });
    expect(empty.ok).toBe(false);
  });

  it("never stores resolved env values in the cache key or cache file, and changing values does not re-index", async () => {
    const profile: Profile = {
      command: "npx",
      args: ["-y", "tilt-mcp"],
      env: { TILT_PORT: "${TILT_PORT:-10350}", TOKEN: "${MY_SECRET}" },
      agentSelectable: true,
    };

    process.env.TILT_PORT = "55642";
    process.env.MY_SECRET = "top-secret-123";
    const key1 = profileCacheKey(profile);
    await writeCachedTools(profile, [{ name: "status", inputSchema: { type: "object" } }]);

    process.env.TILT_PORT = "99999";
    process.env.MY_SECRET = "other-secret-456";
    const key2 = profileCacheKey(profile);

    expect(key1).toBe(key2);

    const rawCache = await readFile(cacheFilePath(profile), "utf8");
    expect(rawCache).not.toContain("55642");
    expect(rawCache).not.toContain("top-secret-123");
    expect(rawCache).not.toContain("99999");

    delete process.env.TILT_PORT;
    delete process.env.MY_SECRET;
  });
});

describe("sameLaunchSettings", () => {
  const base: Profile = {
    command: "npx",
    args: ["-y", "tilt-mcp", "--port", "${TILT_PORT:-10350}"],
    env: { TOKEN: "${API_TOKEN}" },
    description: "old desc",
    usage: "old usage",
    agentSelectable: true,
    shutdownGraceMs: 500,
  };

  it("returns true when command, expanded args, and expanded env match, ignoring metadata", () => {
    const edited: Profile = {
      command: "npx",
      args: ["-y", "tilt-mcp", "--port", "55642"],
      env: { TOKEN: "secret-val" },
      description: "new desc",
      usage: "new usage",
      agentSelectable: false,
      shutdownGraceMs: 2000,
    };
    const res = sameLaunchSettings(base, edited, {
      TILT_PORT: "55642",
      API_TOKEN: "secret-val",
    });
    expect(res).toBe(true);
    expect(typeof res).toBe("boolean");
  });

  it("returns false when command, expanded args, or expanded env differ", () => {
    const env = { TILT_PORT: "55642", API_TOKEN: "secret-val" };
    expect(sameLaunchSettings(base, { ...base, command: "node" }, env)).toBe(false);
    expect(
      sameLaunchSettings(
        base,
        { ...base, args: ["-y", "tilt-mcp", "--port", "${TILT_PORT:-9999}"] },
        { API_TOKEN: "secret-val" },
      ),
    ).toBe(false);
    expect(sameLaunchSettings(base, { ...base, env: { TOKEN: "other-val" } }, env)).toBe(false);
    expect(
      sameLaunchSettings(base, { ...base, env: { TOKEN: "${API_TOKEN}", EXTRA: "1" } }, env),
    ).toBe(false);
  });

  it("returns false when either profile has unresolved required variables", () => {
    expect(sameLaunchSettings(base, base, {})).toBe(false);
    expect(
      sameLaunchSettings(
        { command: "npx", args: [], agentSelectable: true },
        { command: "npx", args: ["${MISSING}"], agentSelectable: true },
        {},
      ),
    ).toBe(false);
  });

  it("compares expanded url and headers for remote profiles and distinguishes local vs remote", () => {
    const remoteA: Profile = {
      url: "https://mcp.example.com/${ORG:-acme}?env=${ENV_NAME}",
      headers: { Authorization: "Bearer ${API_TOKEN}" },
      agentSelectable: true,
    };
    const remoteB: Profile = {
      url: "https://mcp.example.com/acme?env=prod",
      headers: { Authorization: "Bearer secret-val" },
      description: "different description",
      agentSelectable: false,
    };
    const env = { ENV_NAME: "prod", API_TOKEN: "secret-val" };
    expect(sameLaunchSettings(remoteA, remoteB, env)).toBe(true);
    expect(
      sameLaunchSettings(
        remoteA,
        { ...remoteB, url: "https://mcp.example.com/other?env=prod" },
        env,
      ),
    ).toBe(false);
    expect(
      sameLaunchSettings(
        remoteA,
        { ...remoteB, headers: { Authorization: "Bearer other-token" } },
        env,
      ),
    ).toBe(false);
    expect(sameLaunchSettings(remoteA, base, { ...env, TILT_PORT: "10350" })).toBe(false);
  });
});

describe("expandProfileTemplates (remote url and headers)", () => {
  it("expands ${settings.<key>}, ${VAR}, and ${VAR:-default} in url and header values, but not header names", () => {
    const profile: Profile = {
      url: "https://mcp.example.com/${settings.org}/${API_VER:-v1}?region=${REGION}",
      headers: {
        Authorization: "Bearer ${settings.token}",
        "X-Region": "${REGION}",
        "X-Env": "${ENV_LABEL:-prod}",
      },
      agentSelectable: true,
    };

    const res = expandProfileTemplates(profile, {
      env: { REGION: "us-east", SENTRY_TOKEN: "tok-super-secret" },
      settings: {
        org: { type: "string", secret: false, default: "acme" },
        token: { type: "string", secret: true, env: "SENTRY_TOKEN" },
      },
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.url).toBe("https://mcp.example.com/acme/v1?region=us-east");
    expect(res.headers).toEqual({
      Authorization: "Bearer tok-super-secret",
      "X-Region": "us-east",
      "X-Env": "prod",
    });
    expect(res.envValues).toContain("tok-super-secret");

    // Header names are never expanded (and invalid characters like ${...} in a header name are rejected as-is).
    const badNameRes = expandProfileTemplates(
      {
        url: "https://mcp.example.com/mcp",
        headers: { "X-${NO_EXPAND}": "literal" },
        agentSelectable: true,
      },
      { NO_EXPAND: "BAD" },
    );
    expect(badNameRes.ok).toBe(false);
    if (!badNameRes.ok) {
      expect(badNameRes.invalidHeaders?.[0]?.headerName).toBe("X-${NO_EXPAND}");
    }
  });

  it("allows http:// only for localhost, 127.0.0.1, and [::1], and rejects other http:// hosts", () => {
    for (const okUrl of [
      "https://mcp.sentry.dev/mcp",
      "http://localhost:8080/mcp",
      "http://127.0.0.1:8080/mcp",
      "http://[::1]:8080/mcp",
    ]) {
      const res = expandProfileTemplates({ url: okUrl, agentSelectable: true }, {});
      expect(res.ok, okUrl).toBe(true);
    }

    const badHost = expandProfileTemplates(
      { url: "http://mcp.example.com/mcp", agentSelectable: true },
      {},
    );
    expect(badHost.ok).toBe(false);
    if (!badHost.ok) {
      expect(badHost.invalidUrl).toContain("localhost");
    }

    const badScheme = expandProfileTemplates(
      { url: "ftp://mcp.example.com/mcp", agentSelectable: true },
      {},
    );
    expect(badScheme.ok).toBe(false);
    if (!badScheme.ok) {
      expect(badScheme.invalidUrl).toContain("ftp:");
    }
  });

  it("rejects user:pass@ credentials in URLs", () => {
    const res = expandProfileTemplates(
      { url: "https://user:pass@mcp.example.com/mcp", agentSelectable: true },
      {},
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.invalidUrl).toContain("user:pass@");
    }
  });

  it("rejects invalid header values without ever echoing the expanded header value", () => {
    const secret = "super-secret-token-xyz";
    const res = expandProfileTemplates(
      {
        url: "https://mcp.example.com/mcp",
        headers: { Authorization: "Bearer ${TOKEN}" },
        agentSelectable: true,
      },
      { TOKEN: `${secret}\r\nX-Injected: 1` },
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.invalidHeaders).toHaveLength(1);
      expect(res.invalidHeaders?.[0]?.headerName).toBe("Authorization");
      expect(JSON.stringify(res)).not.toContain(secret);
    }
  });

  it("redacts literal and expanded credential headers (with and without scheme) without redacting non-secret headers", () => {
    const profile: Profile = {
      url: "https://mcp.example.com/mcp",
      headers: {
        Authorization: "Bearer sk-literal-123",
        "X-Sentry-Auth": "Sentry-Bearer sntrys-literal-456",
        "Proxy-Authorization": "Bearer ${ENV_TOK}",
        "X-Api-Token": "Sentry-Bearer ${settings.secret_tok}",
        "X-Version": "1",
      },
      agentSelectable: true,
    };

    const res = expandProfileTemplates(profile, {
      env: { ENV_TOK: "env-tok-789", SECRET_TOK_ENV: "setting-tok-000" },
      settings: {
        secret_tok: { type: "string", secret: true, env: "SECRET_TOK_ENV" },
      },
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    // Literal Bearer and Sentry-Bearer tokens are redacted both with and without scheme.
    expect(redactEnvValues("failed: Bearer sk-literal-123", res.envValues)).toBe(
      "failed: [REDACTED]",
    );
    expect(redactEnvValues("echoed sk-literal-123", res.envValues)).toBe("echoed [REDACTED]");
    expect(redactEnvValues("failed: Sentry-Bearer sntrys-literal-456", res.envValues)).toBe(
      "failed: [REDACTED]",
    );
    expect(redactEnvValues("echoed sntrys-literal-456", res.envValues)).toBe("echoed [REDACTED]");

    // Tokens from ${VAR} and secret settings are redacted both with and without scheme.
    expect(redactEnvValues("failed: Bearer env-tok-789", res.envValues)).toBe("failed: [REDACTED]");
    expect(redactEnvValues("echoed env-tok-789", res.envValues)).toBe("echoed [REDACTED]");
    expect(redactEnvValues("failed: Sentry-Bearer setting-tok-000", res.envValues)).toBe(
      "failed: [REDACTED]",
    );
    expect(redactEnvValues("echoed setting-tok-000", res.envValues)).toBe("echoed [REDACTED]");

    // Harmless literal header values like X-Version = "1" are not redacted.
    expect(redactEnvValues("found 11 issues in 2021", res.envValues)).toBe(
      "found 11 issues in 2021",
    );
  });
});
