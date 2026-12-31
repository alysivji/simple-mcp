# ADR 006: OAuth browser login for remote MCP servers

**Status:** proposed.

## Context

`simple-mcp` supports remote MCP servers over Streamable HTTP with static header authentication. Some hosted MCP servers (such as Sentry) use OAuth 2.1 browser login with Dynamic Client Registration (DCR) and PKCE, and users want to log in once and use the server from every agent (Claude Code, Codex, `agy`).

This ADR settles the design of OAuth browser login before any OAuth code is written in `src/`.

### Already decided

- `simple-mcp` starts the OAuth login itself, from `simple-mcp add` (in a terminal) or the first tool call that needs it. `simple-mcp login <server>` is the manual fallback.
- A tool call that needs login returns promptly instead of blocking, telling the agent that login is waiting and to try again afterwards.
- Background tool-catalog indexing never opens a browser.
- One login is shared by all agents.
- Use the pinned `@modelcontextprotocol/sdk` (`1.32.3`) OAuth implementation rather than writing a custom OAuth client.
- Stored tokens are tied to the server's URL, so editing the URL cannot send tokens to a different host.
- If a profile sets an `Authorization` header, `simple-mcp` uses that header and never starts OAuth.
- Support servers with Dynamic Client Registration first. Servers that require a pre-registered OAuth app (such as GitHub) keep using header auth, with pre-registered OAuth apps noted as a later option.

### Out of scope

- Non-interactive OAuth grants (such as `client_credentials` for CI).
- Reusing or importing logins stored by Claude Code, Codex, or `agy`.
- Legacy SSE transport.

## SDK 1.32.3 OAuth analysis

All references below are to `@modelcontextprotocol/sdk` version `1.32.3` (`dist/esm/client/auth.js`, `dist/esm/client/auth.d.ts`, and `dist/esm/client/streamableHttp.js`).

### What the SDK handles

- **Transport integration (`client/streamableHttp.js`, `StreamableHTTPClientTransport`):**
  - `_commonHeaders()` calls `authProvider.tokens()` and attaches `Authorization: Bearer <access_token>`.
  - On HTTP `401` in `send()` (and `_startOrAuthSse()`), the transport parses `WWW-Authenticate` via `extractWWWAuthenticateParams()` (`client/auth.js`) and calls `auth(this._authProvider, { serverUrl, resourceMetadataUrl, scope, fetchFn: this._fetchWithInit })`. If `auth()` returns `'REDIRECT'`, `send()` throws `UnauthorizedError` immediately without blocking.
  - On HTTP `403` with `error="insufficient_scope"` in `send()`, the transport calls `auth()` with the requested `scope` (at most once per distinct `WWW-Authenticate` header, guarded by `_lastUpscopingHeader`).
  - `finishAuth(authorizationCode)` calls `auth(this._authProvider, { serverUrl, authorizationCode, ... })` to exchange the authorization code for tokens.
- **Discovery (`client/auth.js`):**
  - `discoverOAuthServerInfo()` combines RFC 9728 Protected Resource Metadata (`discoverOAuthProtectedResourceMetadata()`) with RFC 8414 / OIDC Authorization Server Metadata (`discoverAuthorizationServerMetadata()` and `buildDiscoveryUrls()`).
- **Issuer binding and resource indicators (`client/auth.js`):**
  - `authInternal()` stamps `issuer` (the discovered `authorizationServerUrl`) on saved client information and tokens, and filters loaded credentials with `discardIfIssuerMismatch()`.
  - `selectResourceURL()` validates the RFC 8707 `resource` indicator against `serverUrl`.
- **Dynamic Client Registration and PKCE (`client/auth.js`):**
  - `registerClient()` implements RFC 7591 DCR (with SEP-835 scope selection).
  - `startAuthorization()` generates a PKCE `S256` challenge (`pkce-challenge`) and builds the authorization URL with `state`, `scope`, and `resource`.
- **Token exchange and refresh (`client/auth.js`):**
  - `exchangeAuthorization()` exchanges an authorization code using `prepareAuthorizationCodeRequest()` and `executeTokenRequest()` (automatically selecting `client_secret_basic`, `client_secret_post`, or `none` via `selectClientAuthMethod()`).
  - `refreshAuthorization()` exchanges a `refresh_token` and preserves the original `refresh_token` if the server does not return a new one.

