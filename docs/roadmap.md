# Roadmap

Work through small PRs. This Markdown backlog is the planning source of truth for now; no separate GitHub issues are required. Do not treat estimates or the example commands as commitments to unimplemented interfaces.

## P0 — Bootstrap and feasibility

### 0.1 — Repository bootstrap

- [x] Set up a minimal TypeScript/Node project, strict compiler settings, pinned supported Node version, package manager lockfile, build/test/typecheck scripts, formatting/lint conventions, and a fast CI workflow.
- [x] Define the CLI entry point and smoke-test the package's executable locally.
- [x] Establish an uncomplicated source layout (config, runtime, proxy, CLI, TUI; create directories when needed).
- [x] Confirm license and npm namespace with the maintainer before publishing; no release is needed for the spike. (MIT confirmed; scope deferred until first publish.)

See [ADR 002](decisions/002-bootstrap-tooling.md) for the tooling choices. License is MIT; package is `@simple-mcp/cli` on npm (npm org `simple-mcp`); the CLI command is `simple-mcp`.

**Done when:** a clean checkout can install reproducibly, typecheck, build, run tests, and execute a basic CLI command. No production logic or registry integration needed.

### 0.2 — Bounded protocol and switching spike

This is the highest-risk work. Build the smallest proof of behavior, not a generic platform. Progress: [spike notes](spike-0.2.md).

- [x] Create a deterministic fixture MCP server that exposes a tool returning its configured profile identifier. Run it as a child process using the official SDK.
- [x] Implement a minimal MCP-to-MCP proxy with a stable client-facing identity. Connect a test client, enumerate tools and invoke the fixture.
- [x] Switch the same logical server from profile A to profile B without restarting or reconnecting the downstream agent/client. Verify the same tool invokes B.
- [x] Trigger failed initialization and verify the old target remains usable; exercise a call in flight during a switch. Verify upstream process cleanup.
- [x] Try the real Chrome DevTools MCP server with headless and desktop browser configurations; remotely connected browser if available. Verify the user can keep the same agent conversation and select the next browser without assuming tab or session state transfers. Do not require a live browser for normal CI.

**Done when:** automated fixture demonstrates successful switching, failed-switch recovery, and stable client identity; observed behavior against real clients and the browser is recorded, or blockers are explicitly documented. Decide transport and lifecycle contracts from the evidence before proceeding.

### 0.3 — Gateway spike

Validate [ADR 003](decisions/003-gateway-with-tool-search.md) before building it out. Keep it small and throwaway-friendly. Progress: [spike notes](spike-0.3.md).

- [x] Gateway `serve` (no server argument) exposing `search_tools`, `describe_tool`, `call_tool`, `use_profile`, and `status` over two fixture servers plus Chrome.
- [x] On-disk tool catalog; search must not start upstreams.
- [x] Lazy start with a minimal supervisor (start on first call, shared concurrent start, kill on exit); idle timeout optional.
- [x] Generated `instructions` and per-server `usage` notes in search results.
- [x] Session registration plus `simple-mcp sessions` and `switch --session`.
- [x] Rebuild the supervisor as an actor ([ADR 004](decisions/004-actor-supervisor.md)): pure core plus Effect runtime. Fixes the close-during-switch leak; measured in the [spike notes](spike-0.3.md).
- [x] Follow-ups from ADR 004: record tracked PIDs for every live upstream (not only the current one, closing the SIGKILL-during-switch gap), and a debug log of `msg → effects` per transition.
- [x] Run Claude Code, Codex, and Antigravity (`agy`) on a fixed task set. Record whether each follows search → describe → call, extra round trips, behavior on `tools/list_changed`, and initial tool-context size with and without the gateway. (Initial tool-context size recorded in [spike notes](spike-0.3.md); live agent runs recorded in [agent validation](agent-validation.md), ADR 003 accepted.)

**Done when:** the measurements are recorded, and ADR 003 is accepted, revised, or rejected based on them.

## P1 — MVP: day-to-day per-repo setup

Make simple-mcp usable day to day in Claude Code, Codex, and Antigravity (`agy`), with per-repo config at `.simple-mcp/config.toml` and Tilt + Chrome as the driving examples.

### Groundwork

- [x] Update this roadmap to match the current codebase and plan.
- [x] Test how Claude Code, Codex, and `agy` each start an MCP server from their per-repo config file (`.mcp.json`, `.codex/config.toml`, `.agents/mcp_config.json`): working directory, environment variable forwarding, and whether `agy`'s shared background server mixes up repos. Record tested versions and working setups in `docs/spike-agents.md`.

