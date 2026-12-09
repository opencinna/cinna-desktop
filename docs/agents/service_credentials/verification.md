# Credential delivery verification — 2026-09-21

Tests use dummy service secrets. Real Desktop authorizations were limited to two disposable accounts on the local Core at `http://localhost:8000`. Electron tests use isolated userData and a test-only keystore adapter; they do not alter the developer's real keychain. These accounts are deleted after verification.

| Check | Result |
| --- | --- |
| Desktop complete Vitest suite | 6,554 passed; 6 existing skips |
| Added ACP/command lock probes, together with their regression suites | 176 passed |
| Final focused storage/helper/redaction/live-stream checks | 34 passed |
| Desktop Node, renderer, E2E typechecks | passed |
| Desktop production build | passed |
| Headless Hub boundary + durable transcript/reconnect probe | passed |
| Core delivery, kit API/scaffold, SMTP and environment-builder tests | 280 passed; 10 environment-dependent skips |
| Core frontend TypeScript build check and new API Python lint | passed |
| CLI contract and local-import suites | 129 passed; 2 skips |
| Isolated Electron local credentials and UI create/attach/detach | passed |
| Live Core owned/shared attach, rotation, opt-out, account switch, logout | passed |
| Existing kit `.env` actions and bare-folder menu | 2 passed |
| Delegated kit requester → bare executor, blocked report, reply, completion | passed, including separate attachments and redaction |
| Live admin CLI account | metadata 200; materialization 403 |

Pinned runtime probes used fake loopback providers, disposable homes, real ACP adapters/binaries, and a shell child that read `CINNA_CREDENTIALS_PATH` outside its cwd. All passed: Claude Code 2.1.276 / adapter 0.76.0; Codex 0.155.0 / adapter 1.11.0; OpenCode 1.18.27. They verify environment propagation and external-file access, not a promise of OS isolation.

Service tests also exercise unavailable encryption, permissions/write-on-change, authored-file preservation, tracked-path refusal, a service-account side file written into a committed kit agent at `credentials/<id>/credentials.json` with `git status` unchanged, and removed with its folder on detach (`files.test.ts`), stable attachment identity after profile recreation, busy-turn revocation, malformed-list preservation, account/suspend response invalidation, shared offline TTL, cleanup failure, moved bare folders, and Python helper precedence/placeholder/transform behavior. Screenshots of the new Settings and Agent Credentials surfaces were reviewed; create/attach/detach was driven through the UI.

## Repeating locally

From Desktop:

```sh
npm test
npm run typecheck
npm run test:hub
npm run build
npx vitest run -c vitest.contract.config.ts src/main/agents/drivers/acp/contracts/credentials.contract.test.ts
npx playwright test -c e2e/playwright.config.ts service-credentials.spec.ts open-credentials-env.spec.ts delegation-bare.spec.ts
```

The live Core case is opt-in. With local signup enabled, run `e2e/fixtures/create-live-credentials.py` in Core's backend container and redirect stdout to a private (`umask 077`) temporary file. It creates disposable owner/recipient users, a shared dummy token, and interactive PKCE Desktop authorizations. Pass the file as `CINNA_CREDENTIALS_LIVE_FIXTURE` for `service-credentials.spec.ts`. The test deliberately logs out/revokes the owner Desktop client; use new authorizations for another run. Delete both disposable users via `DELETE /api/v1/users/me` using their fixture web headers, then remove the fixture file. Never commit it.

From Core:

```sh
docker compose exec -T backend pytest tests/api/external/test_desktop_credentials.py tests/api/cli/test_local_agent_kit.py tests/unit/test_local_kit_tool.py tests/api/credentials/test_email_smtp_credential.py tests/api/credentials/test_credential_service_uri_env_sync.py -q
```

From CLI: `.venv/bin/python -m pytest tests/test_kit_contract.py tests/test_local_import.py -q`.

The local development Core migration was applied. These are working-tree changes; no production deployment or release was performed. Other installations need the Core migration/backend/frontend followed by a Desktop build.


## Review corrections — 2026-09-22

The nine review findings were addressed. Activation isolates unsafe or undecryptable agent folders, stored token identity is read without network refresh, and Linux service-credential storage policy no longer changes the existing provider/OAuth keystore. Redaction covers raw and JSON-escaped secrets, including `api_key`. Permission refusals keep polling, empty credential fingerprints survive lifecycle changes, and attachment changes wait for the current turn. Readiness and both Core helper copies match type plus service identity. Desktop validates and displays sibling publication ledgers with legacy manifest fallback.

