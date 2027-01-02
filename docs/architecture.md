# Architecture

**Status:** describes what is built as of the MVP. The design itself is in [ADR 003](decisions/003-gateway-with-tool-search.md) (*accepted*; see [agent validation](agent-validation.md)). Items marked *planned* do not exist yet.

simple-mcp is a small local MCP gateway. An agent adds **one** MCP entry. simple-mcp discovers tools through search, starts upstream servers only when they are called, routes each call to the server's active profile, and cleans up the processes it started.

## Core concepts

| Concept | Meaning |
| --- | --- |
| **Logical server** | A stable name, such as `chrome`, for one kind of MCP server. The model sees its tools as `chrome.<tool>`. |
| **Profile** | One way to reach that server: either a local process (`command`, `args`, `env`) or a remote Streamable HTTP endpoint (`url`, `headers`). Examples: `headless`, `my-chrome`, or `remote`. Exactly one profile is active per server, per session, and one server can mix local and remote profiles. |
| **Upstream** | A connected MCP server started from a profile — either a local child process (stdio) or a remote Streamable HTTP connection. simple-mcp acts as an MCP *client* to it. |
| **Gateway** | The MCP *server* the agent talks to. It exposes 6 tools instead of every upstream tool. |
| **Session** | One `simple-mcp serve` process. Agents spawn one per conversation, so each agent session has its own active profiles and upstreams. |
| **Catalog** | An on-disk cache of each profile's tool list, so search works without starting anything. |

Profiles are *ambient*. The model never passes a profile to get a function: it calls `chrome.new_page`, and the gateway routes the call to whichever `chrome` profile is active.

## Components

```mermaid
flowchart LR
    subgraph Agent["Agent session (Claude Code, Codex, ...)"]
        M[Model]
    end

    subgraph Serve["simple-mcp serve (one per agent session)"]
        G["Gateway MCP server<br/>src/proxy/gateway.ts"]
        S1["McpServerActor: chrome<br/>src/proxy/mcp-server-actor.ts"]
        S2["McpServerActor: other server"]
        C["Control socket<br/>src/runtime/control.ts"]
        R["Session record<br/>src/runtime/sessions.ts"]
    end

    subgraph Repo["Repository root"]
        CFG[(".simple-mcp/config.toml<br/>committed config")]
        RENV[(".simple-mcp/.env<br/>gitignored repo env")]
    end

    subgraph Disk["~/.simple-mcp/"]
        GCFG[(config.toml<br/>global config)]
        GENV[(.env<br/>global env / secrets)]
        CAT[(cache/*.json<br/>tool catalog)]
        RUN[(run/session-*.json<br/>run/*.sock)]
    end

    U1["Upstream: local stdio server<br/>(active profile)"]
    U2["Upstream: remote Streamable HTTP server<br/>(https://... + headers)"]
    CLI["simple-mcp CLI<br/>setup / install / add / init / list / check / test / schema / sessions / status / switch / set / env / index"]

    M <-- "stdio JSON-RPC<br/>6 gateway tools" --> G
    G --> S1 & S2
    G -. search / describe .-> CAT
    S1 <-- "stdio, started on first call" --> U1
    S2 <-- "Streamable HTTP, connected on first call" --> U2
    S1 -. refresh after ready .-> CAT
    CLI <-- "JSON over Unix socket" --> C
    C --> G
    R --> RUN
    CLI -. reads / prunes .-> RUN
    CFG --> G
    RENV --> G
    GCFG --> G
    GENV --> G
```

