# Architecture

> **Update:** [ADR 003](decisions/003-gateway-with-tool-search.md) proposes a single gateway endpoint with tool search, lazy upstreams, and generated instructions. Where this document assumes one client-facing endpoint per logical server, ADR 003 takes precedence once accepted.

**Status:** proposed design; validate the protocol and process model in the initial spike before committing to public interfaces.

## Core abstraction

A **logical server** has a stable name and one active **profile**. Each profile describes how to connect to an upstream MCP server. Profiles can change the command, arguments, environment, transport, endpoint, working directory, or other launch settings without changing the logical name.

A profile is not a collection of unrelated MCP servers. Each logical server has its own independently switchable profiles.

```mermaid
flowchart LR
    A[Agent / MCP client] --> P[Stable MCP endpoint]
    P --> R[Logical server router]
    R --> H[Headless Chrome]
    R -. inactive .-> L[Desktop Chrome]
    R -. inactive .-> B[Remote Chrome]
    C[CLI] --> M[Local management interface]
    T[TUI] --> M
    M --> R
    F[Configuration files] --> M
```

The gateway is an MCP server to its clients and an MCP client to each upstream. The agent does not need to know how the selected upstream was launched. The gateway is not responsible for prompts, model inference, conversation history, or agent orchestration.

## Scope and boundaries

- **Configuration:** validate versioned server definitions and profiles; resolve per-installation settings and credential references.
- **Runtime:** initialize, monitor, replace, and shut down upstream connections and owned processes.
- **Proxy:** advertise the active upstream's supported protocol capabilities and route requests/responses using the stable logical server identity.
- **Management:** expose local status, configuration validation, and profile switching; no management tools available to the agent by default.
- **CLI and TUI:** separate views over the same management interface. UI logic must not own subprocesses or implement switching independently.

A single local runtime per workspace or installation is the proposed initial deployment model. Each isolated agent workspace can have its own runtime and config; there is no shared cross-tenant service. Do not assume a loopback address in a micro-VM refers to the host computer.

Prefer one stable endpoint per logical server (e.g. an HTTP route such as `/mcp/chrome`), rather than requiring a global aggregate namespace. A stdio entry point or bridge is useful for clients that need it. Decide the exact transport and process layout during the spike after testing real clients. In particular, a TUI must be able to manage a server already running for an agent without attaching to its stdio streams.

## Example configuration (illustrative, not finalized)

JSON is the proposed baseline because existing MCP configuration is JSON-centric and it adds no parsing dependency. A shared template contains definitions and safe default settings; local configuration can contain selected profiles and references to credentials. Consider YAML later if it provides enough value.

```json
{
  "schemaVersion": 1,
  "servers": {
    "chrome": {
      "defaultProfile": "headless",
      "profiles": {
        "headless": {
          "transport": "stdio",
          "command": "npx",
          "args": ["-y", "chrome-devtools-mcp@<pinned-version>", "--headless"]
        },
        "local-browser": {
          "transport": "stdio",
          "command": "npx",
          "args": ["-y", "chrome-devtools-mcp@<pinned-version>", "--auto-connect"]
        },
        "remote-browser": {
          "transport": "stdio",
          "command": "npx",
          "args": [
            "-y",
            "chrome-devtools-mcp@<pinned-version>",
            "--browser-url=http://127.0.0.1:9222"
          ]
        }
      }
    }
  }
}
```

Replace the version placeholder with a tested release. These are launch profiles for the same server type, not Chrome user-data profiles. Chrome's automatic connection has browser-version and remote-debugging prerequisites; see [the upstream configuration docs](https://developer.chrome.com/docs/devtools/agents/get-started/configuration/). A remote browser should be reached through an authorized private connection or tunnel, not a public unauthenticated debugging port. The loopback endpoint above could be the local end of such a tunnel.

Plan for standard stdio launch definitions and Streamable HTTP URLs; do not hardcode special handling for npm, Python, Chrome, or any single MCP server. A command may be a native binary, `npx`, `uvx`, or another executable that is installed in the workspace.