Regression coverage includes symlink and decryption failures alongside a healthy agent, expired stored token identity, offline recovery and stalled startup requests, every streaming split of escaped PEM/password/API-key values, a scheduled 403 recovery followed by 401 stop, stable empty and unchanged attached fingerprints, rotation, queued detach and account-switch invalidation, wrong-service token rejection, and publication-ledger precedence.

Fresh checks after these fixes:

- Complete Desktop Vitest suite: **6,570 passed, 6 existing skips** (399 test files).
- Node, renderer and E2E typechecks, production build, and Hub boundary/durable transcript probe passed.
- Core kit/API tests: **270 passed, 10 skipped**.
- CLI kit/import tests with live Core layout parity enabled: **130 passed, 1 skipped**.
- Isolated Electron credentials/UI, `.env`, and delegation tests: **5 passed**.
- Fresh live Core owner/shared attach, rotation, opt-out, account isolation and logout: **1 passed**. Both disposable accounts and the private authorization fixture were deleted afterward.

The sandbox blocks localhost server binding; integration tests were rerun with local-server access. The full-suite run also exposed two fixed-delay races in the test helper; it now acquires the real queued turn lock.


## Credential UI and profile sync — 2026-09-22

Settings actions now use the shared Settings button component. Local creation starts with searchable type cards and opens the selected form; all types expose Service URI with contextual help. The remote toolbar places Manage on Remote beside Refresh. Core’s standard forms, OAuth forms, SSH metadata editor, agent API connection/key editors, and MCP connection editor all save Service URI as top-level metadata; template field-sharing offers it for every type.

Manual sync carries the displayed profile ID through IPC, rejects stale-profile actions, and owns its in-flight operation by profile and lifecycle epoch. Retirement aborts credential HTTP calls. Sensitive requests use `cache: no-store`, avoiding browser ETag/304 ambiguity and persistent caching of delivered values, with a 30-second request deadline. Unsupported endpoints and server failures have distinct UI errors and scoped diagnostic logs.

The complete Desktop suite passed **6,589 tests (6 existing skips)**. Verification also includes 46 focused Desktop checks, 15 browser-driven Core credential form saves, Desktop/Core typechecks and production builds, the Electron picker/create/attach/detach flow, and fresh live Core repeated unchanged-list sync, rotation, revocation and account-isolation checks. The live Electron test also opens the remote credentials screen and uses Refresh successfully. Disposable live accounts and authorization fixtures are deleted after each run. Picker, form/help, remote toolbar, and Core Service URI screenshots were visually reviewed.

A final metadata-edit regression verifies that changing or clearing an API token’s Service URI also updates its compatibility field without replacing the secret. All 22 service tests passed after that change, followed by a fresh Desktop build and successful live Core/UI run.

Run Core’s UI regressions with `node --test tests/credentialForms.test.mjs` from `frontend/`.

## Profile request identity — 2026-09-22

Credential list IPC now carries the renderer’s profile ID and server URL, as does manual sync. Both are checked against the active profile before returning its data or starting HTTP. The query key includes the server URL and discards cancelled responses. The shared HTTP client rejects session/server changes during token resolution and includes the profile ID in failure logs. Remote settings show the destination server explicitly.

Validation: 40 credential regressions and 52 related HTTP-consumer tests passed, along with all typechecks and the production build. A two-host Electron regression switches from a server returning 404 to a working server through the real profile switcher, verifies the old error disappears, and proves Refresh makes no additional request to the old host. The full live credential test also passed through `http://localhost:5173` (the frontend URL used by the local profile), including repeated sync, owned/shared delivery, rotation, revocation, and the Refresh button. Disposable Core accounts were removed. This confirms local Core supports the route; the originally reported wrong-host click could not be directly inspected because computer-use access was unavailable.

## Multi-account attachments — 2026-09-22

Delivery now covers every eligible account rather than the current profile alone, so the earlier account-switch expectations above were replaced. A profile switch no longer retires the account, rewrites files, or rejects a queued attachment change. What is invalidated now is an account that leaves the eligible set.

Service tests cover:
- delivery across profile switches, with attachment intent restored after profile recreation;
- two eligible accounts delivered to one agent, with `current_user` written only while a single account contributes;
- one Core record attached under two accounts written once;
- an attached record pruned once Core stops listing it;
- a locked password profile's attachments held back until it is unlocked;
- a logged-out account staying ineligible until that profile is activated again;
- detaching a signed-out account's reference, which stays detached when the account returns;
- a list or delivery discarded when its account becomes ineligible mid-flight;
- a queued attachment change rejected when its account becomes ineligible, but not on a profile switch.

