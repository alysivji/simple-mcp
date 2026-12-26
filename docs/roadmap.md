# Roadmap

Work through small PRs. This Markdown backlog is the planning source of truth for now; no separate GitHub issues are required. Do not treat estimates or the example commands as commitments to unimplemented interfaces.

## P0 — Bootstrap and feasibility

### 0.1 — Repository bootstrap

- [x] Set up a minimal TypeScript/Node project, strict compiler settings, pinned supported Node version, package manager lockfile, build/test/typecheck scripts, formatting/lint conventions, and a fast CI workflow.
- [x] Define the CLI entry point and smoke-test the package's executable locally.
- [x] Establish an uncomplicated source layout (config, runtime, proxy, CLI, TUI; create directories when needed).
- [x] Confirm license and npm namespace with the maintainer before publishing; no release is needed for the spike. (MIT confirmed; scope deferred until first publish.)

See [ADR 002](decisions/002-bootstrap-tooling.md) for the tooling choices. License is MIT; npm scope is deferred until publishing.

**Done when:** a clean checkout can install reproducibly, typecheck, build, run tests, and execute a basic CLI command. No production logic or registry integration needed.

### 0.2 — Bounded protocol and switching spike

This is the highest-risk work. Build the smallest proof of behavior, not a generic platform. Progress: [spike notes](spike-0.2.md).

- [x] Create a deterministic fixture MCP server that exposes a tool returning its configured profile identifier. Run it as a child process using the official SDK.
- [x] Implement a minimal MCP-to-MCP proxy with a stable client-facing identity. Connect a test client, enumerate tools and invoke the fixture.
- [x] Switch the same logical server from profile A to profile B without restarting or reconnecting the downstream agent/client. Verify the same tool invokes B.
- [x] Trigger failed initialization and verify the old target remains usable; exercise a call in flight during a switch. Verify upstream process cleanup.
- [ ] (Folded into 0.3) Inspect actual Claude Code and Codex behavior: stable tool identity, inventory refresh when tool sets differ, changes at turn boundaries, cancellation, and any client-specific limitations. Record tested client/SDK versions and protocol revisions.
- [x] Try the real Chrome DevTools MCP server with headless and desktop browser configurations; remotely connected browser if available. Verify the user can keep the same agent conversation and select the next browser without assuming tab or session state transfers. Do not require a live browser for normal CI.
- [ ] (Deferred to P2) Try a minimal Vercel TUI list and profile selector (no runtime duplication).
- [ ] Time-box scriptc feasibility: independently check TUI, CLI, SDK, and subprocess/IPC dependencies; record supported/unsupported components, package size, and startup/idle measurements if easily obtainable.

**Done when:** automated fixture demonstrates successful switching, failed-switch recovery, and stable client identity; observed behavior against real clients and the browser is recorded, or blockers are explicitly documented. Decide transport and lifecycle contracts from the evidence before proceeding.

### 0.3 — Gateway spike

Validate [ADR 003](decisions/003-gateway-with-tool-search.md) before building it out. Keep it small and throwaway-friendly. Progress: [spike notes](spike-0.3.md).

- [x] Gateway `serve` (no server argument) exposing `search_tools`, `describe_tool`, `call_tool`, `use_profile`, and `status` over two fixture servers plus Chrome.
- [x] On-disk tool catalog; search must not start upstreams.
- [x] Lazy start with a minimal supervisor (start on first call, shared concurrent start, kill on exit); idle timeout optional.
- [x] Generated `instructions` and per-server `usage` notes in search results.
- [x] Session registration plus `simple-mcp sessions` and `switch --session`.
- [x] Rebuild the supervisor as an actor ([ADR 004](decisions/004-actor-supervisor.md)): pure core plus Effect runtime. Fixes the close-during-switch leak; measured in the [spike notes](spike-0.3.md).
- [ ] Follow-ups from ADR 004: record tracked PIDs for every live upstream (not only the current one), and a debug log of `msg → effects` per transition.
- [ ] Run Claude Code (and Codex if available) on a fixed task set. Record whether it follows search → describe → call, extra round trips, behavior on `tools/list_changed`, and initial tool-context size with and without the gateway. (Initial tool-context size recorded in [spike notes](spike-0.3.md); live Claude Code / Codex runs pending.)

**Done when:** the measurements are recorded, and ADR 003 is accepted, revised, or rejected based on them.

## P1 — v0.1: minimal usable runtime

### 1.1 — Config and profile model