### Three SDK behaviors `simple-mcp` must work around

1. **No cross-process locking on refresh (`client/auth.js`, `auth` / `authInternal`):** If two `simple-mcp serve` processes (A and B) hold the same expired access token and rotating refresh token `R1` and both hit `401`, both call `refreshAuthorization(..., { refreshToken: R1 })` concurrently. Process A succeeds and saves `(A2, R2)`. Process B fails with `invalid_grant` (`InvalidGrantError`), and `auth()` calls `provider.invalidateCredentials('tokens')` — **deleting Process A's newly saved `(A2, R2)`** — then retries `authInternal()` and opens a browser. Some servers also revoke `R2` on reuse of `R1`.
2. **Transient refresh errors trigger a browser login (`client/auth.js`, `authInternal`):** In `authInternal()`, if `refreshAuthorization()` throws a non-`OAuthError` (such as a network error or timeout) or `ServerError` (HTTP 5xx), the `catch` block swallows it and falls through to `startAuthorization()`, opening a browser during a brief outage.
3. **Profile headers leak to the authorization server (`client/streamableHttp.js`, lines 33, 57, 288, 340):** `StreamableHTTPClientTransport` constructs `this._fetchWithInit = createFetchWithInit(opts?.fetch, opts?.requestInit)` and passes `fetchFn: this._fetchWithInit` to `auth()`. Any custom headers configured on the profile (`requestInit.headers`) are therefore forwarded to the authorization server's discovery, registration, and token endpoints — even when those endpoints are on a different origin.

### What `simple-mcp` must supply

- **OAuth `fetch` wrapper and coordinator** calling the SDK's exported functions (`extractWWWAuthenticateParams`, `discoverOAuthServerInfo`, `selectResourceURL`, `registerClient`, `startAuthorization`, `exchangeAuthorization`, `refreshAuthorization`) under our cross-process lock, with a clean `fetch` (no profile headers) for authorization-server requests.
- **Persistent `0600` storage** for tokens, client registration (with saved callback port), discovery cache, short-lived PKCE/state, and on-disk cooldowns.
- **CSRF `state` and RFC 9207 `iss` verification** on the callback.
- **Localhost callback HTTP server** (`node:http` bound to `127.0.0.1`).
- **Safe browser launch** (and SSH/headless fallback).
- **CLI commands** (`simple-mcp login <server>`, `simple-mcp logout <server>`, plus `add`, `check`, and `status` integration).
- **Secret redaction** for tokens, codes, verifiers, and client secrets.

## Decisions

### 1. Storage: `0600` files under `~/.simple-mcp/` vs. system keychain

**Recommendation:** Store OAuth state in `0600` JSON files inside `~/.simple-mcp/auth/` (directory mode `0700`), written atomically via the existing `safe-write.ts` pattern (temp file created with `0600`, then `rename`).

**Alternatives considered:**
- *System keychain (macOS Keychain, Linux `libsecret`, Windows Credential Manager):* Stronger at-rest protection against other processes running as the same user, but requires native dependencies or platform-specific CLI wrappers and breaks in headless Linux / SSH sessions without a D-Bus keyring daemon.
- *Single monolithic `~/.simple-mcp/auth.json` file:* Concurrent logins or refreshes for different servers would contend on the same file.

**Rationale:**
- Zero new dependencies and no native code, matching `AGENTS.md` constraints.
- Consistent with `0600` `.env` files (`src/config/env-file.ts` and `src/config/safe-write.ts`).
- Works identically on macOS, Linux, Windows, and headless SSH machines.

#### Storage layout and logout

Each login key is derived from the normalized server URL (lowercase scheme and host, default port stripped, trailing slash normalized; plus optional `authAccount`, see Decision 6) and hashed to a filename-safe SHA-256 hex prefix:

```text
~/.simple-mcp/auth/                        # mode 0700
  <key>.json                               # mode 0600: persistent OAuth record
  <key>.pending.json                       # mode 0600: short-lived PKCE/state during login
  <key>.lock                               # mode 0600: cross-process lockfile
```