Activation tests check that switching never retires, and that unlock changes and renewal of any profile recompute the set. The ACP driver test checks that preparation depends only on the agent. Renderer tests cover the picker (grouping, in-place **Attached** card, per-card pending and error, local-use refusal, cross-group search, Escape), an in-flight attach surviving a detach made before it lands, and **Detach** on a signed-out account's row. The E2E spec attaches through `attachOptions` and the picker.

`ServiceCredentialsSection.test.tsx` covers the **About remote credentials** tip beside the remote title. No test asserts that renewing a newly eligible account syncs it once; `activation.test.ts` checks only that renewal of any profile reaches `renewed`.

Focused run of those seven files (`service.test.ts`, `activation.test.ts`, `authService.test.ts`, `acpDriver.test.ts`, `CredentialAttachModal.test.tsx`, `ServiceCredentialsTab.test.tsx`, `ServiceCredentialsSection.test.tsx`): **221 passed**. `npm run typecheck` (main, renderer, E2E) passed. The full suite, build and isolated E2E were not rerun for this section.

The live-Core case in `service-credentials.spec.ts` was rewritten for multi-account delivery and **has not been run against a live Core**. Both passwordless profiles are now eligible, so the agent holds the shared record under both accounts. The test now expects that revoking local use stops only the recipient's copy while the owner's keeps delivering (one `ready` attachment, rotated value still in the file), that switching back to the owner changes nothing, and that logging out of the owner removes the file. The earlier live results above were recorded against the single-account behaviour, where revocation removed the file.

## Shared credential rows — 2026-09-22

The three lists now render one row, account groups are headed by the account reference, remote records link to their Core page, local rows edit and confirm deletion inline, and the agent tab lost **Move up**.

Tests cover:
- `credentialPresentation.test.ts`: status derived from a record, most blocking first, and an attachment state taking precedence over it; ownership labels; the Manage URL suffix-joined onto a server with and without a path prefix or trailing slash, and null without a Core id or with an unparseable server; the account reference preferring the Cinna full name, dropping an email that repeats the name, and keeping an unparseable host as stored;
- `ServiceCredentialsSection.test.tsx`: the row's parts, including the Service URI as code; a local row edited inline, with the other rows, every trash icon and **Add Credential** disabled while the form is open; its header closing the form, and closing a delete confirm rather than switching to the form; the delete confirm inside the row; **Manage** opening Core's page and reporting a refused open; the remote header's account reference and host link; **Add Credential** as the dashed button;
- `ServiceCredentialsTab.test.tsx`: the **Attached Credentials** heading, its **(?)** and **Attach**; row status and ownership icons; an account group's heading and host link; **Manage** for a cloud row only; no **Move up**; no **Manage** on a signed-out account's row;
- `CredentialAttachModal.test.tsx`: the status icon on a card that needs attention and none on a healthy one;
- `service.test.ts`: `serverUrl` and `account` on account attachments, null on local and signed-out ones.

A focused run of those five files passed **69 tests**. Typecheck, build and the full suite were not rerun for this section. No test covers the display-name refresh in `authService.updateUser`. The E2E selectors in `service-credentials.spec.ts` were updated to the new rows, the **Detach** accessible name and the host link, but **the spec was not run** for this section, so the isolated and live Electron cases are unverified against the new UI.

## Issued Agent API keys — 2026-10-07

Desktop lists and materializes issued `agent_api` keys (`?include=agent_api_keys` on both calls), fails closed on any non-active key, blocks an insecure `base_url`, polls every minute while a live key is attached, syncs at turn start within a 5 s budget, and writes a key's rotation or loss while a turn runs. The kit bundle moved to contract 1.7.0 (`make kit-sync` against a **dirty** core working tree: `kit.lock.json` records `core_source: working-tree`, `core_dirty: true`, and the same core commit as before), and the credential helper's update check compares against the bundled `HELPER_VERSION`.

