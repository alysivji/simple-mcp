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
  - On HTTP `401` in `send()` (and `_startOrAuthSse()`), the transport parses `WWW-Authenticate` via `extractWWWAuthenticateParams()` (`client/auth.js`) and calls `auth(this._authProvider, { serverUrl, resourceMetadataUrl, scope, fetchFn })`. If `auth()` returns `'REDIRECT'` (anything other than `'AUTHORIZED'`), `send()` throws `UnauthorizedError` immediately without blocking.
  - On HTTP `403` with `error="insufficient_scope"` in `send()`, the transport calls `auth()` with the requested `scope` (at most once per distinct `WWW-Authenticate` header, guarded by `_lastUpscopingHeader`).
  - `finishAuth(authorizationCode)` calls `auth(this._authProvider, { serverUrl, authorizationCode, ... })` to exchange the authorization code for tokens.
- **Discovery (`client/auth.js`):**
  - `discoverOAuthServerInfo()` combines RFC 9728 Protected Resource Metadata (`discoverOAuthProtectedResourceMetadata()`) with RFC 8414 / OIDC Authorization Server Metadata (`discoverAuthorizationServerMetadata()` and `buildDiscoveryUrls()`).
  - `authInternal()` caches and restores discovery results via `provider.discoveryState()` and `provider.saveDiscoveryState()`.
- **Issuer binding and resource indicators (`client/auth.js`):**
  - `authInternal()` stamps `issuer` (the discovered `authorizationServerUrl`) on saved client information and tokens, and filters loaded credentials with `discardIfIssuerMismatch()` so credentials are never presented to a different authorization server.
  - `selectResourceURL()` validates the RFC 8707 `resource` indicator against `serverUrl`.
- **Dynamic Client Registration and PKCE (`client/auth.js`):**
  - `registerClient()` implements RFC 7591 DCR (with SEP-835 scope selection) and saves the result via `provider.saveClientInformation()`.
  - `startAuthorization()` generates a PKCE `S256` challenge (`pkce-challenge`), builds the authorization URL with `state`, `scope`, and `resource`, saves the verifier via `provider.saveCodeVerifier()`, invokes `provider.redirectToAuthorization(authorizationUrl)`, and returns `'REDIRECT'`.
- **Token exchange and refresh (`client/auth.js`):**
  - `fetchToken()` / `exchangeAuthorization()` exchanges an authorization code using `prepareAuthorizationCodeRequest()` and `executeTokenRequest()` (automatically selecting `client_secret_basic`, `client_secret_post`, or `none` via `selectClientAuthMethod()`).
  - `refreshAuthorization()` exchanges a `refresh_token` and preserves the original `refresh_token` if the server does not return a new one.
  - `auth()` catches `InvalidClientError` / `UnauthorizedClientError` (calling `provider.invalidateCredentials('all')` and retrying once) and `InvalidGrantError` (calling `provider.invalidateCredentials('tokens')` and retrying once, which falls through to `startAuthorization()` and returns `'REDIRECT'`).

### What `simple-mcp` must supply

`simple-mcp` must implement `OAuthClientProvider` (`client/auth.d.ts`) and the surrounding UX:

- **Persistent storage** for `tokens()`/`saveTokens()`, `clientInformation()`/`saveClientInformation()`, `discoveryState()`/`saveDiscoveryState()`, `codeVerifier()`/`saveCodeVerifier()`, and `invalidateCredentials(scope)`.
- **CSRF `state` generation and verification** (`provider.state()` plus validation on the callback).
- **Localhost callback HTTP server** (`node:http` bound to `127.0.0.1`) that receives `code` and `state`, validates `state`, calls `finishAuth(code)` (or `auth()` with `authorizationCode`), and shuts down.
- **Browser launch** in `redirectToAuthorization(authorizationUrl)` (and non-browser fallback over SSH).
- **CLI commands** (`simple-mcp login <server>`, `simple-mcp logout <server>`, plus `add`, `check`, and `status` integration).
- **Cross-process coordination** for concurrent logins and token refreshes.
- **Redaction** of tokens, codes, verifiers, and client secrets in errors and logs.

### Behavior when two processes refresh at once

