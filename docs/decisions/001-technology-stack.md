# ADR 001: Technology stack and project constraints

**Status:** accepted direction; exact package versions and runtime compatibility to be validated during bootstrap.

## Context

We want a small, local MCP runtime/manager with a simple CLI and terminal UI. The first use case is runtime profile switching for Chrome MCP, with later team configuration sharing. Installation friction is a central product concern.

Many agent developers already use Node/npm (`npx` is a common MCP launch and skills installation workflow). This does not mean all MCP servers or users use npm: remote servers, native binaries, and `uvx` are common alternatives. The runtime must be language-independent on the upstream side.

## Decision

| Concern | Choice |
| --- | --- |
| Implementation | TypeScript, strict mode, ESM |
| Runtime | Node.js (24+ initial target for Vercel TUI; pin supported version in bootstrap) |
| MCP | Official TypeScript MCP SDK; verify supported protocol revisions and client/server transport APIs |
| Configuration | Zod, schema-derived types; JSON baseline |
| CLI | Citty, declarative typed commands and lazy loading |
| TUI and interactive prompts | Vercel Labs [tui](https://github.com/vercel-labs/tui), including `tui/prompt` |
| Testing | Vitest; deterministic MCP integration fixture; TUI headless tests |
| Distribution | npm/npx initially; optional prebuilt native artifacts only when validated |
| Native compilation | [scriptc](https://github.com/vercel-labs/scriptc) as a time-boxed experiment |
| Persistence | Versioned config files and local overrides, no database |

Use a single repository/package at first. Adopt a conventional Node/TypeScript toolchain, a single lockfile, and a minimal CI pipeline. Resolve the exact package manager, build command, lint/format tooling, and package versions in the bootstrap PR rather than inventing them in advance. npm-compatible distribution is required, but that does not constrain the package manager used to develop the project.

Use the upstream SDK rather than implementing JSON-RPC or MCP from scratch. Keep one core management layer consumed by the CLI/TUI, and keep protocol/UI concerns separated. Prefer standard Node APIs unless there is a concrete reason for a dependency.

## Rationale and alternatives

### Python vs TypeScript vs native language

Python (FastMCP, Pydantic, Typer, Textual) is an excellent prototyping stack and was initially considered. But asking developers to install a second tool manager just for an agent-related developer utility introduces avoidable onboarding friction. `uvx` is still a viable distribution path for Python tools; it is not inherently inferior.

Go or Rust would support standalone binaries and could also ship those binaries through npm. They would require more up-front effort in a less familiar language. The project is sufficiently small and I/O-oriented to make TypeScript practical, and beginning with it avoids a planned Python-to-native rewrite.

### CLI and TUI

Citty provides a compact, zero-runtime-dependency CLI builder with declarative typed arguments and lazy subcommands. Commander, Gunshi, and other libraries are valid alternatives; additional plugin architecture is not required.

Vercel TUI is intentionally chosen as an experiment for a simple terminal interface. It provides lists, tables, dialogs, inputs, focus and keyboard handling, prompts, and headless testing. It is pre-1.0, so pin the tested version and keep it behind a small UI boundary. Ink + Ink UI is a reasonable fallback if the experimental API becomes an impediment. Do not add Clack by default because `tui/prompt` covers the anticipated prompts.

### Native output

Native compilation would help install and startup footprint, especially inside micro-VMs. But scriptc covers a subset of JS/TS and Node APIs. Test compatibility with the actual MCP SDK, Zod, Citty, TUI, subprocess I/O, and IPC; do not assume it works. If it does not, ship the working Node package and revisit only when the value justifies the effort. Native compilation must not block the first release or cause an intentional rewrite.

### Naming

Repository and CLI working name: `simple-mcp`. An existing package uses this name on PyPI. The unscoped npm name `simple-mcp` is taken by an unrelated package. Decision (2026-12-31): publish as `@simple-mcp/simple-mcp` under the `simple-mcp` npm org, which is owned by the project, so the package is not tied to one maintainer. The CLI binary stays `simple-mcp`. Keep package/import naming separate from the gateway's logical server identifiers.

## Consequences

- Node.js is required for executing the initial npm distribution; users do not need a TypeScript compiler or development toolchain.
- An upstream may still require Node, Python, a browser, a native executable, or another runtime. Diagnose missing prerequisites rather than attempting to install an entire toolchain silently.
- The TUI should be loaded only when requested; measure cold start and idle RSS as part of dogfooding before optimizing package size.
- This is a single local service/CLI, not an enterprise gateway. Favor predictable semantics and small dependencies over distributed features.
- Validate every high-risk assumption in the roadmap's spike. Update this ADR when evidence warrants changing a choice.