Tests cover:
- `service.test.ts`: active, revoked, paused and unknown statuses (token dropped, token-less entry, no materialize call); refusal backstop and the list winning over it on the next pass; foreign or status-less `agent_api` items not cached; the address guard (https, loopback http and account-origin http accepted; anything else stored token-less until the revision changes); ISO expiry read for keys only; duplicate-slot and `current_user` rules with an unavailable key; adaptive polling; the turn-start bounded sync gated on the last attempt; a key-only write during a running turn, and a mixed change waiting for the exclusive hold;
- `cloud.test.ts` (the opt-in query on both calls), `db/serviceCredentials.test.ts` (key facts defaulting to null, `keyStub` kept out of the DTO), `helper.test.ts` (version comparison), `localScheduleScheduler.test.ts` (interval getter, `reschedule`);
- renderer: `credentialPresentation.test.ts` (status labels with and without issuer/producer, ownership label), `CredentialAttachModal.test.tsx`, `ServiceCredentialsTab.test.tsx`, `ServiceCredentialsSection.test.tsx`;
- `service-credentials.spec.ts` (E2E, fake Core).

No test run is recorded here for this section: rerun the files above and `npm run typecheck` before relying on it. The kit is built from an uncommitted core tree, so `make kit-sync` must be rerun once core commits contract 1.7.0.

## Google OAuth credentials — 2026-10-17

Desktop connects, lists, materializes and renews Google OAuth credentials brokered by cinna-core (kit contract 1.14.0 when it was verified, since moved to 1.15.0; helper 1.14.0). The kit bundle was synced from a core commit; read `core_commit` and `core_dirty` in `kit.lock.json` for whether the render was from a clean tree.

Tests cover:
- `tokenServer.test.ts` (the loopback endpoint on a real socket): one port and one bearer per agent for the session; a live agent answered through the handler, `no-store`, with `min_ttl` clamped; a wrong or missing bearer, and an agent no turn holds, both 401; another `Host` and any `Origin` refused before anything else; one route, the rest 404; a malformed or oversized body refused; Core's refusal and `Retry-After` passed through; every bearer forgotten on close; Core's defaults for the body;
- `service.test.ts`: the connect flow (create on Core, open the browser, poll lightly and attach the ready record; a replaced flow announced gone; Cancel keeping the record; `timeout` when the window closes; Core's refusals as coded errors; reconnect regenerating once Core reports a new grant); `oauth_status` mapped to the attachment states and to token-less entries; a pending record not offered or auto-attached unless already attached; `token_unavailable` backoff; the endpoint end to end (offered only with a Google record attached, 401 for a wrong bearer or an ended turn, 404 for an unattached record, cache and file rewritten before the answer, Core's refusals mirrored and a lost grant recorded, 503 uncoded when Core is unreachable, the reply wait when a preparation holds the file), and the real Python helper against it (endpoint, coded error, retry, bypassing `http_proxy`, the 401 fallback); the fingerprint staying put on renewal and moving on a token-less entry; a renewal written while a turn runs and a mixed change waiting;
- renderer: `CredentialAttachModal.test.tsx` (the New card, chooser, waiting and failed views), `ServiceCredentialsTab.test.tsx` (the flow row, **Reconnect** for owned records only), `ServiceCredentialsSection.test.tsx`, `credentialPresentation.test.ts` (Google status labels), `FinishSetupDialog.test.tsx`;
- `service-credentials.spec.ts` (E2E, fake Core with `FakeGoogle` records): the New flow through consent played by the test.

**Not covered.** The flow ending when its account leaves the eligible set or the profile is switched has no test that this review found. No test or live run against a real Google consent is recorded; the endpoint is exercised against a fake Core only. No test run is recorded for this section: rerun the files above and `npm run typecheck` before relying on it.

## OAuth applications (`oauth2_app`) — 2026-12-05

Desktop lists, authorizes, delivers and serves tokens for Core's `oauth2_app` records (kit contract 1.34.0, re-synced in 950e8b70) through the Google OAuth path generalised to `isOAuthAuthorizableType`. **No test run is recorded for this section**: rerun the files below, `npm run typecheck` and `npx electron-vite build` before relying on it.