The SDK (`client/auth.js`) has **no cross-process locking**. If two `simple-mcp serve` processes (A and B) hold the same expired access token and refresh token `R1` and both receive `401`:

1. Both call `auth()` -> `provider.tokens()` and read `R1`.
2. Both call `refreshAuthorization(..., { refreshToken: R1 })` concurrently.
3. On OAuth 2.1 servers that rotate refresh tokens (single-use `R1`), Process A succeeds, receives `(A2, R2)`, and calls `provider.saveTokens()`.
4. Process B's request with `R1` fails with `invalid_grant` (`InvalidGrantError`).
5. `auth()` in `client/auth.js` catches `InvalidGrantError` and calls `provider.invalidateCredentials('tokens')` — **deleting Process A's newly saved `(A2, R2)`** — and then retries `authInternal()`, triggering an unnecessary browser login (`REDIRECT`). Some servers also treat reuse of a rotated refresh token as suspected theft and revoke `R2` server-side.

Therefore, `simple-mcp` must serialize refreshes across processes and re-check disk state after acquiring the lock before calling `refreshAuthorization()`.

## Decisions

### 1. Storage: `0600` files under `~/.simple-mcp/` vs. system keychain

**Recommendation:** Store OAuth state in `0600` JSON files inside `~/.simple-mcp/auth/` (directory mode `0700`), written atomically via the existing `safe-write.ts` pattern (temp file created with `0600`, then `rename`).

**Alternatives considered:**
- *System keychain (macOS Keychain, Linux `libsecret`, Windows Credential Manager):* Stronger at-rest protection against other processes running as the same user, but requires either native dependencies (`keytar`/N-API), platform-specific CLI wrappers (`security`, `secret-tool`), or breaks in headless Linux / SSH sessions without a D-Bus keyring daemon.
- *Single monolithic `~/.simple-mcp/auth.json` file:* Simpler to inspect, but concurrent logins or refreshes for different servers would contend on the same file and risk clobbering each other.

**Rationale:**
- Zero new dependencies and no native code, matching `AGENTS.md` constraints.
- Consistent with how `simple-mcp` already stores secrets in `0600` `.env` files (`src/config/env-file.ts` and `src/config/safe-write.ts`).
- Works identically on macOS, Linux, Windows, and headless SSH machines.
- Storing one file per login key avoids cross-server write contention. Keychain support can be added later behind the same storage interface if needed.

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
  - `clientInformation`: `OAuthClientInformationMixed` (including `issuer`, `client_id`, `client_secret`).
  - `discoveryState`: `OAuthDiscoveryState` (`authorizationServerUrl`, `resourceMetadataUrl`, `resourceMetadata`, `authorizationServerMetadata`).
- **`<key>.pending.json`** stores short-lived login state (`codeVerifier`, `state`, `redirectUri`, `authorizationUrl`, `createdAt`, `pid`, `port`). It is deleted immediately after code exchange, on timeout, or on logout.
- **Logout (`simple-mcp logout <server> [--profile <name>]`):** Resolves the server's active (or specified) profile URL and `authAccount`, computes `<key>`, and deletes `<key>.json`, `<key>.pending.json`, and any stale `<key>.lock`. `simple-mcp check` and `status` read only metadata (`serverUrl`, `obtainedAt`, whether tokens exist) without making network requests or exposing token values.

### 2. Trigger: automatic on 401 vs. explicit `auth = "oauth"`

**Recommendation:** Trigger OAuth automatically when a remote profile without an `Authorization` header receives HTTP `401` (with OAuth discovery succeeding). Do **not** require `auth = "oauth"` in `config.toml`.

**Alternatives considered:**
- *Require `auth = "oauth"` on the profile:* Makes OAuth opt-in per profile, avoiding a discovery probe on non-OAuth 401s. However, it adds boilerplate that Sentry, Claude Code, and Codex do not require, and contradicts the brief's example (`url = "https://mcp.sentry.dev/mcp"` with no extra fields).