### 1.1 — Config, templates, and setup errors

- [x] Move repo config to `.simple-mcp/config.toml` (TOML format). Accept a repo folder or file in `serve --config <path>`, or search the starting folder and parent folders up to the git repo root (closest file wins, never merged); show the resolved path in `status`, `sessions`, `check`, and setup errors.
- [x] Support `${VAR}` and `${VAR:-default}` templates in profile `args` and `env` (resolved at launch/comparison time so values stay out of cache keys and error messages).
- [x] Reject unknown keys and add rejection tests for malformed inputs, unknown server/profile, unset required variables, and missing executables.
- [x] Make `serve` always start and answer through its tools even when config is missing, unreadable, or invalid. Surface loud, specific setup errors (what is wrong, where, how to fix) in instructions, `status`, `check`, and affected tool calls; add profile/default context when an upstream tool errors.

### 1.2 — Runtime, reload, and management

- [x] Implement the upstream supervisor (lazy start, idle stop, crash restart with backoff), per-server serialized switches, call pinning, and bounded cleanup.
- [x] Provide multiple logical servers behind one gateway endpoint with independent profile choices and `server.tool` namespacing.
- [x] Enforce `agentSelectable` profile policy and argument validation against cached schemas.
- [x] Keep upstream sessions and resources isolated per session, and document the model.
- [x] Handle SIGINT/SIGTERM and process/connection failures without orphaning owned subprocesses.
- [x] Only advertise protocol capabilities we implement and validate; in-flight calls keep their target.
- [x] Reload `.simple-mcp/config.toml` automatically when it changes (checked on call, implemented as a supervisor actor message): restart only servers whose final launch settings changed, keep running servers on the last valid config if the file becomes unparseable, and show load time in `status`.
- [x] Fix tool search so multi-word queries like `open a web page` find `chrome.new_page`.
- [x] Add `shutdown` to the local management interface.

### 1.3 — Authoring, CLI, and agent validation

- [x] Generate a JSON Schema (with field descriptions) from the Zod config schema, commit it at a stable URL, and fail CI if out of date.
- [x] Add `simple-mcp init`, `simple-mcp check` (with machine-readable output), and `simple-mcp schema`.
- [x] Add an example `.simple-mcp/config.toml` covering Tilt and Chrome (headless, `my-chrome`, and remote URL from env) and document once-per-repo setup for Claude Code, Codex, and `agy` in the README.
- [x] Add a skill usable by all three agents covering authoring `.simple-mcp/config.toml`, running `check`, and handling setup errors.
- [x] Run end-to-end validation in Claude Code, Codex, and `agy` with Tilt and Chrome (profile switching, live config edit, and broken config); record results and settle ADR 003.

### 1.4 — New-user experience

Found by walking a new user through install → setup → add → check → switch → break it with the published 0.0.2 (session notes kept outside the repo; the findings are summarized here).

