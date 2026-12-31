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