**Rationale:**
- Zero-config UX for hosted OAuth servers: adding a URL is enough.
- Explicit `Authorization` header already disables OAuth (already decided), so header-auth profiles never trigger OAuth discovery.
- If a server returns `401` and RFC 9728 / RFC 8414 discovery fails or does not advertise Dynamic Client Registration (e.g., GitHub), `simple-mcp` does not open a browser and returns a clear error explaining that the server requires header authentication (or a pre-registered OAuth app, which is not yet supported).

### 3. Cloned repos: automatic browser opening from repo config

**Recommendation:** **Never open a browser automatically** for a server defined in a **repo** config (`.simple-mcp/config.toml`). Require the user to run `simple-mcp login <server>` (or `simple-mcp add`) first. Servers defined in the **global** config (`~/.simple-mcp/config.toml`) may open the browser automatically on the first tool call that needs login.

**Alternatives considered:**
- *Allow repo configs to open the browser automatically (matching ADR 005's accepted risk for stdio commands):* Fewer steps for a trusted repo, but a cloned repo could point a server URL at an attacker-controlled host that redirects the user's browser to a phishing page or triggers an unexpected OAuth consent screen in the user's logged-in browser session.
- *Never open a browser automatically for any server (always require `simple-mcp login`):* Safer, but contradicts the already-decided UX that global servers start login automatically on first use.

**Rationale:**
- `simple-mcp` already tracks server provenance (`global` vs. `repo`, ADR 005). Using that provenance to gate automatic browser launch is trivial and closes a phishing vector from untrusted repos.
- When a tool call hits a repo-sourced server that needs login, `simple-mcp` returns promptly with: `"Server '<name>' is configured in <repo-config-path> and requires OAuth login. Run 'simple-mcp login <name>' to log in."`
- Running `simple-mcp login <name>` prints the server URL and discovered authorization server origin before opening the browser, giving the user a clear checkpoint.
- Once logged in, all agents use the stored tokens normally without further prompts.

### 4. Repeat prompts: abandoned or denied login

**Recommendation:** Bound each pending login to **2 minutes** and enforce a **5-minute cooldown** after an abandoned, timed-out, or denied login before another automatic browser launch is allowed. Running `simple-mcp login <server>` clears the cooldown immediately.

**Alternatives considered:**
- *Reopen the browser on every tool call that fails with 401:* If an agent retries a failing tool call in a loop, this would spam browser tabs.
- *Never reopen automatically after one failure (require manual `simple-mcp login` forever):* Safe against tab spam, but a user who accidentally closed the tab and comes back later would be stuck until they remember the CLI command.

**Rationale:**
- While a login is **in progress** (within the 2-minute window), additional tool calls see the active `<key>.lock` and return promptly with the existing `authorizationUrl` without opening another tab.
- If the user closes the browser without completing login, the callback server shuts down after 2 minutes, deletes `<key>.pending.json`, releases `<key>.lock`, and records a short cooldown timestamp (`abandonedAt`) in memory (and/or `<key>.json` metadata).
- If the user explicitly denies consent (`?error=access_denied` on the callback), the callback server shuts down immediately and sets the same cooldown.
- During the 5-minute cooldown, tool calls return promptly telling the agent that login was cancelled or timed out and instructing the user to run `simple-mcp login <server>`.

### 5. Several processes: sharing one login and coordinating refreshes

**Recommendation:** Coordinate across `simple-mcp serve` and CLI processes using a per-key **atomic lockfile** (`~/.simple-mcp/auth/<key>.lock`) created with `fs.open(lockPath, 'wx', 0o600)`, combined with atomic token-file writes and post-lock re-reads.

**Alternatives considered:**
- *Shared background daemon:* Already out of scope for `simple-mcp`.
- *No locking (rely on SDK):* Broken for rotating refresh tokens — as shown in the SDK 1.32.3 analysis, concurrent refreshes cause `InvalidGrantError` -> `invalidateCredentials('tokens')`, wiping the winner's new tokens and forcing re-login.
- *`flock` via a native addon:* Violates the zero-native-dependency constraint.

**Rationale:**
- `open(..., 'wx')` (`O_CREAT | O_EXCL`) is atomic on POSIX and Windows filesystems with zero dependencies.
- Lockfile JSON payload: `{ "pid": 12345, "kind": "login" | "refresh", "startedAt": "2026-...", "port": 54321, "authorizationUrl": "https://..." }`.
- **Concurrent login:** Only the process that creates `<key>.lock` (`kind: "login"`) starts the localhost callback server and opens the browser. Any other process sees the existing live lock and returns promptly with `"Login already in progress..."`.
- **Concurrent refresh:**
  1. Before acquiring the lock, Process B notes the `obtainedAt` (or `access_token`) it tried and failed with.
  2. Process A acquires `<key>.lock` (`kind: "refresh"`), re-reads `<key>.json`, sees the token is still the stale one, calls `refreshAuthorization()`, writes the new tokens atomically, and unlinks `<key>.lock`.
  3. Process B fails to create `<key>.lock` (`EEXIST`), polls every 100 ms (up to 10 s) until `<key>.lock` disappears, then re-reads `<key>.json`. Because `obtainedAt` / `access_token` changed, Process B skips `refreshAuthorization()` and immediately retries its MCP request with the fresh token.
  4. If Process B wins the lock after Process A already refreshed, Process B's post-lock re-read also detects the newer token and skips refresh.
- **Crash recovery:** If a lockfile exists, a process checks whether `pid` is still alive (`process.kill(pid, 0)`) and whether `startedAt` is older than the lock TTL (**30 seconds** for `refresh`, **2 minutes** for `login`). If the PID is dead (`ESRCH`) or the TTL has expired, the process unlinks the stale lockfile and retries `open(..., 'wx')`.

### 6. Accounts: multiple profiles with the same URL

**Recommendation:** Default to **one shared login per normalized server URL**, and add an optional profile field **`authAccount`** (a short label such as `"work"` or `"personal"`) for users who want two profiles with the same URL to use different accounts.

**Alternatives considered:**
- *Always key by URL only:* Simple, but impossible to have two profiles (e.g., `work` and `personal`) pointing at the same hosted MCP server URL with different accounts.
- *Always key by `(serverName, profileName)`:* Breaks sharing across repos and agents when the same URL is named differently or used in multiple profiles.

**Rationale:**
- Keying by `normalizedUrl` by default preserves the "log in once, use everywhere" behavior.
- Adding optional `authAccount?: string` on remote profiles (keying by `normalizedUrl + "\0" + authAccount` when set) cleanly supports multi-account setups without complicating the default case.
- `authAccount` is non-secret metadata and is shown in `status`, `check`, and `simple-mcp login` / `logout` output.

### 7. No local browser: SSH and cloud machines

**Recommendation:** Detect headless/remote environments (`SSH_CONNECTION`, `SSH_TTY`, or Linux without `DISPLAY`/`WAYLAND_DISPLAY`, or explicit `--no-browser`), never attempt to spawn a local browser there, and support **two workflows** in `simple-mcp login <server>`:

1. **SSH port forwarding (default headless flow):** `simple-mcp login <server> [--port <port>]` binds `127.0.0.1:<port>` (ephemeral by default, or a fixed port the user forwards with `ssh -L <port>:127.0.0.1:<port>`) and prints the authorization URL and the forwarding hint. When the user opens the URL in their local browser, the callback tunnels back to `simple-mcp`.
2. **Paste-back fallback (`--manual`):** If port forwarding is not available (e.g., a cloud container without SSH port forwarding), `simple-mcp login <server> --manual` prints the authorization URL and prompts the user to paste the final redirect URL (which the browser's address bar shows even when `127.0.0.1:<port>` fails to connect). `simple-mcp` extracts `code` and `state`, verifies `state`, and calls `finishAuth(code)`.

**Alternatives considered:**
- *Device Authorization Grant (RFC 8628):* Ideal for headless machines, but not part of the MCP OAuth 2.1 spec or `@modelcontextprotocol/sdk@1.32.3`.
- *Only SSH port forwarding:* Fails in cloud IDEs or containers where the user cannot easily add `-L` flags.

**Rationale:**
- Both workflows use standard OAuth 2.1 authorization code + PKCE with `127.0.0.1` redirect URIs, requiring no server-side support beyond what MCP OAuth already mandates.
- During `simple-mcp serve` (non-interactive stdio), if a tool call triggers login in a headless environment, it does not spawn a browser and returns promptly with `"No local browser detected. Run 'simple-mcp login <server>' in a terminal."`

## Security

- **Localhost-only callback:** The temporary HTTP callback server binds strictly to `127.0.0.1` (never `0.0.0.0` or `::`), listens only while a login is active, accepts only `GET /callback`, and shuts down immediately after handling the callback or timing out.
- **`state` verification:** Every login generates a 32-byte cryptographically random `state` (`crypto.randomBytes(32).toString('base64url')`). The callback compares the received `state` against `<key>.pending.json` using `crypto.timingSafeEqual`. Any mismatch or missing `state` returns HTTP `400` and never exchanges the code.
- **PKCE `S256`:** Generated by the SDK's `startAuthorization()` (`client/auth.js`), stored in `0600` `<key>.pending.json`, and deleted immediately after exchange or timeout.
- **Redaction:** Extend `simple-mcp`'s secret redaction to register and scrub `access_token`, `refresh_token`, `client_secret`, authorization `code`, and `code_verifier` so they never appear in error messages (including echoed HTTP error bodies), stderr logs, `status`, `check`, cache files, or session files.
- **File permissions and symlinks:** `~/.simple-mcp/auth/` is created with `0700`; all files inside are created with `0600` via atomic temp-file + `rename` (`src/config/safe-write.ts`). Dangling symlinks are rejected, and `~/.simple-mcp/auth/` is never placed inside a git repository.
- **Malicious repo config threat model:**
  - *Phishing / forced browser navigation:* Mitigated by Decision 3 (repo-sourced servers never open the browser automatically; `simple-mcp login` displays the server URL and authorization server origin first).
  - *Token exfiltration by editing `url`:* Mitigated by URL-bound storage keys (editing `url` changes `<key>`) and the SDK's `issuer` binding (`discardIfIssuerMismatch()` in `client/auth.js`).
  - *Header injection / agent URL manipulation:* Already mitigated by Phase 1 rules (agent-settable settings cannot modify scheme, host, or port; `https://` required except localhost; same-origin redirect policy).

## Sequence diagrams

### First login (triggered by a tool call on a global server)

```mermaid
sequenceDiagram
    participant Agent
    participant Serve as simple-mcp serve
    participant Store as ~/.simple-mcp/auth/
    participant Callback as Localhost callback (127.0.0.1)
    participant Browser
    participant MCP as Remote MCP server
    participant AS as Authorization server

    Agent->>Serve: call_tool("sentry.list_issues")
    Serve->>MCP: POST /mcp (initialize, no token)
    MCP-->>Serve: 401 Unauthorized (WWW-Authenticate)
    Serve->>Store: create <key>.lock (kind=login)
    Serve->>AS: RFC 9728 / 8414 discovery + DCR
    AS-->>Serve: metadata + client_id
    Serve->>Callback: listen on 127.0.0.1:<port>
    Serve->>Store: write <key>.pending.json (codeVerifier, state)
    Serve->>Browser: open authorizationUrl
    Serve-->>Agent: Error: Login started in browser; retry after completing login

    Note over Browser,AS: User signs in and approves
    Browser->>Callback: GET /callback?code=...&state=...
    Callback->>Store: verify state (timingSafeEqual) & read codeVerifier
    Callback->>AS: POST /token (code + code_verifier)
    AS-->>Callback: access_token + refresh_token
    Callback->>Store: atomic write <key>.json, delete <key>.pending.json & <key>.lock
    Callback-->>Browser: 200 OK ("Logged in; you may close this tab")
    Callback->>Callback: close HTTP server

    Agent->>Serve: call_tool("sentry.list_issues")
    Serve->>Store: read <key>.json (Bearer access_token)
    Serve->>MCP: POST /mcp (Authorization: Bearer ...)
    MCP-->>Serve: 200 OK (tool result)
    Serve-->>Agent: tool result
```

### Token refresh with two processes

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

    A->>Store: open(<key>.lock, "wx") (kind=refresh)
    Store-->>A: lock acquired
    B->>Store: open(<key>.lock, "wx")
    Store-->>B: EEXIST (wait for lock)

    A->>Store: re-read <key>.json (still A1)
    A->>AS: POST /token (grant_type=refresh_token, R1)
    AS-->>A: new tokens (A2, R2)
    A->>Store: atomic write <key>.json (A2, R2)
    A->>Store: unlink <key>.lock

    B->>Store: lock cleared; re-read <key>.json (now A2)
    Note over B: Token changed on disk; skip refreshAuthorization()

    par Both processes retry with A2
        A->>MCP: POST /mcp (Bearer A2)
        MCP-->>A: 200 OK
    and
        B->>MCP: POST /mcp (Bearer A2)
        MCP-->>B: 200 OK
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

    Agent->>Serve: call_tool("sentry.list_issues")
    Serve->>Store: create <key>.lock (kind=login)
    Serve->>Callback: listen on 127.0.0.1:<port> (2m timer)
    Serve->>Browser: open authorizationUrl
    Serve-->>Agent: Error: Login started in browser; retry after completing login

    Agent->>Serve: call_tool("sentry.list_issues") (while still pending)
    Serve->>Store: read <key>.lock (active)
    Serve-->>Agent: Error: Login already in progress (does not open second tab)

    Note over Browser: User closes browser tab without logging in
    Callback->>Callback: 2m timeout fires; close HTTP server
    Callback->>Store: delete <key>.pending.json & <key>.lock; record cooldown (5m)

    Agent->>Serve: call_tool("sentry.list_issues") (during 5m cooldown)
    Serve-->>Agent: Error: Previous login timed out; run "simple-mcp login sentry"
```

## Follow-up PRs and test plan

Each PR is small, independently mergeable, and tested against a local fake OAuth + MCP server with no real browser or external network calls.

1. **PR 1: OAuth storage, lockfile, and redaction (`src/auth/store.ts`, `src/auth/lock.ts`)**
   - `0700`/`0600` file store under `~/.simple-mcp/auth/`, URL normalization, optional `authAccount` config field + schema regeneration, atomic writes, logout deletion, and secret redaction for tokens/codes/verifiers/client secrets.
   - *Tests:* unit tests for `0600` permissions, atomic writes, logout cleanup, stale-lock recovery (dead PID and expired TTL), concurrent lock contention, and redaction checks.
2. **PR 2: Localhost callback server, browser launcher, and `OAuthClientProvider` (`src/auth/callback.ts`, `src/auth/provider.ts`)**
   - `127.0.0.1`-only `node:http` callback server with `timingSafeEqual` `state` validation, 2-minute timeout, denied-consent handling, headless detection, and `OAuthClientProvider` wired to SDK `1.32.3` (`auth()`, `finishAuth()`).
   - *Tests:* local fake OAuth server fixture covering DCR, PKCE `S256`, happy-path callback, wrong `state` (400), denied consent, abandoned timeout, and concurrent refresh with rotating refresh tokens across two provider instances.
3. **PR 3: Gateway and supervisor integration (`src/proxy/upstream.ts`, `src/proxy/supervisor-core.ts`, `src/proxy/gateway.ts`)**
   - Pass `OAuthClientProvider` to `StreamableHTTPClientTransport` when no `Authorization` header is set; prompt return on `UnauthorizedError`; repo-config no-auto-browser gate; 5-minute cooldown; background indexing never opens a browser; `search_tools` and `status` surface "needs login".
   - *Tests:* supervisor-core message-sequence tests, gateway integration tests against the fake OAuth MCP server (automatic login on global server, blocked auto-browser on repo server, cooldown on abandoned login, background indexing skips login, no token leakage in errors/logs/cache/sessions).
4. **PR 4: CLI commands and docs (`simple-mcp login`, `simple-mcp logout`, `add`, `check`, `status`)**
   - Implement `simple-mcp login <server>` (including `--port` and `--manual` paste-back for SSH/headless), `simple-mcp logout <server>`, automatic login from `simple-mcp add` in a terminal, offline login status in `simple-mcp check`, and updates to README, architecture doc, example config, and `simple-mcp-config` skill.
   - *Tests:* CLI tests against the fake OAuth server (interactive, `--manual`, logout, `check` offline status) plus a recorded opt-in manual smoke test against a real OAuth MCP server.
