# Credentials Lock — technical reference

Behaviour and rules are in [Credentials Lock](credentials_lock.md); delivery and storage are in [Service credentials](../service_credentials/README.md).

## File Locations

Shared contracts
- `src/shared/credentialsLock.ts` — setting, status DTO, error codes, protected-value, outside and preview DTOs, `credentials-lock:changed`, `CREDENTIALS_LOCK_MIN_HELPER_VERSION` (1.29.1) and `CREDENTIALS_FILE_MIN_HELPER_VERSION` (1.30.0), the file outside reasons, `ProtectedFileInfo`, the Reveal kinds.
- `src/shared/inbox.ts` — `CredentialsLockedInboxItem`, `credentialsLockMissText`, `credentialsLockedInboxTitle`.
- `src/shared/vault/protocol.ts` — the helper's `credentials.*` methods and the `system.locked` event.

Main
- `src/main/services/credentialsLock/credentialsLockService.ts` — windows, holds, prompts, scratch.
- `src/main/services/credentialsLock/credentialsLockApi.ts` — what the windows ask for: status, unlock, Lock now, Unseal, Protected values (list, Replace, Reveal, Remove), the lock-on preview, notice dismissal.
- `src/main/services/credentialsLock/autoProtect.ts` — automatic protection of `credentials/.env` and of the files directly in `credentials/`, and Finish setup into the lock.
- `src/main/services/credentialsLock/lockedFiles.ts` — `lockedFileNames(agent)`: the filenames of an agent's attached local Secret files, for the prompt's list (metadata only; never throws).
- `src/main/services/credentialsLock/envImport.ts` — pure text planning and rewriting of `credentials/.env` (used by `autoProtect.ts`).
- `src/main/services/credentialsLock/scheduledLockMisses.ts` — refused reads of scheduled runs and their Inbox items.
- `src/main/services/credentialsLock/sealing.ts`, `sealCrypto.ts` — Phase 2: availability, key pair, seal/open, fingerprint key.
- `src/main/db/credentialsLockKey.ts` — the key pair and fingerprint key as raw `app_settings` rows.
- `src/main/db/migrations/service-credentials-sealing.ts` — `sealed` and `fingerprint` columns.
- `src/main/services/serviceCredentials/service.ts` — `brokerRoute`, `brokerFor`, `materialize`, `reconcile` of seals, `sealAwareAttach`, `unsealFor`; `files.ts:renderBrokerFiles()`, `removeCredentials()`.
- `src/main/services/serviceCredentials/tokenServer.ts` — the listener; routes and the request `signal`.
- `src/main/services/skillRuntime.ts:engineCredentialEnv()`, `credentialKeySuffix()` — the broker env and the pool key.
- `src/main/services/localAgents/localAgentService.ts:setCredentialsLock()`, `credentialsLockWrote()`; `watcherService.ts:onCredentialsDirChanged()`; `turnLock.ts:CREDENTIALS_PROTECT_OWNER`; `promptAssembly.ts:CREDENTIALS_LOCKED_RULE` and `credentialsLockedFilesLine()` (set from `agents/drivers/index.ts` and `engine/engineConfigSource.ts`); `desktopStateService.ts:setCredentialsLock()` and `coerceCredentialsLock()`.
- `src/main/host/desktop/credentialsLockHost.ts` — presence, system events, enabling Phase 2; `credlockFakePresence.ts` — the test hook; `src/main/host/runtimeHost.ts` — the optional `presence`.
- `src/main/hub/core.ts` — registers the route, locks all on shutdown and on the helper's `system.locked`; `src/main/index.ts` — installs the desktop pieces.
- `src/main/vault/moveService.ts` — clears the setting on a move; `src/main/host/desktop/vault/appleVzBackend.ts`, `src/main/vault/backend.ts` — the helper transport for `credentials.*`.
- `src/main/ipc/credentials_lock.ipc.ts`; `src/preload/index.ts` (`window.api.credentialsLock`).

Reader
- `resources/skill-runtime/core/cinna_api/credentials.py` — the skill-runtime reader; the kit reader is `scripts/cinna_credentials.py` in the vendored kit (`resources/cinna-agent-kit/`).

