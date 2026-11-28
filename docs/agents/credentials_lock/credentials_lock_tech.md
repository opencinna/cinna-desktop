# Credentials Lock — technical reference

Behaviour and rules are in [Credentials Lock](credentials_lock.md); delivery and storage are in [Service credentials](../service_credentials/README.md).

## File Locations

Shared contracts
- `src/shared/credentialsLock.ts` — setting, status DTO, error codes, import plan DTOs, `credentials-lock:changed`, `CREDENTIALS_LOCK_MIN_HELPER_VERSION` (1.29.1).
- `src/shared/inbox.ts` — `CredentialsLockedInboxItem`, `credentialsLockMissText`, `credentialsLockedInboxTitle`.
- `src/shared/vault/protocol.ts` — the helper's `credentials.*` methods and the `system.locked` event.

Main
- `src/main/services/credentialsLock/credentialsLockService.ts` — windows, holds, prompts, scratch.
- `src/main/services/credentialsLock/credentialsLockApi.ts` — what the windows ask for: status, unlock, Lock now, Unseal, import plan and import.
- `src/main/services/credentialsLock/envImport.ts` — pure text planning and rewriting of `credentials/.env`.
- `src/main/services/credentialsLock/scheduledLockMisses.ts` — refused reads of scheduled runs and their Inbox items.
- `src/main/services/credentialsLock/sealing.ts`, `sealCrypto.ts` — Phase 2: availability, key pair, seal/open, fingerprint key.
- `src/main/db/credentialsLockKey.ts` — the key pair and fingerprint key as raw `app_settings` rows.
- `src/main/db/migrations/service-credentials-sealing.ts` — `sealed` and `fingerprint` columns.
- `src/main/services/serviceCredentials/service.ts` — `brokerRoute`, `brokerFor`, `materialize`, `reconcile` of seals, `sealAwareAttach`, `unsealFor`; `files.ts:renderBrokerFiles()`, `removeCredentials()`.
- `src/main/services/serviceCredentials/tokenServer.ts` — the listener; routes and the request `signal`.
- `src/main/services/skillRuntime.ts:engineCredentialEnv()`, `credentialKeySuffix()` — the broker env and the pool key.
- `src/main/services/localAgents/localAgentService.ts:setCredentialsLock()`; `desktopStateService.ts:setCredentialsLock()` and `coerceCredentialsLock()`.
- `src/main/host/desktop/credentialsLockHost.ts` — presence, system events, enabling Phase 2; `credlockFakePresence.ts` — the test hook; `src/main/host/runtimeHost.ts` — the optional `presence`.
- `src/main/hub/core.ts` — registers the route, locks all on shutdown and on the helper's `system.locked`; `src/main/index.ts` — installs the desktop pieces.
- `src/main/vault/moveService.ts` — clears the setting on a move; `src/main/host/desktop/vault/appleVzBackend.ts`, `src/main/vault/backend.ts` — the helper transport for `credentials.*`.
- `src/main/ipc/credentials_lock.ipc.ts`; `src/preload/index.ts` (`window.api.credentialsLock`).

Reader
- `resources/skill-runtime/core/cinna_api/credentials.py` — the skill-runtime reader; the kit reader is `scripts/cinna_credentials.py` in the vendored kit (`resources/cinna-agent-kit/`).

Renderer
- `src/renderer/src/components/agents/local/security/CredentialsLockSection.tsx`, `EnvImportDialog.tsx`, `UpdateCredentialHelperButton.tsx`.
- `src/renderer/src/hooks/useCredentialsLock.ts`.
- `src/renderer/src/components/chat/composerCredentialsLockNotice.tsx`, `AgentChip.tsx`, `ComposerReadiness.tsx`; `agents/local/AgentRowMenu.tsx`, `LocalAgentsList.tsx`.
- `src/renderer/src/components/inbox/InboxCredentialsLockCard.tsx`, `InboxView.tsx`.
- `agents/local/ServiceCredentialsTab.tsx` (Unseal…), `settings/credentialPresentation.ts` (the `sealed` state).

## The broker route

