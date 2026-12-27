---
name: simple-mcp-config
description: Set up, edit, or repair a repository's .simple-mcp/config.toml using simple-mcp init, schema, and check. Use when adding an MCP server, creating profiles, or fixing a SIMPLE-MCP SETUP ERROR.
---

# Configuring and repairing `.simple-mcp/config.toml`

Use this skill whenever a user asks to configure MCP servers for a repository, add or change profiles, or fix a `SIMPLE-MCP SETUP ERROR`.

## Workflow

1. **Create or add to the config:**
   ```sh
   simple-mcp init            # create repo .simple-mcp/config.toml
   simple-mcp init --global   # create global ~/.simple-mcp/config.toml
   simple-mcp add <name> -- <command...>          # add to closest repo config
   simple-mcp add <name> --global -- <command...> # add to global config
   simple-mcp list            # see active config files and server sources
   ```
   `init` creates a starter config with comments and the `#:schema` header, and never overwrites an existing file. `add` previews the diff, preserves comments and `${VAR}` templates, and asks before writing.

2. **Read the exact schema before editing:**
   ```sh
   simple-mcp schema
   ```
   Never guess field names or types. Unknown keys are rejected by `simple-mcp`.

3. **Edit `.simple-mcp/config.toml`:**
   - Keep `#:schema ...` on line 1 and `version = 1`.
   - To load only the repo's own servers and ignore `~/.simple-mcp/config.toml`, set `useGlobal = false` at the top level of the repo config (default `true`; rejected in the global config).
   - Define each server under `[servers.<name>]` with `default`, `description`, and one or more `[servers.<name>.profiles.<profile>]` tables.
   - Keep committed files portable and secret-free: never hardcode secrets or machine-specific paths.
   - Use `${VAR}` (required) or `${VAR:-default}` (optional with fallback) inside profile `args` and `env` values. Templates are not expanded in `command`.

4. **Validate without starting any server:**
   ```sh
   simple-mcp check
   ```
   Use `simple-mcp check --json` when you want structured output. Fix every reported error and re-run until `simple-mcp check` prints `OK`.

## Handling setup errors

When `simple-mcp check`, `status`, or a gateway tool returns a `SIMPLE-MCP SETUP ERROR`:
- **Stop and tell the user first:** explain what is wrong (using the error's `Problem`, `Where`, and `Fix` lines) and your proposed fix **before** editing `.simple-mcp/config.toml`.
- **Never work around it:** do not silently switch to another profile or fall back to a different tool to bypass a broken config.
- **Do not retry:** retrying the same call will not fix a setup error.

Once the user agrees (or when the user asked you to repair the config), use the error details:

- **Missing config file (`config_missing`):** Run `simple-mcp init`, populate the needed server(s), and run `simple-mcp check`.
- **TOML syntax error (`toml_syntax`):** Open the reported file and line, fix the syntax, and re-run `simple-mcp check`.
- **Schema error or unknown key (`schema_invalid`, `unknown_key`):** Run `simple-mcp schema`, fix the field name or value at the reported path, and re-run `simple-mcp check`.
- **Invalid `default` profile (`unknown_default_profile`):** Set `default` to one of the server's defined profile names.
- **Missing environment variable (`missing_env_var`):**
  - If a safe local default makes sense (for example a local port), use `${VAR:-default}`.
  - Otherwise, do **not** hardcode secrets in `.simple-mcp/config.toml`. Tell the user:
    1. Which variable name is missing and which profile needs it.
    2. To set it in their shell (and, if using Codex, to include the variable name in `env_vars` by running `simple-mcp install codex` or editing `.codex/config.toml`).
    3. To restart the agent so `simple-mcp serve` inherits the new environment.
- **Command not found (`command_not_found`):** Check for a typo in `command`. If the executable is simply not installed, tell the user what to install.
- **Server failed to start or tool returned an error with default fallback:** Read the reported stderr lines, active profile, and any variables that fell back to defaults. Fix wrong flags in `.simple-mcp/config.toml`, or tell the user what external service/variable needs attention (for example, `TILT_PORT`).

## Reloads vs. restarts

- **No restart needed:** Saving `.simple-mcp/config.toml` applies automatically on the next gateway call.
- **Restart needed:** Changing shell environment variables or editing the agent's own MCP config (`.mcp.json`, `.codex/config.toml`, `.agents/mcp_config.json`).
