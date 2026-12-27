# Agent MCP startup spike

Tested how Claude Code, Codex, and Antigravity (`agy`) start a stdio MCP server from each agent's per-repo configuration file.

**Tested versions (observed):**
- Claude Code: `2.1.341`
- Codex: `0.177.1`
- Antigravity (`agy`): `1.6.3`
- Node.js: `v24.16.0`

**Method:** A minimal stdio JSON-RPC probe script (`.context/tmp/mcp-probe/probe.mjs`, outside the repo) recorded its `cwd`, `pid`/`ppid`, `args`, and whether specific harmless test variables (`SIMPLE_MCP_PROBE_VAR`, `SIMPLE_MCP_PROBE_VAR2`, `TILT_PORT`) were `set` or `unset` (never values, never the full environment). All tests ran in scratch git repositories (`repo-a`, `repo-b`) with no changes to global user agent configs.

## Summary (answers to the brief's three open questions)

| Question | Claude Code `2.1.341` | Codex `0.177.1` | Antigravity (`agy`) `1.6.3` |
| --- | --- | --- | --- |
| **Per-repo file** | `.mcp.json` (observed) | `.codex/config.toml` (observed) | `.agents/mcp_config.json` (observed) |
| **Starts from per-repo file?** | Yes, after project approval; `--strict-mcp-config --mcp-config .mcp.json` works in `-p` mode without prior approval (observed) | Yes, when the repo is marked `trusted` in Codex config; ignored in untrusted repos (observed) | Yes, starts automatically in standalone sessions from both root and subdir (observed) |
| **1. Starting folder (`cwd`)** | Invocation `cwd`: repo root from root, `repo/subdir` from `subdir` (observed) | Invocation `cwd`: repo root from root, `repo/subdir` from `subdir` (observed) | Invocation `cwd`: repo root from root, `repo/subdir` from `subdir` (observed) |
| **2. Shell env vars reach server?** | Yes, inherited by default without extra config (observed) | No, stripped by default; **must** list names in `env_vars = [...]` (observed) | Yes, inherited by default in standalone sessions without extra config (observed) |
| **3. Shared server repo mixup (`agy`)** | N/A | N/A | Default `agy` sessions are standalone and do **not** mix up repos or env vars (observed). `agy --server` (opt-in shared daemon) is rejected in `-p` print mode (observed); interactive shared-server behavior was not tested. |

**Key takeaway for simple-mcp:** When an agent is launched from a **subfolder** of a repo, all three agents start the MCP server with `cwd` set to that subfolder, not the repo root (observed). Relying solely on `cwd` without either starting at the repo root or passing `--config` (or resolving the repo root) will miss `.simple-mcp/config.toml` when launched from a subfolder.

## Detailed observations

### Claude Code (`2.1.341`)

- **Discovery and approval (observed):** Running `claude mcp list` in an unapproved scratch repo detected `probe` from `.mcp.json` with status `⏸ Pending approval (run 'claude' to approve)` and did not start it.
- **Startup and `cwd` (observed):** Running `claude -p --strict-mcp-config --mcp-config <repo>/.mcp.json` started the probe and completed `initialize` + `tools/list`:
  - From `repo-a/`: `cwd` = `.../repo-a`.
  - From `repo-a/subdir/`: `cwd` = `.../repo-a/subdir`.
- **Environment variables (observed):** With `SIMPLE_MCP_PROBE_VAR=1` in the shell and no `env` block in `.mcp.json`, the probe observed `SIMPLE_MCP_PROBE_VAR: "set"`.

**Working per-repo setup (`.mcp.json`):**

```json
{
  "mcpServers": {
    "simple-mcp": {
      "type": "stdio",
      "command": "simple-mcp",
      "args": ["serve"]
    }
  }
}
```

Or via CLI (docs / `claude mcp add --help`):

```sh
claude mcp add --scope project simple-mcp -- simple-mcp serve
```

Shell environment variables (such as `TILT_PORT` or `CHROME_BROWSER_URL`) are inherited automatically (observed).

### Codex (`0.177.1`)

- **Trust gate (observed):** In an untrusted scratch repo, `codex mcp list` ignored `repo-a/.codex/config.toml` and showed only global servers. Using an isolated `CODEX_HOME` whose `config.toml` marked `repo-a` as `trust_level = "trusted"` (without modifying `~/.codex/config.toml`), `codex mcp list` and `codex exec` loaded `repo-a/.codex/config.toml` from both `repo-a/` and `repo-a/subdir/`.
- **Startup and `cwd` (observed):**
  - From `repo-a/`: `cwd` = `.../repo-a`.
  - From `repo-a/subdir/`: `cwd` = `.../repo-a/subdir`.
- **Environment variables (observed):**
  - Without `env_vars`: with `SIMPLE_MCP_PROBE_VAR=1` in the shell, the probe observed `SIMPLE_MCP_PROBE_VAR: "unset"`.
  - With `env_vars = ["SIMPLE_MCP_PROBE_VAR"]` in `.codex/config.toml` and both `SIMPLE_MCP_PROBE_VAR=1` and `SIMPLE_MCP_PROBE_VAR2=1` in the shell, the probe observed `SIMPLE_MCP_PROBE_VAR: "set"` and `SIMPLE_MCP_PROBE_VAR2: "unset"`.
- **Cwd option (docs):** Codex supports a `cwd` field on `[mcp_servers.<name>]` in `config.toml` (docs: `developers.openai.com/codex/mcp`, also shown in `codex mcp list` columns).

**Working per-repo setup (`.codex/config.toml`):**

```toml
[mcp_servers.simple-mcp]
command = "simple-mcp"
args = ["serve"]
env_vars = ["TILT_PORT", "CHROME_BROWSER_URL"]
```

