#!/usr/bin/env bash
# Release sandbox for simple-mcp. See SKILL.md.
#   sandbox.sh up        create sandbox, start Verdaccio, publish both packages
#   sandbox.sh publish   rebuild and republish @simple-mcp/cli into the running sandbox
#   sandbox.sh hello     run the hello-world check through npx (needs `up` first)
#   sandbox.sh down      stop Verdaccio and delete the sandbox
# To poke around by hand after `up`:  source "$(cat .simple-mcp-sandbox)/env.sh"
set -euo pipefail

SKILL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$SKILL_DIR/../../.." && pwd)"
STATE_FILE="$REPO/.simple-mcp-sandbox"   # gitignored; remembers the sandbox path
VERDACCIO="verdaccio@7.2.1"
INSPECTOR="@modelcontextprotocol/inspector@2.21.0"
REGISTRY="http://127.0.0.1:4873/"

sandbox_dir() {
  [[ -f "$STATE_FILE" ]] || { echo "no sandbox; run: $0 up" >&2; exit 1; }
  cat "$STATE_FILE"
}

publish_cli() {
  local S="$1" ver
  ( cd "$REPO" && npm run build --silent )
  # Unique prerelease per publish: Verdaccio refuses to republish a version, and npx caches by version.
  ver="0.0.0-sandbox.$(date +%s)"
  rm -rf "$S/pkg" && mkdir -p "$S/pkg"
  ( cd "$REPO" && npm pack --silent --pack-destination "$S/pkg" >/dev/null )
  tar -xzf "$S"/pkg/*.tgz -C "$S/pkg"
  cd "$S/pkg/package"
  npm pkg set version="$ver"
  if [[ "$(npm pkg get private)" == "true" ]]; then
    echo "warning: package.json has \"private\": true; a real npm publish will refuse it" >&2
    npm pkg delete private
  fi
  NPM_CONFIG_USERCONFIG="$S/.npmrc" npm publish --registry "$REGISTRY" --tag latest --ignore-scripts --loglevel error
  cd - >/dev/null
  echo "published @simple-mcp/cli@$ver"
}

case "${1:-}" in
  up)
    [[ -f "$STATE_FILE" ]] && { echo "sandbox already exists at $(cat "$STATE_FILE"); run: $0 down" >&2; exit 1; }
    if lsof -iTCP:4873 -sTCP:LISTEN >/dev/null 2>&1; then echo "port 4873 is in use" >&2; exit 1; fi
    S="$(mktemp -d /tmp/smcp-sbx.XXXX)"   # short path: macOS socket paths max ~104 bytes
    echo "$S" > "$STATE_FILE"
    mkdir -p "$S"/{registry,home,work,npm-cache}
    cp "$SKILL_DIR/verdaccio.yaml" "$S/registry/config.yaml"
    npm install --silent --no-save --prefix "$S/tools" "$VERDACCIO" >/dev/null
    # Start Verdaccio directly (not via npx) so $! is the server itself and `down` can stop it.
    nohup node "$S/tools/node_modules/verdaccio/bin/verdaccio" --config "$S/registry/config.yaml" \
      </dev/null >"$S/registry/verdaccio.out" 2>&1 &
    echo $! > "$S/registry/verdaccio.pid"
    for _ in $(seq 60); do curl -sf "$REGISTRY-/ping" >/dev/null && break; sleep 1; done
    curl -sf "$REGISTRY-/ping" >/dev/null || { echo "Verdaccio did not start; see $S/registry/verdaccio.out" >&2; exit 1; }
    # Throwaway local user; Verdaccio hands back a token for it.
    token="$(curl -sf -X PUT -H 'content-type: application/json' \
      -d '{"name":"sandbox","password":"sandbox"}' "$REGISTRY-/user/org.couchdb.user:sandbox" \
      | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>console.log(JSON.parse(d).token))')"
    printf 'registry=%s\n//127.0.0.1:4873/:_authToken=%s\n' "$REGISTRY" "$token" > "$S/.npmrc"
    cat > "$S/env.sh" <<ENV
# Points npm, npx and simple-mcp at the sandbox only. Open a new shell to undo.
export SANDBOX="$S"
export NPM_CONFIG_USERCONFIG="$S/.npmrc"
export NPM_CONFIG_REGISTRY="$REGISTRY"
export npm_config_cache="$S/npm-cache"
export SIMPLE_MCP_HOME="$S/home"
export SIMPLE_MCP_RUNTIME_DIR="$S/home/run"
export SIMPLE_MCP_CACHE_DIR="$S/home/cache"
cd "$S/work"
ENV
    ( cd "$SKILL_DIR/hello-mcp" && NPM_CONFIG_USERCONFIG="$S/.npmrc" npm publish --registry "$REGISTRY" --loglevel error )
    echo "published @sandbox/hello-mcp@0.0.0"
    publish_cli "$S"
    echo "ready. next: $0 hello"
    ;;
  publish) publish_cli "$(sandbox_dir)" ;;
  hello)
    S="$(sandbox_dir)"
    # shellcheck source=/dev/null
    source "$S/env.sh"
    rm -rf .simple-mcp && mkdir .simple-mcp
    # simple-mcp does not pass the parent environment to upstreams, so each profile is told about the sandbox registry.
    sed "s#@SANDBOX@#$S#g; s#@REGISTRY@#$REGISTRY#g" "$SKILL_DIR/hello-config.toml" > .simple-mcp/config.toml
    hash -r
    if [[ "$(command -v simple-mcp || true)" != "" ]]; then
      echo "note: a simple-mcp is on PATH ($(command -v simple-mcp)); npx should still use the sandbox package" >&2
    fi
    echo "== npm view";      npm view @simple-mcp/cli version
    echo "== version";       npx -y @simple-mcp/cli version
    echo "== check";         npx -y @simple-mcp/cli check
    echo "== index";         npx -y @simple-mcp/cli index
    # The Inspector does not pass the parent environment to the server it starts, so forward the sandbox vars.
    I=(npx -y "$INSPECTOR" --cli)
    for v in NPM_CONFIG_USERCONFIG NPM_CONFIG_REGISTRY npm_config_cache SIMPLE_MCP_HOME SIMPLE_MCP_RUNTIME_DIR SIMPLE_MCP_CACHE_DIR; do
      I+=(-e "$v=${!v}")
    done
    I+=(npx -y @simple-mcp/cli serve)
    call() { "${I[@]}" --method tools/call --tool-name "$@"; }
    echo "== search_tools";  call search_tools --tool-arg query=greet | grep -o 'hello\.greet' | sort -u
    echo "== greet";         call call_tool --tool-arg name=hello.greet --tool-arg 'arguments={"name":"world"}' | grep -o '"text": "[^"]*"'
    echo "== pirate";        call use_profile --tool-arg server=hello --tool-arg profile=pirate | grep -o '"text": "[^"]*"' | head -1
    ;;
  down)
    S="$(sandbox_dir)"
    if [[ -f "$S/registry/verdaccio.pid" ]]; then kill "$(cat "$S/registry/verdaccio.pid")" 2>/dev/null || true; fi
    rm -rf "$S" "$STATE_FILE"
    echo "removed $S"
    ;;
  *) sed -n '2,7p' "$0"; exit 1 ;;
esac
