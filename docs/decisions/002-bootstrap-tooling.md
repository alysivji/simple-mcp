# ADR 002: Bootstrap tooling

**Status:** accepted (milestone 0.1).

## Decisions

| Concern | Choice | Notes |
| --- | --- | --- |
| Node version | 24.16.0 in `.nvmrc`; `engines.node >=24` | Matches ADR 001's Node 24+ target. CI reads `.nvmrc`. |
| Package manager | npm 11 (`packageManager` field), `package-lock.json` | Ships with Node, so contributors need no extra tool. CI uses `npm ci`. |
| Compiler | TypeScript 7.1.2 (`tsc`), ESM, `module: nodenext` | Plain `tsc` emit, no bundler. Strict mode plus `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax`. |
| Lint and format | Biome 2.6.12 | One dev dependency covers both lint and format, instead of ESLint + Prettier. `docs/` is excluded so the prose isn't reformatted. |
| Tests | Vitest 5.1.2 | Tests live in `test/`. The CLI test builds the package and runs the compiled executable. |
| CLI | Citty 0.2.2 | Only `version` and `--help` exist for now. |
| `@types/node` | 24.x | Kept to the supported Node major, not the newest types. |

All versions are pinned exactly in `package.json`.

## Source layout

`src/cli/main.ts` (entry point, `bin: simple-mcp`) and `src/version.ts` (reads `package.json`). Other directories (`config/`, `runtime/`, `proxy/`, `tui/`) get created when a milestone needs them, per the roadmap.

## Deviations and open items

- The MCP SDK, Zod, and Vercel TUI are **not** installed yet. 0.1 doesn't use them, and AGENTS.md says to add dependencies only when a milestone needs them. They arrive with 0.2.
- The package is `"private": true` with the unscoped name `simple-mcp`, so it can't be published by accident. The license and npm namespace (for example `@alysivji/simple-mcp`) still need the maintainer to confirm them. That roadmap item stays open.
- TypeScript 7 (the native compiler) was the current release at bootstrap. If an SDK or tool turns out to be incompatible with it in 0.2, pin TypeScript 5.x and record the change here.
