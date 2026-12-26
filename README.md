# simple-mcp

Make MCP simple: configure servers once, add one entry to each agent, and let simple-mcp handle tool discovery, instructions, profiles, and processes.

**Status:** spike (roadmap 0.3). The gateway works locally: one MCP entry, tool search, lazy upstreams, runtime profile switching and per-session state. It has not yet been validated in real agent sessions. See [Try it](#try-it) and the [architecture](docs/architecture.md).

## Why?

MCP makes tools portable across agents, but configuring those tools is still tedious. Each client has its own configuration format, server settings are often buried in documentation, and changing a launch argument can mean disconnecting or restarting an agent.

A concrete example: while working with Chrome DevTools MCP, a developer might want to start with a headless browser, switch to a desktop browser for manual inspection, and later connect to a remote browser. The agent should keep using the same logical Chrome MCP server.

There is also a cost to every MCP server you add: its whole tool list goes into the model's context at the start of every session, and its process is started whether or not it's used.

`simple-mcp` is a small, local gateway that fixes both. Agents see one MCP server with a few tools (search, describe, call, and profile selection). Upstream servers start only when called, and the instructions the model sees are generated from your config.

## Intended experience

```sh
simple-mcp add chrome -- npx chrome-devtools-mcp --headless --isolated
simple-mcp import claude      # bring over servers you already configured
simple-mcp install claude     # replace them with one simple-mcp entry
```

The agent sees a few gateway tools instead of hundreds of upstream ones:

```text
search_tools("open a web page")  ->  chrome.new_page, chrome.navigate_page  (chrome: headless active)
describe_tool("chrome.new_page") ->  input schema
call_tool("chrome.new_page", {...})  ->  starts chrome on first use, forwards the call
use_profile("chrome", "my-chrome")   ->  if that profile allows agent selection
```

Profiles are ambient: the model calls the same tool, and the gateway routes it to the active profile. Each agent session has its own active profiles and upstream processes. Humans can inspect and switch any session from the CLI:

```sh
simple-mcp sessions
simple-mcp switch chrome my-chrome --session 7f3a
```

Browser state such as open tabs does not transfer between profiles.

Longer term, a team could share approved server definitions in a Git repository, and developers could import them in## Try it

Reach Chrome DevTools MCP through the gateway, and switch between a headless browser and your own Chrome without restarting the agent. For `my-chrome`, first enable remote debugging at `chrome://inspect/#remote-debugging` (Chrome 144+).

```sh
npm ci && npm run build && npm link          # puts `simple-mcp` on your PATH
simple-mcp index --config "$PWD/examples/chrome.json"   # optional: serve also indexes in the background

# One MCP entry for the agent (Claude Code shown):
claude mcp add simple-mcp -- simple-mcp serve --config "$PWD/examples/chrome.json"

# From another terminal, while the agent is running:
simple-mcp sessions
simple-mcp status
simple-mcp switch chrome my-chrome            # add --session <id> if several are running
simple-mcp switch chrome headless
```

The agent sees five tools (`search_tools`, `describe_tool`, `call_tool`, `use_profile`, `status`) instead of Chrome's 38. Chrome starts on the first call. A switch starts the new upstream first and swaps only if it initializes, and calls already in progress finish on the old one. Tab and page state does not carry over. simple-mcp only cleans up processes it started, so your own Chrome is never touched.

Tab and page state does not carry over.

## Goals

- One MCP entry per agent. Tools are discovered through search, not loaded into context up front.
- Upstream servers start on demand and stop when idle.
- Model-facing instructions generated from short descriptions in the config.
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
- Competing on feature count with existing MCP gateways. This is a small local gateway focused on simplicity.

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

Start with the [architecture](docs/architecture.md), [roadmap](docs/roadmap.md), and decisions ([stack](docs/decisions/001-technology-stack.md), [gateway](docs/decisions/003-gateway-with-tool-search.md), [actor supervisor](docs/decisions/004-actor-supervisor.md)). The [research notes](docs/research.md) contain prior art and links to the relevant documentation.

Repository conventions for coding agents are in [AGENTS.md](AGENTS.md). Local development tips and known pitfalls are in the [simple-mcp-local-dev skill](.agents/skills/simple-mcp-local-dev/SKILL.md).
