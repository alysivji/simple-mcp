# ADR 007: What `setup` writes for imported servers

**Status:** accepted.

## Context

A new-user walkthrough with the published 0.0.2 found `simple-mcp setup` confusing (roadmap 1.4). Folder prompts came before any explanation, it offered to import servers whose folder was deleted, the generated `~/.simple-mcp/config.toml` had the *repo* header and commented examples that looked like duplicates of the real servers, and imported servers arrived as `default = "default"` with no descriptions and literal values such as `TILT_PORT = "10350"`. A helper had to explain all of this by hand (the `simple-mcp-onboarding` skill, steps 2 and 3).

## Decision

1. **Summary first.** Setup prints a plain summary (found, imported and from where, identical definitions imported once, left alone and why, one entry per agent, backup folder) before any prompt or diff. It plans once with every live folder server skipped, prints the summary, and prints it again only if a folder answer changes the plan.
2. **Folder-specific servers.**
   - A server whose folder no longer exists is *stale* and is never imported, even with `--folder-servers global`. It is listed, not prompted for. (This changes the flag's behavior: 0.0.2 imported stale servers with `global`. A dead folder's server is not something anyone wants everywhere.)
   - `[r]epo` is offered, and `--folder-servers repo` applies, only when the folder is inside a git repo. The server goes into the repo root's `.simple-mcp/config.toml`, because config discovery stops at the git root. Otherwise the server stays in Claude Code, with the reason.
   - Prompts show the folder and the command, and the summary says where these servers live (Claude Code local scope, `projects["<folder>"]` in `~/.claude.json`).
3. **Headers.** New config files get a header for their scope: global ("available in every folder") or repo ("commit this file"). The commented starter examples appear only in a file with no servers (`init`, or setup with nothing to import). This applies to `add` creating a new file too.
4. **Descriptions.** Each imported server gets a description. Two known packages (`chrome-devtools-mcp`, `@0xbigboss/tilt-mcp`) get a real one. Any other server gets an honest placeholder ("… imported by setup; describe what it is for"), which `check` shows as is. Interactive setup asks for each one, and Enter keeps the suggestion, so `--yes` gives the same file as pressing Enter everywhere (tested). There is no flag for custom text: edit the TOML afterwards, where descriptions belong anyway. The profile gets "As configured in <agents> before simple-mcp setup".
5. **Profile name: `imported`, not `default`.** Setup cannot know what a profile is *for* (headless? your own Chrome?), only where it came from. Guessing from flags (`--autoConnect` → `my-chrome`) would be wrong often enough to mislead agents that choose profiles by name. `imported` is true, removes the `default = "default"` tautology, and reads naturally next to a second profile you add later. Existing configs with a `default` profile still compare as "already in simple-mcp", because setup reads whatever `default` points to.
6. **Literal env values become declared settings.** A non-secret literal env value (one the existing secret check already leaves literal, such as a port, `true`, or `localhost`) becomes `[servers.<name>.settings.<key>]` with `env = "<VAR>"` and `default = "<literal>"`, and the profile env references `${settings.<key>}`. Behavior is unchanged until you set the variable or override it at runtime. The key drops the server-name prefix (`TILT_PORT` on `tilt` → `port`). The variable is added to Codex's `env_vars` so a shell value reaches the gateway. Secret values still become `${VAR}` references, as before. Literal *args* stay literal: whether an arg is a value or a flag can't be told reliably, and a wrong split breaks the command.

## Consequences

- Rerunning setup on a config it wrote is a no-op: when comparing, it maps `${settings.<key>}` back to the setting's default.
- Still open (roadmap 1.4): agent-config diffs mix prose and JSON/TOML lines; `SIMPLE_MCP_HOME` isn't carried into agent entries; `add` can't rename a profile yet.
