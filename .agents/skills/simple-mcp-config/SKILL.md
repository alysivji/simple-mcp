---
name: simple-mcp-config
description: Set up, edit, or repair .simple-mcp/config.toml, declared settings, local .env files, and runtime overrides using simple-mcp. Use when adding an MCP server, declaring settings/secrets, creating profiles, or fixing a SIMPLE-MCP SETUP ERROR.
---

# Configuring and repairing `.simple-mcp/config.toml`

Use this skill whenever a user asks to configure MCP servers for a repository, declare settings or secrets, manage `.simple-mcp/.env` / `~/.simple-mcp/.env`, override settings at runtime, or fix a `SIMPLE-MCP SETUP ERROR`.

For a first-time setup or the end-to-end journey (import from agents, add, confirm, switch, recover), follow the `simple-mcp-onboarding` skill; it hands off here for TOML details.

## Workflow

1. **Create or add to the config:**
   ```sh
   simple-mcp init            # create repo .simple-mcp/config.toml
   simple-mcp init --global   # create global ~/.simple-mcp/config.toml
   simple-mcp add <name> -- <command...>          # add local stdio server to repo config
   simple-mcp add <name> --global -- <command...> # add local stdio server to global config
   simple-mcp add <name> --profile <p> [--replace] [--default] -- <command...> # add or replace a profile
   simple-mcp add <name> --url https://... [--header 'Authorization: Bearer ${TOKEN}'] [--global]
   simple-mcp profile rename <server> <old> <new> [--global]
   simple-mcp profile default <server> <profile> [--global]
   simple-mcp remove <server> [--profile <p>] [--global]
   simple-mcp list            # see active config files and server sources
   ```
   `init` creates a starter config with comments and the `#:schema` header, and never overwrites an existing file. `add` previews the diff, preserves comments and `${VAR}` templates, rejects literal secrets in `--header` or query params, and asks before writing.
   `add` only creates **new** servers. To add a second profile to an existing server (for example `headless` next to `my-chrome`), or to rename a profile or change `default`, edit the TOML directly. Back up the file first and show the user the diff.

2. **Read the exact schema before editing:**
   ```sh
   simple-mcp schema
   ```
   Never guess field names or types. Unknown keys are rejected by `simple-mcp`.

3. **Edit `.simple-mcp/config.toml`:**
   - Keep `#:schema ...` on line 1 and `version = 1`.
   - To load only the repo's own servers and ignore `~/.simple-mcp/config.toml`, set `useGlobal = false` at the top level of the repo config (default `true`; rejected in the global config).
   - Define each server under `[servers.<name>]` with `default`, `description`, and one or more `[servers.<name>.profiles.<profile>]` tables.
   - Each profile has **either** `command` (local stdio, with optional `args`, `env`, `shutdownGraceMs`) **or** `url` (remote Streamable HTTP, with optional `headers`) — never both. One server can mix local and remote profiles.
   - **HTTPS rule:** `url` must use `https://`, except for `http://localhost`, `http://127.0.0.1`, or `http://[::1]`.
   - **Current remote limits:** OAuth browser login, legacy SSE-only servers, and importing remote servers in `simple-mcp setup` are not supported yet.
   - Keep committed files portable and secret-free: never hardcode secrets or machine-specific paths.
   - Declare configurable settings under `[servers.<name>.settings.<key>]` (`description`, `env`, `default`, `type`, `allowed`, `secret`, `agentSettable`) and reference them as `${settings.<key>}` in profile `args`, `env`, `url`, and `headers`. Agent-settable settings are allowed in a remote `url`'s path or query, never its scheme, host, or port.
   - Use `secret = true` for tokens/passwords (blocks agent access and always redacts).
   - Give every server and profile a `description`. Agents read them to pick a server and profile, and `check` nudges about missing ones. Name profiles after what they do (`headless`, `my-chrome`, `main`), not `default`, and make the safe, isolated option the default. `simple-mcp setup` names every imported profile `imported` and gives unknown servers a placeholder description ("… imported by setup; describe what it is for"). Rename the profile table and the server's `default` together, and replace placeholders.
   - Turn literal values that vary per machine (ports, URLs) into declared settings with a `default`, so they can be changed with `env set`, `set`, or `configure` without editing the file. Setup already does this for non-secret literal env values (`TILT_PORT = "10350"` → `[servers.tilt.settings.port]`, `env = "TILT_PORT"`, `default = "10350"`); literal args stay literal.
   - `${VAR}` and `${VAR:-default}` also work in profile `args`, `env`, `url`, and `headers` and resolve from `process.env`, repo `.simple-mcp/.env`, and global `~/.simple-mcp/.env`. Templates are not expanded in `command`.

