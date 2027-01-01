# Agent instructions

## Project context

Read [README.md](README.md), [docs/architecture.md](docs/architecture.md), and [docs/roadmap.md](docs/roadmap.md) before implementation. [docs/decisions/001-technology-stack.md](docs/decisions/001-technology-stack.md) captures the selected stack and rationale; [docs/research.md](docs/research.md) captures prior art.

This is a local-first developer utility, not an agent platform. Its job is to make MCP simple. It is a small local gateway: one MCP entry per agent, tool discovery through search, lazily started upstreams, generated instructions, and runtime profile switching behind stable tool identities (see [ADR 003](docs/decisions/003-gateway-with-tool-search.md)). The first real user workflow is switching Chrome DevTools MCP between headless, desktop, and remote configurations. It must be independently usable without any particular agent harness.

## Software Design Principles

- Start with the simplest solution. Introduce structure when a concrete limitation justifies it.
- Prefer established computer science concepts and design patterns over bespoke abstractions.
- Use domain terminology. Names should communicate what something represents, not merely how it is implemented.
- Favor high cohesion, low coupling, and explicit ownership of state and resources.
- Use classes to encapsulate long-lived entities with identity, state, behavior, and lifecycle. Use pure functions for deterministic transformations and decisions.
- Favor composition over inheritance.
- Separate decision-making from side effects using Functional Core, Imperative Shell where appropriate.
- Encapsulate implementation mechanisms behind meaningful interfaces. A reader should not need to understand a library to understand the domain model.
- Make invalid states difficult to represent and invalid transitions explicit.
- Treat tests as behavioral contracts, especially during refactoring and language migrations.
- Do not introduce abstractions without a clear benefit. Optimize for understandability by both humans and agents.

## Engineering conventions

- Prefer small, reviewable PRs. Follow the ordered roadmap and do not implement later phases opportunistically.
- Use TypeScript with strict type checking and Node.js. Start with the official MCP SDK, Zod, Citty, Vercel Labs TUI, and Vitest; only add dependencies when justified by the milestone.
- Keep runtime, MCP protocol adapter, management transport, CLI, TUI, and configuration concerns separate. CLI and TUI call the same management operations. The MCP request handler never depends on the TUI.
- Avoid frameworks and deep class hierarchies; use pure functions for stateless logic and explicit classes for long-lived stateful entities. Add abstractions only when exercised by a real use case.
- Define and validate configuration and external management inputs at runtime. Derive types from schemas where practical.
- Do not invent a database, distributed coordination layer, HTTP application framework, container runtime, or plugin system for this project.
- Keep dependencies and startup overhead small. Lazy-load interactive rendering; keep native compilation exploratory and do not introduce a second implementation.
- Every interactive management action should eventually have a non-interactive CLI equivalent. Machine-readable status should be available without prompts or color escape sequences.
- Repo `.simple-mcp/config.toml` files are trusted by opening the repo ([ADR 005](docs/decisions/005-global-and-repo-config.md)): opening an agent in a cloned repo can run its configured commands without an approval prompt, including after a `git pull`. Keep this accepted risk documented plainly in `README.md`.
- Keep secrets out of committed files, diagnostics, default logs, and error payloads. Avoid inheriting an entire parent environment into an upstream process by default. Bind management interfaces locally; agent-callable profile switching must respect per-profile `agentSelectable` policy (ADR 003).
- Never print diagnostics or TUI output to the stdout stream of a stdio MCP transport.
- Long-lived stateful runtime components are actors ([ADR 004](docs/decisions/004-actor-supervisor.md)). State changes only in a pure `step(state, msg) → [state, effects]`; I/O runs as effects that report back as messages. Fix an ordering bug by adding a transition and a message-sequence test, not a guard around an `await`. Effect is used only in the runtime layer (`src/proxy/mcp-server-actor.ts`); keep the core and the rest of the code library-free.

## Testing and workflow

- For local setup, running fixtures and Chrome, flaky-test hunting, and the harness/PR workflow, read [.agents/skills/simple-mcp-local-dev/SKILL.md](.agents/skills/simple-mcp-local-dev/SKILL.md). It records pitfalls already hit in this repo. Add new ones there when you solve them. Skills live in `.agents/skills/<name>/SKILL.md`, which is tool-neutral. `.claude/skills` is a symlink to it so Claude Code discovers them too. Add new skills under `.agents/skills/`.
- Keep [docs/architecture.md](docs/architecture.md) and its Mermaid diagrams in sync with the code.

- Prefer behavior-driven unit tests and deterministic integration fixtures for realistic boundaries over extensive mocks and brittle implementation assertions.
- Cover configuration rejection, tool routing, connection failures, profile-switch rollback, concurrent switches, in-flight calls, process cleanup, and workspace/session isolation.
- Automated tests must not rely on external services, real credentials, a running personal browser, or downloading packages on every run. Add clearly documented opt-in real-browser smoke tests.
- Pin the tested Node and dependency versions, commit the package-manager lockfile, and use reproducible CI installs. Select exact versions and scripts during bootstrap; do not assume a dependency supports an MCP revision or native compilation without checking.
- Before opening a code PR, run the repository's formatting/lint, typecheck, build, and test commands once established; report anything that could not be run.
- Keep the roadmap and decisions accurate. Record the results of spikes and any changed decisions, with evidence and rationale.
- Do not add GitHub issues for the backlog yet. Work from the Markdown roadmap and use the next incomplete milestone as the default scope.

## First coding-agent task

Complete the bootstrap and bounded feasibility spike in [docs/roadmap.md](docs/roadmap.md). Focus on proving a minimal MCP-to-MCP proxy and runtime switching with a deterministic fixture, then try Chrome when possible. Write down observed client compatibility and any limitations before building the full management or UI layer.
