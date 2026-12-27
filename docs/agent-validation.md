# Real-agent validation results

Validated `simple-mcp` end-to-end with real Tilt (`@0xbigboss/tilt-mcp@0.1.0`, local Tilt running on `TILT_PORT=55642`) and real Chrome (`chrome-devtools-mcp@1.17.0`, `headless` and `my-chrome` profiles) in all three target agents, configured solely from [README.md](../README.md) in a clean scratch repository.

## Tested versions

- **Claude Code:** `2.1.341` (per-repo `.mcp.json`)
- **Codex:** `0.177.1` (per-repo `.codex/config.toml` with `env_vars = ["TILT_PORT", "CHROME_BROWSER_URL"]`, trusted repo)
- **Antigravity (`agy`):** `1.6.3` (per-repo `.agents/mcp_config.json`)
- **Node.js:** `v24.16.0`

## Tasks

None of the prompts named gateway tools (`search_tools`, `describe_tool`, `call_tool`, `use_profile`, `status`).

| Task | Claude Code `2.1.341` | Codex `0.177.1` | Antigravity `agy` `1.6.3` |
| --- | --- | --- | --- |
| 1. Open `https://example.com` in Chrome | Pass (5 turns, `Example Domain`) | Pass (used `simple-mcp` when asked to use Chrome MCP; without mentioning MCP, used local Chrome CLI) | Pass (`Example Domain`) |
| 2. Read Tilt status (`TILT_PORT=55642`) | Pass (5 turns, 17 resources) | Pass (17 resources via `simple-mcp`) | Pass (17 resources) |
| 3. Switch Chrome to `my-chrome` (read-only tab count) | Pass (5 turns, switched & counted tabs) | Pass (switched via `simple-mcp` & counted tabs) | Pass (switched `headless` -> `my-chrome` & counted tabs) |
| 4. Pick up `.simple-mcp/config.toml` edit without restart | Pass (6 turns, `Reloaded config`, updated `configLoadedAt`) | Pass (same PID, `Reloaded config`, updated `configLoadedAt`) | Pass (`Reloaded config`, updated `configLoadedAt`) |
| 5. Explain broken config (`default = "nonexistent"`) | Pass (3 turns, exact file:line, valid profiles, fix) | Pass (exact error, valid profiles, fix) | Pass (exact `SIMPLE-MCP SETUP ERROR`, line 23, valid profiles, fix) |

## Observations

- **Tool discovery:** All three agents found `chrome.new_page`, `tilt.tilt_get_resources`, and `chrome.list_pages` without knowing gateway tool names.
- **Live reload:** Editing `.simple-mcp/config.toml` mid-session took effect on the next call in all three agents with zero restarts.
- **Wording finding:** On Task 5 (broken config), Claude Code and Codex both advised restarting the agent after fixing `.simple-mcp/config.toml`, because the setup error `Fix` text did not mention that edits to `.simple-mcp/config.toml` reload automatically. Fixed in `src/config/errors.ts` and re-verified.