- [ ] Define a versioned Zod schema for named logical servers, profiles, stdio commands/argument arrays, remote connection definitions, and defaults.
- [ ] Specify durable defaults vs local selected-profile overrides and validation errors.
- [ ] Add env/credential references, safe redaction, file permissions and atomic config updates; don't build a secrets vault.
- [ ] Test malformed inputs, unknown server/profile, missing inputs, missing executables, and profile independence.

### 1.2 — Runtime and management

- [x] Implement the upstream supervisor (lazy start, idle stop, crash restart with backoff), per-server serialized switches, call pinning and bounded cleanup.
- [ ] Enforce gateway policy: `agentSelectable` profiles, argument validation against cached schemas, per-server/tool allow rules as needed.
- [ ] Provide multiple logical servers behind one gateway endpoint with independent profile choices. Namespace tools as `server.tool`; support pinned servers.
- [ ] Support the necessary stdio/HTTP upstream transports; scope client-facing transport support to verified needs.
- [ ] Define the local management interface for list, profiles, status, switch, and shutdown. Keep it private to the workspace.
- [ ] Keep upstream sessions and resources isolated; clearly document whether multiple clients share an upstream or have separate connections.
- [ ] Handle SIGINT/SIGTERM and process/connection failures without orphaning owned subprocesses.
- [ ] Only advertise protocol capabilities we implement and validate. Do not silently change in-flight targets.

### 1.3 — CLI and dogfooding

- [ ] Wire Citty commands for serve, add, list, sessions, profiles, switch, status, index and doctor; include useful errors and machine-readable status/output.
- [ ] Add `import` and `install` for Claude Code and Codex (diff, dry run, preserve unrelated settings).
- [ ] Dogfood headless/local/remote Chrome profiles on a developer machine and a disposable isolated workspace.
- [ ] Verify a harness can provision and operate the runtime programmatically via CLI without knowing its internal architecture.
- [ ] Record startup, idle memory, and dependency/install footprint; use observations to prioritize improvements.

**Release criterion:** a developer can add one simple-mcp entry to an MCP client, reach Chrome and other servers through search, choose headless or desktop/remote launch settings from the CLI, and continue the same conversation with predictable behavior. An automation can do the same non-interactively. No TUI or shared registry is required for this release.

## P2 — v0.2: usable interactive experience

- [ ] Add Vercel TUI with logical server list, profile list, active selection, observed status, and explicit switch actions.
- [ ] Add simple create/edit profile forms and connection error/diagnostic views; redact secrets.
- [ ] Use tui/prompt for small interactive flows where needed.
- [ ] Keep CLI and TUI operations consistent, lazy-load UI dependencies; add headless UI tests.
- [ ] Document keyboard shortcuts and usage, verify terminal resize behavior, and ensure non-TTY commands do not require prompts.

**Done when:** a developer can switch and configure profiles without editing files manually, and the same operations remain scriptable.

## P3 — v0.3: sharing and easy distribution

- [ ] Add configuration import/export with a reviewable preview and explicit trust gate before executing imported launch commands.
- [ ] Investigate reuse/import of the MCP Registry's server.json metadata, including descriptions, typed argument/env requirements, choices and secrets.
- [ ] Add reusable documented server templates and locally supplied parameter values; avoid maintaining a giant server catalog.
- [ ] Support explicit Git-based team config import pinned to a tag or commit; no credentials in shared repo configs.
- [ ] Provide guided setup for selected agent clients. Show a diff and preserve unrelated client settings; support dry run and idempotent updates.
- [ ] Publish an owned npm package with an npx-friendly entry point, or document a direct installation path. Verify a packed install on a fresh supported environment; confirm package name and license before publishing.
- [ ] If feasible, add native release artifacts without introducing duplicate implementations; do not block npm distribution.

**Done when:** a new developer can adopt an approved shared config, supply their own credentials, and connect an agent using minimal setup.

## Later / not committed

- Repository-scoped definitions and user/org/repo/runtime overrides with a clear trust and precedence model.
- More upstream auth/transport/protocol capabilities as real use cases require them.
- Semantic (embedding) search if keyword search proves insufficient.
- A shared HTTP daemon if sharing upstreams across agent sessions becomes necessary.
- Additional agent-client adapters and native distribution targets.
- Improved health, reconnect, observability and diagnostics; no forced body capture.
- Workspace-level user approval/authorization enhancements as needed.

## Explicitly defer

Public marketplaces, a hosted SaaS control plane, database-backed configuration, distributed routing, container orchestration, full agent management, and wholesale rewrites. This project is meant to be a small utility that works for us, not an attempt to replace every other MCP gateway.
