---
name: simple-mcp-local-dev
description: Use when developing, testing, debugging, or running simple-mcp locally — building the CLI, running the gateway against fixtures or Chrome DevTools MCP, writing process/supervisor tests, chasing flaky tests, or opening/updating PRs from a harness workspace. Captures setup commands and pitfalls already hit in this repo.
---

# simple-mcp local development

Read `AGENTS.md` first for the project rules. Read `docs/architecture.md` for how the pieces fit together. This skill covers the practical side: commands, how to try things, and mistakes we already made.

## Setup and everyday commands

- Node 24 (`.nvmrc`), npm 11. Use `npm ci`, not `npm install`, unless you are deliberately changing dependencies. Pin versions exactly (`--save-exact`).
- `npm run check` runs lint, typecheck, build and tests. **Run it before every commit.**
- `npm run format` applies Biome fixes.
- `npm run main -- <args>` builds, then runs the CLI: for example `npm run main -- --help`.
- `npm link` puts `simple-mcp` on your PATH, for trying it in a real agent.
- To test the package as users install it (`npx -y @simple-mcp/cli`) against a throwaway local registry, use the `simple-mcp-sandbox` skill.
- Tests run the **built** CLI (`dist/cli/main.js`). Several suites call `npm run build` in `beforeAll`. If you run the CLI by hand, rebuild first.

## Running things locally

- **Isolate state.** Always point the runtime and cache directories at a temporary directory, so you don't touch `~/.simple-mcp`:

  ```sh
  export SIMPLE_MCP_RUNTIME_DIR=$(mktemp -d)/run SIMPLE_MCP_CACHE_DIR=$(mktemp -d)/cache
  ```

  macOS limits Unix socket paths to about 104 bytes. `mktemp -d` paths are fine; deeply nested paths are not.
- **Fixtures.** Fixtures are TypeScript files run directly by Node 24's native type stripping: `node test/fixtures/profile-server.ts A`. `profile-server.ts` has flags to force failures:
  - `--fail`
  - `--crash-after=<n>`
  - `--exit-on-call`
  - `--hang-on-start`
  - `--ignore-sigterm`
  - `--spawn-grandchild=<pidFile>`
  - `--attach-pid=<pid>`
- **Gateway against fixtures.** Write a small config whose `command` is `process.execPath` and whose `args` are `[fixturePath, ...]`. Run `simple-mcp index --config <cfg>`, then drive `serve --config <cfg>` with an SDK `Client` + `StdioClientTransport`. Put scratch scripts in the workspace's `.context/tmp/`, not in the repo.
- **Real Chrome** (manual only, never in CI): use `examples/chrome.json`.
  - `headless` needs nothing extra. `npx chrome-devtools-mcp@1.17.0` must be cached or downloadable.
  - `my-chrome` (`--autoConnect`) needs Chrome 144+ with remote debugging enabled at `chrome://inspect/#remote-debugging`. It acts on the user's _real_ browser: read-only checks only (`list_pages`), and don't paste tab contents into reports.
- **Check for orphans** after a manual run: `pgrep -fl "chrome-devtools-mcp|main.js serve"`. Other agent sessions on the machine may run their own `chrome-devtools-mcp@latest`. Ours are pinned to `@1.17.0`, so tell them apart by version before calling something an orphan.

## Pitfalls we already hit (don't repeat them)

### Processes

- **`StdioClientTransport.close()` only kills the direct child.** `npx` → node → Chrome leaves grandchildren behind. That's why `upstream.ts` tracks descendants itself.
- **Snapshot descendants early.** When a child dies, its children are reparented to PID 1 and can no longer be found by walking the tree. The supervisor samples descendants during MCP initialization, when the upstream becomes ready, and after successful tool calls. A snapshot immediately after spawn can miss children launched while initialization is still pending. Drain the startup sample before publishing the ready snapshot so they arrive in order.
- **Never match processes by name, and never signal anything that isn't a descendant of a PID we spawned.** The user's own Chrome has parent PID 1 (launchd), so it is never in our tree. That rule is the safety mechanism. Don't add per-profile cleanup modes (a `processCleanup` setting was tried and removed as redundant).
- **Verify PID and start time (`ps -o lstart=`) before signaling,** to guard against PID reuse.
- **A SIGKILLed `serve` runs no cleanup.** Leftovers are reaped from session records the next time `sessions` or `serve` prunes. Real headless Chrome exits by itself within about 2s; the fixtures don't.