4. **Declare settings and secrets cleanly:**
   ```toml
   [servers.tilt.settings.port]
   description = "Port Tilt is listening on"
   type = "integer"       # string (default), integer, or boolean; optional `allowed = [...]`
   env = "TILT_PORT"
   default = "10350"

   [servers.github.settings.token]
   description = "GitHub personal access token"
   env = "GITHUB_PERSONAL_ACCESS_TOKEN"
   secret = true          # implies agentSettable = false; always redacted
   ```
   - Reference declared settings in profile `args` and `env` with `${settings.<key>}`.
   - Precedence: **runtime override > process env > repo `.simple-mcp/.env` > global `~/.simple-mcp/.env` > config `default`**.
   - For persistent local secrets/overrides, tell the user to run `simple-mcp env set KEY=VALUE --global` (`~/.simple-mcp/.env`, mode `0600`) or `simple-mcp env set KEY=VALUE` (repo `.simple-mcp/.env` — make sure `.simple-mcp/.env` is in `.gitignore`).
   - For session-only non-secret overrides, call `configure(server, settings)` (or pass `settings` to `use_profile`), or the user can run `simple-mcp set <server> key=value [--unset keys]`.

5. **Validate without starting any server:**
   ```sh
   simple-mcp check
   ```
   Use `simple-mcp check --json` when you want structured output. Fix every reported error and re-run until `simple-mcp check` prints `OK`.

6. **Start each server once:**
   ```sh
   simple-mcp test                      # every server and profile
   simple-mcp test <server> --profile <p>
   simple-mcp test --json               # structured; exits 1 if any profile fails
   ```
   `test` starts each profile, lists its tools, stops it, and shows each setting's resolved value and source. It catches what `check` cannot, such as a misspelled npm package (`check` only sees that `npx` exists). It proves simple-mcp can start and talk to the server, not that what the server talks to is reachable: Chrome DevTools and Tilt only connect to the browser or Tilt on their first tool call. A wrong port shows up on a real call, not in `test`.

## Handling setup errors

When `simple-mcp check`, `test`, `status`, or a gateway tool reports a setup error (`SIMPLE-MCP SETUP ERROR` in gateway tools and `--json`; `Error: … is not set up correctly` in CLI text, which leads with commands for the person to run):
- **Stop and tell the user first:** explain what is wrong (using the error's `Problem`, `Where`, and `Fix` lines) and your proposed fix **before** editing `.simple-mcp/config.toml`.
- **Never work around it:** do not silently switch to another profile or fall back to a different tool to bypass a broken config.
- **Do not retry:** retrying the same call will not fix a setup error.

Once the user agrees (or when the user asked you to repair the config), use the error details:

- **Missing config file (`config_missing`):** Run `simple-mcp init`, populate the needed server(s), and run `simple-mcp check`.
- **TOML syntax error (`toml_syntax`):** Open the reported file and line, fix the syntax, and re-run `simple-mcp check`.
- **Schema error or unknown key (`schema_invalid`, `unknown_key`):** Run `simple-mcp schema`, fix the field name or value at the reported path, and re-run `simple-mcp check`.
- **Invalid `default` profile (`unknown_default_profile`):** Set `default` to one of the server's defined profile names.
- **Missing setting (`missing_setting`):**
  - If the setting is agent-settable and you know the value, call `configure(server, settings)` (or `use_profile(server, profile, settings)`). Otherwise ask the user for it.
  - If the setting is a secret (`secret = true`), never ask the user to pass it in a tool call — tell them to run `simple-mcp env set <VAR>=<value> [--global]` (or export it in their shell).
- **Invalid setting (`invalid_setting`):**
  - The error says where the bad value came from (shell, repo `.env`, global `.env`, runtime override, or config default). Fix it there: a bad shell value keeps winning over `.env` files until the user unsets it.
  - If the setting is agent-settable, call `configure(server, settings)` with a valid value matching its `type` (`string`, `integer`, `boolean`) and `allowed` list.
  - Otherwise tell the user to update the env var in `.simple-mcp/.env`, `~/.simple-mcp/.env`, or their shell.
- **Missing environment variable (`missing_env_var`):**
  - If a safe local default makes sense (for example a local port), declare a setting with `default` or use `${VAR:-default}`.
  - Otherwise, do **not** hardcode secrets in `.simple-mcp/config.toml`. Tell the user:
    1. Which variable name is missing and which profile needs it.
    2. To run `simple-mcp env set <VAR>=<value>` (or `--global` for `~/.simple-mcp/.env`; reloads automatically without restarting), or set it in their shell and restart the agent.
- **Command not found (`command_not_found`):** Check for a typo in `command`. If the executable is simply not installed, tell the user what to install.
- **npm package not found:** fix the package name or version in the profile's `args`, then run `simple-mcp test <server>`.
- **Server failed to start or tool returned an error with default fallback:** Read the reported stderr lines, active profile, and any variables that fell back to defaults. Fix wrong flags in `.simple-mcp/config.toml`, or tell the user what external service/variable needs attention (for example, `TILT_PORT`).

## Reloads vs. restarts

- **No restart needed:** Saving `.simple-mcp/config.toml`, editing `.simple-mcp/.env` or `~/.simple-mcp/.env`, switching profiles, or calling `configure` / `simple-mcp set` all apply without restarting the agent.
- **Restart needed:** Changing shell environment variables or editing the agent's own MCP config (`.mcp.json`, `.codex/config.toml`, `.agents/mcp_config.json`).
