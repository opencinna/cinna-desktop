# Credentials Lock — LLM reference

Rules: [credentials_lock.md](credentials_lock.md). Files, protocol, hooks: [credentials_lock_tech.md](credentials_lock_tech.md).

## Invariants (do not break)

- Locked agent: **no credential file anywhere** (`credentials/credentials.json`, side files, `agent-credentials/<key>/`). `removeCredentials()` deletes inventory-owned names only; authored files stay. The E2E asserts this after every step.
- Env for a locked agent: `CINNA_CREDENTIALS_URL`, `CINNA_CREDENTIALS_TOKEN`, `CINNA_CREDENTIALS_SCRATCH`; never `CINNA_CREDENTIALS_PATH`. Inherited values of all of them are deleted first.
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
- Fingerprint strips Google token fields; generation must be equal sealed or open.
- Import: names only to the renderer; stamp stays in main; recheck stamp under the hold and before rename; `.env` lines become `# NAME=  # moved into Cinna (Credentials Lock)`; nothing in the file changes unless all records were made.

## Where to change what

| Change | Place |
|---|---|
| Window/hold/prompt behaviour | `credentialsLockService.ts` |
| Route answer, env, materialization | `serviceCredentials/service.ts` (`brokerRoute`, `brokerFor`), `files.ts:renderBrokerFiles` |
| Setter rules | `localAgentService.ts:setCredentialsLock` |
| Status DTO, IPC | `shared/credentialsLock.ts`, `ipc/credentials_lock.ipc.ts`, `credentialsLockApi.ts`, `preload` |
| Presence per OS | `host/desktop/credentialsLockHost.ts` |
| Sealing | `credentialsLock/sealing.ts`, `service.ts:reconcile`, helper `credentials.*` (`shared/vault/protocol.ts`, `native/vault/helper`) |
| Inbox card | `scheduledLockMisses.ts`, `shared/inbox.ts`, `InboxCredentialsLockCard.tsx` |
| Reader behaviour | Kit: core's `cinna_credentials.py` (kit-sync, never hand-edit). Skill runtime: `resources/skill-runtime/core/cinna_api/credentials.py` |

## Test hooks

`CINNA_CREDLOCK_FAKE=1` (unpackaged only; disables Phase 2) + `<userData>/credlock-fake.json` `{answer: approve|deny|hang}`; prompts in `credlock-fake-prompts.jsonl`; `CINNA_CREDLOCK_FAKE_HOLD_MS`. Specs: `make e2e-one SPEC=e2e/specs/credentials-lock.spec.ts`; `live-credentials-lock.spec.ts` is billed and has not yet passed. Helper methods: `make vault-helper-smoke`. Build first (`npx electron-vite build`): `e2e-one` does not.

## Known limits (do not "fix" without reading the tech doc)

macOS `promptTouchID` cannot be cancelled in Phase 1; Intel without T2 untested; no notice in the Run Script window; a Job's own schedule raises no Inbox card; a forked child never removes its parent's files; a new `openai_compatible` credential lists no models until relaunch.