### The supervisor actor (ADR 004)

- **Rules go in `src/proxy/supervisor-core.ts`; I/O goes in `src/proxy/supervisor.ts`.** If a behaviour depends on ordering (close vs switch, crash vs call, idle vs start), write it as a `Msg` sequence in `test/supervisor-core.test.ts` first. Those tests run in milliseconds and need no processes.
- **Every upstream has a generation (`gen`).** Events from an older gen must be ignored, or terminate what they bring. Never compare upstream objects by identity.
- **The runtime loop never awaits slow work.** Spawning, calls and termination are forked into the root scope and report back with `send(...)`. Awaiting a tool call inside the loop would block `switch`, `status` and `close` for up to 5 minutes.
- **A new start for a profile waits until an older copy of that same profile has terminated** (`spawnDeferred`). Tests that respawn the same profile must send `terminated` first.
- **Effect v4 (4.2.x) names differ from v3 docs and blog posts.** Check `node_modules/effect/dist/*.d.ts` rather than guessing:
  - `Queue.offerUnsafe` (not `unsafeOffer`).
  - `Scope.provide(scope)` is pipeable.
  - `Effect.forkIn(effect, scope)`.
  - `Exit.void`.
- **`acquireRelease` acquisition is uninterruptible.** Closing the root while a spawn is in progress waits for the spawn to finish, then releases it. That's the leak guarantee, and also why `close()` can take up to `startTimeout`.
- **Don't use Effect timers for the idle timeout.** They keep the process alive. Use `setTimeout(...).unref()`.

### Reproducing races

- **Write the failing test first, asserting the correct behaviour,** then mark it `it.fails` so CI stays green until the fix lands.
- **`it.fails` passes on any failure,** so run it once as a plain `it` and confirm it fails for the *intended* reason (the assertion you expect, not `ENOENT` or a timeout).
- **Hit the window you mean.** `switchProfile` queues behind a promise or mailbox, so calling `close()` synchronously right after it runs *before* the switch starts. To land inside the start, wait about 20ms first.
- **Compare against the old build.** Use `git worktree add .context/tmp/<dir> <sha>`, symlink `node_modules`, `tsc -p tsconfig.build.json`, and run the same script against both. A result that is clean on both builds proves nothing about the fix.

### Real end-to-end checks

- **Real Chrome hides process leaks.** `chrome-devtools-mcp` launches Chrome only on its first tool call, and an upstream exits when `serve` exits and closes its stdin. To test leak-prone paths through `serve`, use the fixture with `--ignore-sigterm`, which stays alive after stdin closes.
- **Detect leftovers by diffing process snapshots** (`ps -axo pid=,command=`) taken before and after. Don't count matches: other sessions on the machine run their own Chrome and `chrome-devtools-mcp@latest`.
- **An orphan holding the stderr pipe keeps the driver script alive.** Pass `stderr: "pipe"` to the transport, and end driver scripts with `process.exit()`. Otherwise the run looks hung.
- **Sweep timings** (for example 20, 60, 120 and 250ms into a switch, and 0.3–3s with real Chrome), then repeat the interesting one at least 5 times. In the fixture, the switch-start window is about 50–100ms wide.
- **`my-chrome` checks:**
  - Report page **counts** from `list_pages`, never titles or URLs.
  - Record `pgrep -x "Google Chrome"` before and after. The PID must not change.
  - Test both quitting while attached and quitting mid-switch.
- **Keep driver scripts and configs in `.context/tmp/real/`.** They can import the SDK from `<repo>/node_modules/@modelcontextprotocol/sdk/dist/esm/...`.

### Files and concurrency

- **Write shared state files atomically and one at a time** (temporary file, then `rename`, with the writes chained). Non-atomic, unchained session writes let an older snapshot win and readers see partial JSON. That caused a flaky test about 1 run in 5.