`POST /credentials/all` on the credential token listener, registered by `hub/core.ts` through `serviceCredentialService.registerTokenRoute`. Same listener rules as every route: Host must name the listener, any Origin is refused (403), body at most 4 KB, bearer per agent and per app session, held only while a turn, command or scheduled run holds the agent.

| Status | Body | When |
|---|---|---|
| 200 | `{credentials, generation}` | Unlocked (or an empty set, with no prompt). `credentials` is exactly the array the file would hold; a service-account key travels inline as the entry's `service_account_file` instead of `file_path`. |
| 423 | `{detail:{code:"credential_locked", message}}` | The user refused, the hold (90 s) ended, or the agent locked meanwhile. |
| 401 | `{detail:{code:"unauthorized", ...}}` | Bearer unknown, or the agent is not held now. The readers call this `not_held`. |
| 404 | `{detail:{code:"not_found", ...}}` | The agent's lock is off (also when it was turned off while the read was held), or the agent is unknown. |
| 503 | `{detail:{code:"broker_unavailable", message}}` | The set could not be built (the error is logged without values), or the agent is unlocked but the build was not ready by the deadline. Never `200 []` for a set that was not built. |

Every request has one deadline, `CREDENTIALS_LOCK_DEADLINE_MS` (110 s) from its arrival (`credentialsLockService.deadline()`), covering the build before the hold, the hold (capped at the time left; a request already past it is answered as a hold that ran out) and the build after the approval; past it, 423 while locked and 503 once unlocked. The locked access-token route caps its hold by the same deadline. A shortened hold (`presence.holdMs`, `CINNA_CREDLOCK_FAKE_HOLD_MS`) scales the deadline by the same ratio (4 s → ~4.9 s).

A client that closes before the answer aborts the held read (`signal`), and nothing is sent. The reader decides by status alone and never parses the message.

`generation` is the credential generation, fingerprint-based, so it is the same for a sealed or open row.

## Environment

Set by `skillRuntime.ts:engineCredentialEnv()` for a locked agent, and scrubbed first so a value inherited from the parent cannot leak in:
- `CINNA_CREDENTIALS_URL` — the full `/credentials/all` URL. A non-empty value switches the readers to the broker.
- `CINNA_CREDENTIALS_TOKEN` — the per-agent bearer, the same one used for the Google token endpoint.
- `CINNA_CREDENTIALS_SCRATCH` — the scratch directory for key files.
- **Never `CINNA_CREDENTIALS_PATH`**: with the broker set, a path would invite a reader to a file that does not exist. `CINNA_CREDENTIALS_TOKEN_URL` stays for a Google record.

The spec key gains `:broker` (`credentialKeySuffix`), so turning the lock on or off respawns a warm engine once; locking and unlocking change neither the env nor the key, so they respawn nothing.

## Readers

Both read the broker with the same errors: 423 or a refused connection raise `CredentialLocked` ("Cinna is not running" is the second), 401/403 raise `CredentialError` with `not_held`, and anything else `broker_error`. Only a 200 is cached, per process, for 5 s, keyed by URL and bearer; `access_token` reads afresh and drops the cache once the token endpoint answered. A read that fails raises from every lookup instead of answering as if nothing were linked. Requests are unredirected and never through a proxy, 120 s timeout. The skill-runtime reader's `access_token` of a locked agent waits up to 120 s too (Desktop may hold it for the unlock) and raises `CredentialLocked` (declined, timed out, locked meanwhile, or Cinna not running: for the token endpoint only once the synced token has no life left) or `CredentialError` (the broker refused or could not answer); `CredentialRefreshError` stays what a failed refresh raises, as in core's cloud reader. The kit reader landed with contract 1.29.0; the floor is 1.29.1 (`HELPER_VERSION` 1.29.1, `CREDENTIALS_LOCK_MIN_HELPER_VERSION`), and an older helper is refused by `credentialHelper.predatesBroker()`.

A service-account key is written to `$CINNA_CREDENTIALS_SCRATCH/<pid>/<id>.json` (0700/0600) by the process that needs a path, and removed at its exit by the process that wrote it. The skill-runtime reader never makes the scratch directory itself: with it gone (a lock) it raises `CredentialLocked`. Since 1.29.1 the kit reader does not recreate it either; a forked child does not remove its parent's files.

