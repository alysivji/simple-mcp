---
name: simple-mcp-onboarding
description: Guide someone through getting simple-mcp working for the first time, or through adding and checking a new server. Covers installing it, moving their agents' existing MCP servers into it, adding a server such as Chrome DevTools, confirming it connects, using and switching profiles, and recovering when something breaks. Use when a user says "set up simple-mcp", "move my MCP servers into simple-mcp", "is my MCP set up right?", "add Chrome to simple-mcp", or is new to simple-mcp.
---

# Getting someone started with simple-mcp

simple-mcp gives each agent (Claude Code, Codex, Antigravity) **one** MCP entry. The servers themselves live in one shared config: `~/.simple-mcp/config.toml` for every folder, plus an optional `.simple-mcp/config.toml` per repo. Agents find tools by search, servers start when first used, and you can switch profiles (for example headless Chrome vs your own Chrome) without restarting anything.

This skill is about the **journey**: what to do in what order, and what to tell the person at each step. For TOML fields, settings, secrets, and the full list of setup errors, use the `simple-mcp-config` skill.

Each step below has a goal and what to show the person. The commands are for the CLI. A terminal UI is planned; it runs the same steps and operations, so the goals and checks stay the same.

## 0. How to guide

- **One step at a time.** Say what the next command does and what it will change *before* running it. Run it (or have them run it), then look at the result together before moving on.
- **Ask before touching an agent's config,** even to read it: `~/.claude.json`, `~/.codex/config.toml`, `~/.gemini/config/mcp_config.json`. These hold their other settings too.
- **Say how to undo.** `simple-mcp setup` saves backups under `~/.simple-mcp/backups/<timestamp>/` before it writes. Before hand-editing `~/.simple-mcp/config.toml`, copy it into that folder too.
- **Explain in outcomes, not diffs.** "Both agents will keep the same tools, they'll get them through simple-mcp" lands better than a three-file diff.
- `SIMPLE_MCP_HOME` changes where simple-mcp keeps *its* files, but `setup` still edits the agents' real config, and agents start `serve` without that variable. Don't use it to "try setup safely".

## 1. Prerequisites

- Node.js 22 or newer (`node --version`), macOS or Linux.
- The package is **`@simple-mcp/cli`**. The unscoped `simple-mcp` package on npm is unrelated.
- No install needed to start: `npx -y @simple-mcp/cli --version`. For a shorter command, `npm install -g @simple-mcp/cli` provides `simple-mcp`. Agents always start their own pinned copy through `npx`, so a global install is only for the person.

In the rest of this skill, `simple-mcp …` means either form.

## 2. Bring in the servers they already have

**Goal:** each agent ends up with one `simple-mcp` entry, and the servers it had live in simple-mcp instead, with nothing lost.

**Run the preview and read its summary with them.** Setup now opens with a plain summary before it asks anything or shows a diff. It says:
- how many servers it found;
- which it imports into `~/.simple-mcp/config.toml`, including servers defined identically in several agents (often `chrome-devtools`), which are imported **once** and shared;
- which it leaves alone and why: stale folder-specific servers (folder deleted; never imported, no prompt), folder-specific servers you skip, remote/HTTP, disabled, or conflicting servers;
- where folder-specific servers live (Claude Code *local* scope, `projects["<folder>"]` in `~/.claude.json`);
- that each agent ends up with one `simple-mcp` entry, and where the backups go.

```sh
simple-mcp setup --agents claude-code,codex
```

Answering `n` at the end changes nothing, so it's safe to look first. What to add yourself:
- **Folder prompts** (`[g]lobal`, `[r]epo`, `[s]kip`; `[r]epo` appears only inside a git repo). Skip is the default and leaves the server in Claude Code. `claude mcp list` shows these only in their folder, so the person may not recognise the name. The prompt shows the folder and command.
- **Description prompts:** Enter keeps the suggestion. Better text helps agents choose.
- **Side effects the summary doesn't spell out:** after import, every agent sees the union, so an agent can *gain* a server another agent had. `--autoConnect` on Chrome attaches to their running Chrome, not a headless one.
- Add `--save-secrets` if imported servers had secret values, so they keep working without shell exports. `--yes --folder-servers skip` is the non-interactive equivalent of pressing Enter at every prompt.

**Check it worked**, using each agent's own view:

```sh
claude mcp list      # expect: simple-mcp … ✔ Connected
codex mcp list       # expect: simple-mcp … enabled
simple-mcp check
```

If an agent prints a warning after setup, check the backup before blaming simple-mcp. For example, a Codex "unrecognized configuration setting" warning came from a setting that was already in the user's config.

## 3. Make the config read as documentation

**Goal:** the config explains itself to the person and to agents. Agents choose servers and profiles by name and **description**: simple-mcp puts server descriptions into what the agent reads when it connects.

Imported servers arrive with a description (a suggestion, or what they typed), one profile called `imported`, and non-secret literal env values turned into declared settings (for example `TILT_PORT = "10350"` becomes `[servers.tilt.settings.port]`, `env = "TILT_PORT"`, `default = "10350"`). Offer to finish the job by editing the TOML, after a backup:

- **Rename `imported` after what it does:** `simple-mcp profile rename <server> imported <name> --global` (for example `headless`, `my-chrome`, `main`). It renames the table and updates `default`.
- **Add a `description`** to every server and profile. `check` points out any that are missing.
- **Make the safe option the default.** For Chrome, use an isolated headless browser rather than attaching to their own.
- **Replace placeholder descriptions** ("… imported by setup; describe what it is for").
- **Literal args stay literal** (for example a `--port 9222` flag). Turn those into declared settings by hand if they vary by machine. See `simple-mcp-config`.