### Tests

- **Spawned CLI and `serve` processes must get the isolated home.** `test/setup.ts` sets `SIMPLE_MCP_HOME` in the test process, but `getDefaultEnvironment()` only copies a short allowlist (HOME, PATH, …). A child built from it reads the real `~/.simple-mcp/config.toml`, and tests fail only on machines that have one (a gateway test saw 3 tools instead of 1). Always add `SIMPLE_MCP_HOME: process.env.SIMPLE_MCP_HOME as string` to child envs.
- **Background indexing launches extra upstream instances.** `serve` indexes uncached profiles on startup, which spawns the fixture again. Any test that reads a PID file written by a fixture must run `simple-mcp index` first, or the indexing copy overwrites the file.
- **Make shutdown races observable.** Leave the cache cold to exercise the indexer, and prime it to test the serving supervisor in isolation. Use a PID file and a fixture that blocks initialization or ignores SIGTERM. Wait for the relevant transition before sending shutdown: a PID file confirms a launch, a session record confirms the tree was persisted, and management status can confirm that reload detached a server.
- **Verify cleanup at process exit.** A shutdown acknowledgment only confirms acceptance. Wait for the selected serve PID to exit, then check that its process tree and session files are gone. After a hard kill, check the recorded PIDs first, run `sessions` to trigger pruning, and confirm those processes exited. Keep a test cleanup path for fixture PIDs on assertion failure.
- **Match clients to sessions by transport PID.** Session listing is sorted by start time and timestamps can tie. Confirm a surviving client can still call a tool after its peer shuts down.
- **Poll, don't sleep.** Use `expect.poll`, and give it a realistic timeout. The default 1s fits only one or two CLI spawns under load. Give tests that spawn several CLI processes a per-test timeout, for example `}, 20_000);`.
- **Put the observed state in failure messages** (for example the last session record) so CI failures can be diagnosed from the log.
- **Hunting flakiness:** loop the full `npm run check` 10 or more times and count non-zero **exit codes**. Don't grep output for "failed": supervisor logs such as `[simple-mcp] server fx failed: ...` are expected stderr and produce false positives. Look for the `Tests  N failed` summary line, or use `$?`.
- **When a run fails, save its log** (`cp log /tmp/fail-$i.log`) before the next iteration overwrites it.
- **No network, real browser or `npx` downloads in automated tests.**

### MCP and protocol

- **Never write to stdout in `serve`.** It is the JSON-RPC stream. Use `process.stderr.write`.
- **The gateway's own tool list never changes,** so don't send `tools/list_changed` from gateway switches. Only the 0.2 single-server proxy sends it.
- **Upstreams get `getDefaultEnvironment()` plus the profile's `env`,** never the whole `process.env`.

### Tool search & evaluations

- **Search architecture ([ADR 008](docs/decisions/008-tool-search-architecture.md)):** `src/search/` is decoupled from the gateway, supervisors, filesystem, and transports. `SearchService` composes a `SearchStrategy` (`BM25SearchStrategy` via `minisearch` is the default; `KeywordSearchStrategy` is the baseline). `SearchService` owns query normalization, `server` filtering, exact-match prioritization, deterministic tie-breaking, limits (default 5, max 20), and compact result formatting; strategies own relevance ranking.
- **Run the search eval suite:** `npx vitest run test/search-eval.test.ts` benchmarks both strategies deterministically on committed fixtures (`test/eval/search-fixtures.ts`, `test/eval/search-eval.ts`) and prints Recall@1, Recall@5, MRR, no-match accuracy, latency, and serialized byte size. Always run it before changing ranking weights, tokenization, or strategies.

### Tooling
- **Biome also formats Markdown,** except in `docs/`, `.agents/` and `.claude/` (Biome follows the symlink), which `biome.json` excludes. It would insert a blank line inside skill frontmatter and break it. Run `npm run format` after editing README or other root-level Markdown.

### CLI output