## Services and key methods

- `credentialsLockService.request()` — a read: immediate when unlocked, else held with the 90 s timer and one prompt per agent (`raise`, `sheet`). `unlock()`, `confirm()` (the setter's presence for a looser setting), `touch()`, `lock()`, `lockAll()`, `forget()`, `sweepScratch()` (startup), `status()`. State is in memory only.
- `brokerRoute()` and `brokerFor()` in `service.ts` — the answer and the env; `brokerFor` fails closed on an outdated helper or a listener that will not start.
- `localAgentService.setCredentialsLock()` — validation, vault refusal, helper check, presence for a looser setting, the sidecar write, `credentialsLockChanged()` (at lock-on removes the generated files at once, then queues a materialization).
- `unlockedWriteCheck()` in `service.ts` — the `validate` every `writeCredentials` call gets (materialize's writes and `writeKeyChanges`, which also carries a Google renewal): the account guard and the setting still off, run right before the first byte. Lock-on writes the setting before it removes the files, so no write lands after the removal; a materialization that loses the race returns the locked build instead, and an in-place token write is skipped (the cached row keeps the token). It returns codes as data (`denied`, `vault_agent`, `helper_outdated`, `not_found`, `invalid_input`): a thrown code never reaches the renderer.
- `credentialsLockApi.envImportPlan()` / `envImport()` — the plan is kept in main behind a random token with the file's stamp (mtime, size, SHA-256) read in the same read as the plan; the import reads again under `importLocalRecords`' hold, compares the stamp, checks it once more before the rename, and writes through a temp file renamed over the original keeping its mode. A link is never followed.
- `scheduledLockMisses.record()` / `take()` / `raise()` — recorded only while exactly one shared hold is on the agent and it carries a run id (`HoldOrigin.runId`, set only by scheduled runs). A scheduled command: `commandService` carries the occurrence id and `localScheduleService` takes it on completion, raising only on failure. A scheduled prompt: `scriptRuntimeService` finds the occurrence by its job run (`localScheduleRepo.occurrenceByRun`; only a `static_prompt` occurrence — a command's follow-up inspection job carries its occurrence's run too and is not attributed), passes the job run id as `scheduledRunId` through `runExecutionService.start` to the driver's `RunInput`, the ACP driver records it on the turn's hold, and `finish()` / `interrupt()` take and raise it once the run has ended (completed, error, cancelled, interrupted — never while it waits on an Inbox answer), whatever the outcome (`runKind: 'prompt'`, worded "ran while"). At most 50 items per profile, in memory.

## Setting storage

`desktopStateService.setCredentialsLock()` writes only the `.delegations` sidecar under userData (beside delegation permissions), not the folder's own state file, so it never races a turn and a folder write cannot clear it. A state write that does not name the lock keeps the one on disk; only a deliberate null turns it off. `coerceCredentialsLock()` reads a record with an unknown window as on, with the default.

## Phase 2

- **Eligibility.** Enabled only on darwin/arm64 (`installCredentialsSealing`), never under `CINNA_CREDLOCK_FAKE` in an unpackaged build. Whether the helper can seal (trusted parent, macOS 15+, a Secure Enclave) is asked once per session via `credentials.availability`; a transient failure is retried later, not kept for the session.
- **Helper methods** (`HelperRequestMap`): `credentials.availability` (`{ok, flavor, seKeyId}` or a reason), `credentials.createKey` (public half, wrapped private half, SE key id, flavor; no prompt), `credentials.unlock` (opens the wrapped half after the helper's own prompt; params carry `purpose` `read`/`lock-off`/`attach`, the agent name, up to one credential name and `more`, and a `promptId`), `credentials.approve` (a presence confirm for `lock-off` or `lock-longer`, no key), `credentials.cancel` (by `promptId`: takes down a showing prompt or keeps a queued one from showing). Event `system.locked` `{why}` (screen lock, sleep, user switch, logout), seen by the helper whether or not a vault exists.
- **Key storage.** `credentialsLock.key` (`{v:1, publicKey, wrapped, seKeyId, flavor, createdAt}`) and `credentialsLock.fingerprintKey` (32 random bytes, keystore-encrypted) in raw `app_settings`; neither is an `AppSettingsSchema` setting, so Settings never reads them.
- **State** (`sealing.ts:state()`): `on`, `unavailable`, `other-build` (stored key's flavor or SE key id differs, or the helper cannot open it), `temporarily-unavailable` (a key is stored and the helper does not answer).
- **Rows.** `service_credentials.sealed` (0/1) and `fingerprint` (JSON of the entry's shape plus a keyed MAC with Google token fields stripped). A sealed payload is `cinna-sealed-v1:` ECIES inside the keystore layer; the column lets the rule be checked without decrypting. Migration `service-credentials-sealing`: idempotent column adds, no DML.
- **Sealing rule (L12) in code.** `sealDecision()` seals a write only when every attaching agent has the lock; `reconcile` brings every row in line after each change (seal what only locked agents use, unseal what an agent without the lock uses, drop sealed cloud values this build cannot open so Core delivers them again). A sealed record a materialization cannot open is delivered as a token-less entry in its slot (`unavailable_reason` `sealed_other_build` for another build's key, `sealed` while this build's key is not in memory), in the file and the broker alike, so a reader names the reason instead of falling back to `credentials/.env`. A sealed local record attached to an agent without the lock has attachment state `sealed` and carries that entry until `unsealFor()` (the **Unseal…** button, `credentials-lock:unseal`) runs after a helper prompt.
- **Key lifetime.** Held in memory while any agent is unlocked or work pins it (a lock-off unsealing, an attach); `dropKeyIfIdle()` zeroes it, `lockAll()` forces it. Best effort: the base64 string it arrived in and the ECDH objects keep their own copies and cannot be zeroed.
- **Cancel.** A hold that ends with nobody approving cancels the helper's prompt, except one raised by the **Unlock** button, which the user asked for.

## IPC channels

`credentials-lock:status` (agentId) → `CredentialsLockStatusDto`; `:set` (agentId, `{lockAfterMs}` | null); `:lock-now`; `:unlock`; `:unseal`; `:env-import-plan`; `:env-import` (agentId, token); `:dismiss-inbox` (id). Pushed: `credentials-lock:changed` `{agentId}` on every change of lock state or pending reads. Every answer is `CredentialsLockResult` data, never a thrown code.

## Configuration and test hooks

- `CINNA_CREDLOCK_FAKE=1`, honoured only unpackaged: presence never raises a real prompt and Phase 2 is off. Each prompt is appended as `{reason, at}` to `<userData>/credlock-fake-prompts.jsonl` and answered from `<userData>/credlock-fake.json` (`{"answer": "approve" | "deny" | "hang"}`, re-read on every prompt; missing or unreadable is `deny`; `hang` never answers, like a sheet nobody looks at).
- `CINNA_CREDLOCK_FAKE_HOLD_MS` shortens the broker's hold (default `CREDENTIALS_LOCK_HOLD_MS`, 90 s).
- Specs: `e2e/specs/credentials-lock.spec.ts` (kit agent through unlock on use, Lock now, a refusal, the composer's waiting notice, a scheduled command's Inbox card, a scheduled prompt's turn on the fake ACP engine with a read under it and its card, the `.env` import, turning the lock off — asserting after every step that no credential file exists) and `e2e/specs/live-credentials-lock.spec.ts` (billed: one OpenCode turn through OpenRouter on `gpt-5.6-luna`; its first run stopped in setup and the arrange now relaunches first; **not yet run successfully**). Unit tests sit beside the services (`credentialsLockService.test.ts`, `credentialsLock.test.ts`, `credentialsSealing.test.ts`, `envImport*.test.ts`, `scheduledLockMisses.test.ts`) and `scripts/vault/helper-smoke.mjs` covers the helper methods.

## Security

- The setting lives in userData, not the folder; the bearer exists only in the engine env and is registered for redaction like other secrets; values returned from the broker are registered with `rememberCredentialSecrets`.
- The import plan the renderer sees holds names only; the stamp never leaves main.
- Scratch is `0700`, swept at startup and removed at every lock.
- `credentials/.env` is outside the lock by design; the import is the way in.