Requires the repository to be trusted in Codex (observed). Any shell variable referenced by `.simple-mcp/config.toml` must be listed in `env_vars` (observed).

### Antigravity (`agy` `1.6.3`)

- **Discovery (observed):** `agy mcp list` reported `No MCP servers configured.` (it reflects global config, not `.agents/mcp_config.json`), **but** running `agy -p` in `repo-a/` and `repo-a/subdir/` **did** discover and start the probe from `repo-a/.agents/mcp_config.json` automatically. The blog post warning that `.agents/mcp_config.json` servers never start did not reproduce on `agy 1.6.3`.
- **Startup and `cwd` (observed):**
  - From `repo-a/`: `cwd` = `.../repo-a`.
  - From `repo-a/subdir/`: `cwd` = `.../repo-a/subdir`.
- **Environment variables (observed):** With `SIMPLE_MCP_PROBE_VAR=1` in the shell and no `env` block in `.agents/mcp_config.json`, the probe observed `SIMPLE_MCP_PROBE_VAR: "set"`.
- **Standalone vs. shared server (observed):**
  - By default, `agy` runs standalone per-session servers (`agy server start` output explicitly notes: `default 'antigravity' sessions remain standalone`).
  - Running `agy -p` in `repo-a` (`SIMPLE_MCP_PROBE_VAR=1`) and then in `repo-b` (`SIMPLE_MCP_PROBE_VAR2=1`) started separate probe processes (`pid 77130` in `repo-a`, `pid 77437` in `repo-b`), each with its own `cwd` and its own shell env vars (`SIMPLE_MCP_PROBE_VAR: "set"` only in `repo-a`; `SIMPLE_MCP_PROBE_VAR2: "set"` only in `repo-b`). No mixup occurred.
  - Opt-in shared server (`agy server start` + `agy --server`): `--server` failed in `-p` mode with `Error: --server is only supported for interactive local sessions` (observed). Interactive `--server` / `agentview` behavior with two repos was not tested.

**Working per-repo setup (`.agents/mcp_config.json`):**

```json
{
  "mcpServers": {
    "simple-mcp": {
      "command": "simple-mcp",
      "args": ["serve"]
    }
  }
}
```

Shell environment variables are inherited automatically in default standalone sessions (observed).

---

## User-level MCP startup spike

Tested how Claude Code (`2.1.341`), Codex (`0.177.1`), and Antigravity (`agy` `1.6.3`) start a **user-level** stdio MCP server using isolated homes (`.context/tmp/mcp-user-spike/`, never modifying real user configs).

### Summary

| Question | Claude Code `2.1.341` | Codex `0.177.1` | Antigravity (`agy`) `1.6.3` |
| --- | --- | --- | --- |
| **User-level file** | `~/.claude.json` (`mcpServers.simple-mcp`) | `~/.codex/config.toml` (`$CODEX_HOME/config.toml`, `[mcp_servers.simple-mcp]`) | `~/.gemini/config/mcp_config.json` (`mcpServers.simple-mcp`) |
| **Starts in repo root, repo subdir, non-git folder?** | Yes, in all three; `cwd` is the invocation folder (observed via `claude mcp list` with trusted folders) | Yes, in all three; `cwd` is the invocation folder (observed via `codex exec` with isolated `CODEX_HOME`) | Yes, in repo and non-git folders; `cwd` is the invocation folder (observed via `agy -p` with isolated `HOME`) |
| **Shell env vars inherited?** | Yes (observed) | No; requires `env_vars = [...]` (observed) | Yes (observed) |
| **Minimal `PATH=/usr/bin:/bin`** | `"command": "simple-mcp"` fails with `ENOENT` (observed) | Same `PATH` lookup behavior | Same `PATH` lookup behavior |
| **Repo also defines `simple-mcp`?** | Project `.mcp.json` wins. If command/args differ, Claude Code prints a `[Conflicting scopes]` warning; if identical, no warning (observed) | Trusted repo `.codex/config.toml` overrides user-level entry cleanly with no warning (observed via `codex mcp list`) | User-level `~/.gemini/config/mcp_config.json` wins; only one server starts (observed via `agy -p`) |
| **0-byte config file** | N/A | N/A | `agy mcp list` treats 0-byte `mcp_config.json` as empty (`No MCP servers configured.`), so `install` must treat an empty/whitespace-only file as `{}` (observed) |

### What `simple-mcp install <harness-name>` should write

All three harness CLIs (`claude mcp add --scope user`, `codex mcp add`, `agy mcp add`) write plain `"simple-mcp"` with `["serve"]`. Using `"simple-mcp"` stays portable across Node version manager upgrades (such as `asdf`/`nvm`), provided `simple-mcp` is on the `PATH` seen by the agent (documented as a caveat for GUI launches with a minimal `PATH`).

1. **Claude Code (`claude-code`)** — `~/.claude.json`, under top-level `mcpServers`:
   ```json
   {
     "mcpServers": {
       "simple-mcp": {
         "type": "stdio",
         "command": "simple-mcp",
         "args": ["serve"]
       }
     }
   }
   ```
2. **Codex (`codex`)** — `${CODEX_HOME:-~/.codex}/config.toml`:
   ```toml
   [mcp_servers.simple-mcp]
   command = "simple-mcp"
   args = ["serve"]
   env_vars = ["VAR_A", "VAR_B"]
   ```
   (`env_vars` is included when global or repo configs reference `${VAR}` names, preserving any names already listed and never writing values.)
3. **Antigravity (`agy`)** — `~/.gemini/config/mcp_config.json`, under top-level `mcpServers`:
   ```json
   {
     "mcpServers": {
       "simple-mcp": {
         "command": "simple-mcp",
         "args": ["serve"]
       }
     }
   }
   ```