- [x] Add `simple-mcp test [server] [--profile] [--tools] [--json]`: start each profile, list its tools, stop it, and show resolved settings with their sources. It answers "did I connect this properly?" without an agent and catches what `check` cannot (for example a misspelled npm package).
- [x] Write CLI errors for people (commands to run, no agent guidance, no stack traces) while gateway tools and `--json` keep the agent wording. Say where a setting's value came from, point setting errors at the declaration, and name missing npm packages.
- [x] Make `check` say what it checked (server and profile counts, descriptions) and nudge about undocumented servers and profiles, since agents read descriptions to choose.
- [x] Semantic colours in terminal output (basic ANSI, off when piped or `NO_COLOR`).
- [x] Add a user-facing `simple-mcp-onboarding` skill, built from the walkthrough (alongside `simple-mcp-config`).
- [x] `setup`: open with a plain summary ("found N servers: …; each agent ends up with one simple-mcp entry; backups at …"), say when a server is identical in several agents and imported once, ask global vs repo up front, and skip stale folder-specific servers without a prompt.
- [x] `setup`: give the generated global config a global header (not the repo "commit this file" header), drop the commented examples next to imported servers, name imported profiles meaningfully instead of `default`, and import literal values such as `TILT_PORT = "10350"` as declared settings. Decisions and what's left out are in [ADR 007](decisions/007-setup-imports.md).
- [ ] `setup`: show agent-config diffs in one format (today `- remove server …` prose sits next to JSON/TOML `+` lines), and say whether `SIMPLE_MCP_HOME` affects the agent entries (it doesn't; a custom home silently diverges).
- [x] `add`: add or replace a profile on an existing server (`--profile`, `--replace`, `--default`), plus `profile rename`, `profile default`, `profile remove`, and `remove`.
- [x] Attach resolved non-secret settings and their sources to upstream tool-call errors (for example `port=10399 (from a runtime override ...)`), since reachability problems only show up on calls.
- [x] Cap `search_tools` results (default 10, configurable up to 50 via `limit`, with `totalMatches` and `truncated` when capped) to save agent context.
- [ ] Optional smoke call in `test` to prove the thing behind the server (browser, dev server) is reachable.
- [x] `--help` prints the npx cache path in USAGE; show `simple-mcp <command>` instead.

### 1.5 — Config-write and catalog correctness

Land these as two focused PRs, starting with config-write safety.

- [x] **Protect config edits during apply and rollback.** A file can change after the batch's initial preview check. Recheck each target before replacing it. On partial failure, restore a file only if it still contains the version simple-mcp wrote, and report which files were restored or need manual recovery, with backup locations. Add deterministic tests for an edit between preflight and write, a later write failure, and an edit to an already-written file before rollback. Refresh the architecture's config-write description.
- [ ] **Tie catalog data and validation to the execution context.** Identical profile templates can resolve to different upstreams and currently share a cache slot. Isolate incompatible catalogs without storing resolved secrets, publish cache updates atomically, and preserve offline search and describe. Perform authoritative validation against the upstream generation selected to execute the call. Add fixture tests for different resolved launches sharing a template, a profile switch between catalog lookup and dispatch, and readers observing only complete cache entries during writes. Align the roadmap's search limits and the architecture's catalog description with the implementation.

**Release criterion:** a developer can add one simple-mcp entry per repo in Claude Code, Codex, or `agy`, author `.simple-mcp/config.toml` with schema/CLI/skill support, reach Tilt and Chrome through search, switch profiles or edit the config without restarting the agent, and get actionable errors when setup is broken. Automated tests use fixtures only; live Tilt, Chrome, and agent runs stay opt-in.

## Later

### Persistent servers (planned milestone)

Keep upstream servers running after an agent session ends so open Chrome pages survive an agent restart and there is no second cold start. When a new session starts, reconnect to a running server if its final launch settings (including resolved environment variables) are unchanged, or start a new one if they changed.

Needs its own ADR. Open design questions to settle:
- Define a lifecycle contract for serving upstreams, background indexers, and single-server mode. Specify who owns cancellation, PID recording, and cleanup before adding persistent processes.
- Whether two sessions may share one server (for example, the same Chrome tabs).
- When unused servers stop.
- How a person inspects and stops them.
- How this replaces today's rule that a session cleans up everything it started.

### Terminal UI (much later)

Add an interactive terminal UI after the MVP and persistent servers, calling the same management operations as the CLI (lazy-loaded, with headless tests and non-TTY CLI equivalents). `scriptc` is dropped.

The new-user walkthrough suggested two uses: onboarding (a checklist of detected servers per agent, a plain summary, then confirm; the same steps as `setup`) and a browser (servers, profiles, cached tools, a "test" button that calls the same operation as `simple-mcp test`, and switching). Show cached tool lists by default so browsing never starts a server by surprise.

### Other deferred items

- Community-provided server definitions and reusable templates.
- Additional CLI commands: `doctor` and `uninstall` (currently `setup`, `install <harness-name>`, `add`, `list`, `check`, `init --global`, `set`, and `env set/unset` are implemented).
- Remote/HTTP upstream connections: Streamable HTTP with header auth is implemented; OAuth browser login is designed and planned next ([ADR 006](decisions/006-oauth-login.md#implementation-plan)). `simple-mcp setup` import for remote servers comes later.
- Config writes, pinned servers, and per-tool allow rules.
- Agents other than Claude Code, Codex, and `agy`.
- Listing the published JSON Schema in the public SchemaStore catalog.
- Team config sharing (Git-based import with explicit trust gate) and npm publishing.
- Semantic (embedding) search if keyword search proves insufficient.
- Improved health, reconnect, observability, and diagnostics.

## Explicitly defer / not planned

Public marketplaces, a hosted SaaS control plane, database-backed configuration, distributed routing, container orchestration, full agent management, and wholesale rewrites. Also not planned: one `serve` process covering several repositories, simple-mcp repairing config files by itself, diagnosing problems inside upstream servers beyond passing on errors with context, picking up shell environment variable changes in a running session (use `.env` files or runtime `configure`/`set` instead), template logic beyond `${settings.<key>}` / `${VAR}` / `${VAR:-default}`, or starting/managing Tilt. This project is meant to be a small utility that works for us, not an attempt to replace every other MCP gateway.