- **`<key>.json`** stores:
  - `serverUrl`: normalized URL (for inspection in `check`/`status` without leaking secrets).
  - `authAccount`: optional account label if configured.
  - `tokens`: `OAuthTokens` (including `issuer`, `access_token`, `refresh_token`, `expires_in`, `scope`) plus `obtainedAt` (ISO timestamp).
  - `clientInformation`: `OAuthClientInformationMixed` (including `issuer`, `client_id`, `client_secret`) plus `callbackPort` (the localhost port registered in `redirect_uris`, see Callback port reuse below).
  - `discoveryState`: `OAuthDiscoveryState` (`authorizationServerUrl`, `resourceMetadataUrl`, `resourceMetadata`, `authorizationServerMetadata`).
  - `cooldownUntil`: optional ISO timestamp set on disk when a login is abandoned or denied (see Decision 4).
- **`<key>.pending.json`** stores short-lived login state (`codeVerifier`, `state`, `redirectUri`, `authorizationUrl`, `expectedIssuer`, `createdAt`, `pid`, `port`). It is deleted immediately after code exchange, on timeout, or on logout.
- **Logout (`simple-mcp logout <server> [--profile <name>]`):** Resolves the server's active (or specified) profile URL and `authAccount`, computes `<key>`, and deletes `<key>.json`, `<key>.pending.json`, and any stale `<key>.lock`. `simple-mcp check` and `status` read only non-secret metadata (`serverUrl`, `obtainedAt`, whether tokens exist) without making network requests.

#### Callback port and client registration

RFC 7591 Dynamic Client Registration fixes `redirect_uris` when the client is registered. If each login picked a new ephemeral port, a later re-login (for example after a refresh token expires) could be rejected by authorization servers that compare the loopback port strictly.

- Save `callbackPort` alongside `clientInformation` in `<key>.json`.
- On a subsequent login, try to bind `127.0.0.1:<callbackPort>` first (unless the user explicitly passed `--port <otherPort>`).
- If `<callbackPort>` is unavailable (`EADDRINUSE`) or `--port` specifies a different port, bind the new port, discard the old `clientInformation`, and call `registerClient()` again with the new `redirect_uri`, saving the updated `clientInformation` and `callbackPort`.

### 2. Trigger: automatic on 401 vs. explicit `auth = "oauth"`

**Recommendation:** Trigger OAuth automatically when a remote profile without credential headers receives HTTP `401` (with OAuth discovery succeeding). Do **not** require `auth = "oauth"` in `config.toml`.

**Alternatives considered:**
- *Require `auth = "oauth"` on the profile:* Avoids a discovery probe on non-OAuth 401s, but adds boilerplate that Sentry, Claude Code, and Codex do not require and contradicts the brief's example (`url = "https://mcp.sentry.dev/mcp"`).

**Rationale:**
- Zero-config UX for hosted OAuth servers: adding a URL is enough.
- **Non-OAuth credential headers:** Not only `Authorization`, but also any profile that sets another credential header (such as `X-Api-Key`, `Api-Key`, `X-Auth-Token`, any header matching `/(^|-)(auth|token|key|secret)$/i`, or any header whose value comes from a `secret = true` setting) disables automatic OAuth on `401` and returns the normal Phase 1 `"401 Unauthorized — check your headers"` error.
- If a profile with no credential headers receives `401` and RFC 9728 / RFC 8414 discovery fails or does not advertise Dynamic Client Registration (e.g., GitHub), `simple-mcp` does not open a browser and returns a clear error pointing to header authentication.

### 3. How an agent reaches the login and indexes tools afterwards

A server that has never been logged in has no cached tool list, so `search_tools` initially finds no tools for it. To prevent a dead end while ensuring background indexing and broad searches never unexpectedly open a browser:

