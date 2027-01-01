# simple-mcp

**MCP configuration made easy and dynamic.**

Set up your MCP servers once, use them in every agent, and change them without restarting.

Configure your global and per-repo MCP servers and named profiles in TOML, add one `simple-mcp` entry per agent, and let `simple-mcp` handle tool search, lazy startup, live config reloads, clear setup errors, and runtime profile switching.

**Status:** MVP validated in Claude Code, Codex, and Antigravity (`agy`) ([validation results](docs/agent-validation.md)). Supports macOS and Linux (Node.js 22+). See [docs/roadmap.md](docs/roadmap.md) and [docs/architecture.md](docs/architecture.md).

## Which file does what

| File                         | Where     | Committed? | Purpose                                                                                                                             |
| ---------------------------- | --------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `~/.simple-mcp/config.toml`  | Home dir  | No         | Your global MCP servers, available in every folder (even outside git).                                                              |
| `~/.simple-mcp/.env`         | Home dir  | No         | Optional global secrets and default env values (`0600`). Live-reloaded; stays active even with `useGlobal = false`.                 |
| `.simple-mcp/config.toml`    | Repo root | Yes        | Optional per-repo MCP servers, declared settings, and named profiles. Repo servers replace whole global servers with the same name. |
| `.simple-mcp/.env`           | Repo root | No         | Optional gitignored per-repo secrets and overrides (`0600`). Live-reloaded without restarting the agent.                            |
| `.mcp.json`                  | Repo root | Yes        | Claude Code's single `simple-mcp` entry.                                                                                            |
| `.codex/config.toml`         | Repo root | Yes        | Codex's single `simple-mcp` entry and `env_vars` allowlist.                                                                         |
| `.agents/mcp_config.json`    | Repo root | Yes        | Antigravity (`agy`)'s single `simple-mcp` entry.                                                                                    |
| `~/.simple-mcp/{run,cache}/` | Home dir  | No         | Local runtime session files and tool cache. Never committed.                                                                        |

No machine-specific paths or secrets belong in `.simple-mcp/config.toml`. Supply values via declared `[servers.<name>.settings.<key>]` (overridable at runtime), local `.env` files (`simple-mcp env set`), or shell environment variables. Precedence: **runtime override > process env > repo `.simple-mcp/.env` > global `~/.simple-mcp/.env` > config default**.

## Install

Requires Node.js 22+ on macOS or Linux. Install the CLI globally from npm:

```sh
npm install -g @simple-mcp/cli
simple-mcp setup
```

`simple-mcp setup` finds Claude Code, Codex, and Antigravity (`agy`), lets you choose which agents to configure, imports your existing active stdio MCP servers (converting `startup_timeout_sec` to `startTimeout` and replacing secret values in `env` and `args` with distinct `${VAR}` references), optionally saves those imported secrets to `~/.simple-mcp/.env` (`0600`, via prompt or `--save-secrets`) so servers keep working without shell exports, removes the imported entries from each agent with user-only backups, and adds the pinned `simple-mcp` entry.

Setup opens with a plain summary before it asks anything or shows a diff: how many servers it found, which it imports (and which were identical in several agents and are imported once), which it leaves alone and why, and where backups go. Imported servers get a `description` (a suggestion you can replace when prompted; `--yes` keeps the suggestion), one profile named `imported`, and non-secret literal env values such as `TILT_PORT = "10350"` become declared settings with that default (`[servers.tilt.settings.port]`, `env = "TILT_PORT"`), so you can override them from the shell or at runtime. The global config it writes has no commented starter examples when it imports servers.

