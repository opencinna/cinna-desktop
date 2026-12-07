# Credentials Lock — LLM reference

Rules: [credentials_lock.md](credentials_lock.md). Files, protocol, hooks: [credentials_lock_tech.md](credentials_lock_tech.md).

## Invariants (do not break)

- Locked agent: **no credential file anywhere** (`credentials/credentials.json`, side files, `agent-credentials/<key>/`). `removeCredentials()` deletes inventory-owned names only; authored files stay. The E2E asserts this after every step.
- Env for a locked agent: `CINNA_SLOTS_BROKER_URL`, `CINNA_SLOTS_BEARER`, `CINNA_SLOTS_SCRATCH`; never `CINNA_SLOTS_FILE`. Each is also set under its [legacy name](../service_credentials/README.md#variable-names). Inherited values of all of them are deleted first. A kit helper that predates the neutral names reads nothing delivered under a locked API Token turn ([readers](credentials_lock_tech.md#readers)).
- Pool key suffix `:broker` changes only when the setting turns on or off. Never make locking or unlocking change the env.
- Setting lives in the userData `.delegations` sidecar. Never move it into the folder or `desktop.json`.
- Setter codes return as data (`CredentialsLockResult`). A thrown `LocalAgentError.code` never reaches the renderer.
- Looser setting (off, longer window; 0 = Until Cinna quits is longest) needs presence. Stricter never prompts.
- Never gate presence on `canPromptTouchID()`.
- Vault and lock exclude each other: `isVaultAgent` refuses the setter, the API and the section; `moveService` clears the setting and `forget()`s the state.
- Broker status contract: 200 `{credentials, generation}`, 423 `{detail:{code:'credential_locked'}}`, 401 not held (listener), 404 `{detail:{code:'not_found'}}` lock off, 503 `{detail:{code:'broker_unavailable'}}` set not built (failed, or not by the deadline once unlocked). Never `200 []` for a set with names that was not built: the kit reader would fill slots from `.env`. Readers decide by status only.
- Reader cache: 5 s, 200 only, per process, keyed by URL + bearer.
- Hold: 90 s (`CREDENTIALS_LOCK_HOLD_MS`, test override `presence.holdMs`). One prompt per agent; reads join it.
- One deadline per broker / locked access-token request: `CREDENTIALS_LOCK_DEADLINE_MS` (110 s) from arrival, scaled by `holdMs / 90 s` when the host shortens the hold; hold capped at what is left. Must stay under the readers' 120 s.
- Lock-on deletes the files at once (`credentialsLockChanged` → `removeCredentials`), and every file write re-checks the setting right before its first byte (`unlockedWriteCheck` as `writeCredentials`' validate; nothing awaits after it). A materialization that loses that race becomes the locked build.
- A held turn/command re-arms the window; `turnLock.whenFree` restarts it.
- Seal rule L12: sealed only if every attaching agent is locked. L13: one key pair per install, public half in the clear, private half SE-wrapped; sealing needs no prompt, opening does.
- Sealed by another build (`sealing: other-build`): attachment state `sealed_other_build`, slot state `other_build`, `sealedBy` on the status, attachment and slot DTOs. Such a slot is **neither missing nor connected**: auto-attach (`autoAttach` takes only `missing`) must never add a second record for it, and Authorize is offered only for `missing` / `account_unavailable`. Its record is still a candidate by stored shape and reaches readers as a token-less `sealed_other_build` entry. A partial Replace of it is `invalid_input`. Never map it back to `incomplete`: that read as "never set" and invited a duplicate.
- Fingerprint strips Google token fields; generation must be equal sealed or open.
- Auto-protection: `.env` still 2 s, then one chain per agent, `importLocalRecords` under the **shared** `credentials-protect` hold (never exclusive: values arrive mid-turn). That owner is ignored by the token bearer's `live`, the window re-arm and `scheduledLockMisses`; keep it so. Names only to the renderer; stamp stays in main, rechecked under the hold and before the rename; lines become `# NAME=  # moved into Cinna (Credentials Lock)`; nothing in the file changes unless all records were made; `stillLocked` re-checked before the commit.
- A slot with a local record is updated only if its `.env` values changed since `seenSlots`; first scan: only when the record already holds them. Finish setup and Replace must update `seenSlots`. A record shared with another agent is copied, never changed.
- Never move an undeclared name; never a partial record. Finish setup of a locked agent writes records, not `.env`; `lock_off` falls back to `.env`.
- Reveal needs presence, masks after 30 s; Remove deletes the record only when no other agent attaches it; Replace is write-only.
- Files: each is its own `importLocalRecords` under the same shared hold; the file is deleted last, in the commit, after size, mtime and SHA-256 are re-checked; never a symlink, a tracked file or a template, and when `handoverGit.trackedUnder` answers `null` every name counts as tracked (`ALL_TRACKED`) so nothing moves. The `credentials/<id>/.gitignore` Cinna writes beside a delivered Secret file is Cinna's and never a candidate.
- The helper gate (`credentialHelper.predatesFiles`: below 1.30.0, or no helper on a kit agent) keeps every candidate `helper_outdated`; `credentialHelper.onUpdated` re-schedules the scan.
- Locked agent: no entry point opens `credentials/.env`; each reads Edit credentials via `useEditCredentials` and is inert until the lock status is known. A fieldless slot offers no free-form pairs (only a whole record of its type's fields, `unknown_field`/`incomplete` stay outside, `file` refused). The renderer gates `openCredentials`, and main backs it up: on a locked agent it seeds and opens nothing and returns `editCredentials: true`; the caller runs `useEditCredentials().backstop`.
- Secret file content never reaches a window: Reveal returns text only when `text` (UTF-8, no NUL), else size and SHA-256; Save a copy… is main's dialog plus a 0600 write.

## Where to change what

| Change | Place |
|---|---|
| Window/hold/prompt behaviour | `credentialsLockService.ts` |
| Route answer, env, materialization | `serviceCredentials/service.ts` (`brokerRoute`, `brokerFor`), `files.ts:renderBrokerFiles` |
| Setter rules | `localAgentService.ts:setCredentialsLock` |
| Status DTO, IPC | `shared/credentialsLock.ts`, `ipc/credentials_lock.ipc.ts`, `credentialsLockApi.ts`, `preload` |
| Presence per OS | `host/desktop/credentialsLockHost.ts` |
| Sealing | `credentialsLock/sealing.ts`, `service.ts:reconcile`, helper `credentials.*` (`shared/vault/protocol.ts`, `native/vault/helper`) |
| Auto-protection (`.env` and files), Finish setup into the lock | `autoProtect.ts` (`scanFiles`, `protectFile`) |
| Secret file save/delivery, caps, `<id>/.gitignore` | `serviceCredentials/transforms.ts`, `files.ts`, `service.ts` |
| Protected values (on the agent's Credentials tab, never in Security; local rows only drawn, cloud rows stay plain attachments; Replace/Reveal/Remove, Replace…/Save a copy… for files) | `credentialsLockApi.ts`, `ProtectedValuesList.tsx`, `ServiceCredentialsTab.tsx`, `CredentialsOutsideRow.tsx` |
| Edit credentials (locked agent's Open credentials/.env entry points, Finish setup edit mode, fieldless-slot sentence) | `useEditCredentials.ts`, `finishSetup.store.ts` (`requestEdit`/`editing`), `FinishSetupDialog.tsx`, `ReadOnlyCards.tsx`, `QuickActionsMenu.tsx`, `FolderTab.tsx`, `RuntimePanel.tsx` |
| Inbox card | `scheduledLockMisses.ts`, `shared/inbox.ts`, `InboxCredentialsLockCard.tsx` |
| Reader behaviour | Kit: core's `cinna_credentials.py` (kit-sync, never hand-edit). Skill runtime: `resources/skill-runtime/core/cinna_api/credentials.py` |

## Test hooks

`CINNA_CREDLOCK_FAKE=1` (unpackaged only; disables Phase 2) + `<userData>/credlock-fake.json` `{answer: approve|deny|hang}`; prompts in `credlock-fake-prompts.jsonl`; `CINNA_CREDLOCK_FAKE_HOLD_MS`. Component tests: `ProtectedValuesList.test.tsx`, `ServiceCredentialsTab.test.tsx`, `FinishSetupDialog.test.tsx`, `QuickActionsMenu.test.tsx`, `FolderTab.test.tsx`, `RuntimePanel.test.tsx`, `ReadOnlyCards.test.tsx`. Specs: `make e2e-one SPEC=e2e/specs/credentials-lock.spec.ts`; `live-credentials-lock.spec.ts` is billed and has not yet passed (`CINNA_E2E_LIVE_SETUP_ONLY=1 … GREP="setup only"` runs its free arrange check; the arrange stores the gateway URL itself because `providerService.upsert` drops `baseUrl` for keyed types). Helper methods: `make vault-helper-smoke`. Build first (`npx electron-vite build`): `e2e-one` does not.

## Known limits (do not "fix" without reading the tech doc)

macOS `promptTouchID` cannot be cancelled in Phase 1; Intel without T2 untested; no notice in the Run Script window; a Job's own schedule raises no Inbox card; a forked child never removes its parent's files; a new `openai_compatible` credential lists no models until relaunch; Update helper cannot install a missing helper; no file moves on a repo folder where git cannot answer; vault agents get no secret files; a writer that stays open or stalled past the last pre-delete check (size, mtime, SHA-256) loses its later bytes to the unlinked file, or leaves a new file the next scan protects; the skill-runtime reader matches a file slot-first, the vendored kit reader record-name-first (core's file, follow-up for core); a development or test build and the installed app sharing one profile seal with different keys, so each reads the other's values as `sealed_other_build`; re-entering them in one saves them unsealed (`other-build` seals nothing) and the other re-seals them with its own key at its next start (the ping-pong), so neither wins; the remedy is a separate profile for dev (`CINNA_USER_DATA=<dir>`), not a shared key; a value written between the lock-on confirmation and Turn on is protected quietly; status can show a half-rewritten `.env` as incomplete until the scan.