- **Background indexing:** Never opens a browser. When indexing hits `401` on a profile with no stored tokens, it marks the profile `needsLogin` and stops.
- **`search_tools`:** Never opens a browser. Returns a `needsLogin` array alongside `results` listing each unauthenticated server/profile with a clear action hint: `"Server '<name>' requires OAuth login before its tools can be indexed. Call use_profile(server='<name>', profile='<profile>') to start browser login (or ask the user to run 'simple-mcp login <name>')."`
- **`describe_tool`:** Never opens a browser. If the target server needs login, returns the same actionable error.
- **`use_profile` and `call_tool`:** Either tool may start the OAuth login (for global servers; repo servers still require `simple-mcp login <name>`, see Decision 4). `use_profile(server, profile)` already activates and connects the profile, so calling it on an unauthenticated global server starts the browser login and returns promptly with `"Login started in browser; retry after completing login"`. Calling `call_tool` directly (if the agent already knows a tool name) behaves the same way.
- **`status`:** Never opens a browser. Reports `auth: "needs_login"` (or `"logged_in"` / `"login_in_progress"` / `"cooldown"`) for OAuth-eligible remote profiles.
- **Indexing after login (including from another process):**
  - When the current `simple-mcp serve` process completes the callback itself, it immediately triggers `indexProfile()` for that server's active profile once `<key>.json` is written.
  - When **another process** completes the login (e.g., `simple-mcp login <server>` in a terminal or another `simple-mcp serve` session), the current `serve` process checks `<key>.json` metadata (`obtainedAt`) on the next `search_tools`, `describe_tool`, `call_tool`, or `status` call (the same on-call check pattern used by `checkConfigReload()` in `src/proxy/gateway.ts`). If tokens now exist and the profile is still uncached, `serve` clears `needsLogin` and triggers `indexProfile()` so tools become searchable without restarting `serve`.

### 4. Cloned repos: automatic browser opening from repo config

**Recommendation:** **Never open a browser automatically** for a server defined in a **repo** config (`.simple-mcp/config.toml`). Require the user to run `simple-mcp login <server>` (or `simple-mcp add`) first. Servers defined in the **global** config (`~/.simple-mcp/config.toml`) may open the browser automatically on `use_profile` or `call_tool`.

**Alternatives considered:**
- *Allow repo configs to open the browser automatically:* A cloned repo could point a server URL at an attacker-controlled host that redirects the user's browser to a phishing page or an unexpected OAuth consent screen.
- *Never open a browser automatically for any server:* Contradicts the already-decided UX for global servers.

**Rationale:**
- `simple-mcp` already tracks server provenance (`global` vs. `repo`, ADR 005).
- When `use_profile` or `call_tool` hits a repo-sourced server that needs login, `simple-mcp` returns promptly with: `"Server '<name>' is configured in <repo-config-path> and requires OAuth login. Run 'simple-mcp login <name>' to log in."`
- `simple-mcp login <name>` prints the server URL and discovered authorization server origin before opening the browser.
- **Shared logins across repos:** Because tokens are keyed by normalized server URL, a cloned repo's `.simple-mcp/config.toml` that names the same URL as a server you are already logged in to **will reuse that existing login**. This is an accepted trade-off — consistent with ADR 005's trust model for cloned repos and required for "log in once, use in every repo and agent". Users who want a separate login for a specific profile can set `authAccount` (Decision 7).

### 5. Repeat prompts: abandoned or denied login

**Recommendation:** Bound each pending login to **2 minutes** and enforce a **5-minute cooldown** stored **on disk** (`cooldownUntil` in `<key>.json`) after an abandoned, timed-out, or denied login before another automatic browser launch is allowed. Running `simple-mcp login <server>` clears `cooldownUntil` immediately.

**Alternatives considered:**
- *Reopen the browser on every failing call:* An agent retrying in a loop would spam browser tabs.
- *Store cooldown in process memory:* Fails across separate `simple-mcp serve` processes (each agent session is its own process).

**Rationale:**
- While a login is **in progress** (within 2 minutes), other calls see `<key>.lock` (`kind: "login"`) and return promptly with the existing `authorizationUrl` without opening another tab.
- On timeout (2 minutes) or explicit denial (`?error=access_denied`), the callback server shuts down, deletes `<key>.pending.json`, releases `<key>.lock`, and atomically writes `cooldownUntil = now + 5m` to `<key>.json`.
- During the 5-minute cooldown, any `simple-mcp serve` process sees `cooldownUntil` on disk and returns promptly telling the agent to ask the user to run `simple-mcp login <server>`.

### 6. Several processes: where the lock goes, refresh errors, and lock safety

#### Where the refresh lock goes: `fetch` wrapper vs. locking inside `OAuthClientProvider`

