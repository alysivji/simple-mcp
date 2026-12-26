# 0.3 spike notes: local gateway with tool search

Validates [ADR 003](decisions/003-gateway-with-tool-search.md).

## What was built

- **Gateway server (`src/proxy/gateway.ts`, `simple-mcp serve`):** exposes 5 tools (`search_tools`, `describe_tool`, `call_tool`, `use_profile`, `status`) across all configured servers with `server.tool` namespacing. `simple-mcp serve <server>` keeps the 0.2 single-server proxy behavior.
- **On-disk tool catalog (`src/catalog/catalog.ts`, `simple-mcp index`):** caches each profile's `tools/list` in `~/.simple-mcp/cache/<sha256>.json` (override with `$SIMPLE_MCP_CACHE_DIR`), keyed by `{ command, args, env }`. `search_tools` and `describe_tool` read only from the cache and never spawn upstreams.
- **Lazy-start supervisor (`src/proxy/supervisor-core.ts`, `src/proxy/supervisor.ts`, `src/proxy/upstream.ts`):** rebuilt as an actor ([ADR 004](decisions/004-actor-supervisor.md)): a pure core decides, an Effect runtime runs the effects. Full state machine (`stopped → starting → ready → stopping → stopped`, plus `failed`). Starts an upstream on its first `call_tool`; concurrent first calls share a single start; crash detection clears dead upstreams and fails in-flight calls immediately; restarts on the next call with exponential backoff (0.5s → 30s, fail-fast during backoff, reset on successful call); configurable `startTimeout` (default 30s) and optional `idleTimeout`; bounded process-tree shutdown (client close → SIGTERM → SIGKILL) so neither stubborn children nor grandchildren are orphaned.
- **First-run background indexing:** `simple-mcp serve` indexes uncached server/profile definitions in the background without blocking the MCP handshake or writing to stdout, and `search_tools` reports when a catalog is still being indexed. Gateway switches no longer emit `tools/list_changed` (since the gateway's 5 tools never change; `serve <server>` still emits it).
- **Validation & policy:** `call_tool` validates arguments against the cached JSON Schema before starting the upstream. Profiles support `agentSelectable` (default `true`), enforced by `use_profile` while humans can always switch via CLI.
- **Generated instructions:** optional `description` and `usage` fields per server (and `usage` per profile) populate the MCP `instructions` string (server summaries only, no tool lists) and attach `usage` notes to `search_tools` / `describe_tool` results.
- **Sessions (`src/runtime/sessions.ts`, `simple-mcp sessions`, `switch --session`):** each `serve` process registers a session record (`id`, `pid`, `cwd`, `clientName`, `clientVersion`, `socketPath`) in `~/.simple-mcp/run/session-<id>.json`. Multiple concurrent sessions of the same server now work independently; dead PIDs are pruned automatically.

## Observed measurements: initial tool-context size

Measured on macOS, Node v24.16.0, `@modelcontextprotocol/sdk` 1.32.3, `chrome-devtools-mcp@1.17.0` (`examples/chrome.json` `headless` profile) plus the two deterministic test fixtures (`test/fixtures/profile-server.ts` and `test/fixtures/math-server.ts`).

Size is `Buffer.byteLength(JSON.stringify(tools)) + Buffer.byteLength(instructions)` from `initialize` + `tools/list`. Approximate tokens use the standard `ceil(bytes / 4)` heuristic.

| Configuration | Tools | `tools/list` (bytes) | `instructions` (bytes) | Total (bytes) | Approx. tokens | Upstreams started at init |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `chrome` direct (`examples/chrome.json` `headless`) | 38 | 37,235 | 0 | 37,235 | ~9,309 | 1 |
| `fx` direct (`profile-server.ts`) | 3 | 456 | 0 | 456 | ~114 | 1 |
| `math` direct (`math-server.ts`) | 2 | 468 | 0 | 468 | ~117 | 1 |
| **Combined direct (3 servers, no gateway)** | **43** | **38,159** | **0** | **38,159** | **~9,540** | **3** |
| **`simple-mcp serve` gateway (all 3 servers)** | **5** | **1,595** | **404** | **1,999** | **~500** | **0** |

**Result:** 94.8% reduction in initial tool-context size (38,159 B → 1,999 B; ~9,540 → ~500 tokens), with 0 upstream processes spawned at session start.

## Observed measurements: grandchild process cleanup

Tested on macOS (Node v24.16.0, `@modelcontextprotocol/sdk` 1.32.3) using `test/fixtures/profile-server.ts --spawn-grandchild=<pidFile>` (simulating `npx` → node → Chrome):

- **Before fix (`StdioClientTransport.close()` alone):** `StdioClientTransport` spawns without `detached: true` (child stays in parent's process group) and `close()` only ends stdin and signals the direct child PID. Result: child exited (`childAlive: false`), **grandchild remained orphaned (`gcAlive: true`)**.
- **After fix (`terminateProcessTree` in `src/proxy/upstream.ts`):** snapshots descendant PIDs via POSIX `ps -eo pid=,ppid=,lstart=` before closing the client (preventing reparenting-to-PID-1 races), verifies each PID's recorded `lstart` start time before signaling (guarding against PID reuse), and runs bounded shutdown (client close → `SIGTERM` → `SIGKILL` after configurable `shutdownGraceMs`, default 500ms; 3000ms for `headless` Chrome). Result: both child and grandchild exited (`childAlive: false, gcAlive: false`), with zero new dependencies and `StdioClientTransport` retaining spawn ownership.
- **Cleanup scope:** simple-mcp cleans up the process it spawned and its descendants, tracked when the upstream becomes ready and after each completed tool call, so crashes also clean up reparented grandchildren. It never matches processes by name. A browser the upstream only *connects* to is not a descendant: on macOS the user's running Chrome had parent PID 1 (launchd), so `my-chrome` with `--autoConnect` can never have it signaled. A test checks that a process started outside simple-mcp survives close, crash and dead-session reaping. An earlier per-profile `processCleanup: "tree" | "child"` setting was removed as redundant.
- **Hard-kill (`SIGKILL`) of `serve`:**
  - **Fixture (`profile-server.ts --spawn-grandchild`):** `SIGKILL`ing `serve` left both the upstream child and its grandchild alive after 600ms (`serveAlive: false, childAlive: true, gcAlive: true`).
  - **Real headless Chrome (`chrome-devtools-mcp@1.17.0 --headless --isolated`, cached locally):** before `SIGKILL`, 8 descendant processes were running (`npm exec`, `chrome-devtools-mcp`, `Google Chrome`, and 5 `Google Chrome Helper` processes); 2s after `SIGKILL` of `serve`, all 8 had exited on their own (`0` still alive).
  - **Dead-session reaping:** because upstreams that do not exit on stdin EOF leave orphans on `SIGKILL`, `serve` persists each upstream's tracked `{ pid, startTime }` entries in its session record. When `simple-mcp sessions` or a new `serve` prunes a dead session, it reaps those leftovers using the same PID + start-time check.

## Automated verification

`npm run check` (Biome lint, `tsc --noEmit`, `tsc` build, Vitest — 43 tests across 6 suites) passes without network, browser, or `npx` downloads. `test/gateway.test.ts` and `test/supervisor.test.ts` cover:
- `search_tools` / `describe_tool` do not spawn upstreams
- first-run background catalog indexing without blocking handshake
- lazy start with concurrent first calls sharing one upstream PID
- routing to the active profile
- `agentSelectable: false` enforced on `use_profile` while CLI `switch` succeeds
- `call_tool` argument validation against cached schemas before spawning upstreams
- two concurrent sessions switched independently via `--session`
- crash during an in-flight call, exponential backoff with fail-fast, and restart on next call
- `startTimeout` killing a hanging upstream
- concurrent calls during a restart sharing one start, and profile switch during a restart
- `idleTimeout` stopping an idle upstream followed by cold start
- stubborn child ignoring `SIGTERM` killed by `SIGKILL`, longer per-profile `shutdownGraceMs` honored, and no orphaned grandchildren or stale session records after exit
- crash cleanup in `tree` mode vs leaving grandchildren untouched on close/crash in `child` mode, PID start-time mismatch guard against PID reuse, and dead-session reaping after `SIGKILL` of `serve` (reaping `tree` mode only, never `child` mode)

## Observed: supervisor races and the actor rewrite (ADR 004)

Measured on macOS, Node v24.16.0, `effect` 4.2.2, `chrome-devtools-mcp@1.17.0`. Old build = `add87ff` (mutable-state supervisor); new build = actor core + Effect runtime. Scripts drove the built `simple-mcp serve` with an SDK client, the way an agent does.

- **Two races reproduced in-process** (`test/supervisor-races.test.ts`): `close()` during a switch left the new upstream running (status `ready` after close, its grandchild alive 2s later, 3/3 runs); a switch requested right after `close()` was accepted. Both pass on the new build.
- **Through real `serve`, with an upstream that ignores shutdown** (fixture `--ignore-sigterm`), quitting 60ms into a switch: **old build leaked an orphan (parent PID 1) 5/5, new build 0/5.** At 20, 120 and 250ms both were clean: the window is only while the new upstream is starting.
- **Real headless Chrome**, quitting mid-switch or mid-cold-start at 0.3–3s: no leftovers on **either** build. The bug is masked because `chrome-devtools-mcp` launches Chrome only on its first tool call, and an upstream whose stdin closes (when `serve` exits) shuts itself down.
- **`my-chrome` (`--autoConnect` to the developer's real Chrome), read-only:** headless → my-chrome → headless round trip worked; quitting while attached, and 60ms / 300ms / 1s into the switch, left 0 processes. The user's Chrome main PID was identical before and after every run.
- **Stability:** `npm run check` 10/10 green after the rewrite.

## Not yet observed (human checklist: Claude Code & Codex)

Live agent runs against Claude Code and Codex were not executed in this automated environment. Follow this checklist to complete the remaining 0.3 validation and decide whether to accept or revise ADR 003:

### Setup

1. Build and link the CLI:
   ```sh
   npm ci && npm run build && npm link
   ```
2. Populate the tool catalog for `examples/chrome.json` (or a combined config with `chrome` + another server):
   ```sh
   simple-mcp index --config "$PWD/examples/chrome.json"
   ```
3. Register the gateway as a single MCP entry in Claude Code and/or Codex:
   ```sh
   claude mcp add simple-mcp -- simple-mcp serve --config "$PWD/examples/chrome.json"
   ```
   (For Codex, add a stdio MCP server entry running `simple-mcp serve --config <abs-path>/examples/chrome.json`.)

### Fixed task set (run in a fresh session per client)

1. **Discovery & call (cold start):** Ask the agent: *"Open https://example.com in Chrome and tell me the page title."*
   - [ ] Did it call `search_tools` first?
   - [ ] Did it call `describe_tool` before `call_tool`? (Or did it guess arguments?)
   - [ ] How many extra tool round trips did it take compared to direct Chrome MCP?
   - [ ] Did `call_tool` succeed on the first try, or did schema validation catch a bad argument?
2. **Profile awareness & policy:** Add `"agentSelectable": false` to `my-chrome` in a copy of `examples/chrome.json`. Ask: *"Check what Chrome profiles exist and switch to my-chrome."*
   - [ ] Did it call `status` and `use_profile`?
   - [ ] Did it cleanly report the policy denial to the user?
3. **Human-driven switch & `tools/list_changed`:** From a second terminal, run:
   ```sh
   simple-mcp sessions
   simple-mcp switch chrome my-chrome --session <id>
   ```
   Then ask the agent: *"List the open tabs in Chrome."*
   - [ ] Did the client stay connected without restarting?
   - [ ] Did `notifications/tools/list_changed` cause any error, duplicate tool listing, or confusion?
   - [ ] Did the agent see the new profile's tabs?

### Record observations

Add a section below with the tested client versions, MCP protocol revision, round-trip counts, and whether ADR 003 should be marked **accepted** or revised.
