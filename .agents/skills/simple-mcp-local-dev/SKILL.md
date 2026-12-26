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
- **Snapshot descendants early.** When a child dies, its children are reparented to PID 1 and can no longer be found by walking the tree. The supervisor snapshots descendants when the upstream becomes ready and after each tool call, not only at shutdown.
- **Never match processes by name, and never signal anything that isn't a descendant of a PID we spawned.** The user's own Chrome has parent PID 1 (launchd), so it is never in our tree. That rule is the safety mechanism. Don't add per-profile cleanup modes (a `processCleanup` setting was tried and removed as redundant).
- **Verify PID and start time (`ps -o lstart=`) before signaling,** to guard against PID reuse.
- **A SIGKILLed `serve` runs no cleanup.** Leftovers are reaped from session records the next time `sessions` or `serve` prunes. Real headless Chrome exits by itself within about 2s; the fixtures don't.

### Files and concurrency

- **Write shared state files atomically and one at a time** (temporary file, then `rename`, with the writes chained). Non-atomic, unchained session writes let an older snapshot win and readers see partial JSON. That caused a flaky test about 1 run in 5.

### Tests

- **Background indexing launches extra upstream instances.** `serve` indexes uncached profiles on startup, which spawns the fixture again. Any test that reads a PID file written by a fixture must run `simple-mcp index` first, or the indexing copy overwrites the file.
- **Poll, don't sleep.** Use `expect.poll`, and give it a realistic timeout. The default 1s fits only one or two CLI spawns under load. Give tests that spawn several CLI processes a per-test timeout, for example `}, 20_000);`.
- **Put the observed state in failure messages** (for example the last session record) so CI failures can be diagnosed from the log.
- **Hunting flakiness:** loop the full `npm run check` 10 or more times and count non-zero **exit codes**. Don't grep output for "failed": supervisor logs such as `[simple-mcp] server fx failed: ...` are expected stderr and produce false positives. Look for the `Tests  N failed` summary line, or use `$?`.
- **When a run fails, save its log** (`cp log /tmp/fail-$i.log`) before the next iteration overwrites it.
- **No network, real browser or `npx` downloads in automated tests.**

### MCP and protocol

- **Never write to stdout in `serve`.** It is the JSON-RPC stream. Use `process.stderr.write`.
- **The gateway's own tool list never changes,** so don't send `tools/list_changed` from gateway switches. Only the 0.2 single-server proxy sends it.
- **Upstreams get `getDefaultEnvironment()` plus the profile's `env`,** never the whole `process.env`.

### Tooling
- **Biome also formats Markdown,** except in `docs/`, `.agents/` and `.claude/` (Biome follows the symlink), which `biome.json` excludes. It would insert a blank line inside skill frontmatter and break it. Run `npm run format` after editing README or other root-level Markdown.

### TypeScript

- Strict mode with `exactOptionalPropertyTypes`: spread optional fields conditionally (`...(x ? { x } : {})`) instead of assigning `undefined`.
- Vitest's `expect.poll` options don't take a `message` function. Wrap the poll with `.catch` to add context.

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