**Recommendation:** Do **not** pass `authProvider` to `StreamableHTTPClientTransport`. Instead, wrap `StreamableHTTPClientTransport`'s `fetch` option with an OAuth-aware `fetch` wrapper that attaches `Authorization: Bearer <access_token>` and delegates `401` (and `403` `insufficient_scope`) to our OAuth coordinator, which acquires `<key>.lock` and calls the SDK's exported functions (`extractWWWAuthenticateParams`, `discoverOAuthServerInfo`, `selectResourceURL`, `registerClient`, `startAuthorization`, `exchangeAuthorization`, `refreshAuthorization`) directly.

**Comparison with locking inside `OAuthClientProvider`:**
- Passing `authProvider` to `StreamableHTTPClientTransport` puts `authInternal()` in control of the read -> refresh -> save -> invalidate sequence with no hook around the whole transaction, swallows transient network/`ServerError` failures into `startAuthorization()`, and passes `_fetchWithInit` (carrying profile headers) to `auth()`.
- Putting the lock in our `fetch` wrapper solves all three SDK issues cleanly in one place while still using the SDK's OAuth protocol functions for discovery, PKCE, DCR, token exchange, and refresh.

#### Transient refresh failures must not start a login

When our OAuth coordinator calls `refreshAuthorization()` (with an explicit **15-second** `AbortSignal.timeout(15_000)`):
- **Network error, timeout, or HTTP 5xx (`ServerError`):** Keep the stored tokens untouched, release `<key>.lock`, and return a transient error (`"Could not refresh OAuth token (authorization server unavailable); try again."`). Never open a browser.
- **Explicit rejection (`InvalidGrantError`, `InvalidClientError`, `UnauthorizedClientError`):** Invalidate stored tokens (or client + tokens for client errors) and proceed to start a new login flow (respecting repo-config and cooldown rules).

#### Cross-process lock safety

Lockfile `~/.simple-mcp/auth/<key>.lock` is created atomically with `fs.open(lockPath, 'wx', 0o600)` and contains:

```json
{
  "ownerId": "<random-uuid>",
  "pid": 12345,
  "kind": "login | refresh",
  "startedAt": "2026-12-31T00:00:00.000Z",
  "port": 54321,
  "authorizationUrl": "https://..."
}
```

- **Owner-verified release:** A process only unlinks `<key>.lock` when releasing if reading `<key>.lock` still matches its own `ownerId`.
- **Safe stale-lock takeover (no double-delete race):** A lock is stale if `process.kill(pid, 0)` throws `ESRCH` or `now - startedAt > ttl` (**30 seconds** for `refresh`, **2 minutes** for `login`). To prevent two processes from both judging a lock stale and the second deleting the first's newly created lock, a process never calls `unlink(<key>.lock)` directly on a stale lock. Instead it atomically renames `<key>.lock` to `<key>.lock.stale.<myOwnerId>`:
  - Only one process wins the `rename`; it unlinks `<key>.lock.stale.<myOwnerId>` and retries `open(<key>.lock, 'wx', 0o600)`.
  - Any concurrent process gets `ENOENT` on `rename` and simply retries `open(<key>.lock, 'wx', 0o600)` (or waits on the new live lock).
- **Timeouts:**
  - Refresh HTTP request timeout is **15 seconds**, strictly shorter than the **30-second** refresh lock TTL, so a hung refresh aborts and releases its own lock before another process can treat it as stale.
  - Processes waiting on a refresh lock poll every 100 ms up to **10 seconds**. If the lock is still held and live after 10 seconds, the waiter does not steal the lock; it returns a clear transient error (`"OAuth token refresh in progress in another process timed out; retry the call."`).
  - Once the lock clears, the waiter re-reads `<key>.json`; if `obtainedAt` / `access_token` changed, it skips refresh and retries the MCP request with the fresh token.

### 7. Accounts: multiple profiles with the same URL

**Recommendation:** Default to **one shared login per normalized server URL**, and add an optional profile field **`authAccount`** (a short label such as `"work"` or `"personal"`) for users who want two profiles with the same URL to use different accounts.

**Alternatives considered:**
- *Always key by URL only:* Cannot support two accounts (e.g., `work` and `personal`) on the same hosted MCP server URL.
- *Always key by `(serverName, profileName)`:* Breaks sharing across repos and agents.

