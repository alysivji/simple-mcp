# 0.2 spike notes (in progress)

## What exists

- `src/config/config.ts`: Zod schema (`version: 1`, `servers.<name>.default`, `profiles.<name>.{command,args,env}`). The config path comes from `--config`, then `$SIMPLE_MCP_CONFIG`, then `./simple-mcp.json`.
- `src/proxy/proxy.ts`: a low-level SDK `Server` that forwards `tools/list` and `tools/call` to one upstream SDK `Client` over stdio.
  - A switch connects the new upstream first. If that fails, the old one stays active.
  - Switches run one at a time.
  - A call stays on the upstream it started on. A retired upstream is closed once its in-flight calls drain.
  - The client gets `notifications/tools/list_changed` after every switch.
- `src/runtime/control.ts`: the management channel, newline-delimited JSON over a Unix socket at `~/.simple-mcp/run/<server>.sock`. The directory is mode 0700. This channel is not an MCP tool.
- The upstream environment is the SDK's safe default environment plus the profile's `env`. The parent environment is not inherited wholesale.
- `test/switch.test.ts`: end-to-end against the built CLI and the fixture server (`test/fixtures/profile-server.ts`, run with Node's native TS stripping). It covers:
  - a switch without reconnecting the client
  - the list_changed notification
  - failed-start and unknown-profile rollback
  - an in-flight call pinned to the old profile

## Observed: Chrome DevTools MCP 1.17.0, macOS, Chrome 159, SDK 1.32.3

Run manually, not in CI:
- `headless` (`--headless --isolated`): 38 tools; `new_page` + `list_pages` worked.
- `switch chrome my-chrome` (`--autoConnect`) succeeded mid-session, and the same client connection then listed the real browser's tabs.
- Switching back to `headless` gives a fresh browser. No tab state transfers, which is expected.
- No orphaned `chrome-devtools-mcp` processes were left after the client disconnected.

## Limitations and open questions

- With `--autoConnect`, the upstream initializes even if Chrome isn't reachable, so a "successful" switch can still fail on the first tool call. A post-switch health probe may be worth adding.
- One logical server per `serve` process. Multiple servers, HTTP upstreams, resources, and prompts are not proxied yet.
- Each agent session that spawns `serve` gets its own upstream. A second `serve` of the same server name is rejected because the socket is in use.
- Not yet tested: how Claude Code and Codex react to `tools/list_changed` when the tool sets differ (roadmap 0.2 item).
- chrome-devtools-mcp warns that the proxy doesn't negotiate MCP roots. Its file tools are restricted to the temp dir.
