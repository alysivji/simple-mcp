# ADR 005: Global and repo configuration

**Status:** accepted.

## Context

`simple-mcp` previously loaded a single `.simple-mcp/config.toml` file, discovered by walking up from the current working directory to the git root (or only the current directory outside git). A missing config was treated as a setup error.

This works well for sharing project-specific MCP servers with everyone working in a repository, and per-repo setup remains a core feature. However, servers that a developer wants everywhere (such as Chrome DevTools) had nowhere to live, and `simple-mcp` was unusable in folders without a repo config.

## Decision

Support two configuration layers — a **global** config and an optional **repo** config — loaded together everywhere `simple-mcp` reads configuration, with **repo settings winning**.

### Config discovery and layering

- **Global config:** `~/.simple-mcp/config.toml` (resolved from the user's home directory).
- **Repo config:** optional. Discovered by walking up from the starting directory to the git root (or checking only the starting directory outside a git repo).
- **Explicit override:** `--config` and `SIMPLE_MCP_CONFIG` choose the repo config path; the global config is still loaded alongside it. An explicit path that does not exist is still an error, whereas having no discovered repo config is not an error.
- **Starting in the home directory:** when the discovered repo path resolves to the same file as `~/.simple-mcp/config.toml`, it is treated as the global config and loaded only once.

### Merge semantics

- **Whole-server replacement:** a repo server replaces the **whole** global server with the same name. Fields are never mixed between global and repo definitions.
- **Provenance:** the loader records which file each server came from (`global` or `repo`, with file path) and which global servers were replaced by a repo server. `status` and `list` expose this provenance.

### Error handling and live reload

- **Broken repo server:** if a repo server has the same name as a global server and fails validation (for example, an unset `${VAR}`), `simple-mcp` reports the repo server's error rather than silently falling back to the global server.
- **Broken repo file at startup:** if the repo config file cannot be parsed or fails top-level validation, global servers still load and work while the repo file's error is reported (naming the file).
- **Mid-session parse errors:** if either file becomes unparseable during a running session, servers from that file's last valid version keep running while the error is reported.
- **Live reload:** `serve` watches both the global and repo config files, including when either file is edited, added, or removed. Reloading preserves running upstream processes for servers whose launch settings did not change.

### Separation of logic and presentation

- Keep the logic for `list`, `check`, and future config-editing commands separate from terminal printing and prompts so a future TUI can reuse the same operations.

### Trust model and accepted risk

- **No approval prompt for repo configs.** Opening an agent in a cloned repository can execute commands defined in that repository's `.simple-mcp/config.toml` without asking — including after a `git pull` — because `serve` starts uncached profiles to index their tools.
- This is an **accepted risk** in exchange for zero-friction per-repo MCP setup. The README must state this plainly.
- Secrets must still never be written to committed files, printed in previews, or exposed in diagnostics, logs, or errors.

## Out of scope

- Per-repo private override files (deferred).
- Field-by-field merging of server definitions.
- Interactive approval gates for repo configs.
