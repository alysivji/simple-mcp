import { describe, expect, it } from "vitest";
import {
  findMissingNpmPackage,
  formatErrorFor,
  formatSetupError,
  invalidSettingError,
  launchExitError,
  missingSettingError,
  setupFailure,
} from "../src/config/errors.js";
import { highlightCommands, plainStyle } from "../src/config/style.js";

const npm404 = [
  "npm error code E404",
  "npm error 404 Not Found - GET https://registry.npmjs.org/@0xbigboss%2ftilt-mcpp - Not found",
  "npm error 404",
  "npm error 404  The requested resource '@0xbigboss/tilt-mcpp@*' could not be found or you do not have permission to access it.",
].join("\n");

describe("error messages", () => {
  it("recognises npm 404 output and names the missing package", () => {
    expect(findMissingNpmPackage(npm404)).toBe("@0xbigboss/tilt-mcpp");
    expect(
      findMissingNpmPackage(
        "npm error 404 Not Found - GET https://registry.npmjs.org/no-such-pkg-xyz - Not found\nnpm error code E404",
      ),
    ).toBe("no-such-pkg-xyz");
    expect(findMissingNpmPackage("Error: listen EADDRINUSE")).toBeUndefined();
  });

  it("turns a startup exit with npm 404 into a plain 'package not found' problem", () => {
    const err = launchExitError({
      configPath: "/c.toml",
      server: "tilt",
      profile: "default",
      reason: "MCP error -32000: Connection closed",
      output: npm404,
    });
    expect(err.problem).toBe(
      'npm package "@0xbigboss/tilt-mcpp" for profile "default" was not found (npm returned 404).',
    );
    expect(err.field).toBe("args");
  });

  it("keeps agent guidance for agents and gives people commands instead", () => {
    const err = missingSettingError({
      configPath: "/c.toml",
      server: "tilt",
      profile: "default",
      field: "env",
      setting: "port",
      envVar: "TILT_PORT",
      secret: false,
      agentSettable: true,
    });
    const agent = formatSetupError(err);
    expect(agent).toMatch(/^SIMPLE-MCP SETUP ERROR:/);
    expect(agent).toContain("configure(");
    expect(agent).toContain("ask the user");

    const user = formatSetupError(err, "user");
    expect(user).toMatch(/^Error:/);
    expect(user).toContain('"simple-mcp env set TILT_PORT=<value> --global"');
    expect(user).not.toContain("configure(");
    expect(user).not.toContain("ask the user");
  });

  it("points invalid settings at their declaration and says where the value came from", () => {
    const err = invalidSettingError({
      configPath: "/c.toml",
      server: "tilt",
      profile: "default",
      setting: "port",
      reason: "expected an integer",
      envVar: "TILT_PORT",
      secret: false,
      agentSettable: true,
      source: "global_env",
    });
    const text = formatSetupError(err, "user");
    expect(text).toContain("(servers.tilt.settings.port)");
    expect(text).toContain("The value comes from TILT_PORT in ~/.simple-mcp/.env.");
    expect(text).toContain('"simple-mcp env set TILT_PORT=<value> --global"');
  });

  it("formats thrown setup failures for either audience", () => {
    const thrown = setupFailure(
      invalidSettingError({
        configPath: "/c.toml",
        server: "s",
        setting: "k",
        reason: "bad",
        secret: false,
        agentSettable: false,
      }),
    );
    expect(thrown.message).toMatch(/^SIMPLE-MCP SETUP ERROR:/);
    expect(formatErrorFor(thrown, "user")).toMatch(/^Error:/);
    expect(formatErrorFor(new Error("plain"), "user")).toBe("plain");
  });

  it("highlights quoted commands without changing plain output", () => {
    const text = 'run "simple-mcp env set X=1" now';
    expect(highlightCommands(text, plainStyle)).toBe(text);
    const marked = highlightCommands(text, { ...plainStyle, cmd: (s) => `<${s}>` });
    expect(marked).toBe('run "<simple-mcp env set X=1>" now');
  });
});