| Module | Responsibility |
| --- | --- |
| `src/config/config.ts` | Strict Zod schema for `.simple-mcp/config.toml` (`version: 1`, optional repo-only `useGlobal`, servers and profiles), server-by-server lenient loading, and layered global (`~/.simple-mcp/config.toml`) + optional repo discovery (`--config` folder/file, `$SIMPLE_MCP_CONFIG`, or parent-folder search up to the git repo root). Repo servers replace whole global servers with the same name, or a repo can set `useGlobal = false` to skip the global layer ([ADR 005](decisions/005-global-and-repo-config.md)). |
| `src/config/list.ts` | Offline inspection for `simple-mcp list` (config files in use, per-server source, replaced global servers; never exposes `env` values). |
| `src/config/env-file.ts` | Parses, loads, and safely updates `0600` `.env` files (`~/.simple-mcp/.env` and gitignored `.simple-mcp/.env`), checks gitignore/tracking status, and computes live-reload keys. |
| `src/config/templates.ts` | Launch-time single-pass `${settings.<key>}`, `${VAR}`, and `${VAR:-default}` expansion in `args`, `env`, `url`, and `headers` (never `command`, never cached), HTTPS/localhost and host-restriction validation for remote URLs, precedence resolution (`override > process.env > repo .env > global .env > default`), and `sameLaunchSettings` comparison without exposing secret values. |
| `src/config/errors.ts` | Single setup-error format (`Problem`, `Where`, `Fix`) shared by the gateway, `status`, `check`, and `test`. Two audiences: agents get the no-retry or `configure` guidance; people at the CLI get commands to run (`userFix`). `setupFailure` carries the structured error on thrown errors so the CLI can re-render it. |
| `src/config/style.ts` | Semantic CLI colours via Node's `util.styleText` (basic ANSI only, off for non-TTY and `NO_COLOR`). Formatters take a `Style`; tests and `--json` use the plain one. |
| `src/catalog/test-profiles.ts` | `simple-mcp test`: start each profile through `indexProfile`, list tools, stop, and report resolved settings with their sources. |
| `src/config/schema.ts` | Generates `schema/v1.json` from the Zod schema for editor validation and `simple-mcp schema`. |
| `src/config/init.ts` | Creates a commented starter `.simple-mcp/config.toml` (repo or `--global`) without overwriting existing files. |
| `src/config/check.ts` | Offline validation for `simple-mcp check` across both global and repo configs (syntax, schema, unknown keys, missing env vars, remote URL/header rules, missing local commands) without making network requests, naming the file behind each problem. |
| `src/catalog/catalog.ts` | Per-profile tool cache, keyed by a hash of unexpanded `{command, args, env}` (stdio) or `{url, headers}` (remote) so expanded secrets are never hashed. Minimal argument validation (required fields, basic types, enums). |
| `src/search/` | Strategy-based tool search ([ADR 008](decisions/008-tool-search-architecture.md)): `ToolDocument` (indexing tool/server metadata and flattened input-schema parameter names/descriptions), `SearchStrategy` interface, `KeywordSearchStrategy` (baseline), `BM25SearchStrategy` (MiniSearch default), and `SearchService` (query normalization, exact-match prioritization, server filtering, bounded limits, deterministic tie-breaking, compact result formatting). |
| `src/proxy/gateway.ts` | The 6 gateway tools, generated `instructions`, `server.tool` namespacing, per-server `source` and declared `settings` in `status`, runtime `configure` / `use_profile` overrides, and per-call live reload across both global/repo config and `.env` files (edits, additions, removals, and keeping last valid servers alive with an error prefix if either file becomes unparseable). |
| `src/proxy/mcp-server-actor-core.ts` | The `McpServerActor`'s pure functional core ([ADR 004](decisions/004-actor-supervisor.md)): a pure `step(state, msg) → [state, effects]` that owns every lifecycle rule (lazy start, backoff, switch, live `configChanged`, `configBroken` preserving the active profile, idle stop, close, and combined tracked PIDs across all live upstreams). No I/O. |
| `src/proxy/mcp-server-actor.ts` | The `McpServerActor` class (imperative shell), built on Effect: encapsulates one logical server's mailbox, pending requests, live `McpUpstream` connections, and resource scopes. Feeds messages to `step` one at a time and runs returned effects as fibers. Validates target profile setup before switching (refusing switches to profiles with unset env vars or missing commands). Each upstream is acquired in its own scope, so closing always terminates its process tree. Opt-in `SIMPLE_MCP_DEBUG=1` logs secret-free `msg → effects` transitions to `stderr`. |
| `src/proxy/upstream.ts` | Connecting to an upstream through the SDK's `StdioClientTransport` (local profiles, with process-tree tracking and bounded termination) or `StreamableHTTPClientTransport` (remote profiles, with header auth, secret redaction, and session termination on close). |
| `src/proxy/proxy.ts` | The 0.2 single-server proxy (`serve <server>`), kept for comparison. |
| `src/runtime/serve.ts` | Wires everything together. Background indexing on first run. Signal handling. |
| `src/runtime/sessions.ts` | Session records, `sessions` listing, pruning dead sessions and reaping their leftovers. |
| `src/runtime/control.ts` | Local management channel: one JSON request per connection over a Unix socket. |
| `src/config/safe-write.ts` | Diff preview formatting, safe atomic file writes (preflight check across a batch plus rechecking each target immediately before replacing it, refusing to write if it changed after preview), user-only (`0700`/`0600`) backups, and safe rollback on partial failure (restoring a file only if it still holds simple-mcp's written version, and reporting which files were restored versus which need manual recovery with their backup paths). |
| `src/config/add.ts` | Plans `simple-mcp add <name> -- <command...>` and `simple-mcp add <name> --url <url> [--header "Name: value"]` edits to the closest repo config or global config, preserving comments and `${VAR}` templates and refusing literal secrets. |
| `src/config/install.ts` | Plans `simple-mcp install <harness-name>` user-level entries for `claude-code`, `codex` (including `env_vars` names), and `agy` using a pinned `npx` GitHub release URL (`buildServeEntry`), with existing-server warnings and no secret leakage. |
| `src/config/setup.ts` | Pure planning logic for `simple-mcp setup`: discovers installed agents and their user/local servers (never importing folder-specific servers whose folder is gone; repo placement only inside a git repo, at its root), compares raw definitions before redaction to merge identical active stdio servers (converting `startup_timeout_sec` to `startTimeout` and leaving disabled, tool-limited, `tool_timeout_sec`, remote, conflicting, or unsafe inline-secret servers untouched), redacts secrets into distinct `${VAR}` names, turns non-secret literal env values into declared settings, writes described servers with an `imported` profile under a global or repo header, plans surgical removals and pinned `simple-mcp` entries, and applies changes with backups and rollback. |
| `src/cli/setup.ts` | Plain-language summary first (found / imported once / left alone and why / backups), then interactive prompts (folder-specific placement, server descriptions, secrets), a single redacted preview, single confirmation, and non-interactive flags (`--yes`, `--agents`, `--folder-servers`) for `simple-mcp setup`. |
| `src/cli/confirm.ts` | Interactive confirmation helper (`--yes`, TTY prompt, non-TTY refusal) shared by `setup`, `add`, and `install`. |
| `src/cli/main.ts` | Citty commands. Each command lazy-loads its module, so `--help` stays fast. |

### Gateway tools

| Tool | What it does | Starts an upstream? |
| --- | --- | --- |
| `search_tools(query, server?, limit?)` | BM25 search over the cached catalog (default `BM25SearchStrategy`, [ADR 008](decisions/008-tool-search-architecture.md)) with optional `server` filter and bounded results (default 5, max 20). Returns `server.tool`, a summary, the active profile and `usage` notes without full schemas. | No |
| `describe_tool(name)` | Full input schema for one tool. | No |
| `call_tool(name, arguments)` | Validate the arguments, then forward to the active profile. | Yes, on first use |
| `use_profile(server, profile, settings?)` | Switch profile (and optionally apply declared setting overrides in one call). Refused if the profile has `agentSelectable: false` or a setting is secret/non-agent-settable. | Only if the server is already running |
| `configure(server, settings)` | Override declared non-secret settings for this session (`null` resets a key). | Only if the server is already running and launch settings changed |

| `status()` | Config path, `configLoadedAt` timestamp, state, active profile, profiles, declared settings (secrets redacted), failure reason. | No |

Configuration responses report changed override names and restart status, never override values. This also applies when `use_profile` includes settings.

## Process model

Agents launch stdio MCP servers as child processes when a session starts. simple-mcp replaces *N* such servers with one, and starts each upstream only when it is first called.

```mermaid
flowchart TB
    L["launchd / init (PID 1)"]
    L --> YC["Your Chrome<br/>(you started it)"]
    L --> A["Agent session"]
    A --> SV["simple-mcp serve"]
    SV --> H["npx chrome-devtools-mcp --headless"]
    H --> HC["Headless Chrome<br/>(started by the upstream)"]
    SV --> AC["npx chrome-devtools-mcp --autoConnect"]
    AC -. "connects over CDP,<br/>not a child" .-> YC

    classDef ours fill:#e8f0fe,stroke:#4a6fa5
    classDef yours fill:#fdecea,stroke:#b3261e
    class SV,H,HC,AC ours
    class YC yours
```

**Cleanup rule:** for local stdio profiles, simple-mcp only ever signals the process it spawned and that process's descendants, which the supervisor tracks throughout MCP initialization, when the upstream becomes ready, and after each successful tool call. It never matches processes by name. A browser that an upstream merely *connects to* is not a descendant (its parent is launchd), so it is never touched. Before any signal, each PID is checked against its recorded start time, to guard against PID reuse. Remote HTTP profiles have no child process to track or signal; closing them terminates the HTTP session and closes the transport.

Gateway shutdown cancels background catalog indexing and waits for its upstream cleanup and any in-progress config reload before removing the session record. The session record combines supervised process trees with background indexers, including while an indexer is initializing or listing tools. After a `SIGKILL`, the next session prune can reap the processes from the last recorded snapshot.

Single-server shutdown cancels an initializing replacement and waits for its cleanup. It also closes the current upstream and any retired upstreams still draining calls.

## Upstream lifecycle

```mermaid
stateDiagram-v2
    [*] --> stopped
    stopped --> starting: first call_tool
    starting --> ready: MCP initialize ok
    starting --> failed: error / startTimeout (default 30s)
    ready --> stopping: idleTimeout / switch retires it / shutdown
    ready --> failed: process exited or transport error
    stopping --> stopped: close, then SIGTERM, then SIGKILL after shutdownGraceMs
    failed --> starting: next call, after backoff (0.5s, 1s, 2s ... max 30s)
    stopped --> stopped: use_profile while stopped (just changes the active profile)
```

- **Concurrent first calls share one start.** There's never a duplicate spawn.
- **A new start waits for an older copy of the same profile to finish terminating** (Chrome profile directories, ports and lock files can't be shared). Different profiles overlap freely during a switch.
- **`close()` wins every race.** An upstream still starting when the supervisor closes is terminated as soon as its start completes, and switches after close are rejected.
- **During backoff, calls fail fast** with `"<server> is restarting, retry in Ns"`. The backoff resets after a successful call.
- **On a crash, in-flight calls fail immediately** instead of hanging, and the tracked descendants (for example a headless Chrome) are reaped.
- **`status` shows the reason**, for example `failed: exited unexpectedly (2 restarts)`.

## Key flows

### Discover and call a tool (cold start)

```mermaid
sequenceDiagram
    autonumber
    participant M as Model / agent
    participant G as Gateway
    participant Cat as Catalog (disk)
    participant S as Supervisor (chrome)
    participant U as Upstream chrome-devtools-mcp

    M->>G: initialize
    G-->>M: serverInfo + instructions (one line per server)
    M->>G: tools/list
    G-->>M: 5 gateway tools (~500 tokens, vs ~9.5k for direct tool lists)
    M->>G: search_tools("open a page")
    G->>Cat: read chrome:headless
    Cat-->>G: cached tools
    G-->>M: chrome.new_page, chrome.navigate_page (+ usage, active profile)
    M->>G: describe_tool("chrome.new_page")
    G-->>M: input schema
    M->>G: call_tool("chrome.new_page", {url})
    G->>G: validate arguments against cached schema
    G->>S: callTool
    S->>U: spawn + initialize (first call only)
    S->>Cat: refresh tool list
    S->>U: tools/call new_page
    U-->>S: result
    S->>S: snapshot descendant PIDs
    S-->>G: result
    G-->>M: result
```

If a server hasn't been indexed yet, `serve` indexes it in the background on startup, and `search_tools` reports it as `indexing` until that finishes. The index can also be filled ahead of time with `simple-mcp index`.

### Switch profile mid-session

```mermaid
sequenceDiagram
    autonumber
    actor H as Human (CLI)
    participant C as Control socket
    participant S as Supervisor (chrome)
    participant Old as Upstream (headless)
    participant New as Upstream (my-chrome)

    H->>C: simple-mcp switch chrome my-chrome --session 7f3a
    C->>S: switchProfile("my-chrome")
    Note over S: one mailbox per server: switches, calls, crashes and close are handled one at a time
    alt server is running
        S->>New: spawn + initialize
        alt start fails
            New--xS: error
            S-->>C: error (headless stays active)
        else start ok
            S->>S: active = my-chrome
            S->>Old: retire (wait for in-flight calls to drain)
            S->>Old: close, then SIGTERM, then SIGKILL (its tree only)
            S-->>C: {from: headless, to: my-chrome}
        end
    else server is stopped
        S->>S: active = my-chrome (nothing started)
        S-->>C: {from: headless, to: my-chrome}
    end
```

The agent can do the same thing with `use_profile`, unless the target profile sets `agentSelectable: false`. A call already in progress finishes on the upstream it started on. Browser state (tabs, pages) does not carry over between profiles.

### Sessions and targeting

```mermaid
sequenceDiagram
    autonumber
    participant A1 as Agent A
    participant S1 as serve (session 7f3a)
    participant A2 as Agent B
    participant S2 as serve (session b21c)
    participant Run as ~/.simple-mcp/run
    actor H as Human (CLI)

    A1->>S1: spawn (stdio)
    S1->>Run: session-7f3a.json + 7f3a.sock
    A2->>S2: spawn (stdio)
    S2->>Run: session-b21c.json + b21c.sock
    S1->>Run: update clientName from initialize, tracked PIDs
    H->>Run: simple-mcp sessions
    Run-->>H: [7f3a claude-code, b21c codex]
    H->>S2: switch chrome my-chrome --session b21c
    Note over S1: unaffected: each session has its own active profiles and upstreams
```

Session records are written one at a time and atomically (temporary file, then rename), so a concurrent update can't land out of order and a reader never sees a half-written file.

### Recovering from a hard kill of `serve`

```mermaid
sequenceDiagram
    autonumber
    participant S as serve (session 7f3a)
    participant Run as session-7f3a.json
    participant U as Upstream + descendants
    actor H as Next `sessions` or `serve`

    S->>Run: tracked [{pid, startTime}, ...]
    Note over S: SIGKILL: no cleanup code runs
    H->>Run: read records, is serve's PID still alive?
    H->>U: for each tracked PID whose start time still matches: SIGTERM, then SIGKILL
    H->>Run: delete record + socket
```

Observed: real headless Chrome exits by itself within about 2s when `serve` is SIGKILLed. Reaping covers upstreams that don't.

## Configuration

```json
{
  "version": 1,
  "servers": {
    "chrome": {
      "default": "headless",
      "description": "Browser automation",
      "usage": "Open a fresh page per task; tabs don't persist across profiles.",
      "startTimeout": 30000,
      "idleTimeout": 600000,
      "profiles": {
        "headless": {
          "description": "Throwaway headless Chrome",
          "shutdownGraceMs": 3000,
          "command": "npx",
          "args": ["-y", "chrome-devtools-mcp@1.17.0", "--headless", "--isolated", "--no-usage-statistics"]
        },
        "my-chrome": {
          "description": "Your running Chrome (enable chrome://inspect/#remote-debugging first)",
          "agentSelectable": false,
          "command": "npx",
          "args": ["-y", "chrome-devtools-mcp@1.17.0", "--autoConnect", "--no-usage-statistics"]
        }
      }
    }
  }
}
```

| Field | Level | Default | Purpose |
| --- | --- | --- | --- |
| `default` | server | required | The profile each session starts on. |
| `description`, `usage` | server, profile | none | Become the model-facing `instructions` and the notes shown with search results. |
| `startTimeout` | server | 30000 ms | Kill and fail an upstream that hasn't initialized in time. |
| `idleTimeout` | server | off | Stop an idle upstream; the next call cold-starts it. |
| `shutdownGraceMs` | server, profile | 500 ms | Time between close, SIGTERM and SIGKILL. Use about 3000 for Chrome. |
| `agentSelectable` | profile | `true` | Whether `use_profile` (the agent) may switch to it. The CLI always can. |
| `env` | profile | none | The only variables added on top of the SDK's safe default environment. |

Environment overrides: `SIMPLE_MCP_CONFIG` (config path; default `./simple-mcp.json`), `SIMPLE_MCP_RUNTIME_DIR` (default `~/.simple-mcp/run`), `SIMPLE_MCP_CACHE_DIR` (default `~/.simple-mcp/cache`).

## CLI

| Command | Status |
| --- | --- |
| `simple-mcp serve [server] [--config]` | Built. With no server it runs the gateway; with a server name it runs the 0.2 single-server proxy. |
| `simple-mcp index [--config]` | Built. Fills the tool catalog. |
| `simple-mcp sessions` | Built (JSON). Also prunes dead sessions and reaps their leftovers. |
| `simple-mcp status [--session]` | Built (JSON). |
| `simple-mcp switch <server> <profile> [--session]` | Built. |
| `simple-mcp profiles <server> [--config]` | Built. |
| `simple-mcp add`, `import`, `install`, `doctor`, `tui` | Planned (ADR 003, roadmap P1–P3). |

## State

- **On disk:** config, which is user-owned and never written by simple-mcp yet. Tool catalog: one file per profile, mode 0600. Session records and sockets in the runtime directory, which is mode 0700.
- **In memory, per session:** one `McpServerActor` instance per logical server. Its core state (active profile, upstreams by generation, queued calls and switches, backoff) is changed only by `step` in the functional core. The `McpServerActor` class encapsulates the Effect runtime (mailbox, loop fiber, root and per-upstream scopes), live `McpUpstream` handles, and pending replies. Tracked PIDs.
- **Not persisted:** profile switches. Each session starts from `default`.
- **Out of scope:** conversation state; migrating browser or session state between profiles.

## Security and trust

- **stdout is the MCP transport.** All diagnostics go to stderr.
- **Upstreams don't inherit the full parent environment:** they get the SDK's safe default environment plus the profile's `env`.
- **Management is local and separate from the agent:** the Unix socket lives in a 0700 directory. Agents can change profiles only through `use_profile`, gated by `agentSelectable`.
- **Commands run as argument arrays,** never through a shell. Treat config, and any future imported config, as executable code that needs explicit trust.
- **Process signals** go only to verified descendants of processes simple-mcp started.
- **A generic `call_tool` collapses client-side per-tool approvals,** so the gateway is the place to enforce policy (ADR 003).

## Limitations

- Tools only: resources and prompts are not proxied.
- Remote upstreams support Streamable HTTP with static/templated headers; OAuth browser login, legacy SSE-only servers, and importing remote servers in `simple-mcp setup` are not supported yet.
- If a remote server accepts a request to resume a reply stream but then sends nothing, the call waits for the 5-minute call timeout.
- Argument validation is minimal, not full JSON Schema validation.
- PID tracking uses POSIX `ps`. On Windows, tree cleanup is a no-op.
- `close()` can take up to `startTimeout` when an upstream is stuck starting.
