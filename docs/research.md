# Research and references

Notes from project discovery (December 2026). These are pointers to prior art and documentation, not a benchmark or competitive feature audit. No competitor was installed or tested during planning.

## Similar projects

| Project | Relevant capabilities | What to investigate |
| --- | --- | --- |
| [mcpmu](https://github.com/Bigsy/mcpmu) | Go MCP multiplexer, TUI, configuration hot reload, upstream isolation options, tool compression | Can it switch a single server's launch arguments while keeping the same logical identity? |
| [MCP Server Manager](https://github.com/sardine-ai/mcp-server-manager) | CLI/TUI, daemon, gateway and profiles grouping servers | Whether its profiles can express this independent per-server workflow and hot switch an active client. |
| [MCPJungle](https://github.com/mcpjungle/MCPJungle) | Self-hosted gateway, CLI/API, tool groups, stdio/HTTP | Whether its service/database model is worthwhile for a local workspace. |
| [MCPHub](https://github.com/samanhappy/mcphub) | Hot-swappable server config, grouping, smart routing/web UI | Runtime lifecycle semantics and minimal deployment. |
| [MetaMCP](https://github.com/metatool-ai/metamcp) | Dynamic aggregation, namespaces and middleware | Configuration model and selection semantics. |
| [Supergateway](https://github.com/supercorp-ai/supergateway) | Transport bridging and server aggregation | Small proxy architecture and process sharing. |
| [ContextSwitcher](https://github.com/t3ta/contextswitcher) | Explicit dynamic configuration switching | Behavior when replacing upstreams and preserving stable names. |
| [Docker MCP Gateway](https://github.com/docker/mcp-gateway) | Dynamic server management, profiles, container lifecycle | Useful prior art; GitHub marked the repository archived on 2026-12-17. This does not by itself establish that Docker MCP Toolkit ends. Not a chosen dependency. |

Existing projects can solve overlapping requirements; novelty is not a project requirement. The narrow target is an uncomplicated, local, independently configurable runtime that is pleasant to operate and can be integrated into another harness.

## Protocol and client interfaces

- [MCP specification](https://modelcontextprotocol.io/specification/) — capability negotiation, lifecycle, tools, resources, transport and notifications. Confirm the actual revision used by each client and the official SDK. In older revisions, tools/list changes can be announced with `notifications/tools/list_changed`; newer revisions have subscription semantics. Verify what is supported rather than relying on a notification alone.
- [Official TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk) — implement both sides of the proxy with documented server/client primitives.
- [Codex App Server](https://github.com/openai/codex/tree/main/codex-rs/app-server) — native MCP configuration reload is possible in some integration surfaces, with refresh timing and scope caveats. We want the upstream indirection to work without a provider-specific reload.
- [Claude Code MCP docs](https://code.claude.com/docs/en/mcp) — configuration, dynamic tool updates, connection handling.
- [Chrome DevTools MCP](https://github.com/ChromeDevTools/chrome-devtools-mcp) and [configuration reference](https://developer.chrome.com/docs/devtools/agents/get-started/configuration/) — headless, browser URL, and local auto-connect options. Check tested release and local/remote browser prerequisites during the spike.
- [Playwright MCP](https://github.com/microsoft/playwright-mcp) — alternative browser-server test target later.

## Installation, discovery, configuration

- [Official MCP Registry](https://github.com/modelcontextprotocol/registry) — searchable metadata for server discovery, publishing, and package configuration; not a package host or guarantee a server is safe.
- [GitHub MCP registry](https://github.com/mcp), [PulseMCP](https://www.pulsemcp.com/servers/), client plugin catalogs and project READMEs — common discovery surfaces.
- [MCP registry package types](https://modelcontextprotocol.io/registry/package-types) — npm, PyPI, OCI and other mechanisms; remote endpoints may require no local executable.
- [Vercel skills CLI](https://github.com/vercel-labs/skills) — example of a familiar npx-based agent developer onboarding flow. npm is a convenient front door, not a universal requirement.
- [Codex CLI](https://github.com/openai/codex) — precedent for distributing a native executable through npm as well as standalone releases. An implementation language need not dictate its release channel.
- [uv tools](https://docs.astral.sh/uv/concepts/tools/) — valid alternative installation experience for Python-based tools. We chose npm for this project's initial audience.

Investigate importing standard server metadata rather than inventing a second full registry schema. Separate server definitions/configuration from local selected runtime state.

## Implementation tools

- [Citty](https://github.com/unjs/citty) — CLI commands, typed arguments, lazy command loading.
- [Zod](https://zod.dev/) — config and external input schemas.
- [Vercel Labs TUI](https://github.com/vercel-labs/tui) — small interactive UI and prompts, headless testing. [Documentation](https://tui-sdk.dev/docs/).
- [scriptc](https://scriptc.dev/docs) — experimental TypeScript-to-native compiler with a limited Node/API subset. Validate actual compatibility.
- [Vitest](https://vitest.dev/) — unit and integration tests.

## Open questions

1. Which transport gives the simplest stable endpoint across the two target clients? How does local management connect to the running proxy?
2. Can we keep a downstream client connected while switching an upstream whose tool inventory changes? At what point does each host refresh its tool definitions?
3. What protocol features does a transparent proxy need beyond tools for safe real use, and in what priority order?
4. How should downstream sessions map to stateful upstream sessions, especially for browser automation and multiple concurrent agents?
5. Can a replacement always start before the previous instance stops (exclusive resources, browser lifecycle ownership)? What limits require explicit disruptive-switch handling?
6. Which configuration metadata can be adopted from the official registry, and what is the simplest local file layout?
7. How large are install artifacts and idle resource costs with and without the TUI? Does scriptc work with the chosen dependencies on the target platforms?
8. Which setup paths need to exist for real developers, and how do we keep client changes idempotent and reversible?

Resolve these through bounded experiments, not speculative infrastructure.
