# simple-mcp

Configure MCP servers once, use them from different agents, and switch their configuration without restarting the agent.

**Status:** proof of concept. `serve`, `profiles`, `status`, and `switch` work for one logical server per `serve` process; see [Try it](#try-it).

## Why?

MCP makes tools portable across agents, but configuring those tools is still tedious. Each client has its own configuration format, server settings are often buried in documentation, and changing a launch argument can mean disconnecting or restarting an agent.

A concrete example: while working with Chrome DevTools MCP, a developer might want to start with a headless browser, switch to a desktop browser for manual inspection, and later connect to a remote browser. The agent should keep using the same logical Chrome MCP server.

`simple-mcp` is a small, local configuration and runtime layer that makes that possible.

## Intended experience

Configure a logical server with multiple named profiles:

```text
chrome
  headless       active
  local-browser
  remote-browser
```

Use the CLI or TUI to switch the configuration:

```sh
# In one terminal
simple-mcp serve

# In another terminal
simple-mcp list
simple-mcp profiles chrome
simple-mcp switch chrome local-browser
simple-mcp tui
```

The client points at a stable MCP endpoint. The runtime manages the connection to the selected upstream server instance. A switch changes the backend, not the client's configuration. Browser state such as open tabs and page handles does not transfer automatically.

Longer term, a team could share approved server definitions in a Git repository, and developers could import them into their local runtime rather than manually configuring each agent.

## Try it

Switch Chrome DevTools MCP between a headless browser and your own Chrome without restarting the agent. First enable remote debugging in your Chrome at `chrome://inspect/#remote-debugging` (Chrome 144+).

```sh
npm ci && npm run build && npm link   # puts `simple-mcp` on your PATH

# Register it with your agent (Claude Code shown), one stable endpoint:
claude mcp add chrome -- simple-mcp serve chrome --config "$PWD/examples/chrome.json"

# Then, from another terminal, while the agent is running:
simple-mcp profiles chrome --config examples/chrome.json
simple-mcp status chrome
simple-mcp switch chrome my-chrome
simple-mcp switch chrome headless
```

A switch starts the new upstream first and swaps only if it initializes. Calls already in progress finish on the old one. Tab and page state does not carry over.

## Goals

- Named profiles per logical MCP server, including different launch arguments, environments, or remote endpoints.
- Switch profiles at runtime, with explicit connection status and predictable failure behavior.
- Work with MCP servers written in any language, not just TypeScript.
- A scriptable CLI and a small terminal UI; both use the same management operations.
- Simple configuration and eventual import/export of documented, reusable server definitions.
- Easy npm/npx distribution, with no separate language toolchain required for the runtime itself beyond Node.js.
- Useful on a developer's machine and inside an isolated agent workspace.

## Non-goals

- A new agent framework, LLM provider, memory system, or workflow engine.
- A public server marketplace, hosted control plane, enterprise identity platform, or container orchestrator.
- Migrating browser sessions or application state between unrelated upstream servers.
- Reimplementing the MCP protocol.
- Competing on feature count with existing MCP gateways.

## Development

Requires Node.js 24 (see `.nvmrc`).

```sh
npm ci
npm run check      # lint, typecheck, build, test
npm run format     # apply Biome formatting and fixes
npm run main -- --help   # build, then run the CLI
npm run main -- version
npm link                  # optional: put `simple-mcp` on your PATH
```

Start with the [architecture](docs/architecture.md), [roadmap](docs/roadmap.md), and [technology decisions](docs/decisions/001-technology-stack.md). The [research notes](docs/research.md) contain prior art and links to the relevant documentation.

The initial implementation is intentionally a technical spike around one browser MCP server and two configurations. Repository conventions for coding agents are in [AGENTS.md](AGENTS.md).