Renderer
- `src/renderer/src/components/agents/local/security/CredentialsLockSection.tsx`, `ProtectedValuesList.tsx`, `UpdateCredentialHelperButton.tsx`; `components/settings/LocalCredentialForm.tsx`, `agents/local/FinishSetupDialog.tsx`; `chat/AgentConnectionDetails.tsx` (the popup row, `credentialsRowState`); `utils/credentialsLockText.ts`.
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
- `autoProtect.ts` — see [Automatic protection](#automatic-protection) below.
- `scheduledLockMisses.record()` / `take()` / `raise()` — recorded only while exactly one shared hold is on the agent and it carries a run id (`HoldOrigin.runId`, set only by scheduled runs). A scheduled command: `commandService` carries the occurrence id and `localScheduleService` takes it on completion, raising only on failure. A scheduled prompt: `scriptRuntimeService` finds the occurrence by its job run (`localScheduleRepo.occurrenceByRun`; only a `static_prompt` occurrence — a command's follow-up inspection job carries its occurrence's run too and is not attributed), passes the job run id as `scheduledRunId` through `runExecutionService.start` to the driver's `RunInput`, the ACP driver records it on the turn's hold, and `finish()` / `interrupt()` take and raise it once the run has ended (completed, error, cancelled, interrupted — never while it waits on an Inbox answer), whatever the outcome (`runKind: 'prompt'`, worded "ran while"). At most 50 items per profile, in memory.

## Automatic protection

`autoProtect.ts` (core module, no Electron). `hub/core.ts` calls `autoProtect.start(watcherService)`, which listens to `onCredentialsDirChanged`; the watcher also calls it once per agent when a root starts being watched. `schedule(agentId)` is a no-op unless started and the agent is a kit agent with the lock on, then arms a wait: each further event re-arms it, and the scan runs when `autoProtectTiming.stableMs` (2 s; tests shorten it) has passed. `lockTurnedOn()` (from `setCredentialsLock`) resets the agent's memory and schedules.

- **Chain.** Everything that writes one agent's `desktop.json` (a protection, Finish setup's `saveSetupValues`, Replace, Remove) runs on one per-agent promise chain (`serialized`), so two never interleave a read-modify-write.
- **Hold.** `importLocalRecords(agentId, …, {hold: 'shared'})` under owner `CREDENTIALS_PROTECT_OWNER` (`credentials-protect`). Round 2's plan called for an exclusive hold; that was dropped because values appear in `.env` mid-turn, and an exclusive hold refuses while any turn holds the agent. The owner runs no agent code, so three places ignore it: the token listener's `live` check (it must not make the bearer live), the unlock window's `expire` re-arm in `credentialsLockService`, and `scheduledLockMisses.record` (it is no company for a scheduled run). `detachLocalShared` (Remove) takes the same owner. A non-brief exclusive holder gives `turn_in_progress`, answered by `turnLock.whenFree` re-scheduling.
- **Scan.** `scanEnv(located, text, seen, options)` reads the manifest and uses `planEnvImport`. `seenSlots` (per agent, per slot a hash of its `.env` values, never values) decides whether a slot attached to a local record was *written since the last scan*; absent means the first scan (this process, or since the lock turned on), where such a slot is a `firstLook` candidate kept only if `sameAsRecord` finds the record already holds the file's values. Finish setup and Replace update `seenSlots` (`noteSlotsWritten`, `slotWritten`) so the file's old values never overwrite theirs. A settled scan with nothing to move records its hashes as the baseline.
- **Commit.** Under the hold the file is read again and its stamp compared; `commit()` re-checks `stillLocked` and the stamp before `writeEnvAtomically`. Refusals (`ProtectRefusal`: `off`, `changed`, `nothing`) are not failures; `changed` re-arms. `importLocalRecords` copies a record that another agent attaches (copy-on-write, `swaps`) and rolls back on a failed step.
- **Outcome.** Success sets a notice (`{id, names, at}`, in memory), `quietNext` is consumed, `credentials-lock:changed` is published, `localAgentService.credentialsLockWrote()` re-reads the agent list and readiness. Failure puts the names in `failedNames` (outside, reason `protect_failed`, until a scan succeeds; the hashes are not recorded so the next scan retries). `quietNext` holds the names `lockTurnedOn` read from `preview()`; only a protection moving exactly those (no other name) raises no notice, and any other outcome drops it.
- **Outside.** Computed from the file and the folder whenever the status is read (`outsideNow`, `filesOutsideNow`), published on `credentials-lock:changed` when it changes (`publishedOutside`). `.env` reasons: `undeclared`, `unknown_field`, `incomplete`, `unsupported_type`, `already_attached`, `protect_failed`; file reasons (`where: 'file'`, no slot): `too_large`, `symlink`, `invalid_filename`, `total_too_large`, `already_attached`, `helper_outdated`, `protect_failed` (`failedFiles`).
- **`saveSetupValues(agentId, path, values)`** (Finish setup, called by `localAgentService`): returns `'saved'` or `'lock_off'` (lock off at the start, under the hold, or right before the `.env` comment-out), throws `invalid_input` (naming the slot) and `turn_in_progress`/`write_failed`. Per slot the given fields are merged over the attached local record, else over `.env`'s values for the slot, and must be complete; every slot is made in one `importLocalRecords`.
- **Files.** `protectNow` runs `.env` first, then `protectFiles`. `scanFiles(located, manifest, tracked)` lists the regular files directly in `credentials/` in name order: `ignoredFile()` skips the kit's standard files, template names (`isTemplateName`: an `example`, `sample` or `template` dot-segment after the first), `*.md`, the generation inventory's top-level names and every attached record's `<id>.json` (`ownedTopLevelNames`), Cinna temp files, junk and tracked names; a link is `symlink`, a bad name `invalid_filename`, over `SECRET_FILE_MAX_BYTES` `too_large`; then the P4 gate (`credentialHelper.predatesFiles`), then a `.json` file that parses as a service-account key takes the first declared `google_service_account` slot with nothing attached, then `already_attached` (a cloud record of that filename) and the running 10 MiB total (`total_too_large`; a replacement counts only its growth). Only `.json` files' bytes are read by the scan.
- **One file at a time.** `protectFile` is one `importLocalRecords` under the shared hold: it re-scans under the hold, compares size and mtime, reads the file once with `O_NOFOLLOW` where available, builds the record (`secretFileValues`, or the service-account fields), and in the commit re-checks the lock and the file's size, mtime and SHA-256 before deleting it; any refusal rolls the record back. An existing local `file` record of that filename is updated in place (`updateId`).
- **Tracked files.** `refreshTracked` asks `handoverGit.trackedUnder` once per protection that has anything to take or list and keeps the basenames in `trackedFiles`, which the synchronous scans (status, preview, the re-scan under the hold) read. `null` from git on a folder inside a repository (no usable git, failing or timed-out `ls-files`) sets `ALL_TRACKED`, whose `has()` is always true. No repository: nothing is tracked.
- **Helper updates.** `autoProtect.start` subscribes to `credentialHelper.onUpdated` and schedules the agent, so files that waited as `helper_outdated` move without another change to the folder. The composer's `useUpdateCredentialHelper` needs the helper's stamp, which exists only when a helper is on disk, so it cannot install a missing one.
- **Notice.** `CredentialsProtectedNotice` is `{id, names, files, at}`: `names` holds `.env` names and every moved filename, `files` the ones kept as Secret files, which the composer turns into the `credential_file_path("<name>")` hint. `quietNext` holds the `.env` names and filenames `lockTurnedOn` read from `preview()`.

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

