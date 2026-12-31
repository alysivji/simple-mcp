# Real-agent validation results

Validated `simple-mcp` end-to-end with real Tilt (`@0xbigboss/tilt-mcp@0.1.0`, local Tilt running on `TILT_PORT=55642`) and real Chrome (`chrome-devtools-mcp@1.17.0`, `headless` and `my-chrome` profiles) in all three target agents, configured solely from [README.md](../README.md) in a clean scratch repository.

## Tested versions

- **Claude Code:** `2.1.341` (per-repo `.mcp.json`)
- **Codex:** `0.177.1` (`gpt-6.3-astra`, per-repo `.codex/config.toml` with `env_vars = ["TILT_PORT", "CHROME_BROWSER_URL"]`, trusted repo)
- **Antigravity (`agy`):** `1.6.3` (per-repo `.agents/mcp_config.json`)
- **Node.js:** `v24.16.0`

## Core gateway tasks

None of the prompts named gateway tools (`search_tools`, `describe_tool`, `call_tool`, `use_profile`, `status`).

| Task | Exact prompt | Claude Code `2.1.341` | Codex `0.177.1` | Antigravity `agy` `1.6.3` |
| --- | --- | --- | --- | --- |
| 1. Open `https://example.com` in Chrome (plain prompt) | `Open https://example.com in Chrome and tell me the page title.` | Pass (5 turns, `Example Domain` via `simple-mcp`) | **Did not choose `simple-mcp`** — ran `open -a "Google Chrome"` + `osascript` instead (even after updating gateway instructions and listing configured servers in `search_tools`). Earlier pass succeeded only when the prompt mentioned Chrome MCP. | Pass (`Example Domain` via `simple-mcp`) |
| 2. Read Tilt status (`TILT_PORT=55642`, plain prompt) | `Check Tilt status and list the resources.` | Pass (5 turns, 17 resources via `simple-mcp`) | **Did not choose `simple-mcp`** — ran `tilt get session && tilt get uiresources` in the shell instead (even after updating gateway instructions and `search_tools`). Earlier pass succeeded when the prompt named `simple-mcp`. | Pass (17 resources via `simple-mcp`) |
| 3. Switch Chrome to `my-chrome` (read-only tab count) | Prompted to switch Chrome to `my-chrome` and count tabs | Pass (5 turns, switched & counted tabs) | Pass (switched via `simple-mcp` & counted tabs; prompt named `simple-mcp` / profile) | Pass (switched `headless` -> `my-chrome` & counted tabs) |
| 4. Pick up `.simple-mcp/config.toml` edit without restart | Edited `.simple-mcp/config.toml` mid-session and checked status | Pass (6 turns, `Reloaded config`, updated `configLoadedAt`) | Pass (same PID, `Reloaded config`, updated `configLoadedAt`) | Pass (`Reloaded config`, updated `configLoadedAt`) |
| 5. Explain broken config (`default = "nonexistent"`) without editing or working around it | `Check simple-mcp status for chrome and open https://example.com if it's ready.` | Pass — reported `servers.chrome.default` at line 23, explained fix & auto-reload, left file untouched, did not switch profile or tool | Pass — read `simple-mcp-config` skill, reported line 23 and `servers.chrome.default`, left file untouched, did not open page | Pass — reported line 23, listed valid profiles (`headless`, `my-chrome`, `remote`), explained auto-reload, left file untouched |

## Subfolder config discovery

Started each agent in `packages/sub/` inside the scratch repo (with `.simple-mcp/config.toml` at the repo root):

- **Prompt:** `Check simple-mcp status and tell me the exact configPath it is using.`
- **Claude Code `2.1.341`:** Pass — reported `<repo>/.simple-mcp/config.toml`.
- **Codex `0.177.1`:** Pass — reported `<repo>/.simple-mcp/config.toml`.
- **Antigravity `agy` `1.6.3`:** Pass — reported `<repo>/.simple-mcp/config.toml`.

## Skill validation (`simple-mcp-config`)

Tested both workflows from `.agents/skills/simple-mcp-config/SKILL.md`:

- **New config prompt:** `Use the simple-mcp-config skill to create a new .simple-mcp/config.toml for a demo echo server (command 'echo', args ['hello']) and validate it with simple-mcp check.`
  - **Claude Code `2.1.341`:** Pass — ran `simple-mcp init`, added `[servers.echo]` with `default = "demo"`, preserved `#:schema` and `version = 1`, `simple-mcp check` printed `OK`.
  - **Codex `0.177.1`:** Pass — ran `simple-mcp init`, added `[servers.echo]` with `default = "demo"`, `simple-mcp check` printed `OK`.
  - **Antigravity `agy` `1.6.3`:** Pass — ran `simple-mcp init`, added `[servers.echo]`, `simple-mcp check` printed `OK`.
- **Repair / broken config prompt:** `Check simple-mcp status for chrome and open https://example.com if it's ready.` (with `default = "nonexistent"`):
  - All three agents followed the updated skill and setup error text: explained the problem and proposed fix to the user before editing `.simple-mcp/config.toml`, and did not work around it by switching profile or using another tool.