**Rationale:**
- Keying by `normalizedUrl` by default preserves "log in once, use everywhere".
- Optional `authAccount?: string` on remote profiles (keying by `normalizedUrl + "\0" + authAccount` when set) cleanly supports multi-account setups and opt-in isolation.

### 8. No local browser: SSH and cloud machines

**Recommendation:** Detect headless/remote environments (`SSH_CONNECTION`, `SSH_TTY`, Linux without `DISPLAY`/`WAYLAND_DISPLAY`, or `--no-browser`), never spawn a local browser there, and support two workflows in `simple-mcp login <server>`:

1. **SSH port forwarding (default headless flow):** `simple-mcp login <server> [--port <port>]` binds `127.0.0.1:<port>` and prints the authorization URL and the `ssh -L <port>:127.0.0.1:<port>` hint.
2. **Paste-back fallback (`--manual`):** `simple-mcp login <server> --manual` prints the authorization URL and prompts the user to paste the final redirect URL from their local browser's address bar. `simple-mcp` extracts `code`, `state`, and `iss` (when required), verifies them, and completes token exchange.

In `simple-mcp serve` (non-interactive stdio), headless environments never spawn a browser and return promptly with `"No local browser detected. Run 'simple-mcp login <server>' in a terminal."`

## Security

- **Localhost-only callback:** Binds strictly to `127.0.0.1` (never `0.0.0.0` or `::`), listens only while a login is active, accepts only `GET /callback`, and shuts down immediately after handling the callback or timing out.
- **Safe browser launch:** Before opening `authorizationUrl`, validate that its scheme is `https:` (or `http:` only when hostname is `localhost` or `127.0.0.1`). Launch the OS opener without a shell (`spawn` / `execFile` with `shell: false`, passing the URL as a single argument: `open <url>` on macOS, `xdg-open <url>` on Linux, `rundll32 url.dll,FileProtocolHandler <url>` on Windows) so shell metacharacters in a server-supplied URL can never execute commands.
- **HTTPS-only OAuth endpoints:** Require `https:` for discovered `authorization_endpoint`, `token_endpoint`, and `registration_endpoint`, except `http:` on `localhost` or `127.0.0.1` (for local tests). Reject any other scheme before making requests or opening a browser.
- **No profile headers sent to authorization servers:** Because `simple-mcp` does not pass `authProvider` to `StreamableHTTPClientTransport` (avoiding `_fetchWithInit`), profile headers (which may contain secrets) are sent only to the configured MCP server URL and never to OAuth discovery, registration, or token endpoints.
- **`state` verification:** 32-byte cryptographically random `state` (`crypto.randomBytes(32).toString('base64url')`), compared using `crypto.timingSafeEqual`. Mismatches return HTTP `400` and never exchange the code.
- **Issuer check (`iss`, RFC 9207):** When `authorizationServerMetadata.authorization_response_iss_parameter_supported === true` (for example Sentry), the callback requires the `iss` query parameter and verifies it matches `authorizationServerMetadata.issuer` (normalized); mismatches return HTTP `400`.
- **PKCE `S256`:** Generated by the SDK's `startAuthorization()` (`client/auth.js`), stored in `0600` `<key>.pending.json`, and deleted immediately after exchange or timeout.
- **Redaction:** Register and scrub `access_token`, `refresh_token`, `client_secret`, authorization `code`, and `code_verifier` so they never appear in error messages (including echoed HTTP bodies), stderr logs, `status`, `check`, cache files, or session files.
- **File permissions and symlinks:** `~/.simple-mcp/auth/` is `0700`; all files inside are `0600` via atomic temp-file + `rename` (`src/config/safe-write.ts`). Dangling symlinks are rejected.
- **Malicious repo config threat model:**
  - *Phishing / forced browser navigation:* Mitigated by Decision 4 (repo-sourced servers never open the browser automatically; `simple-mcp login` displays the server URL and authorization server origin first).
  - *Token exfiltration by editing `url`:* Mitigated by URL-bound storage keys and SDK `issuer` binding.
  - *Shared login reuse by a cloned repo:* Explicitly documented as an accepted trade-off (Decision 4), with `authAccount` available for opt-in isolation.

## Sequence diagrams

### First login (agent discovery -> `use_profile` -> browser login -> indexing)