- **Errors have two audiences.** `formatSetupError(err)` is the agent text (gateway tools, `check --json`, `status`); `formatSetupError(err, "user")` is for CLI text and uses `userFix`. Throw `setupFailure(err)` rather than `new Error(formatSetupError(err))` so the CLI can re-render it for a person. Keep `--json` on the agent wording: tests assert it matches the gateway.
- **Formatters take a `Style`** (`src/config/style.ts`). Pass `terminalStyle()` only from `src/cli/main.ts`; tests and `--json` use `plainStyle`, so output assertions never see escape codes. Use basic ANSI colours only, so light and dark terminal themes both work.
- **Command errors print without stacks** (`withPlainErrors` in `main.ts`). Use `SIMPLE_MCP_DEBUG=1` to see the stack.

### Walking through the published package

- **asdf's `node` shim exits 126 when `HOME` points at a temp home.** To run the built CLI against a fake home (`HOME=$tmp SIMPLE_MCP_HOME=$tmp node dist/cli/main.js setup`), call the real binary: `"$(asdf which node)"`.
- **Drive interactive `setup` from a test, not a PTY.** `script` with piped input echoes and sends `^D`. Call `runSetupCli({ isTTY: true, input, output, homeDir, env })` with a `PassThrough` input, and write the next answer whenever the output ends in a prompt (`] ` or `]: `). See the "opens with a plain summary" test in `test/setup-command.test.ts`.
- **`SIMPLE_MCP_HOME` is the home folder, not the `.simple-mcp` folder.** simple-mcp keeps its files in `$SIMPLE_MCP_HOME/.simple-mcp/`. Pointing it at `…/.simple-mcp` nests them one level too deep.
- **`SIMPLE_MCP_HOME` does not sandbox agent configs.** `setup` and `install` write to `~/.claude.json` and `~/.codex/config.toml` regardless. And an agent launched normally runs `serve` without your override, so servers imported into a temp home are invisible to it. To practise setup end to end, either use the real home (with the user's consent; setup writes backups under `~/.simple-mcp/backups/`) or stick to `init`/`add`/`check`/`test`.
- **In zsh, `B="node …/main.js"; $B test` fails** ("no such file or directory"): zsh does not split unquoted variables. Use a function: `B() { node …/dist/cli/main.js "$@"; }`.
- **`claude mcp list` shows only the current folder's servers** (user scope plus local scope for the cwd). Folder-specific ("local") servers for other folders live under `projects["<path>"].mcpServers` in `~/.claude.json`.

### TypeScript

- Strict mode with `exactOptionalPropertyTypes`: spread optional fields conditionally (`...(x ? { x } : {})`) instead of assigning `undefined`.
- Vitest's `expect.poll` options don't take a `message` function. Wrap the poll with `.catch` to add context.

### Editing with scripts

- **`npx biome check --write` reformats long lines** (it wraps arrays and arguments). A scripted search-and-replace written against the pre-format text then silently matches nothing. Assert that the old string exists (`assert old in s`) so a missed edit fails loudly, and rerun the tests.

## Harness, git and PRs

- **After a PR merges, the harness may move the workspace to a new branch** (for example `ws-…-2`). Check `git branch -vv` and work on the branch the PR tool expects. A "No commits between main and …" error means you're on the wrong branch.
- **The harness PR tool pushes to an existing PR but does not change its title or description.** Update those with `gh pr edit <n> --title … --body-file …`. Never run `git push` or `gh pr create` directly.
- **Look up CI status by commit SHA.** A failure on an older SHA isn't a failure of the latest push.
- **Delegated sessions start without context.** Give them file paths, decisions already made, scope limits and "commit in small steps". Then review their work yourself: rerun `npm run check` several times, read the critical code, and check their claims.

## Where skills live
- Skills go in `.agents/skills/<name>/SKILL.md`, which isn't tied to one tool. `.claude/skills` is a symlink to `../.agents/skills`, so Claude Code discovers them; other agents are pointed here from AGENTS.md. Don't create a second copy under `.claude/`.

## Before you finish

1. Run `npm run check`, more than once if you touched processes, timing or the filesystem.
2. Update the docs for what changed: `docs/architecture.md` (keep the Mermaid diagrams accurate), ADR 003, `docs/roadmap.md`, and the spike notes if you measured something.
3. Report only results you actually observed. Mark untested items as untested.