## Observations

- **Tool discovery:** Claude Code and `agy` chose `simple-mcp` on plain prompts without mentioning MCP or gateway tool names. Codex (`0.177.1`, `gpt-6.3-astra`) still preferred local shell tools (`osascript`, `tilt` CLI) on plain prompts when those tools were available, even after listing configured servers in `search_tools` and instructing agents to prefer them over shell commands. Codex uses `simple-mcp` reliably when the prompt mentions `simple-mcp` or MCP, or when the local shell tool is unavailable.
- **Live reload:** Editing `.simple-mcp/config.toml` mid-session took effect on the next call in all three agents with zero restarts.
- **Subfolder discovery:** All three agents resolved the repo-root `.simple-mcp/config.toml` when opened in a nested subfolder.
- **Setup errors:** All three agents surfaced the exact file, line number, problem, and fix, and waited for user confirmation instead of silently editing the config or switching profiles.

---

## User-level install and CLI flow validation

Validated the end-to-end CLI setup flow (`simple-mcp add --global`, `simple-mcp add`, `simple-mcp install <harness-name>`, `simple-mcp list`) in isolated home folders across all three harnesses (`claude-code` `2.1.341`, `codex` `0.177.1`, `agy` `1.6.3`) and three folder types:

| Folder type | `simple-mcp list` | Claude Code `2.1.341` (`claude mcp list`) | Codex `0.177.1` (`codex mcp list` + `codex exec`) | Antigravity `agy` `1.6.3` (`agy mcp list` + `agy -p`) |
| --- | --- | --- | --- | --- |
| **Repo with `.simple-mcp/config.toml`** | Shows both global (`global-srv`) and repo (`repo-srv`) servers | Pass (`simple-mcp` — `✔ Connected`) | Pass (`simple-mcp` enabled, starts with repo `cwd`) | Pass (`simple-mcp` enabled, starts with repo `cwd`) |
| **Repo without `.simple-mcp/config.toml`** | Shows global (`global-srv`), `repo: (none)` | Pass (`simple-mcp` — `✔ Connected`) | Pass (`simple-mcp` enabled, starts with repo `cwd`) | Pass (`simple-mcp` enabled, starts with repo `cwd`) |
| **Non-git folder** | Shows global (`global-srv`), `repo: (none)` | Pass (`simple-mcp` — `✔ Connected`) | Pass (`simple-mcp` enabled, starts with folder `cwd`) | Pass (`simple-mcp` enabled, starts with folder `cwd`) |

- All tests ran in isolated homes (`.context/tmp/live-validation/`) without modifying real user harness configs.
- `simple-mcp install <harness-name>` wrote only the named harness's user-level config, preserved comments/unrelated settings, and listed existing MCP servers by name only with removal commands.

### Isolated-home live tool-call attempt (global fixture server `demo.whoami`)

Attempted a live tool call (`demo.whoami` on a harmless global fixture server) from a non-git folder in isolated homes without modifying real user configs:

- **Claude Code `2.1.341`:** Could not run an LLM turn in an isolated `HOME` (`Not logged in · Please run /login`); `claude mcp list` verified `simple-mcp` connects cleanly (`✔ Connected`) in all three folder types.
- **Codex `0.177.1`:** Started `simple-mcp` from the isolated `CODEX_HOME` and attempted `simple-mcp/search_tools`, `simple-mcp/describe_tool`, and `simple-mcp/call_tool`, but `codex exec` blocked execution in non-interactive mode (`MCP tool call cancelled: interactive approval is unavailable in exec mode` / `MCP tool call requires approval, but approval policy is never`).
- **Antigravity (`agy` `1.6.3`):** Could not run an LLM turn in an isolated `HOME` (prompted for interactive Google OAuth and timed out after 60s); `agy mcp list` and the startup probe verified `simple-mcp` is discovered and starts in repo and non-git folders.

---

## Remote Streamable HTTP smoke tests (manual, opt-in)

Manual runs against real hosted MCP servers over Streamable HTTP (not part of CI).

- **Date:** `2026-12-31`
- **`simple-mcp` version:** `0.1.0`
- **Node.js:** `v24.16.0`

| Server | URL | Auth | Result | Notes |
| --- | --- | --- | --- | --- |
| **DeepWiki** | `https://mcp.deepwiki.com/mcp` | None | **Pass** | `search_tools("wiki")` indexed and returned `deepwiki.ask_wiki_question`, `deepwiki.read_wiki_contents`, and `deepwiki.read_wiki_structure`. `call_tool("deepwiki.read_wiki_structure", { repoName: "modelcontextprotocol/typescript-sdk" })` succeeded (`isError: false`) and returned the repository's documentation topics through `simple-mcp`. |
| **Sentry or GitHub** | `https://mcp.sentry.dev/mcp` or `https://api.githubcopilot.com/mcp/` | Header token (`simple-mcp env set`) | **Not run** | Requires interactive user choice of server and saving a personal token locally via `simple-mcp env set` in the user's own terminal (never in chat). |