Saving the file is enough. Running agents pick up changes on their next tool call, with no restart.

## 4. Add a server or a profile

- **New server:**
  ```sh
  simple-mcp add chrome-devtools --global -- npx -y chrome-devtools-mcp@latest --headless --isolated --no-usage-statistics
  ```
  `add` previews and asks. Use `--global` for every folder; leave it out to put the server in this repo's `.simple-mcp/config.toml`.
- **Another profile on an existing server** (for example `headless` next to `my-chrome`): pass `--profile <name>` to `simple-mcp add` (with `--replace` to overwrite an existing profile, and `--default` to make it the default). Use `simple-mcp profile rename`, `simple-mcp profile default`, `simple-mcp profile remove`, and `simple-mcp remove` to maintain profiles and servers.
- **Chrome profiles worth offering:**
  - `headless` (`--headless --isolated`) is a fresh, throwaway browser. It's a good default.
  - `my-chrome` (`--autoConnect`) attaches to their running Chrome, which needs remote debugging enabled. It acts on their real tabs and logins, so say so.

## 5. Confirm it works

Run both:

```sh
simple-mcp check     # the config: syntax, fields, settings, commands on PATH. Starts nothing.
simple-mcp test      # starts each profile, lists its tools, stops it
```

- `check` says what it checked ("OK: 2 servers, 3 profiles") and lists each server and profile with its description.
- `test` shows each server's resolved settings and where each value came from, for example `port=10351 from TILT_PORT in the shell environment`. Use `--profile`, `--tools`, and `--json` as needed.
- **`check` passing isn't enough.** A misspelled npm package passes `check`, because it only sees that `npx` exists, and fails `test` with `npm package "…" was not found`.
- **Be clear about what `test` proves:** simple-mcp can start the server and talk to it. It doesn't prove that what the server talks to is reachable. Chrome DevTools and Tilt only contact the browser or Tilt on their first real tool call, so a wrong port still passes `test`. That shows up in step 6.
- `simple-mcp test` arrived after 0.0.2. On 0.0.2, `simple-mcp index <server>` starts each profile and prints tool counts as JSON.

## 6. Use it through the agent

From the agent, the flow is `search_tools` → `describe_tool` → `call_tool`. In Claude Code the tools appear as `mcp__simple-mcp__…`, in Codex as `mcp__simple_mcp__…`.

- A safe first call: search "open a web page", then `call_tool("chrome-devtools.new_page", { url: "data:text/html,<h1>hello</h1>" })` on `headless`. It needs no network and doesn't touch their browser. The first call starts the server, so it's a little slower.
- `status` shows the active profile, declared settings with their current value and source, and any setup errors.
- **Changing a setting**, for example the Tilt port:

| How long | Command |
|---|---|
| Saved, every folder | `simple-mcp env set TILT_PORT=10351 --global` |
| Saved, this repo only | `simple-mcp env set TILT_PORT=10351` (keep `.simple-mcp/.env` in `.gitignore`) |
| This agent session only | `simple-mcp set tilt port=10351`, or the agent calls `configure(server="tilt", settings={port: "10351"})` |
| One launch | `TILT_PORT=10351 claude`. Shell variables need an agent restart, and Codex strips them unless listed in `env_vars`; `.env` files avoid both problems. |

## 7. Switch profiles

- **From a terminal:** `simple-mcp switch chrome-devtools my-chrome`. Add `--session <id>` from `simple-mcp sessions` if several agents are running.
- **From the agent:** `use_profile(server="chrome-devtools", profile="headless")`.
- Neither needs a restart. The new profile starts before the swap, and in-flight calls finish on the old one.
- **Switching away closes that profile's browser and pages.** Switching back to `headless` gives a fresh `about:blank`. Warn them before switching mid-task.
- When working on their real Chrome (`my-chrome`), keep to what they asked. Don't read out or reuse tab titles and URLs.

## 8. When something breaks

Read the error with them. Every setup error has **Problem**, **Where** (file, line, field), and **Fix**. In the terminal, the Fix is a command for the person. Through agent tools, the same problem is worded for the agent.

**First decide whose problem it is:**

- **simple-mcp's:** config syntax, unknown fields, a missing or invalid setting, a command not on PATH, a package that doesn't exist. `check` or `test` reports these, with a fix.
- **The upstream's:** the server started fine, but the thing behind it isn't reachable. For example `No tilt apiserver found: tilt-10399`, or `my-chrome` when remote debugging is off. These only show up on real tool calls. Look at the settings in the error's `[simple-mcp context: …]` line and in `status`, then fix the outside thing (start Tilt, enable remote debugging) or the setting.

**Common cases we've seen:**

| Symptom | Fix |
|---|---|
| `setting "port" … is invalid: expected an integer. The value comes from TILT_PORT in the shell environment` | Fix it where it came from. A bad shell value beats the `.env` files, so `unset TILT_PORT`. |
| `needs setting "port" …, which is not set` | `simple-mcp env set TILT_PORT=<n> --global`, or give the setting a `default`. |
| `command "npxx" … was not found on PATH` | Fix the spelling on the reported line. `check` catches this. |
| `npm package "…" was not found (npm returned 404)` | Fix the package name or version in `args`, then run `simple-mcp test <server>`. |
| `Unknown profile "headless" … (profiles: default)` | The profile was never added: `add` doesn't add profiles to existing servers (step 4). |

After any fix, run `check`, then `test`. Don't work around a setup error by switching profiles or using another tool. Say what's wrong and fix it. For the full error reference, use `simple-mcp-config`.
