# ADR 003: A local gateway with tool search, lazy upstreams, and generated instructions

**Status:** accepted. Validated in Claude Code (`2.1.341`), Codex (`0.177.1`), and Antigravity (`agy` `1.6.3`) with real Tilt and Chrome ([agent validation results](../agent-validation.md)). Note: Claude Code and `agy` chose `simple-mcp` on plain prompts without mentioning MCP; Codex `0.177.1` preferred local shell tools (`osascript`, `tilt` CLI) on plain prompts when available and used `simple-mcp` when the prompt mentioned `simple-mcp` or MCP.

## Context

The 0.2 spike proved runtime profile switching behind a stable MCP endpoint ([spike notes](../spike-0.2.md)). Thinking through the real workflow exposed two bigger problems than switching:

1. **Context cost.** Every configured MCP server puts its full tool list (names, descriptions, JSON schemas) into the model's context at session start, whether or not it is used. Chrome DevTools MCP alone exposes 38 tools.
2. **Process cost.** Each stdio MCP server is a child process the agent spawns at session start, one per server per agent session, even if it is never called.

The product goal is to **make MCP super simple**: configure servers once, add one entry to each agent, and let simple-mcp handle discovery, instructions, profiles, and processes. A small local gateway is the means to that goal, not the goal itself.

## Decision

### One endpoint, a few tools

Agents configure a single MCP server, `simple-mcp serve`, which exposes a small fixed set of tools instead of every upstream tool:

| Tool | Purpose |
| --- | --- |
| `search_tools(query, server?, limit?)` | Find tools across configured servers (optional `server` filter; default limit 5, max 20). Returns name (`server.tool`), a one-line summary, server, and active profile. |
| `describe_tool(name)` | Full input schema for one tool. |
| `call_tool(name, arguments)` | Validate the arguments against the cached schema, then forward the call to the server's active profile. |
| `use_profile(server, profile)` / `status()` | Read and change the active profile, subject to policy. |

Servers can be **pinned**. A pinned server's tools are exposed directly as normal tools, with one-shot calls and per-tool client approvals, for servers used constantly.

### Profiles are ambient state, not a tool parameter

Upstream tools keep their own names and schemas. The model calls `chrome.navigate_page`, and the gateway routes it to the active `chrome` profile. A profile is never an argument the model must supply to get a function.

### State is per agent session

Each agent session spawns its own `serve` process (stdio), so the active profile, upstream processes, and browser state are separated per agent automatically. That process owns its state in memory. The config `default` is where each session starts. Switches are not persisted.

Each `serve` process registers itself in the runtime directory with an ID, PID, working directory, and client name/version from `initialize`, so humans can target it: `simple-mcp sessions`, then `simple-mcp switch chrome my-chrome --session <id>`. With a single session, `--session` is optional. Entries are removed on exit and pruned when their PID is gone.

A shared HTTP daemon would keep the same session-to-active-profile model but adds lifecycle and config complexity. Defer it until sharing an upstream across agents is actually needed.

### Upstreams start on demand under a small in-process supervisor

Per upstream: `stopped → starting → ready → (idle timeout) → stopping → stopped`, plus `failed`.
- Start on the first `call_tool`. Concurrent first calls share the same start.
- Configurable `startTimeout` (default 30s) kills hanging upstreams and marks them `failed`.
- Optional per-server `idleTimeout` stops idle upstreams; the next call cold-starts them.
- Crash detection clears dead upstreams and fails in-flight calls immediately; restart happens on the next call with exponential backoff (0.5s → 30s, fail-fast during backoff, reset on a successful call).
- Profile switch keeps the 0.2 semantics: start new, swap, retire the old one once its in-flight calls drain.
- Bounded process-tree shutdown (close → SIGTERM → SIGKILL after configurable `shutdownGraceMs`, default 500ms) that targets only the spawned process and its descendants, never processes matched by name. A process an upstream merely connects to (for example the user's own Chrome via `--autoConnect`, whose parent is launchd/init) is not a descendant and is never signaled, so no per-profile cleanup setting is needed. Tracked PIDs are stored with their start time (`ps -o lstart=`) and verified before signaling to guard against PID reuse. Descendants are refreshed at ready time and after each tool call, and persisted to the session record, so dead sessions pruned by `sessions` or `serve` have their leftovers reaped. A `processCleanup: "tree" | "child"` setting was tried and removed: the descendant rule already protects user-owned processes, and no real server needed an opt-out. Revisit only if a server deliberately starts a helper meant to outlive it.
- `"start": "eager"` is opt-in per server.

### Search works from a cached catalog

`search_tools` must not start upstreams. The gateway caches each server/profile's `tools/list` on disk (after first use, or via `simple-mcp index`), keyed by its launch definition, and refreshes the cache when the config changes. Matching started as plain keyword matching and now uses a strategy-based BM25 search (`minisearch`) over tool/server metadata and input-schema parameters (see [ADR 008](008-tool-search-architecture.md)). No embeddings.

### Instructions are generated from config

The user writes short `description` (what the server is for) and `usage` (how to use it well) fields per server and profile. simple-mcp writes all model-facing text:

1. **Gateway tool descriptions.** These are always in context and carry the core rule: search, then describe, then call.
2. **The MCP `instructions` field.** One line per server and its profiles, no tool lists.
3. **Search results.** Each result carries that server's `usage` note, so guidance arrives only when relevant.

Optional client-specific skills or snippets may come later. The product must not depend on them.

### Policy lives in the gateway

A generic `call_tool` collapses client per-tool approvals: approving it once approves everything behind it. So the gateway enforces policy:
- Per profile, `agentSelectable` (whether the agent may switch to it; for example `false` for a signed-in personal browser).
- Per server/tool allow rules, as needed.
- Humans can always switch via the CLI.

### Setup is part of the product

- `simple-mcp add <name> -- <command...>` adds a server.
- `simple-mcp import <client>` reads existing MCP entries from Claude Code/Codex config.
- `simple-mcp install <client>` replaces those entries with the single gateway entry. It shows a diff, preserves unrelated settings, and supports dry run.

## Changes to earlier direction

- The README listed "competing on feature count with MCP gateways" as a non-goal. That is unchanged: this is a small local gateway focused on simplicity, not a feature-rich one.
- The architecture assumed one client-facing endpoint per logical server. Now one endpoint serves all servers. Per-server endpoints remain possible through pinning or `serve <server>`.
- AGENTS.md said not to expose profile changes as agent-callable tools initially. Now agents may switch profiles, gated by `agentSelectable`.
- "Progressive tool discovery" moves from *Later* in the roadmap to the core design.

## Risks and open questions (for the 0.3 spike)

- **Model reliability.** Does Claude Code (and Codex) follow search → describe → call without heavy prompting? Measure success rate and extra round trips on a fixed task set.
- **Context savings.** Measure initial tool-context size with and without the gateway.
- **Overlap with client-side tool search.** Claude Code already loads some tool schemas on demand. Measure whether the gateway still saves meaningfully there; the cross-client, profile, and process benefits remain regardless.
- **First-call latency** from lazy start (`npx` cold start). Mitigations: installed binaries, pre-warming on `describe_tool`.
- **Catalog staleness** when an upstream changes its tools between runs.
- **Pinning UX** and how pinned tools are named.
