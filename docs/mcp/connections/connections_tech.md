# MCP Connections — Technical Details

## File Locations

### Main Process
- `src/main/mcp/types.ts` — `McpProviderConfig`, `McpTool`, `McpConnection` types. `McpProviderConfig.authType` (`'oauth' | 'bearer'`, required) selects the auth branch; `bearerTokenEncrypted` carries the encrypted static token; `userId`, `configRevision` and `oauthDiscoveryState` bind OAuth storage to the captured configuration
- `src/main/shell/env.ts` — the login-shell environment resolver the stdio branch draws from (`getShellEnv`, `shellEnvForChild`, `mergeEnv`, `droppedChildEnvNames`, all re-exported from `src/main/shell/envMerge.ts`). See [Shell Environment Resolution](../../development/shell_environment/shell_environment_tech.md)
- `src/main/mcp/manager.ts` — `MCPManager` singleton: connect, disconnect, callTool, getTools, OAuth flow, bearer-token headers. Persists OAuth patches through revision-checked `mcpProviderRepo.saveOAuthState()`; bearer tokens are persisted through the normal `mcpService.upsert()` path instead (no callback to persist after-the-fact)
- `src/main/mcp/oauth-provider.ts` — `ElectronOAuthProvider` class (DCR metadata, token/client-info storage, PKCE, browser redirect). Only used on the `authType: 'oauth'` branch
- `src/main/mcp/oauth-callback.ts` — `startOAuthCallback(expectedState, timeoutMs)` — already-bound loopback listener with validated callback, full query parameters and idempotent abort
- `src/main/mcp/oauthCallbackPage.ts` — the fixed page the listener answers with and its CSP: one inline style, allowed by hash, light or dark by the browser's colour scheme
- `src/main/db/mcpProviders.ts` — `mcpProviderRepo` — `list/getOwned/upsert/delete`, all scoped by `userId`. `saveOAuthState(userId, id, configRevision, patch)` atomically checks ownership/revision for every OAuth write; zero changed rows throw. `upsert()` handles `authType`/`bearerTokenEncrypted` with three-state semantics (`undefined` preserves the stored value, `null` clears it, a `Buffer` sets it)
- `src/main/services/mcpService.ts` — `mcpService` — DTO mapping (`hasAuth`, `authType`, live `status`, `tools`, `error`), transport + auth-type validation, encrypts a plaintext `bearerToken` input via `encryptApiKey` before it reaches the repo, calls `mcpManager.connect()/disconnect()` after every upsert/delete based on `enabled`
- `src/main/ipc/mcp.ipc.ts` — Thin `mcp:*` handlers wrapped by `ipcHandle()`, gated by `requireActivated()`, delegate to `mcpService`. `mcp:connect` returns `{ success: false, error }` for inline display in the settings UI. `mcp:upsert` accepts `authType`/`bearerToken` alongside the existing fields
- `src/main/errors.ts` — `McpError` + `McpErrorCode` (`not_found`, `not_activated`, `invalid_transport`, `invalid_auth_type`, `connect_failed`)
- `src/main/db/schema.ts` — `mcpProviders`, `chatMcpProviders` table definitions
- `src/main/db/migrations/mcp.ts` — `migrateMcp()`: creates `mcp_providers`/adds `auth_tokens_enc`/`client_info`/`auth_type`/`bearer_token_enc`/`oauth_discovery_state`/`config_revision` columns, all guarded by `hasColumn()`
- `src/main/mcp/config.ts` — `mcpRowToConfig(row)`: the single row→`McpProviderConfig` mapper. Every `mcpManager.connect()` caller must use it — a hand-built literal that omits `authType`/`bearerTokenEncrypted` silently downgrades a bearer provider onto the OAuth/DCR branch. It returns `resolveManagedLaunch(rowConfig(row), row)`, so a managed or directory connector always launches resolved the same way: placeholders filled from the decrypted values, the managed uv's environment, `blockedReason` when it must not run (which `manager.ts` throws before it starts anything), and declared headers merged under `Authorization`
- `src/main/auth/reload.ts` — `reloadUserProviders()`: connects all enabled MCP providers on activation/startup (via `mcpRowToConfig`), not eagerly at app launch — except a managed provider (only when `marketplacePluginService.startsUnattended`, and then connected with `{ interactive: false }` so a sign-in never opens a browser at launch) and one with a `registry_ref` whose settings are not filled in (`missingEnvOf`), which is skipped until they are
- `src/main/db/mcpProviders.ts` — `mcpProviderRepo.absorb(userId, from, to)` (one transaction: links move as a plugin's, tokens/client/discovery move when `to` has no tokens, `from` is deleted) and `setManaged` (promotes a legacy per-snapshot row to the shared one)
- `src/main/mcp/managed.ts` — `PLUGIN_SHARED_REMOTE`, `isSharedRemote`; the managed and directory half of a row: `resolveManagedLaunch`, `managedLaunchBlock`, `directoryLaunch`, the secret helpers (`managedSecrets`, `directorySecrets`, `encryptManagedSecrets`, `missingEnvOf`), the working-copy helpers ([Marketplace Plugins — Technical Details](../../agents/local_agents/plugins_tech.md))
- `src/main/services/mcpService.ts` — `upsert` routes an edit of a `managedBy` row to `upsertManaged` (`assertManagedEdit`: only values, the bearer token and `enabled` may change; a refusal is `{ok: false, code: 'managed'}`), gates creation in `assertCreateAllowed` (`custom_mcp_forbidden` / `mcp_policy_forbidden`, both answered as `code: 'policy'`), keeps a directory stdio connector's values in `env_secret_enc` (`directoryEnvEdit`), and `toDto` adds `managedBy`, `managedByTitle`, `envSlots`, `needsUser` (`mcpManager.needsUser`) and, through `marketplacePluginService.sharedConnectorUse`, `managedByTitles` / `managedByAgents` (the shared connector) and `usedByTitles` / `usedByAgents` (a user connector a plugin attached). `upsert` and `createFromDirectory` call `foldSharedInto` on a new connector or one whose URL, transport or auth changed, which folds the plugins' shared connector for that server into it (`mcpProviderRepo.absorb`)
- `src/main/security/keystore.ts` — Encrypt/decrypt for OAuth tokens and bearer tokens (`encryptApiKey`/`decryptApiKey`)

### Preload
- `src/preload/index.ts` — Exposes `window.api.mcp.*` methods via contextBridge. `McpProviderData` includes `authType`; `mcp.upsert()`'s payload includes `authType`/`bearerToken`

### Renderer
- `src/renderer/src/hooks/useMcp.ts` — useMcpProviders, useUpsertMcpProvider (payload includes `authType`/`bearerToken`), useDeleteMcpProvider, useConnectMcp, useDisconnectMcp
- `src/renderer/src/components/settings/SettingsPage.tsx` — Settings page with MCP Providers tab
- `src/renderer/src/components/settings/AddCustomMcpForm.tsx` — Add-remote-server form: name, URL, OAuth/Bearer Token toggle, conditional password-masked token input
- `src/renderer/src/components/settings/MCPProviderCard.tsx` — Transport config, env vars, tool list, connection status, auth status (OAuth vs Bearer Token badge), auth-mode toggle + token-rotation input for `sse`/`streamable-http` providers, reconnect/disconnect

## Database Schema

| Table | Purpose | Key columns |
|-------|---------|-------------|
| `mcp_providers` | MCP server configs | id, name, transport_type (stdio\|sse\|streamable-http), command, args (json), url, env (json), enabled, auth_type (oauth\|bearer, default oauth), auth_tokens_enc (encrypted blob, OAuth), client_info (json, OAuth DCR), bearer_token_enc (encrypted blob, Bearer), oauth_discovery_state (JSON), config_revision (integer, default0), registry_ref (JSON `{source, id}`, nullable: the directory entry it was made from, insert-only), managed_by (`plugin:<entry_uuid>@<archive_sha256>`, or `plugins:remote` for the shared remote connector, nullable), env_secret_enc (encrypted blob: a managed or directory connector's setting values), managed_spec (JSON: the plugin's cached folder, slot names, declared headers, working-copy path; just `slots: []` on the shared remote connector) |
| `chat_mcp_providers` | Junction: MCP servers active per chat | chat_id, mcp_provider_id (composite PK) |
| `agent_mcp_providers` | Junction: connectors attached to a folder agent ([Agent Addons](../../agents/local_agents/addons_tech.md)) | agent_id, mcp_provider_id (composite PK), created_at; both FKs cascade |

## IPC Channels

| Channel | Type | Purpose |
|---------|------|---------|
| `mcp:list` | invoke | List MCP configs + connection status + tools |
| `mcp:upsert` | invoke | Create/update MCP config |
| `mcp:delete` | invoke | Delete MCP config |
| `mcp:connect` | invoke | Connect to MCP server |
| `mcp:disconnect` | invoke | Disconnect from MCP server |
| `mcp:list-tools` | invoke | List tools from a connected server |
| `mcp:agents-using` | invoke | `(mcpProviderId) → {id, name}[]` — folder agents the connector is attached to; read by the delete confirm |

## Services & Key Methods

- `src/main/services/mcpService.ts:list(userId)` — Returns `McpProviderDto[]` joining repo rows with live connection status/tools/errors from the manager.
- `src/main/services/mcpService.ts:upsert(userId, input)` — Validates transport (`assertTransport`) and auth type (`assertAuthType`), encrypts a plaintext `input.bearerToken` via `encryptApiKey` (omit to preserve the stored token), persists via `mcpProviderRepo.upsert()`, then connects (if enabled) or disconnects (if disabled). Logs `authType` alongside `transport`/`enabled` on every create/update.
- `src/main/services/mcpService.ts:delete(userId, id)` — Disconnects then removes the row.
- `src/main/services/mcpService.ts` — `connect()`, `disconnect()`, `listTools()` — look up the owned row, then forward to the manager.
- `src/main/db/mcpProviders.ts:saveOAuthState(userId, id, configRevision, patch)` — one UPDATE constrained by all three fields. Patch values are tokens, registration or discovery; explicit null clears a scope. A missing/replaced row throws, so old callbacks cannot persist over a new endpoint.
- `src/main/db/mcpProviders.ts:upsert()` — URL/transport/auth-mode changes clear OAuth token, registration and discovery columns. These changes, command/args/env/enabled edits and explicit bearer writes increment configRevision; name-only changes preserve it and credentials. Existing rows acquire revision0/discoveryNULL through idempotent migration.
- `src/main/mcp/manager.ts:createClient(config)` — `@modelcontextprotocol/client` v2. Streamable HTTP uses `versionNegotiation.mode: auto` with a10,000ms probe and zero probe retries; stdio/SSE use `legacy`. The fresh post-OAuth client uses this same factory. SDK fallback is for a legacy discovery result, not an authorization/server failure.
- `src/main/mcp/manager.ts:connect(config, { interactive })` — `interactive: false` is passed through `_connect` to `ElectronOAuthProvider`; on failure `InternalConnection.needsUser` is set when the error (or its `cause`) is `McpReauthorizationRequiredError`. Each call is recorded in `attempts` until it settles. `connecting(providerId)` returns that in-flight promise (status reads `disconnected` meanwhile); `needsUser(providerId)` reads the last failure. Otherwise `connect` invalidates the generation and closes the previous client's pending work before enqueueing `_connect(config,generation)`. Queued stale requests exit disconnected; different providers progress independently. Browser callback processing runs outside the queue and rechecks ownership after each await.
- `src/main/mcp/manager.ts:isSuperseded(id, connection)` — checks live-map identity, generation and the current owned row's configRevision. `assertCurrent()` gates dispatch/persistence; `setStatus()` discards stale updates. Superseded clients/listeners close without publishing a false failure over the replacement.
- `src/main/mcp/manager.ts:_connect()` — stdio awaits the login shell and revalidates before spawn. Child env remains `mergeEnv(shellEnvForChild(shellEnv), config.env)`, using `DEFAULT_INHERITED_ENV_VARS` from `@modelcontextprotocol/client/stdio`, session additions and process-only proxy/CA variables. Names-only dropped-variable logging is unchanged.
- `src/main/mcp/manager.ts:bearerAuthHeaders()` — decrypts static tokens for SSE/HTTP. Both remote transports also support native OAuth, restore SDK state, and complete browser callbacks using the matching transport. Calls serialize per provider to protect rotating refresh tokens; queued calls refuse a replaced connection.
- `src/main/mcp/manager.ts:disconnect()` / `disconnectAll()` — generation invalidation aborts listeners and pending clients immediately; queued teardown removes the live entry before awaiting close. Disconnect-all starts each provider teardown concurrently.
- `src/main/mcp/manager.ts:callTool()` — requires connected/current ownership before and after the SDK request, validates `isCallToolResult`, and returns `{content,isError}`. `McpToolProvider` forwards that shape unchanged. Unsupported/deferred results throw; this slice does not add Tasks/resume, Tasks polling or elicitation advertisement. Client capabilities remain empty. Unauthorized, insufficient-scope, reauthorization-required or latched persistence failure closes the connection and reports the settings reconnect message.
- `src/main/mcp/oauth-provider.ts` — SDK `OAuthClientProvider` exposes stored token/client/discovery getters and scoped invalidation (`all/client/tokens/verifier/discovery`). Persistence happens before in-memory mutation and is awaited (`save` returns a Promise because encryption is async); `MCPManager.persistOAuth` chains each connection's writes in call order so a refresh's tokens are never overwritten by an older save whose encryption finished later, and re-checks `assertCurrent` after encrypting; a durable write failure is latched and makes future provider operations fail. Native metadata uses `application_type: native`, `token_endpoint_auth_method: none`, authorization-code/refresh grants and code response.
- `src/main/mcp/oauth-provider.ts:redirectToAuthorization()` — with `callbacks.interactive === false` throws `McpReauthorizationRequiredError('MCP authorization needs the user. Connect it in Settings.')` before any browser call, even when a callback listener is pending
- `src/main/mcp/oauth-provider.ts:prepareForAuth()` — clears a prior listener, generates32random bytes of state and binds one listener. `waitForAuthCode()` returns its full `URLSearchParams` after state/attempt revalidation. `cleanup()` aborts and clears callback/state/verifier. Both state creation and browser redirect require `callback.isPending()`. Consumed or expired listeners cannot authorize again; consuming a valid callback clears its authorization state while retaining the verifier until exchange. A post-connect authorization request requires a new explicit Connect.
- `src/main/mcp/manager.ts:handleOAuthCallback()` — awaits validated full parameters, passes them to `finishAuth`, closes the old client and creates a fresh auto-negotiating HTTP client. Lists tools and cleans the listener before connected. SDK owns issuer checks, registration, PKCE, token exchange and refresh; no hand-built token flow in the manager.
- `src/main/mcp/oauth-callback.ts:startOAuthCallback()` — binds loopback before exposing `/oauth/callback`, reusing the registered port when available. An occupied port triggers a fresh registration. The default consent window is ten minutes. Invalid state/duplicate parameters return 400 and keep the real flow pending. Valid callbacks preserve all parameters for SDK validation; timeout/abort close the listener. Cinna account OAuth shares the listener.

## Renderer Components

- `src/renderer/src/components/settings/AddCustomMcpForm.tsx` — Always creates streamable-http. Name + URL fields, an OAuth/Bearer Token segmented toggle, and (Bearer only) a password-masked token input; disables Connect until the token is filled in when Bearer is selected; Connect/Connecting share a120px minimum width so pending does not move Cancel
- `src/renderer/src/components/settings/DeleteMcpProviderDialog.tsx` — the delete confirm. Mounts once `useMcpAgentsUsing` settles; the mutation is the card's (`useDeleteMcpProvider`, which also invalidates `['agent-mcp']` and `['mcp-agents-using']`)
- `src/renderer/src/components/settings/mcpPresentation.ts` — `mcpProblem(provider)`: the warning sentence, or `null`
- `AddCustomMcpForm`, `AddLocalMcpForm`, `MCPRegistryPicker` — optional `onCreated(id)`, called with the saved connector's id before `onClose`; they use `mutateAsync` because TanStack drops mutate-level callbacks once the form unmounts. `MCPRegistryPicker` also takes `closeLabel` ("Back" inside the attach dialog)
- `src/renderer/src/components/settings/MCPProviderCard.tsx` — Header: status dot, name, the `mcpProblem` warning glyph, and either the trash button (`Delete MCP <name>`, opens the confirm) or, with the `detach` prop, an `Unlink` button (`Detach <name> from this agent`). Shows transport config (command/args for stdio, URL for HTTP), environment variables editor, tool list from connected server, connection status badge, auth status (Shield icon labeled "OAuth authenticated" or "Bearer token configured" per `provider.authType`), an auth-mode toggle + write-only token-rotation input for `sse`/`streamable-http` providers, reconnect/disconnect buttons; Reconnect/Connecting share a120px minimum width. The transport selector appears only for a currently edited stdio card and labels the legacy option `SSE (deprecated)`; selecting remote swaps in URL/auth fields

## Security

- **Stdio servers never receive the user's shell secrets.** `getShellEnv()` sources `.zshrc`/`.bashrc`, which is where `ANTHROPIC_API_KEY`, `GITHUB_TOKEN` and `AWS_*` live; `shellEnvForChild()` narrows that to the SDK allowlist plus the session group (plus `PATHEXT` on win32) before it reaches a third-party binary, and drops any `()`-prefixed value (exported bash functions, the Shellshock encoding). Proxy/CA variables come from `process.env` only, so a shell profile cannot introduce or overwrite them. Anything else is opted into explicitly per server via `config.env`. Full rationale in [Stdio Environment](connections.md#stdio-environment)
- OAuth tokens encrypted at rest via `safeStorage`, stored as blobs in `mcp_providers.auth_tokens_enc`
- A managed connector's and a local directory connector's setting values are encrypted the same way in `mcp_providers.env_secret_enc` and decrypted in `resolveManagedLaunch` / `directoryLaunch` only; `McpProviderDto.env` lists the names with empty values and `envSlots` says whether each has one. A value that was stored in the plain `env` before the encryption existed is moved on the next `mcp:list` (`sealDirectoryEnv`)
- Full client registrations, including unexpected client secrets, persist in an encrypted envelope in `client_info`; tokens are encrypted separately. Boot cleanup encrypts legacy plaintext registrations; it runs in the background (the keystore is async), so it never delays boot, and writes each row compare-and-set on the value it read, leaving a registration the MCP manager wrote meanwhile untouched. Discovery metadata remains JSON. Native public-client registration requests `token_endpoint_auth_method: none`; no hosted CIMD URL is configured. Endpoint/auth changes clear OAuth state.
- Bearer tokens encrypted at rest via the same `safeStorage`-backed `encryptApiKey`, stored in `mcp_providers.bearer_token_enc`; never round-tripped to the renderer (`McpProviderDto`/`McpProviderData` only expose `hasAuth`/`authType`) — the edit-form token input is always blank, write-only
- Tokens decrypted only in main process when reconnecting to authenticated servers
- OAuth redirect uses `127.0.0.1` (not `localhost`) to avoid DNS resolution issues
- Callback server has a 2-minute timeout to prevent lingering open ports

## Verification and limits

- `src/main/mcp/manager.peer.test.ts` with `src/main/mcp/testSupport/protocolPeers.ts` exercises the real SDK against raw modern/legacy HTTP, SSE and stdio peers; includes actual loopback OAuth callback/token exchange, issuer mismatch, insufficient scope, preserved tool errors and persistence failure. UI, repository and keystore edges are mocked there.
- `src/main/mcp/oauth-provider.test.ts` covers real database migration, revision/owner writes, invalidation and latched persistence failure. `src/main/mcp/oauth-callback.test.ts` covers callback path/state/issuer parameters, neutral HTML, timeout and abort.
- `e2e/specs/mcp-connection.spec.ts` uses a local synthetic bearer server for saved HTTP configuration, discovery failure/reconnect, tool display and the disabled legacy transport choice. They do not verify real external OAuth accounts or browser authorization. Broader Tasks/resume and managed-agent work remain separate.
- `e2e/specs/live-mcp-oauth.spec.ts` is the one check against a real OAuth MCP server (below).

### Testing MCP OAuth against a local cinna-core

`live-mcp-oauth.spec.ts` adds one of cinna-core's agent MCP connectors through **Add Custom MCP** (OAuth), approves core's consent page as fixture person A in Playwright's Chromium, and lets the loopback callback finish. It then asserts the card reads Connected with `get_file_upload_url` and `send_message`, and that the stored tokens carry core's issuer. Three restarts follow, each of which must connect with no second `shell.openExternal`: the normal restart, one with the stored record rewritten without `issuer` (a pre-client-2.4 record), and one with no issuer and an access token core refuses. That last one must refresh silently and get the issuer stamped. The client stamps a missing issuer only when it runs its auth flow (on a 401); while the access token is still accepted it is used as is. No tool is called, so no model runs. The connector is deleted by id afterwards.

Prerequisites:

- A running local core and `CINNA_CATALOG_LIVE_FIXTURE` (the JSON from `e2e/fixtures/live-catalog.py create`).
- Core's `MCP_SERVER_BASE_URL` on localhost for the run: `make mcp-set-url URL=http://localhost:8000` in `$CINNA_CORE_PATH` (`../workflow-runner-core`), and `make mcp-set-url` afterwards to go back to `PINGGY_URL`. The client connects to `http://localhost:8000/mcp/<id>/mcp` and checks it against the `resource` core's protected-resource metadata advertises, which is built from that base URL. With a tunnel URL there, the two differ and the connect is refused. The spec skips, naming the reason, when the fixture is missing, core is unreachable, or the advertised issuer is not `http://localhost:8000/mcp/oauth`.

```bash
CINNA_CATALOG_LIVE_FIXTURE=/tmp/catalog.json make e2e-one SPEC=e2e/specs/live-mcp-oauth.spec.ts
```

`shell.openExternal` is recorded from process start by `e2e/fixtures/openExternalRecorder.cjs`, which the fixture's `mainRequire` option loads as `-r`. A stub installed with `electronApp.evaluate` comes after the startup connect, and a failed one would open a real browser.

`mcp:status-changed` is the main-to-renderer connection-status notification; the renderer invalidates the provider query when it arrives. The Transport selector remains visible for every transport so an edit can be reversed.