```mermaid
sequenceDiagram
    participant Agent
    participant Serve as simple-mcp serve
    participant Store as ~/.simple-mcp/auth/
    participant Callback as Localhost callback (127.0.0.1)
    participant Browser
    participant MCP as Remote MCP server
    participant AS as Authorization server

    Agent->>Serve: search_tools("issues")
    Serve-->>Agent: results: [], needsLogin: [{ server: "sentry", profile: "login", hint: "call use_profile..." }]

    Agent->>Serve: use_profile("sentry", "login")
    Serve->>MCP: POST /mcp (initialize, no token)
    MCP-->>Serve: 401 Unauthorized (WWW-Authenticate)
    Serve->>Store: open(<key>.lock, "wx") (ownerId, kind=login)
    Serve->>AS: RFC 9728 / 8414 discovery + DCR (clean fetch, HTTPS only)
    AS-->>Serve: metadata + client_id
    Serve->>Callback: listen on 127.0.0.1:<port>
    Serve->>Store: save clientInformation + callbackPort & <key>.pending.json
    Serve->>Browser: spawn opener (shell: false, validated https URL)
    Serve-->>Agent: Error: Login started in browser; retry after completing login

    Note over Browser,AS: User signs in and approves
    Browser->>Callback: GET /callback?code=...&state=...&iss=...
    Callback->>Store: verify state (timingSafeEqual) & iss (RFC 9207)
    Callback->>AS: POST /token (code + code_verifier, clean fetch)
    AS-->>Callback: access_token + refresh_token
    Callback->>Store: atomic write <key>.json, delete <key>.pending.json, owner-checked unlink <key>.lock
    Callback-->>Browser: 200 OK ("Logged in; you may close this tab")
    Callback->>Callback: close HTTP server
    Serve->>MCP: indexProfile (with Bearer access_token)

    Agent->>Serve: search_tools("issues")
    Serve-->>Agent: results: ["sentry.list_issues", ...]
```

### Token refresh with two processes (and transient error handling)

```mermaid
sequenceDiagram
    participant A as simple-mcp serve (A)
    participant B as simple-mcp serve (B)
    participant Store as ~/.simple-mcp/auth/
    participant MCP as Remote MCP server
    participant AS as Authorization server

    par Both processes hit 401 with expired token A1
        A->>MCP: POST /mcp (Bearer A1)
        MCP-->>A: 401 Unauthorized
    and
        B->>MCP: POST /mcp (Bearer A1)
        MCP-->>B: 401 Unauthorized
    end

    A->>Store: open(<key>.lock, "wx") (ownerId=A, kind=refresh)
    Store-->>A: lock acquired
    B->>Store: open(<key>.lock, "wx")
    Store-->>B: EEXIST (poll up to 10s)

    A->>Store: re-read <key>.json (still A1)
    A->>AS: POST /token (refresh_token=R1, 15s timeout, clean fetch)
    alt Refresh succeeds
        AS-->>A: new tokens (A2, R2)
        A->>Store: atomic write <key>.json (A2, R2)
        A->>Store: owner-checked unlink <key>.lock
        B->>Store: lock cleared; re-read <key>.json (now A2, skip refresh)
        par Both retry with A2
            A->>MCP: POST /mcp (Bearer A2)
            MCP-->>A: 200 OK
        and
            B->>MCP: POST /mcp (Bearer A2)
            MCP-->>B: 200 OK
        end
    else Transient 5xx or network timeout
        AS-->>A: 503 / timeout
        A->>Store: keep A1/R1 untouched; owner-checked unlink <key>.lock
        Note over A,B: Return "could not refresh, try again" (never open browser)
    end
```

### Abandoned login (browser closed without completing)

```mermaid
sequenceDiagram
    participant Agent
    participant Serve as simple-mcp serve
    participant Store as ~/.simple-mcp/auth/
    participant Callback as Localhost callback (127.0.0.1)
    participant Browser

    Agent->>Serve: use_profile("sentry", "login")
    Serve->>Store: open(<key>.lock, "wx") (kind=login)
    Serve->>Callback: listen on 127.0.0.1:<port> (2m timer)
    Serve->>Browser: spawn opener (shell: false)
    Serve-->>Agent: Error: Login started in browser; retry after completing login

    Agent->>Serve: use_profile("sentry", "login") (while still pending)
    Serve->>Store: read <key>.lock (active)
    Serve-->>Agent: Error: Login already in progress (does not open second tab)

    Note over Browser: User closes browser tab without logging in
    Callback->>Callback: 2m timeout fires; close HTTP server
    Callback->>Store: delete <key>.pending.json, write cooldownUntil (now+5m) to <key>.json, owner-checked unlink <key>.lock

    Agent->>Serve: use_profile("sentry", "login") (during 5m cooldown, any serve process)
    Serve->>Store: read cooldownUntil from <key>.json
    Serve-->>Agent: Error: Previous login timed out; run "simple-mcp login sentry"
```