Folder-specific servers (Claude Code _local_ scope, stored under `projects["<folder>"]` in `~/.claude.json`) are left in Claude Code unless you choose otherwise. Setup asks `[g]lobal`, `[r]epo` (offered only when the folder is inside a git repo; the server goes into that repo root's `.simple-mcp/config.toml`), or `[s]kip`. A folder-specific server whose folder no longer exists is stale: it is always left alone, without a prompt. Disabled servers, servers with tool limits or per-tool timeouts, remote/HTTP servers, conflicting definitions, and unsafe inline shell secret assignments are left untouched in the agent config and listed with the reason.

> **Note:** The package is `@simple-mcp/cli`. The unscoped `simple-mcp` package on npm is an unrelated project. The installed command is still `simple-mcp`.

To run a command without installing globally, use `npx`:

```sh
npx -y @simple-mcp/cli setup
```

Agents start their own pinned copy through `npx`, so they do not depend on the global `simple-mcp` command. If you use a Node version manager such as `asdf` or `nvm`, the global `simple-mcp` command exists only for the Node version you installed it under; agents are unaffected.

### Updating

Run `npm install -g @simple-mcp/cli@latest`, then rerun `simple-mcp setup` (or `simple-mcp install <agent>`) to update each user-level agent entry to the new pinned version. Per-repo entries (`.mcp.json`, `.codex/config.toml`, `.agents/mcp_config.json`) are updated by hand.

For local development from a git checkout, you can also run `npm ci && npm run build && npm link`.

## Quick start (global and per-repo)

Create a global config at `~/.simple-mcp/config.toml` for servers you want in every folder:

```sh
simple-mcp init --global
```

Or create `.simple-mcp/config.toml` at your repo root for project-specific servers (repo servers replace whole global servers with the same name):

```sh
simple-mcp init
```

Or add a server from the CLI (shows a diff preview and asks before writing; pass `--yes` for non-interactive use):

```sh
simple-mcp add chrome --global -- npx -y chrome-devtools-mcp@1.17.0 --headless
simple-mcp add tilt -- npx -y @0xbigboss/tilt-mcp@0.1.0
simple-mcp add deepwiki --global --url https://mcp.deepwiki.com/mcp
simple-mcp add github --global --url https://api.githubcopilot.com/mcp/ --header 'Authorization: Bearer ${GITHUB_PERSONAL_ACCESS_TOKEN}'
```

`simple-mcp add` also manages profiles on existing servers: pass `--profile <name>` to add a profile (with `--replace` to overwrite an existing one, and `--default` to make it the default). Use `simple-mcp profile rename <server> <old> <new>`, `simple-mcp profile default <server> <profile>`, `simple-mcp profile remove <server> <profile>`, and `simple-mcp remove <server>` (add `--global` for `~/.simple-mcp/config.toml`) to maintain entries without hand-editing TOML. Then run `simple-mcp check` and `simple-mcp test`.

`simple-mcp add --url` rejects literal secrets in `--header` or query parameters — pass a `${VAR}` template in single quotes instead and save the value with `simple-mcp env set` (you can declare `[servers.<name>.settings.<key>]` afterwards by editing the TOML).

Or start from the Tilt + Chrome example in [examples/config.toml](examples/config.toml).

See which config files apply in the current folder, where each server comes from, and any global servers replaced by the repo (without starting a session):

```sh
simple-mcp list          # add --json for machine-readable output
```

Validate both global and repo configs (checks syntax, unknown keys, missing env vars, URL/header rules, and whether local commands are installed — without starting any server or making network requests):

```sh
simple-mcp check         # add --json for machine-readable output
```

`check` lists every server and profile with its description, and points out any that have none. Descriptions are what agents read to choose a server and profile, so the config doubles as documentation.

Then make sure simple-mcp can actually start and talk to each server. `test` starts each profile, lists its tools, and stops it, without needing an agent:

```sh
simple-mcp test                                   # every server and profile
simple-mcp test chrome-devtools --profile headless
simple-mcp test tilt --tools                      # also list tool names
simple-mcp test --json                            # for agents and scripts; exits 1 if any profile fails
```

`test` shows each server's resolved settings and where each value came from (for example `port=10351 from TILT_PORT in the shell environment`; secrets are never shown). It catches problems `check` cannot, such as a misspelled npm package. It proves the MCP server starts, not that whatever it talks to is reachable: most servers (Chrome DevTools, Tilt) only connect to the browser or dev server on their first tool call.

CLI errors are written for the person at the terminal, with commands you can run. The same problems reported to agents through gateway tools keep their agent-facing wording. Set `SIMPLE_MCP_DEBUG=1` to see stack traces. Output uses your terminal's own colours and turns them off when piped or when `NO_COLOR` is set.

> **Trust note:** Repo `.simple-mcp/config.toml` files are not gated by an approval prompt. Opening an agent in a cloned repository can run commands defined in that repo's config without asking — including after a `git pull` — because `simple-mcp serve` indexes uncached profiles in the background. See [ADR 005](docs/decisions/005-global-and-repo-config.md).

To inspect the JSON Schema for `.simple-mcp/config.toml` (also referenced via `#:schema` on line 1 for editor autocomplete):

```sh
simple-mcp schema
```

## Remote MCP servers (Streamable HTTP)

A profile can point to a remote MCP server with `url` (and optional `headers`) instead of a local `command`. Each profile has **either** `command` **or** `url` — never both — and one logical server can mix local and remote profiles.

- **HTTPS required:** `url` must use `https://`, except for `http://localhost`, `http://127.0.0.1`, or `http://[::1]`.
- **Templates:** `url` and `headers` support `${settings.<key>}`, `${VAR}`, and `${VAR:-default}`. Agent-settable settings can only be used in the URL path or query (never scheme, host, or port) so an agent cannot redirect headers to another host.
- **Current limits:** OAuth browser login, legacy SSE-only servers, and importing remote servers via `simple-mcp setup` are not supported yet.

### Public remote server (no auth)

```toml
[servers.deepwiki]
default = "remote"
description = "Public repository documentation search (DeepWiki)"

[servers.deepwiki.profiles.remote]
url = "https://mcp.deepwiki.com/mcp"
```

### Authenticated remote server (token in `.env`)

Declare the token as a `secret = true` setting and save it with `simple-mcp env set` (never commit literal tokens):

```toml
[servers.sentry]
default = "remote"
description = "Sentry issues and events"

[servers.sentry.settings.token]
description = "Sentry access token"
env = "SENTRY_ACCESS_TOKEN"
secret = true

[servers.sentry.profiles.remote]
url = "https://mcp.sentry.dev/mcp"
headers = { Authorization = "Sentry-Bearer ${settings.token}" }
```

```sh
simple-mcp env set SENTRY_ACCESS_TOKEN=<your-token> --global
```

### Mixing local and remote profiles on one server

One server can switch between a local stdio profile and a remote HTTP profile with `use_profile` or `simple-mcp switch`:

```toml
[servers.github]
default = "remote"
description = "GitHub repositories, issues, and pull requests"

[servers.github.settings.token]
description = "GitHub personal access token"
env = "GITHUB_PERSONAL_ACCESS_TOKEN"
secret = true

[servers.github.profiles.remote]
description = "Hosted GitHub MCP server"
url = "https://api.githubcopilot.com/mcp/"
headers = { Authorization = "Bearer ${settings.token}" }

[servers.github.profiles.local]
description = "Local stdio GitHub MCP server (Docker)"
command = "docker"
args = [
  "run",
  "-i",
  "--rm",
  "-e",
  "GITHUB_PERSONAL_ACCESS_TOKEN",
  "ghcr.io/github/github-mcp-server",
]
env = { GITHUB_PERSONAL_ACCESS_TOKEN = "${settings.token}" }
```

## Settings, secrets, and `.env` files

Declare configurable values explicitly under `[servers.<name>.settings.<key>]` and reference them as `${settings.<key>}` in profile `args`, `env`, `url`, and `headers`:

```toml
[servers.tilt]
default = "local"

[servers.tilt.settings.port]
description = "Port Tilt is listening on"
type = "integer"        # string (default), integer, or boolean; optional `allowed = [...]`
env = "TILT_PORT"
default = "10350"

[servers.tilt.profiles.local]
command = "npx"
args = ["-y", "@0xbigboss/tilt-mcp@0.1.0"]
env = { TILT_PORT = "${settings.port}" }

[servers.github]
default = "default"

[servers.github.settings.token]
description = "GitHub personal access token"
env = "GITHUB_PERSONAL_ACCESS_TOKEN"
secret = true           # blocks agent read/write; always redacted in status, logs, and errors

[servers.github.profiles.default]
command = "docker"
args = [
  "run",
  "-i",
  "--rm",
  "-e",
  "GITHUB_PERSONAL_ACCESS_TOKEN",
  "ghcr.io/github/github-mcp-server",
]
env = { GITHUB_PERSONAL_ACCESS_TOKEN = "${settings.token}" }
```

Users and agents can supply values in whichever way fits best — shell env vars are optional:

- **Runtime override (non-secret, session-only, no restart):** Agents call `configure(server="tilt", settings={ port: "10351" })` (or pass `settings` to `use_profile`), or you run `simple-mcp set tilt port=10351` (`--unset port` to reset). If the server is running, it swaps cleanly and rolls back if startup fails.
- **Local `.env` files (persistent, `0600`, no restart):** Save tokens or local overrides once without touching `.zshrc` or Codex `env_vars`:

  ```sh
  simple-mcp env set GITHUB_PERSONAL_ACCESS_TOKEN=ghp_... --global  # ~/.simple-mcp/.env
  simple-mcp env set TILT_PORT=10351                                # repo .simple-mcp/.env (gitignore it!)
  simple-mcp env unset TILT_PORT
  ```

  Both `.env` files live-reload on the next gateway tool call. `~/.simple-mcp/.env` stays active even when a repo sets `useGlobal = false` so shared tokens still work.
- **Shell environment variables:** Still supported (`TILT_PORT=10351 claude`). Existing `${VAR}` and `${VAR:-default}` templates also keep working and read from both `.env` files and `process.env`.

**Precedence (highest → lowest):** runtime session override > process env > repo `.simple-mcp/.env` > global `~/.simple-mcp/.env` > config `default`.

## Agent setup (global or per-repo)

You can set up `simple-mcp` **once per computer** (user-level) or **once per repo** — both are supported.

### User-level setup (recommended for global + repo configs)

Run `simple-mcp setup` to import existing servers and configure all detected agents in one step (shows one redacted preview and asks once before writing; saves `0600` backups under `~/.simple-mcp/backups/`):

```sh
simple-mcp setup
# Non-interactive equivalent of pressing Enter at every prompt (folder-specific servers
# skipped unless --folder-servers is set; suggested descriptions kept):
simple-mcp setup --yes --agents claude-code,codex,agy --folder-servers skip
```

To add **only** the `simple-mcp` entry to one agent without importing existing servers, use `install`:

```sh
simple-mcp install claude-code   # updates ~/.claude.json
simple-mcp install codex         # updates ~/.codex/config.toml (including env_vars names)
simple-mcp install agy           # updates ~/.gemini/config/mcp_config.json
```

> **PATH note:** User-level entries invoke `npx -y @simple-mcp/cli@<version> serve`, pinned to the version you set up with. When launching an agent from a GUI outside your login shell, make sure `npx` (Node.js 22+) is on the `PATH` seen by that app.

### Per-repo setup (once per repo)

`simple-mcp serve` searches the starting folder and each parent folder up to the git repository root for `.simple-mcp/config.toml` (using the closest file, never merging), then adds `~/.simple-mcp/config.toml` as the global layer (repo servers win). Pass `--config <path>` (or set `SIMPLE_MCP_CONFIG`) to override.

To load **only** the repo's own servers and ignore `~/.simple-mcp/config.toml`, set `useGlobal = false` at the top level of `.simple-mcp/config.toml` (default `true`; rejected in the global config). Changing it takes effect on the next tool call without restarting your agent, and `simple-mcp list`, `simple-mcp check`, and `status` show when global servers are turned off and which file turned them off.

### Claude Code

```sh
claude mcp add --scope project simple-mcp -- npx -y @simple-mcp/cli@0.0.2 serve
```

This writes `.mcp.json` at the repo root:

```json
{
  "mcpServers": {
    "simple-mcp": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@simple-mcp/cli@0.0.2", "serve"]
    }
  }
}
```

- **Environment variables:** inherited from your shell automatically.
- **First run:** approve the project MCP server when Claude Code prompts you.

### Codex

Create `.codex/config.toml` at the repo root:

```toml
[mcp_servers.simple-mcp]
command = "npx"
args = ["-y", "@simple-mcp/cli@0.0.2", "serve"]
env_vars = ["TILT_PORT", "CHROME_BROWSER_URL"]
```

- **Environment variables:** Codex strips shell variables by default. Put values in `~/.simple-mcp/.env` or `.simple-mcp/.env` (`simple-mcp env set`) to avoid needing `env_vars`, or list shell variables in `env_vars`.
- **Trust:** Codex only reads `.codex/config.toml` in repositories marked as trusted.

### Antigravity (`agy`)

Create `.agents/mcp_config.json` at the repo root:

```json
{
  "mcpServers": {
    "simple-mcp": {
      "command": "npx",
      "args": ["-y", "@simple-mcp/cli@0.0.2", "serve"]
    }
  }
}
```

- **Environment variables:** inherited from your shell automatically in default standalone sessions.

## What needs a restart (and what doesn't)

| Change                                                                                        | Restart agent? | What happens                                                                                                                                                       |
| --------------------------------------------------------------------------------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Edit `.simple-mcp/config.toml` (add/edit servers, fix a typo, change defaults)                | **No**         | Applied automatically on the next gateway tool call. Only servers whose active launch settings changed are restarted; other servers and open pages stay untouched. |
| Edit `.simple-mcp/.env` or `~/.simple-mcp/.env` (or run `simple-mcp env set`)                 | **No**         | Reloaded automatically on the next gateway tool call; only servers whose final resolved args/env changed are restarted.                                            |
| Switch profiles or override settings (`use_profile`, `configure`, `simple-mcp switch`, `set`) | **No**         | Starts the new profile/settings first if running, swaps only if it initializes, and lets in-flight calls finish on the old process.                                |
| Change a shell environment variable (e.g. `export TILT_PORT=...`)                             | **Yes**        | `simple-mcp serve` inherits its shell environment when the agent starts it.                                                                                        |
| Edit `.mcp.json`, `.codex/config.toml`, or `.agents/mcp_config.json`                          | **Yes**        | The agent reads its own MCP config at startup.                                                                                                                     |

If `.simple-mcp/config.toml` is missing or broken, `simple-mcp serve` still starts and explains the exact problem, file/line, and fix through its tools — you never see a bare `Connection closed`.

## How agents use it

Instead of loading dozens of upstream tools into context up front, the agent sees six gateway tools:

- `search_tools` — BM25 search across configured servers using everyday phrases, parameter terms, or exact names (e.g. `"open a web page"` -> `chrome.new_page`), with optional `server` filtering and bounded results (default 5, max 20)
- `describe_tool` — fetch the input schema for a tool
- `call_tool` — lazily starts the active profile on first use and forwards the call
- `use_profile` — switch a server's active profile (when `agentSelectable` is not `false`), optionally overriding declared settings in the same call
- `configure` — override declared non-secret settings for this session (pass `null` to reset a key)
- `status` — show config path, load time, active profiles, declared settings, and any setup errors

Humans can also inspect, switch, and configure any running session or local `.env` file from another terminal:

```sh
simple-mcp sessions
simple-mcp status
simple-mcp switch chrome my-chrome   # add --session <id> if several are running
simple-mcp set tilt port=10351       # runtime session override (--unset port to clear)
simple-mcp env set GITHUB_TOKEN=... --global   # save to ~/.simple-mcp/.env (mode 0600)
```

## Development

```sh
npm ci
npm run check            # lint, typecheck, build, test
npm run format           # apply Biome formatting and fixes
npm run main -- --help   # build, then run the CLI
```

See [docs/architecture.md](docs/architecture.md), [docs/roadmap.md](docs/roadmap.md), and the ADRs ([stack](docs/decisions/001-technology-stack.md), [gateway](docs/decisions/003-gateway-with-tool-search.md), [actor supervisor](docs/decisions/004-actor-supervisor.md), [global and repo config](docs/decisions/005-global-and-repo-config.md)). Repository conventions are in [AGENTS.md](AGENTS.md).
