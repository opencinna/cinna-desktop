# Agents Home, Scanner & Folder Index — Technical Details

Implementation reference for [Agents Home, Scanner & Folder Index](folder_index.md). Path convention as in that doc: `src/...` is this repo, `Local/<slug>/...` is inside an agent folder.

## File Locations

### Shared
- `src/shared/localAgents.ts` — the whole wire contract: `FOLDER_AGENT_ID_PREFIX` (`folder:`), `FOLDER_AGENT_SOURCE` (`folder`), `FOLDER_AGENT_PROTOCOL` (`local-folder`), `AGENTS_SUBDIR` (`Local`), `LOCAL_AGENT_CHANGED_CHANNEL`, `isFolderAgentId()`, `folderAgentId()`, and the DTOs (`LocalAgentDto`, `AgentRootDto`, `LocalAgentReadiness`, `LocalAgentValidation`, `LocalAgentCredentialState`, `LocalAgentCommand`, `LocalAgentStatusSummary`, `LocalAgentDesktopSummary`, `FileStamp`, `CreateLocalAgentInput`, `UpdateLocalAgentFieldInput`, `LocalAgentFieldUpdate`, `OpenLocalAgentPathInput`, `RescanResult`, `LocalAgentChangedPayload`). Also the pieces the renderer needs to save correctly: `LOCAL_AGENT_PROMPT_PATHS`, `fieldFilePath(update)` (which file a given update writes, i.e. which stamp to send), `STALE_WRITE_ERROR_CODES` / `isStaleWriteError(error)`, and `slugifyAgentName()` — the slug rule lives here so the new-agent form previews the exact folder the scaffolder will create
- `src/shared/localAgents.test.ts` — the id prefix round-trip. It is the whole file: the suite that pinned the folder-agent counterparty exclusion was **replaced** rather than deleted, by two suites that pin the opposite claim in the pickers where it now lives (`ChatInput.agentMention.test.tsx`, `JobEditForm.agentPicker.test.tsx`)
- `src/shared/appSettings.ts` — `localAgentsHome` joins `AppSettingsSchema`. First non-boolean setting in the store. `localAgentsHomeAcknowledged` is its companion, owned by [The Agents Folder Question](home_access_tech.md#configuration)

### Main process — database
- `src/main/db/migrations/agent-roots.ts` — creates `agent_roots` plus its indexes
- `src/main/db/migrations/agents.ts` — adds `local_path` and `local_root_id` in the existing idempotent `PRAGMA table_info` block, and documents the third `source` value
- `src/main/db/migrations/index.ts` — `runAllMigrations()`, the whole chain extracted out of `client.ts`
- `src/main/db/migrations/migrations.test.ts` — fresh-install replay, idempotency, `PRAGMA foreign_key_check`
- `src/main/db/testSupport/nodeSqlite.ts` — **test support only**; adapts `node:sqlite` to the narrow `better-sqlite3` surface Drizzle and the migrations use
- `src/main/db/agentRoots.ts` — `agentRootRepo`, `userId`-scoped, no business logic
- `src/main/db/agents.ts` — `listFolder()`, `replaceFolderIndex()`, `updateFolderIndex()`, `pruneFolderIndexForRoot()`, the module-private `pruneFolderRows()`, plus `FolderIndexEntry.launcher`, `setFolderLauncher()`; legacy missing drivers are backfilled only by migrations, not a boot repository heal
- `src/main/db/agents.test.ts` — the index transaction: insert, update-in-place, `enabled` preservation, per-root prune scoping, protected paths, rollback; and *the driver a row names*
- `src/main/db/schema.ts` — `agentRoots` table; `agents.localPath` / `agents.localRootId`; `agents.driver` / `agents.driverConfig`
- `src/main/db/migrations/agent-drivers.ts` — `agents.driver` + `agents.driver_config` and their backfill; owned by [Agent Drivers](../drivers/drivers_tech.md#database-schema)
- `src/main/db/client.ts` — still owns the connection, the pragmas and `runConsistencyChecks()`; `runMigrations()` now delegates to `runAllMigrations()`
- `src/main/db/appSettings.ts` — `localAgentsHome: ''` in `DEFAULTS`, plus a per-key `typeof` check on read now that the schema is heterogeneous

### Main process — services (`src/main/services/localAgents/`)
- `agentsHomeService.ts` — the home, extra roots, root templates, `.cinna-kit/` sync, overlap rule
- `homePath.ts` — where the home is and nothing else: `defaultHomePath()`, `configuredHomePath()`, `isGuardedLocation()`. Split out because resolving the path is pure string work while creating the folder is a write that can raise a macOS permission prompt ([The Agents Folder Question](home_access.md))
- `homeAccessService.ts` — the consent gate in front of the first write into a guarded home
- `scaffoldService.ts` — the TypeScript port of `kit.py new`
- `scannerService.ts` — folder → `LocalAgentDto` → index; the per-root scan cache; `scanExternalRoot()` / `scanBareAgentFolder()`
- `externalScan.ts` — the instructions-file walk (`AGENT.md`, `AGENTS.md`, `CLAUDE.md`) an external root is scanned by ([Bare Agents](bare_agents.md))
- `desktopStateService.ts` — (`runsOn`, a kit agent's stored Runs-on choice, is read through `coerceRunsOnChoice` and outranks the manifest's runtime for the engine; see [The Local Engine](engine.md#what-a-kit-agent-runs-on-the-apps-choice-then-the-file-then-the-default))  typed, total read/write of one agent's state, at whichever of its two locations the caller's `LocalAgentKind` names; `forgetAt(path)` deletes one by path, resolved before the folder moves
- `gitService.ts` — the update check on a root that is a git working tree ([Agents Folder Updates](folder_updates.md))
- `watcherService.ts` — one debounced watcher per root; `classifyEvent()` and `classifyExternalEvent()`
- `turnLock.ts` — the per-agent readers-writer lock: turns and commands shared, the desktop's writes exclusive, the watcher waits for it to be free
- `pathRules.ts` — `assertUsableRoot()` and `resolveWithinRoot()`
- `localAgentService.ts` — the composition root, and the operations IPC calls
- Tests: `agentsHomeService.test.ts`, `homeAccessService.test.ts`, `scannerService.test.ts`, `localAgentService.test.ts`, `watcherService.test.ts`, `turnLock.test.ts`, `pathRules.test.ts`, and `openInService.test.ts` (Phase 2's merge condition — the open-in allow path only became reachable once this slice registered the real roots provider)

### Main process — elsewhere
- `src/main/services/agentService.ts` — the `folder:` scope branch. The endpoint/token short-circuits moved to `src/main/agents/drivers/a2aConnection.ts`, where the row's capabilities (`cwd`, `auth`) decide them
- `src/main/services/appSettingsService.ts` — `VALUE_CHECKS`, the per-key validation hook `localAgentsHome` needs
- `src/main/services/appSettingsService.test.ts` — accepts a usable home, rejects a system location and a relative path, still enforces types
- `src/main/errors.ts` — `LocalAgentError` / `LocalAgentErrorCode`, `KitError` / `KitErrorCode`, and `folder_immutable` on `AgentErrorCode`
- `src/main/ipc/local_agent.ipc.ts` — the handlers, plus the one-time `localAgentService.configure()` call
- `src/main/ipc/index.ts` — registers `registerLocalAgentHandlers()` (enforced by `src/main/ipc/registration.test.ts`)
- `src/main/agents/drivers/capabilities.ts` — `hasRunConfig()`, which is why `src/main/services/a2aAsMcpProvider.ts` keeps a folder agent that has no card URL. A folder row never reaches the A2A driver's endpoint pre-flight at all

### Preload
- `src/preload/index.ts` — `window.api.localAgents.*`: `list`, `get`, `create`, `updateField`, `rescan`, `validate`, `openPath`, `rootsList`, `rootAdd`, `rootRemove`, `onChanged` (plus `draft`, `delete`, `openCredentials` and `openUploads`, which belong to the Agents tab slice, and `folderPick`, `folderAdd`, `rename`, `setRuntime`, `rootRestoreHidden`, `gitStatus`, `gitUpdate`, `homeState`, `homeGrant`, `homeChoose`, which belong to [Bare Agents](bare_agents_tech.md#ipc-channels), [Folder Updates](folder_updates.md#ipc-channels) and [The Agents Folder Question](home_access_tech.md#ipc-channels)). Typed by inference; there is no hand-written interface

### Renderer
- `src/renderer/src/hooks/useLocalAgents.ts` — `useLocalAgents`, `useLocalAgent`, `useAgentRoots`, `useLocalAgentWatch`, `useCreateLocalAgent`, `useUpdateLocalAgentField`, `useDeleteLocalAgent`, `useRescanLocalAgents`, `useAddAgentRoot`, `useRemoveAgentRoot`, `useOpenAgentPath`, `useOpenAgentCredentials`, `useValidateLocalAgent`, plus the agents-home question's own hooks ([tech](home_access_tech.md#renderer))
- `src/renderer/src/components/chat/ChatInput.tsx` and `src/renderer/src/components/jobs/LocalJobForm.tsx` — the two counterparty pickers. Both filter on `a.enabled` alone; see [Folder Agents as Counterparties](counterparty.md)

## Database Schema

### `agent_roots` (new — `src/main/db/migrations/agent-roots.ts`)

| Column | Notes |
|---|---|
| `id` | nanoid, primary key |
| `user_id` | Always the settings-scope user in practice; the filter is built in like `messageRepo`'s so a per-profile root needs no repo change |
| `path` | Absolute path of the workshop root (the folder containing `Local/`) |
| `label` | Sidebar group name |
| `is_default` | Exactly one row per user carries it: the agents home |
| `kind` | `'workshop'` (default) or `'external'`. Added by a `hasColumn`-guarded `ALTER TABLE`; the default is what makes it backfill-free, since every root that predates the column is a workshop |
| `created_at` | ms |

Plus `idx_agent_roots_user_id` and a unique `idx_agent_roots_user_path`. Both indexes and the table are `IF NOT EXISTS`; the migration touches no other table, and carries `user_id` from the start so `migrateUserIdColumns` has nothing to backfill.

**There is deliberately no SQL foreign key from `agents.local_root_id` to `agent_roots.id`.** Two reasons, and they should be read before anyone "tidies it up":

- A folder row is a **derived index**, pruned explicitly and visibly in the same transaction as the scan (`replaceFolderIndex` / `pruneFolderIndexForRoot`). A cascade would hide that decision inside SQLite
- It would put a **second FK edge on `agents`** — the table the fresh-install FK-cascade crash was about. SQLite compiles `ON DELETE CASCADE` chains at statement-prepare time, so DML touching a table whose cascade reaches a not-yet-created one throws `no such table: main.agents` even with zero rows. This project shipped that crash once. See [Boot Resilience](../../core/boot_resilience/boot_resilience.md)

### `agents` (extended — `src/main/db/migrations/agents.ts`)

| Column | Notes |
|---|---|
| `source` | Third value `'folder'` joins `'local'` (hand-added A2A URL) and `'remote'` (Cinna-synced) |
| `local_path` | Folder agents only: absolute path of the agent folder. NULL otherwise |
| `local_root_id` | Folder agents only: the `agent_roots` row it was scanned from. NULL otherwise |
| `driver` | Which driver runs the row (`a2a` \| `acp`), added by `src/main/db/migrations/agent-drivers.ts` and collapsed to those two by `acp-driver.ts`. Every folder row is `acp` |
| `driver_config` | JSON: the driver's own settings. For a folder row, `{"launcher": "opencode" \| "claude" \| …}` — the engine the folder's runtime names, written by every index write |

Row id is `folder:<manifest uuid>`; `protocol` is `local-folder` — deliberately not `'a2a'`, so the A2A-only paths (`agentService.testAgent`, `listCliCommands`) keep gating themselves out. `local_path` is machine-local and never synced: sync's descriptor resolver already skips rows whose `source` is not `'local'`.

### The migration chain moved to `src/main/db/migrations/index.ts`

`client.ts` imports `better-sqlite3`, whose native binding is built against Electron's ABI and will not load under plain Node — which made the fresh-install replay section 10 of the review command asks for untestable. Every module the chain imports takes the handle as a *type* only, so the chain can be driven by any SQLite handle with the same surface, including the `node:sqlite` adapter in `src/main/db/testSupport/nodeSqlite.ts`.

Nothing about boot behaviour changed: `client.ts` still owns the connection, `journal_mode = WAL`, the `foreign_keys = OFF` migration pass and its re-enable, `runConsistencyChecks()` and the fatal-startup path. `migrateAgentRoots` runs immediately after `migrateAgents` — beside the table it extends. See [Database Migrations](../../development/migrations/migrations_llm.md).

## IPC Channels

| Channel | Type | Signature |
|---|---|---|
| `local-agent:list` | invoke | `() → { roots: AgentRootDto[]; agents: LocalAgentDto[]; homeAccess: AgentsHomeAccess }` — `homeAccess` rides along rather than being a query of its own so the sidebar's first paint already knows whether an empty list means "no agents yet" or "the folder has not been created". `needs_consent` and `denied` both come back as an empty list, never as a rejection ([The Agents Folder Question](home_access.md)) |
| `local-agent:get` | invoke | `(agentId) → LocalAgentDto` (always a fresh read) |
| `local-agent:create` | invoke | `(CreateLocalAgentInput) → LocalAgentDto` |
| `local-agent:update-field` | invoke | `(UpdateLocalAgentFieldInput) → LocalAgentDto` |
| `local-agent:rescan` | invoke | `(rootId?) → RescanResult[]` |
| `local-agent:validate` | invoke | `(agentId) → LocalAgentValidation` |
| `local-agent:init-prompt` | invoke | `(agentId) → string` — the briefing a user pastes into a coding assistant the desktop cannot launch. Read-only: the folder comes from the index row and only directory entries are read. The header Quick actions menu's, not this slice's; listed here because it is the second channel (with `:open-credentials`) that takes an **id** where a path would have been the obvious parameter — see [Open in Tools](open_in_tools.md) |
| `local-agent:open-path` | invoke | `(OpenLocalAgentPathInput) → { success: true }` |
| `local-agent:roots-list` | invoke | `() → AgentRootDto[]` |
| `local-agent:root-add` | invoke | `() → { cancelled: true } \| { cancelled: false; root: AgentRootDto }` — **takes no path** |
| `local-agent:root-remove` | invoke | `(rootId) → { pruned: number }` |
| `local-agent:draft` | invoke | `(agentId) → DraftLocalAgentResult` — the post-scaffold AI draft. Belongs to the Agents tab slice, not this one; separate from `:create` because the folder must exist the instant the user asks, and a draft can take half a minute |
| `local-agent:delete` | invoke | `(agentId) → LocalAgentOutcome<DeleteLocalAgentResult>` — `shell.trashItem` under the turn lock, then `scanRoot`; the row leaves through the ordinary prune. Also the Agents tab slice's; listed here because it is the one caller that *relies* on the prune to drop a row |
| `local-agent:open-credentials` | invoke | `(agentId) → OpenLocalAgentCredentialsResult` — opens `credentials/.env`, creating it from the declared variable names when it is absent; on an agent whose Credentials Lock is on it creates and opens nothing and returns `editCredentials: true`, which the renderer turns into Edit credentials. The Agents tab slice's; listed here because it is one of the **two** channels that write to that file, and the secrets rule below is what both have to keep. It takes an id and no path, unlike `:open-path`, precisely because it writes |
| `local-agent:set-env-values` | invoke | `(agentId, values: Record<string,string>) → LocalAgentOutcome<LocalAgentCredentialState[]>` — the Finish setup dialog's write into `credentials/.env` ([Service Credentials](../service_credentials/README.md#finish-setup)); names the manifest declares only, and the answer is the slots' states, never a value. An id and no path, for the same reason |
| `local-agent:changed` | main → renderer | `LocalAgentChangedPayload` — `{ rootId, agentId \| null, reason: 'watch' \| 'rescan' \| 'create' }` |

The rest of the family is documented with the features that own it: `local-agent:folder-pick`, `:folder-add`, `:rename`, `:set-runtime`, `:root-restore-hidden` ([Bare Agents](bare_agents_tech.md#ipc-channels)), `:git-status`, `:git-update` ([Folder Updates](folder_updates.md#ipc-channels)), `:home-state`, `:home-grant`, `:home-choose` ([The Agents Folder Question](home_access_tech.md#ipc-channels)), and the grant channels ([Permissions](permissions_tech.md)).

Every handler calls `userActivation.requireActivated()`, resolves its user with `getSettingsScopeUserId()`, and is wrapped by `ipcHandle()` — with one deliberate exception, `local-agent:home-state`, which the onboarding copy needs before there is an activated user to gate on. They hold no logic beyond that, apart from the two dialog-opening channels (`:root-add` below, and `:home-choose`, whose move-try-restore of the home setting is described in [The Agents Folder Question](home_access_tech.md)). `registerLocalAgentHandlers()` calls `localAgentService.configure(getSettingsScopeUserId)` first — the composition root — so the open-in roots provider and the watcher callbacks are wired before any handler can run.

`local-agent:root-add` is the pattern for any future path-taking channel: it opens `dialog.showOpenDialog` in main and, when the picked folder is non-empty and does not already look like a workshop, a native `showMessageBox` confirmation. Both prompts live in main, so nothing that reaches the channel can skip them.

## Services & Key Methods

### `src/main/services/localAgents/agentsHomeService.ts`
- `ensureHome(userId)` — resolve → create → register → install templates and `.cinna-kit/`. Idempotent; on the path of `rescan`, `create` and `requireRoot`, and reached from `list` / `listRoots` through `tryEnsureHome` only for a home that is already registered. **Throws `home_consent_required` when the home is in a macOS-guarded folder the user has not been told about** — the gate is here, at the one function every path to the home goes through, so a new caller that forgets the rule gets an error rather than an unexplained permission prompt. See [The Agents Folder Question](home_access.md)
- `prepare(userId)` → `Promise<AgentsHomeState>` — the only way past that refusal: async `mkdir` (so the macOS prompt does not block the main thread), then `ensureHome`'s synchronous scaffolding
- `tryEnsureHome(userId)` → `AgentsHomeAccess` — the attempt with its answer returned instead of thrown. **Gates the home, not the list**: what is missing while the question stands is one row
- `homePath` — `configuredHomePath` from `homePath.ts`, for a caller that wants the path and will not create it
- `installRoot(path)` / `syncWorkshopKit(path)` — templates, then the kit copy. An `EPERM` / `EACCES` from the template install is `home_access_denied`, not `write_failed`. `syncWorkshopKit` decides in this order:
  - contract (`readVersionAt`: `kit.json`, then `CONTRACT_VERSION`) strictly newer than `resolveContract().version` → return, untouched, no stamp — checked first, marked or not, complete or not, because a newer core may lay its kit out differently
  - **complete** = a readable contract version, `kit.json` is a file, `VERSION` is non-empty, `README.md` and `tools/kit.py` are files and `guides/` is a directory. Not complete → install
  - complete, no `DESKTOP_INSTALL_MARKER` (`.desktop_install`) → return, untouched, no stamp — a kit the user downloaded
  - marked, `VERSION` equal to the bundle's (read once per process and bundle path by `bundledKitVersion()`), or root already in `kitInstalledThisProcess` → only `touchRefreshCheck(kitDir, false)`. A bundle with no readable `VERSION` logs a warning once and falls back to "stale when the contract is older"
  - otherwise → install, unless the root is in `kitInstallFailedThisProcess`: `removeStaleStaging(root)` (every `.cinna-kit.staging-*` entry, including a `.previous` tree an interrupted swap parked), `mkdtempSync` a `.cinna-kit.staging-` sibling, `cpSync` the bundle into it, `chmod` it to the bundle's mode (`mkdtemp` creates 0700), write the marker (the bundled `VERSION` and a newline), `swapInto(staging, kitDir)`, then add the root to `kitInstalledThisProcess`, `clearContractCache()` and `touchRefreshCheck(kitDir, true)`. A failure adds the root to `kitInstallFailedThisProcess`, logs a warning, removes the staging tree best-effort and returns: the previous `.cinna-kit/` stays, nothing is invalidated, and the root is not retried until the next launch

  Both memos are keyed by the root path as passed and live for the process; `_resetKitSync()` clears them for tests. The marker's content is informational — only its existence is checked

  `touchRefreshCheck` (only ever called on a tree the desktop owns) writes `.cinna-kit/.last_refresh_check` (`REFRESH_CHECK_FILE`) in `kit.py`'s `time.strftime("%Y-%m-%dT%H:%M:%S%z")` format (`refreshCheckStamp()`: local time, offset without a colon), when forced or when the file is missing or older than `REFRESH_CHECK_MAX_AGE_MS` (24 h) — one `stat` on the current path. A write failure is logged at debug and swallowed. The stamp exists only to keep the root `AGENTS.md` freshness rule (seven days) from sending an assistant to `kit.py refresh`; see [The workshop copy](kit_contract.md#the-workshop-copy-installed-where-missing-kept-current-only-where-the-desktop-put-it)
- `homeMissing(userId)` — no root registered at the configured home path; database only. `refreshHome(userId)` — the read-path look at the home: a registered home goes through `tryEnsureHome`, an unregistered one is answered from `homeAccessService.state` and **not created**
- `listRoots(userId)` / `listRootRows(userId)` — DTOs (home first) and raw rows, each preceded by one `refreshHome` (never creates the home)
- `rootDtos(userId)` / `rootRows(userId)` — the same two, **without** the attempt, for a caller that has already run `tryEnsureHome` and holds its answer. `localAgentService.list` does; re-running it per accessor meant two or three attempts of which only the first was reported
- `rootPaths(userId)` — what the open-in guard is given. Deliberately does **not** call `ensureHome`: creating directories as a side effect of a launcher would be surprising, and a failure must mean "nothing is allowed"
- `requireRoot(userId, rootId?)` — the named root, or the home
- `requireNamedRoot(userId, rootId)` — the named root, and **never** the home: a channel that acts on one root (the git pair, `root-restore-hidden`) must refuse a missing id rather than default to the home *and create it* as a side effect
- `needsAdoptionConfirmation(path)` / `assertNotOverlapping(userId, path)` — the two pre-adoption checks
- `addRoot(userId, rawPath, label?)` / `removeRoot(userId, rootId)` — the home cannot be removed (`root_immutable`)
- `addExternalRoot(userId, rawPath, label?)` — the same path rules and the same overlap refusal, with the three writes removed: no templates, no `.cinna-kit/`, no `Local/`. An already-registered path is returned as-is, so adopting the same folder twice is a safe no-op
- `countBareAgents(rootPath)` (module-private) — an external root's `agentCount` and `hiddenAgentCount`, from a name-less walk: this runs for every root on every `local-agent:list`

### `src/main/services/localAgents/scaffoldService.ts`
- `slugify(name)` — delegates to `slugifyAgentName()` in `src/shared/localAgents.ts` (NFKD, strip combining marks, lower-case, hyphenate, ≤ 63 chars; `''` when nothing usable survives, which the caller reports rather than inventing a name). One rule in one place: a form preview that disagreed with the scaffolder would be worse than none
- `scaffoldAgent({rootPath, slug, name, description})` — copies `templates/agent/` into a hidden staging sibling, substitutes `{{TOKEN}}`s only in the files `SUBSTITUTED_FILES` lists — the six markdown files verbatim, `pyproject.toml` escaped as a TOML basic string (`uv run` parses it before Python starts, so a leftover token breaks every `/run:` command) — copying everything else byte for byte, applies the contract's `scaffold_ignore_files` renames, writes the manifest from the **parsed** template (not text substitution — a description containing a quote would produce invalid JSON), then renames into place and starts the uv pre-warm for the new folder (fire and forget through the hook `hub/core.ts` installs; a scaffold never waits on it and a test downloads nothing). Any failure removes the staging directory
- `installRootTemplates(rootPath)` — creates `Local/` and `Cloud/`, copies root template files, never overwrites an existing one
- `isAgentFolder(dir)`

### `src/main/services/localAgents/scannerService.ts`
- `scanAgentFolder(agentDir, root)` — one folder → `LocalAgentDto`. Never throws. Its readiness rung `invalid` is the report's errors **minus** `isSkillFinding` ones (`validator.ts`: codes `skills.*` and `manifest.catalog_skills*`), whose first message becomes the reason; `skills` is `agentSkillRows(agentDir, manifest)`, own skills and catalog pins
- `listAgentDirs(rootPath)` — `Local/*/`, dot-entries skipped, symlinks `stat`ed. `null` means the root could not be listed
- `scanRoot(userId, root)` — dispatches to `scanExternalRoot` for an external root, else the full workshop scan and index rebuild. `ScanRootResult` also carries `hiddenCount` and `truncated`, which is what the settings row reads through `cachedScan(rootId, rootPath)` instead of walking again. Returns `{agents, rootMissing, indexed, pruned}`. The row's `description` is `describedAs(dto) || null` (`src/shared/localAgents.ts`) — `null` when the manifest's description is only the name repeated, so the `@` / `[+]` / Jobs pickers, which read the column and never the manifest, do not show the name twice for a name-only agent. `reindexAgent` applies the same
- `scanRootCached(userId, root)` — what the read paths use
- `markRootDirty(rootId)` / `markAllRootsDirty()` — the cache's **exact** invalidation. Every path that can change a folder marks its root dirty; nothing else serves stale data. Before this cache existed, `local-agent:list` re-walked, parsed, validated and re-indexed every agent in every root synchronously on every call — and the renderer refetches on every change push, so watcher bursts compounded
- `readEnvKeys(agentDir)` / `readStatus(agentDir, statusFile)` — exported for tests. `readEnvKeys` answers the names `credentials/.env` sets to a **non-empty** value, parsed as the kit's `_parse_env_file` does: `pySplitLines` and `pyStrip` (`envFile.ts`, Python's `splitlines` and `strip`, not JS's), `export ` dropped, one pair of matching quotes removed, the last assignment winning. The value is looked at only for emptiness and never leaves the function
- `credentialStates(manifest, envKeys, attached)` (private) — one `LocalAgentCredentialState` per slot: `envPrefix` from `slotEnvPrefix` (`src/shared/kit/manifest.ts`: declared, else `deriveEnvPrefix(name)`, null when the name yields none); `expectedKeys` from `expectedKeysFor` (`<prefix><FIELD>`, empty for a slot with no `fields`; for an `api_token` slot the `api_token_type`, `api_token_template`, `basic_username` and `query_param_name` fields are dropped, `API_TOKEN` is forced in when nothing else is left, and `param_<key>` is added for each required declared field, `API_TOKEN` included even then; `slotApiToken` normalises the slot's `auth` and `declared_fields` onto `LocalAgentCredentialState.apiToken`, and `presentKeysFor` also reports an optional declared field set in `.env`, without making it expected); `presentKeys` from `presentKeysFor` (the set expected ones, or for a fieldless slot every set name under the prefix); `serviceUri`; `attachment` (`{credentialId, state}` of the matching attached record, a ready one preferred). `satisfied` is `optional`, else the attachment's readiness when one matches, else every expected name set, or for a fieldless slot any name under the prefix. The attachment tiers are mirrored in `serviceCredentials/slotMatch.ts`; change both together. The rules and why: [Readiness](folder_index.md#a-credential-slot-is-filled-exactly-when-the-kits-reader-would-find-it)
- `ENV_FILE` (`credentials/.env`) — exported, so the reader above and `localAgentService`'s two writers of that file (`openCredentials`, `setEnvValues`) name the path in one place rather than several that can drift apart
- `folderIndexLauncher(dto)` — the launcher a scanned folder's index row should name: `launcherOfFolder(dto.runtime)`, or `null` for an `unresolved` folder, which keeps the row's value. It is passed on both index writes, and by `localAgentService.reindexAgent` and `renameAgent`; `setBareRuntime` writes it directly through `agentRepo.setFolderLauncher`, because a bare agent's runtime lives outside the folder and no watcher would see it. **Null is the one state that means "could not tell"** — `launcherOfFolder` itself never returns it

Duplicate manifest ids: the first folder alphabetically wins the row; later claimants stay in the returned list marked `invalid` with a finding naming the other folder, so the page can say which two folders claim one identity.

### `src/main/db/agents.ts` — the index transaction
- `replaceFolderIndex(userId, rootId, entries, unresolvedPaths, rootPath)` — upsert every scanned folder, then prune. One transaction, so a mid-scan failure leaves the old index intact. Never writes `enabled`
- `pruneFolderRows(tx, userId, rootId, keep, protectedPaths, rootPath)` — the three survival conditions of [Pruning](folder_index.md#pruning-three-conditions-one-rule). Written select-then-delete rather than one `NOT IN` so the count is exact, matching `syncRemote`'s shape
- `updateFolderIndex(userId, agentId, patch)` — the single-folder counterpart, for a watcher-driven rescan. Refreshes `localPath` and `localRootId` too: a folder renamed in place keeps its manifest id, so it is the same row at a new path, and leaving the old path behind would strand `locate()` until a full root scan happened
- `pruneFolderIndexForRoot(userId, rootId)` — the unscoped prune, for removing a root

### `src/main/services/localAgents/watcherService.ts`
- `configure(deps)` — injected `rescanAgent`, `rescanRoot`, `agentIdForPath`, `agentIdsForRoot`, so this module never imports the scanner and the two cannot cycle. Installs the `will-quit` hook
- `classifyEvent(rootPath, filename)` → `{kind:'ignore'} | {kind:'root'} | {kind:'agent', dir}` — exported because it *is* the rule, and it must be testable without a filesystem race
- `classifyExternalEvent(rootPath, filename)` — the same three-outcome type for an external root, but only `ignore` and `root` are ever returned; a path within reach is **stat'd** to tell a directory from a file, and an unstat-able one rescans
- `externalFallbackDirs(rootPath, agentDirs)` — the Linux-fallback directory set for an external root: each agent folder and each holder, and **nothing at or above the root's parent**
- `watchRoot(root)` / `refreshRoot(rootId)` / `unwatchRoot(rootId)` / `stopAll()` / `watchedRootIds()`
- Constants: `DEBOUNCE_MS = 400`, `REARM_DELAY_MS = 2000`, ignored segment `app-data` (anywhere in the path) and `artifacts` (`ARTIFACTS_DIR`, only as the agent's top-level folder — an `artifacts` folder nested deeper, such as under `docs`, is the agent's definition and still counts), fallback sub-directories `docs`, `credentials` and `skills` (`WATCHED_SUBDIRS`; `credentials` because a `.env` edit is what flips `credentials_needed` → `ok`, and no value read from it leaves the scanner; `skills` because the Addons tab lists the skills), plus each directory under `skills/` (`SKILLS_SUBDIR`), since a skill is a folder and its `SKILL.md` is edited one level below `skills/`
- Deferral: the per-agent branch uses `turnLock.whenFree(agentId, …)`; `runWholeRootRescan()` waits on the first held lock in the root and re-invokes itself on release

### `src/main/services/localAgents/turnLock.ts`
A readers-writer lock: per agent, a map of holders keyed by monotonic token, each `shared` or `exclusive`.
- `acquireShared(agentId, owner)` / `withSharedLock` — what a turn and a `/run:` command take; any number coexist. Refused (`turn_in_progress`) at once while an exclusive holder exists, except that `withSharedLock` waits out a `'credentials'` holder for up to `BRIEF_EXCLUSIVE_WAIT_MS` (3 s) and refuses only if it is still there. It takes the caller's `AbortSignal`: a Stop during that wait rejects at once, and a signal already aborted when the hold is taken releases it without running the body. A `credentials` hold that materializes a newly attached record fetches from core under the lock, so on a slow core the wait can run out
- `acquire(agentId, owner)` / `withLock` — exclusive, for the desktop's own folder writes (owners `'editor'`, `'credentials'`, `'credential-helper'`, `'delete'`). Refused while any holder, shared or exclusive, exists. Never queues
- `withQueuedSharedLock` / `withQueuedLock(agentId, owner, signal, fn)` — wait instead of refusing, until the signal aborts. A queued exclusive waiter is admitted only when no holder at all remains (reader preference), so overlapping turns can keep it waiting indefinitely; accepted because exclusive owners are short housekeeping and turns have a ceiling
- `tryAcquireSharedYielding(agentId, owner, onPreempt?)` — a **yielding** shared hold, the one dashboard runs take (owner `'dashboard'`): taken at once, or `null` (never a throw) while an exclusive holder exists **or an exclusive acquisition is queued** — otherwise reader preference would let a steady stream of tile refreshes keep an editor save or a credential write out for as long as a dashboard stayed open. With `onPreempt` the hold is also **preemptible**: `acquire` / `withLock` treat preemptible holders as no blocker, evict them (`preemptAll`, synchronously) and call each `onPreempt`, which must stop the run; the evicted holder's later `release()` is a no-op. Turns and `/run:` keep `withSharedLock`. `queuedExclusive` counts queued exclusive waiters per agent and is cleared by `releaseAll()`. See [Dashboards (tech)](../../ui/dashboards/dashboards_tech.md#the-turn-lock)
- Every handle's `release()` is idempotent and removes only its own token, so a double release cannot free a hold someone else has since taken
- `isLocked(agentId)` (any holder — the watcher's and editors' question), `isExclusivelyLocked(agentId)` (task-runner admission's question), `whenFree(agentId, fn)` (fires when the last holder leaves), `anyHeld()`, `releaseAll()` (shutdown and tests only)

### `src/main/services/localAgents/localAgentService.ts`
- `configure(getUserId)` — registers the open-in roots provider and the watcher deps. Runs once, from the IPC registrar
- `list(userId)` — one `refreshHome`, whose answer becomes `homeAccess` (with `homeMissing` and `homePath` beside it), then a cached scan per root + `watchRoot`, then `overlayEnabled`. The roots come from `rootRows` / `rootDtos` rather than `listRootRows` / `listRoots` so the home is attempted once and that one answer is what the renderer sees
- `overlayEnabled(userId, agents)` — folds the row's `enabled` back onto every scanned snapshot
- `get(userId, agentId)` — always a fresh scan; the agent page is watched while editing
- `locate(userId, agentId)` — id → `{root, agentDir}` **through the index row**, never from a renderer-supplied string
- `reindexAgent(userId, root, agentDir)` — single-folder update; falls back to a full `scanRoot` when the folder has no row yet, because only `replaceFolderIndex` inserts
- `scanFolder(root, agentDir)` — the one single-folder read, dispatching on `root.kind`. A bare folder handed to `scanAgentFolder` returns a confident wrong answer (`unreadableAgent`), not a crash
- `kindOf(root)` — the root row → the `LocalAgentKind` that `desktopStateService` and `permissionGrantService` take
- `rescan(userId, rootId?)`, `create(userId, input)` (a missing `description` becomes the name), `updateField(userId, input)`, `delete(userId, input)` (trash *or* hide, under the lock, then rescan — see [Agents Tab — Technical Details](agents_tab_tech.md)), `validate(userId, agentId)`, `openPath(userId, input)`, `openCredentials(userId, agentId)` (seed-if-absent, then open; `editCredentials` and nothing else on a locked agent — see [Agents Tab — Technical Details](agents_tab_tech.md)), `listRoots`, `addRoot`, `removeRoot`
- `writeTextIfUnchanged()` (module-private) — the prompt-document counterpart of `manifestIo.writeIfUnchanged`, reusing `manifestIo.stampsMatch` rather than re-implementing the comparison. Atomic: temp → `fsync` → rename
- Field limits: name 255, description 2000, ≤ 20 example prompts of 2000, router trigger 2000, status command 1024, prompt document 512 KB

### `src/main/services/agentService.ts` — seams 2 and 3
- `listMerged()` — the default-scope filter now admits `source === 'folder'` beside `'local'`
- `findAgent()` — dispatch is by id prefix: `remote:` → profile scope, everything else (`folder:` and bare nanoids alike) → default scope. There is no `scope` column and none was added
- `setEnabled()` — a folder agent updates its row directly, like a hand-added A2A agent
- `upsert()` — rejects a `folder:` id the way it rejects `remote:`
- `delete()` — a folder-sourced row throws `folder_immutable`
- **Endpoint and token resolution are no longer here.** They moved to `src/main/agents/drivers/a2aConnection.ts`, where the row's capabilities decide them rather than `source`:
  - `resolveEndpointIfNeeded()` returns **`string | null`**: `null` for a row whose capabilities say `cwd` (a folder agent). Null rather than a throw, because "no endpoint" is this agent's normal state, not a misconfiguration. Null rather than `''`, so the compiler forces every caller to decide
  - `resolveAccessToken()` returns `undefined`, before touching the keystore, for any row whose `auth` is neither `cinna` nor `token`

**This cannot regress A2A, and a folder row never reaches either function on a turn.**
- `driverFor` sends a folder row to the ACP driver
- Only the A2A driver calls the pre-flight, and it turns a `null` endpoint into a turn error (`NO_ENDPOINT_CONFIGURED`)
- The orchestrator's tool list skips a row only when `hasRunConfig` says its driver lacks what it needs, and the ACP driver needs no card URL

## Renderer

`src/renderer/src/hooks/useLocalAgents.ts` holds no derived state: every query re-reads the folder through main, and every mutation writes the freshly scanned agent straight into the cache. `useLocalAgentWatch()` subscribes to `local-agent:changed` for the app's lifetime and invalidates the list — plus the named agent and its documents when the payload has one, and the `['local-agent']` / `['local-agent-doc']` prefixes when it does not, since a whole-root push is how a bare agent's own file edits arrive ([Bare Agents — Technical Details](bare_agents_tech.md#the-watchers-push-names-no-agent-for-a-bare-edit)). Nothing polls.

`useUpdateLocalAgentField()` must pass the stamp for **the file that update writes** — `agent.stamps[fieldFilePath(update)]`. The rejection when it no longer matches (`isStaleWriteError(error)`) is the reload prompt's trigger and must be surfaced, not retried.

`AgentRootDto.contractVersion` is resolved **per root**: a workshop carrying its own `.cinna-kit/` runs on that copy, so Settings reports what the root resolves rather than what the app bundles.

## Configuration

| Setting | Where | Notes |
|---|---|---|
| `localAgentsHome` | `src/shared/appSettings.ts`, default `''` in `src/main/db/appSettings.ts` | `''` means the built-in default `~/CinnaAgents`. The `pinLegacyAgentsHome` migration (`src/main/db/migrations/app-settings.ts`, last step of `runAllMigrations`) writes `~/Documents/CinnaAgents` here when the setting is missing or empty and a default root is registered at exactly that path, so an existing install is not repointed at a new empty folder by `ensureHome`'s "home moved" branch. Strings only, no filesystem access (a stat in `~/Documents` is what raises the prompt); idempotent with no marker; a fresh install has no such row and stays on the new default. Kept as a string, not `string \| null`, so the service's `typeof` check works |
| `localAgentsHomeAcknowledged` | same files, default `''` | JSON `{"<path>": true}` — the home paths the user has had explained before the app writes into a macOS-guarded folder. Documented with [The Agents Folder Question](home_access_tech.md#configuration) |

Validation happens twice, on purpose:

- **On the way in**, `appSettingsService.VALUE_CHECKS.localAgentsHome` runs `assertUsableRoot`. Every setting was a boolean until this one, and a boolean is fully described by its type; a filesystem path is not. Rejecting at the boundary means the user is *told*, rather than saving a value that is silently ignored forever
- **On every read**, `agentsHomeService` re-validates and falls back to the default. The generic `settings:set` channel type-checks but cannot know what a plausible agents folder is

`appSettingsRepo.getAll()` also drops any stored row whose parsed value no longer matches its key's declared type — the store is untyped at rest and the schema is now heterogeneous.

The contract root, template trees and `layout.json` come from `src/main/kit/contractStore.ts`; see [Kit Contract (tech)](kit_contract_tech.md).

## Security

- **Secrets.** `readEnvKeys` reads values only to tell an empty one from a set one; no value is returned, logged or sent to the renderer. The desktop writes that file in exactly two places: `openCredentials` seeds it, owner-only and with every declared name commented out, when the user clicks through to fill it in; and `setEnvValues` writes the values typed into Finish setup, for declared names only, with no value logged or answered. The rule is **no value leaves main, in either direction** — not "the desktop never touches the file". `app-data/desktop.json`'s `agentToken` stays in main — the renderer receives `hasAgentToken: boolean`
- **`local-agent:root-add` takes no path.** The native dialog in main is the only source of a new root
- **`pathRules` vs `pathGuard`.** `src/main/services/pathGuard.ts` is a TTL allowlist of picker/drop-returned paths for the file-ingest domain; `src/main/services/localAgents/pathRules.ts` answers "may this be a root" and "is this inside a root". Different questions, different lifetimes — do not merge them
- **`assertUsableRoot`** requires a string, absolute, < 4096 chars, NUL-free, `..`-free path under `homedir()`, `tmpdir()` or a removable-media prefix, and re-checks the `realpath` where the path exists. `tmpdir()` is permitted deliberately: it is where the test suite builds real workshops, and a guard that cannot be exercised end-to-end is a guard nobody trusts
- **`resolveWithinRoot`** rejects absolute and climbing agent-relative paths, and re-checks containment after resolving symlinks — a link inside an agent folder must not let a reveal escape it
- **Refusals log lengths, never paths**, so the log cannot be used as a filesystem-layout oracle
- **The open-in guard is closed by default.** `localAgentService.configure()` is what registers the real roots provider; before it runs every open-in request is refused with `no_roots`. See [Open in Tools (tech)](open_in_tools_tech.md)
- **The renderer never names a folder.** `locate()` derives every agent path from the index row

## Error Codes

`LocalAgentError` (`src/main/errors.ts`): `not_found`, `root_not_found`, `root_immutable`, `invalid_path`, `already_exists`, `invalid_input`, `file_modified`, `turn_in_progress`, `home_consent_required`, `home_access_denied`, `write_failed`. The two home codes are [The Agents Folder Question](home_access_tech.md#error-codes)'s: neither is a failure to display, and `home_access_denied` is split from `write_failed` precisely because its only fixes — another folder, or a switch in System Settings — are things the app can offer. Kit-level failures keep using `KitError` (`manifest_modified`, `manifest_invalid_json`, `contract_missing`, …); `folder_immutable` is on `AgentErrorCode`, deliberately distinct from `remote_immutable` whose renderer story ("managed by Cinna sync") would be wrong here.

A stale write reports **two** codes because two writers raise it — `KitError('manifest_modified')` from `manifestIo.writeIfUnchanged` and `LocalAgentError('file_modified')` from `writeTextIfUnchanged`. Both are listed in `STALE_WRITE_ERROR_CODES`, both mean "reload before saving", and neither may be retried. A single `invalid_input` for both would leave the page unable to tell a bad value from an assistant's concurrent edit.

## Testing Notes

- `src/main/db/migrations/migrations.test.ts` drives the **real** chain through `node:sqlite`: replay from empty, `agent_roots` + the folder columns exist, `PRAGMA foreign_key_check` clean, a second and third run are no-ops, a populated database re-migrates cleanly
- Watcher tests must **drain and reset before asserting** — macOS FSEvents replays pre-arm changes, so a test otherwise sees its own setup writes and fails for the wrong reason. The same replay is why a rescan must be idempotent in production
- Probe adversarially rather than reading, and mutation-check any security test: on APFS a metadata-only pre-check can pass by luck and mask a broken content hash, which is how two stamp tests were found to prove nothing
