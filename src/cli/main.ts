#!/usr/bin/env node
import { defineCommand, runMain } from "citty";
import { version } from "../version.js";

export const main = defineCommand({
  meta: {
    name: "simple-mcp",
    version,
    description: "Configure MCP servers once and switch their profiles at runtime.",
  },
  subCommands: {
    version: defineCommand({
      meta: { description: "Print the simple-mcp version" },
      run() {
        console.log(version);
      },
    }),
  },
});

runMain(main);