`credentials-lock:status` (agentId) → `CredentialsLockStatusDto`; `:set` (agentId, `{lockAfterMs}` | null); `:lock-now`; `:unlock`; `:unseal`; `:protected` → `CredentialsProtectedResult` (rows, names and field names only); `:replace` (agentId, ref, `{field: value}`); `:reveal` (agentId, ref) → values after presence; `:remove` (agentId, ref); `:dismiss-protected` (agentId, notice id); `:replace-file` (agentId, ref): main's open dialog, then the chosen file (regular, non-empty, at most 1 MiB, never through a link) replaces a Secret file's content, `cancelled` / `not_supported` as data; `:save-copy` (agentId, ref): presence, then main's save dialog and a `0600` write; `:reveal` answers `{kind: 'values' | 'text' | 'binary'}`; `:lock-on-preview` → `{values: {names}, files: {names}}`, what the lock would move (works with the lock off); `:dismiss-inbox` (id). `status` also carries `outside` and `protectedNotice`. Pushed: `credentials-lock:changed` `{agentId}` on every change of lock state or pending reads. Every answer is `CredentialsLockResult` data, never a thrown code.

## Configuration and test hooks

- `CINNA_CREDLOCK_FAKE=1`, honoured only unpackaged: presence never raises a real prompt and Phase 2 is off. Each prompt is appended as `{reason, at}` to `<userData>/credlock-fake-prompts.jsonl` and answered from `<userData>/credlock-fake.json` (`{"answer": "approve" | "deny" | "hang"}`, re-read on every prompt; missing or unreadable is `deny`; `hang` never answers, like a sheet nobody looks at).
- `CINNA_CREDLOCK_FAKE_HOLD_MS` shortens the broker's hold (default `CREDENTIALS_LOCK_HOLD_MS`, 90 s).
- Specs: `e2e/specs/credentials-lock.spec.ts` (kit agent through unlock on use, Lock now, a refusal, the composer's waiting notice, a scheduled command's Inbox card, a scheduled prompt's turn on the fake ACP engine with a read under it and its card, W5 Finish setup into the lock, W6 auto-protection with an undeclared name outside, the P3 confirmation, W7 Replace/Reveal/Remove, W8 the popup's Credentials row, file protection (a `.pem` and a service-account key moving in and read through `credential_file_path` / `credential_file_bytes`, a 2 MiB file, a symlink and an old helper staying outside, Replace…, Reveal of a text file, Save a copy… of a binary one, Remove), turning the lock off — asserting after every step that no credential file exists; every file under `credentials/` is checked for the values). Reveal's 30 s mask is shortened with `localStorage['cinna.credentialsLock.revealMs']` (1–30 s, it can only shorten); `autoProtectTiming.stableMs` and `protectedRevealTiming.ms` in unit tests and `e2e/specs/live-credentials-lock.spec.ts` (billed: one OpenCode turn through OpenRouter on `gpt-5.6-luna`; its first run stopped in setup and the arrange now relaunches first; **not yet run successfully**). Its arrange step stores the gateway URL itself (`storeGatewayUrl`) because `providerService.upsert` drops `baseUrl` for every keyed type, which left the OpenCode config skipping the credential (`credential_unavailable`). `CINNA_E2E_LIVE_SETUP_ONLY=1` with `GREP="setup only"` runs only that arrange on the real key with the fake ACP engine (no model call) and checks the generated `opencode.json` and the key's length; the billed turn is still not run. Unit tests sit beside the services (`credentialsLockService.test.ts`, `credentialsLock.test.ts`, `credentialsSealing.test.ts`, `envImport.test.ts`, `autoProtect.test.ts`, `fileProtection.test.ts`, `protectedValues.test.ts`, `scheduledLockMisses.test.ts`) and `scripts/vault/helper-smoke.mjs` covers the helper methods.

## Security

- The setting lives in userData, not the folder; the bearer exists only in the engine env and is registered for redaction like other secrets; values returned from the broker are registered with `rememberCredentialSecrets`.
- Everything the renderer sees of `.env` and records is names, types and field names; the stamp never leaves main; Reveal is the only path for a value and it is never logged.
- Scratch is `0700`, swept at startup and removed at every lock.
- `credentials/.env` and the files in `credentials/` are outside the lock until the scan moves them (about 2 s). A Secret file's bytes cross to the renderer only as base64 on the Add/Replace form's Save (the user chose the file), and never back.