Investigate whether the [official MCP registry's server.json format](https://github.com/modelcontextprotocol/registry) can be imported or reused for server descriptions, launch arguments, and environment metadata. It does not replace the need for our per-server profile selection model.

## Runtime profile switching

A switch changes the target of future calls while preserving the client-facing logical server.

Proposed behavior:
1. Validate the requested profile and resolve inputs without exposing secrets.
2. Serialize switches for a logical server; publish a switching state.
3. Start and initialize a replacement upstream connection, check its capability/tool inventory, and keep the old connection available while doing so where possible.
4. Atomically publish the new routing target only when initialization succeeds; update the selected profile and notify interested management clients.
5. If supported and necessary, propagate tool inventory change notifications according to the negotiated MCP protocol revision and client capabilities.
6. Let calls already pinned to the previous connection complete within a bounded timeout, then close that connection and stop only the processes the runtime owns.
7. If the replacement cannot initialize, retain the previous usable target and report the failure. If a backend cannot coexist with its replacement (e.g. exclusive resources), fail clearly rather than silently promising atomic switching; a disruptive switch mode can be evaluated later.

New calls during preparation should still use the old usable target. Each call must be routed exactly once; never automatically retry a potentially side-effecting tool call on a different profile. Coordinate concurrent switches and shutdown, bound resource use, and cover cancellation and cleanup.

MCP tools/list and tools/call are the initial spike surface. Inventory changes, resources, prompts, logging, progress, sampling, elicitation, roots, authentication, and other protocol extensions require explicit support/relay decisions. Advertise only capabilities we actually implement and do not fabricate success for unsupported methods. Verify the SDK and target host behavior for the negotiated MCP revision; clients may cache tool schemas and refresh only at a turn boundary. Stable identity does not guarantee immediate tool-discovery refresh in every host.

### State and isolation

- **Durable:** server definitions, profile defaults, local selected-profile overrides; files with restrictive permissions and atomic writes. No database.
- **Ephemeral:** process handles, connection objects, observed health, per-server switch generations, in-flight call tracking, and session mappings.
- **Out of scope:** conversation state, browser/session migration, persistent request/response archives.

Do not reuse upstream connection or browser state across unrelated clients unless that sharing is explicitly intended. In the first spike, scope the runtime to a single workspace and a known client session; test isolation before claiming multi-client support. A profile switch is deliberately operator-controlled and workspace-scoped, not a silently global change across unrelated workspaces. Browser tabs, page IDs, handles, login state, and similar upstream objects are not portable across profiles. Notify the operator of the change, and require the agent to rediscover state.

## Interfaces

Initial CLI direction (commands are proposals):

| Command | Responsibility |
| --- | --- |
| `simple-mcp serve` | Run the local MCP proxy and management listener. |
| `simple-mcp list` | List logical servers and active profiles. |
| `simple-mcp profiles chrome` | List profiles for one server. |
| `simple-mcp switch chrome headless` | Request a runtime switch; return meaningful success/failure. |
| `simple-mcp status --json` | Machine-readable runtime health and selected profile. |
| `simple-mcp doctor` | Diagnose config, missing commands, permissions, and connectivity without launching untrusted commands. |
| `simple-mcp tui` | Human-facing server/profile management. |

Prefer a small local management IPC interface (Unix domain socket on Unix, evaluate named pipes or another local-only option on Windows later). The CLI and TUI are clients of this interface; an isolated agent harness can invoke the CLI without taking on this state or implementation. The spike may start simpler and define IPC only when the workflow requires it.

Distinguish selected configuration from observed connection state: disconnected, connecting, ready, switching, failed, shutting down. Return useful errors and status, but never include secret values. The CLI must support non-interactive operation; the TUI is optional for headless workflows.

## Security and trust

- Bind management endpoints only locally with OS access controls. Never expose a profile switch as an unrestricted network endpoint.
- Restrict access to the MCP endpoint itself to the intended client/workspace. Prefer local IPC or loopback with an appropriate trust/authentication boundary; loopback alone does not isolate users sharing a machine.
- Use argument arrays and direct process spawning; avoid shell evaluation. Treat server launch definitions as executable code.
- Keep authentication/credential references out of shared config values and redact sensitive inputs, headers, env values, and errors. Resolve secrets from explicitly approved sources at launch; do not persist or log their values. Protect config files containing local sensitive values.
- Profile switching can change privileges or data access. Keep management separate from agent-visible tools and require explicit operator authorization for sensitive configuration changes.
- Shared configuration import must be explicitly trusted before executing commands, with version pins and a reviewable diff. Repository-specific auto-discovery is a future feature, not permission to execute arbitrary repo contents.
- Do not build another sandbox: the environment's isolation and permissions are the security boundary for launched processes. Avoid inheriting unrelated credentials or host filesystem access into an upstream.