## Follow-up PRs and test plan

Each PR is small, independently mergeable, and tested against a local fake OAuth + MCP server with no real browser or external network calls.

1. **PR 1: OAuth storage, lockfile, and redaction (`src/auth/store.ts`, `src/auth/lock.ts`)**
   - `0700`/`0600` file store under `~/.simple-mcp/auth/`, URL normalization, optional `authAccount` config field + schema regeneration, atomic writes, `callbackPort` and on-disk `cooldownUntil`, logout deletion, owner-ID lock release, atomic `rename` stale-lock takeover, and secret redaction.
   - *Tests:* `0600` permissions, atomic writes, logout cleanup, stale-lock takeover race (two processes taking over the same stale lock never delete the winner's new lock), owner-verified release, 10-second waiter timeout result, on-disk cooldown across instances, and redaction checks.
2. **PR 2: Localhost callback server, browser launcher, and OAuth `fetch` coordinator (`src/auth/callback.ts`, `src/auth/oauth.ts`)**
   - `127.0.0.1`-only `node:http` callback server with `timingSafeEqual` `state` check, RFC 9207 `iss` check, 2-minute timeout, denied-consent handling, `callbackPort` reuse + re-registration on `EADDRINUSE`/`--port`, HTTPS-only endpoint & browser URL validation, `shell: false` browser launcher, headless detection, and the OAuth `fetch` wrapper (calling SDK `1.32.3` functions under `<key>.lock` with a clean `fetch` and 15-second refresh timeout).
   - *Tests:* local fake OAuth server fixture covering DCR, PKCE `S256`, happy-path callback, wrong `state` (400), wrong/missing `iss` when advertised (400), denied consent, abandoned timeout, `callbackPort` reuse and re-registration when port is busy, concurrent refresh with rotating refresh tokens across two instances, transient 5xx/timeout during refresh (keeps tokens, does not open browser), and verifying profile headers are never sent to the authorization server.
3. **PR 3: Gateway and supervisor integration (`src/proxy/upstream.ts`, `src/proxy/supervisor-core.ts`, `src/proxy/gateway.ts`)**
   - Wire the OAuth `fetch` wrapper into `StreamableHTTPClientTransport` (no `authProvider`) when no credential headers (`Authorization`, `X-Api-Key`, secret-backed headers, etc.) are configured; prompt return on login start; repo-config no-auto-browser gate; on-disk 5-minute cooldown; background indexing skips login; `search_tools` reports `needsLogin` without opening a browser; `use_profile` and `call_tool` trigger login; cross-process post-login detection triggers `indexProfile()` without restart.
   - *Tests:* supervisor-core message-sequence tests, gateway integration tests against the fake OAuth MCP server (`search_tools` -> `needsLogin` -> `use_profile` starts login -> post-login indexing makes tools searchable; cross-process login detected on next `search_tools` without restart; blocked auto-browser on repo server; credential headers like `X-Api-Key` do not trigger OAuth; cooldown on abandoned login; background indexing never opens a browser; no token leakage).
4. **PR 4: CLI commands and docs (`simple-mcp login`, `simple-mcp logout`, `add`, `check`, `status`)**
   - Implement `simple-mcp login <server>` (including `--port` and `--manual` paste-back for SSH/headless), `simple-mcp logout <server>`, automatic login from `simple-mcp add` in a terminal, offline login status in `simple-mcp check`, and updates to README, architecture doc, example config, and `simple-mcp-config` skill.
   - *Tests:* CLI tests against the fake OAuth server (interactive, `--port`, `--manual`, logout, `check` offline status) plus a recorded opt-in manual smoke test against a real OAuth MCP server.