Tests cover:
- `cloud.test.ts`: the applications list validated row by row (bad id, name or description dropped, duplicates dropped, null without a `data` array), `createOAuth` sending `oauth_app_id` and `service_uri` only when given;
- `service.test.ts`: `app_disabled` parsed from the list, written as a token-less `oauth_app_disabled` entry and held after a materialize refusal or an access-token 409; `renewable()` skipping it; `authorizeSlot` for an `oauth2_app` slot (one application used, none `no_oauth_apps`, several without an id `oauth_app_choice`, an id used, an unknown id `oauth_app_not_found`, a reconnect ignoring the applications); `createOAuth` requiring the id; the token endpoint served for an `oauth2_app` record; `oauthAppName` and `grantedUserName` taken from a delivery;
- renderer: `credentialPresentation.test.ts` (`app_disabled` health, provider-named grant wording, `oauthAccountLabel`), `CredentialAttachModal.test.tsx` (the card absent with no applications, the chooser connecting with the picked one), `FinishSetupDialog.test.tsx` (the none, one and several lines; the select passing its id), `ComposerReadiness.test.tsx` (one application authorizes in the row, several fall back to Finish setup), `ServiceCredentialsTab.test.tsx`, `ServiceCredentialsSection.test.tsx`.
- app names and app-less records: `service.test.ts` (names from the list before any delivery, a listed null `oauth_app_id` differing from an absent one; Authorize and an attached Reconnect choosing an application for a record with none; a refused application dropping the cached list; a record with its own application renewed with no body and marked `renewsApp`; Core's `provider_error` message reaching the skill-runtime reader), `FinishSetupDialog.test.tsx` and `ComposerReadiness.test.tsx` (a record's own application named, no list needed).
- plugin slots (2026-12-05, kit 1.35.0): `skillSlots.test.ts` (a plugin's slots folded into the skills', one entry naming both), `service.test.ts` (the match 404 and 422 as `matched: false`, one match used, none `no_matching_oauth_app`, an explicit id outside the match `oauth_app_choice`, the attach rechecked under the lock, the detach retried when a turn held the agent), `oauthAppToken.test.ts` (the bundled `access_token` against the real token server, unlocked and through the broker), `marketplace-plugin-credentials.spec.ts` against a fake core, and `cinna-integration-plugin-credentials.spec.ts` (`make e2e-integration-plugin-credentials`) against a real local core and Odoo. No run is recorded here; rerun them before relying on it.

**Real application.** `cinna-integration-oauth2-app.spec.ts` (`make e2e-integration-oauth2-app`) and `cinna-integration-plugin-credentials.spec.ts` (`make e2e-integration-plugin-credentials`) authorize against a real local core and Odoo; the unit tests above fake Core's answers.

## API token schemes and parameters (kit contract 1.39.0)

Local `api_token` records gain Basic and query schemes and named parameters, and a slot may declare both. **No test run is recorded here**: rerun the files below and `npm run typecheck` before relying on it. The two E2E specs are manual and each is run alone (`make e2e-one`); the second needs a local cinna-core.

Tests cover:
- `src/shared/apiTokenAuth.test.ts`: core's ten messages verbatim and in core's order; only the chosen scheme's input validated; parameters normalised and a declared secret field forced secret; Basic as base64 of the UTF-8 `username:token`; bearer and custom byte-identical to the derivation before parameters; query with no header pair; one-pass rendering; `missing_fields` order; declared fields, `auth` and the flat `params.<key>` form of the lock.
- `service.test.ts`, `helper.test.ts`: the record's shape in metadata without values, its stored declared fields winning on update, a replace that omits the write-only scheme input keeping the stored one and one nobody can supply refused, the C2 payload for every scheme with the entered values kept out of every file, the Finish setup state carrying a slot's and a plugin slot's `auth` and fields.
- `serviceCredentialRedaction.test.ts`: a query value, secret parameters and a Basic header's base64 redacted; a non-secret parameter never.
- `scannerService.test.ts`, `localAgentService.test.ts`, `pluginSkills.test.ts`, `skillRuntime.test.ts`: expected `.env` names for declared fields, the slot's auth lines written with the token unless `.env` has a type, a plugin's declaration merged as core merges it, the helpers and their messages.
- `validator.test.ts` (commit a9d36f34): each `auth` and `declared_fields` warning, never an error.
- renderer: `LocalCredentialForm.test.tsx` (Advanced parameters closed by default and opened only for a scheme or parameter refusal, the scheme's own input, the 20-entry limit, what is sent, Replace's write-only inputs), `FinishSetupDialog.test.tsx` (labelled declared fields, defaults, an optional field set in `.env`), `ServiceCredentialsTab.test.tsx`.
- E2E: `api-token-params.spec.ts` (V7 the form and the C2 file, V8 Credentials Lock and Finish setup) on the fake engine; `cinna-integration-api-token-params.spec.ts` (V6, Core's own `api_token` records with parameters, Basic and Query, materialized as the C2 shape).
