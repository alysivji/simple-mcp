---
name: simple-mcp-release
description: Maintainer-only. Use when cutting a new simple-mcp release to npm (@simple-mcp/cli) — choosing the version bump, rehearsing in the sandbox, running the version-bump and release GitHub workflows, and checking the result. Not for people using simple-mcp.
---

# Releasing simple-mcp

`@simple-mcp/cli` is published to npm from GitHub Actions. Nobody runs `npm publish` from a laptop. The flow matches fhir-zod's: you run two workflows by hand, with a PR in between.

## One-time setup (already done unless a step fails)

- The npm org `simple-mcp` owns `@simple-mcp/cli`.
- These repository secrets are set:
  - `NPM_TOKEN`: an npm token that can publish to `@simple-mcp`
  - `APP_ID` and `APP_PRIVATE_KEY`: a GitHub App, so that CI runs on the version-bump PR. The default `GITHUB_TOKEN` doesn't trigger `pull_request` events.

## Steps

1. **Start from a green `main`.** Check that CI passed on the commit you want to ship.
2. **Pick the bump.** The project is pre-1.0, so use `minor` for anything users would notice (new commands, config changes, behavior changes) and `patch` for fixes. Breaking changes to `.simple-mcp/config.toml` or the gateway tool names should be called out in the release notes.
3. **Rehearse locally.** Use the `simple-mcp-sandbox` skill: `sandbox.sh up`, `sandbox.sh hello`, `sandbox.sh down`. That proves `npx -y @simple-mcp/cli` installs and serves from a registry, which CI's smoke test does not cover.
4. **Run the Prepare Version Bump workflow:**

   ```sh
   gh workflow run version-bump.yml -f bump_type=minor
   ```

   It opens a `chore: bump version to vX.Y.Z` PR. Let CI pass, then merge it.
5. **Run the Release workflow on `main`:**

   ```sh
   gh workflow run release.yml -f ref=main
   gh run watch "$(gh run list --workflow release.yml --limit 1 --json databaseId -q '.[0].databaseId')"
   ```

   It runs `npm run check`, `pack:check` and an `npx` smoke test, refuses to continue if the tag already exists, then tags `vX.Y.Z` and runs `npm publish --provenance --ignore-scripts`. If the publish fails, it deletes the tag. Finally, it creates the GitHub release with generated notes.
6. **Verify from a clean directory:**

   ```sh
   npm view @simple-mcp/cli version dist-tags
   cd "$(mktemp -d)" && npx -y @simple-mcp/cli@X.Y.Z version
   ```

   Then rerun `simple-mcp setup` (or `simple-mcp install <agent>`) on your own machine, so your agent entries pin the new version.

## If something goes wrong

- **The release workflow failed before publishing:** fix the problem on `main` and rerun it. The tag was either never created or was deleted.
- **The publish succeeded but a later step failed** (for example, `gh release create`): don't rerun the workflow, because the tag check will stop it. Create the GitHub release by hand with `gh release create vX.Y.Z --generate-notes`.
- **A bad version reached npm:** npm never allows a version number to be reused. Use `npm deprecate @simple-mcp/cli@X.Y.Z "reason"` and ship a patch. Only unpublish within 72 hours and as a last resort.
- **The tag already exists:** someone already released this version. Bump again instead of moving the tag.
