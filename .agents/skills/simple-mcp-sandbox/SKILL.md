---
name: simple-mcp-sandbox
description: Use before publishing simple-mcp to npm, or to check that the published package works the way users install it. Spins up a throwaway local npm registry (Verdaccio), publishes @simple-mcp/cli and a hello-world MCP server to it, and drives the gateway with plain npm/npx commands. Nothing touches the real npm registry, ~/.npmrc, or ~/.simple-mcp.
---

# simple-mcp release sandbox

Tests the package the way users get it, by name: `npx -y @simple-mcp/cli ...`. It doesn't use a repo path or a tarball path. Everything lives in one temp directory and is deleted by `down`.

## Commands (run from the repo root)

```sh
.agents/skills/simple-mcp-sandbox/sandbox.sh up       # temp dir, Verdaccio on 127.0.0.1:4873, publish both packages
.agents/skills/simple-mcp-sandbox/sandbox.sh hello    # end-to-end hello-world check (below)
.agents/skills/simple-mcp-sandbox/sandbox.sh publish  # after a code change: rebuild + republish the CLI
.agents/skills/simple-mcp-sandbox/sandbox.sh down     # stop Verdaccio, delete everything
```

To explore by hand after `up`, run `source "$(cat .simple-mcp-sandbox)/env.sh"`. That moves you into the sandbox's `work/` directory, where `npm` and `npx` resolve against the sandbox registry. Open a new shell to undo it.

## What `hello` checks

1. `npm view @simple-mcp/cli version`: the package is in the registry.
2. `npx -y @simple-mcp/cli version`, `check`, `index`: the bin entry, dependencies, and config loading all work from an installed copy.
3. Through `npx @modelcontextprotocol/inspector --cli ... npx -y @simple-mcp/cli serve`:
   - `search_tools` finds `hello.greet`
   - `call_tool hello.greet` returns `hello world from english`, so the upstream started lazily via `npx -y @sandbox/hello-mcp`
   - `use_profile hello pirate` switches the profile

`hello-mcp/` is a 15-line MCP server with one `greet` tool that echoes its profile name. `hello-config.toml` defines two profiles for it. Its `@sandbox` scope exists only in the sandbox registry and never gets published to npmjs.

## How isolation works

- `verdaccio.yaml` serves `@simple-mcp/*` and `@sandbox/*` **only** locally (no proxy), so a real published version can never shadow the one you just built. Everything else is proxied from npmjs.
- `env.sh` sets `NPM_CONFIG_USERCONFIG`, `NPM_CONFIG_REGISTRY`, `npm_config_cache` (a fresh npx cache), and `SIMPLE_MCP_HOME` / `_RUNTIME_DIR` / `_CACHE_DIR`.
- Each CLI publish gets a unique `0.0.0-sandbox.<timestamp>` version. Verdaccio refuses to republish a version, and npx caches by version.
- The script publishes a copy of the packed tarball with the version changed. It never edits the repo's `package.json`.

## Pitfalls already hit

- **Environment doesn't flow through.** simple-mcp deliberately does not pass the parent environment to upstreams, and the Inspector doesn't pass its environment to the server it starts. Without the explicit `env = {...}` in `hello-config.toml` and the `-e` flags in `sandbox.sh`, the inner `npx` queries registry.npmjs.org and returns a 404.
- **Start Verdaccio with `node .../verdaccio/bin/verdaccio`, not `npx verdaccio`.** With npx, `$!` is the npm wrapper, and killing it leaves the server running on :4873. Also redirect stdin/stdout, or the caller's pipe never closes and the script looks hung.
- **`( cd dir && cmd & echo $! > file )` runs `echo` in the original directory.** `&` backgrounds the whole `cd && cmd` list. Use absolute paths.
- **Verdaccio rejects made-up tokens even for `publish: $all`.** `up` creates a throwaway user via `PUT /-/user/org.couchdb.user:sandbox` and uses the token it returns.
- **`"private": true` in `package.json` blocks publishing.** The sandbox strips it from its copy and warns if it ever comes back.
- **npm 11 warns `"bin[...]" script name ... was invalid and removed` when the bin path starts with `./`.** The real fix is to write it as `dist/cli/main.js`. Despite the wording, it's only a path normalization, not a permissions problem: npm sets the executable bit on bin files at install time.
- If `simple-mcp` is already on your PATH (for example from `npm link`), `npx -y @simple-mcp/cli` still runs the sandbox package. Check that `version` prints the `0.0.0-sandbox.*` version.

## The real release (after the sandbox passes)

This works the same way as fhir-zod: two manually run GitHub Actions workflows.

1. Run **Prepare Version Bump** (`version-bump.yml`) and choose patch, minor, or major. It opens a PR that bumps `package.json`. It needs the `APP_ID` and `APP_PRIVATE_KEY` secrets so CI runs on that PR.
2. Merge the PR, then run **Release** (`release.yml`) on `main`. It runs `npm run check` and `pack:check`, smoke-tests the package through `npx`, tags `v<version>`, and runs `npm publish --provenance` (needs the `NPM_TOKEN` secret). If the publish fails, it deletes the tag again. Finally, it creates the GitHub release.
