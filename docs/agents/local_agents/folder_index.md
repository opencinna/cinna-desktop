# Agents Home, Scanner & Folder Index

## Purpose

Bring agent **folders on disk** into the app as `agents` rows. This is the layer between the [Kit Contract](kit_contract.md), which knows how to read one folder, and everything that treats an agent as a thing the user can pick: it owns the agents home and the extra roots, scaffolds new agent folders, walks them, derives readiness, watches them for outside edits, and rebuilds the index they produce.

Phase 2 of Local Agents. No UI of its own — the Agents tab and the agent page are built on top of it.

## A note on paths

Three trees are discussed here and their paths look alike, so they are written differently throughout:

| Written as | Means |
|---|---|
| `src/...`, `resources/...`, `docs/...` | A file in **this repository** |
| `kit.json`, `layout.json`, `templates/...` | Relative to the **contract root** — `resources/cinna-agent-kit/`, or `.cinna-kit/` once copied into a workshop |
| `Local/<slug>/...` | Inside an **agent folder**, i.e. relative to a root. Where the sentence has already established we are inside one, the prefix is dropped: `credentials/.env`, `app-data/desktop.json` |

The third is the one that catches people: an agent folder has its own `docs/`, `scripts/` and `config/`, and none of them is this repository's.

## The governing principle

**Files are the truth; the database is an index.** The `agents` row for a folder agent is a cache. Dropping every folder row and rescanning must reproduce exactly what was there before, with one deliberate exception: `enabled`, which no file states (see [What `enabled` means](#what-enabled-means)).

**A bare agent adds three more exceptions, and they are worth naming here rather than only in their own doc.** A folder adopted for its instructions file — `AGENT.md`, `AGENTS.md` or `CLAUDE.md` ([Bare Agents & External Roots](bare_agents.md)) — states no name, no membership and no runtime anywhere the desktop may write, so three more values are held outside the folder: `displayName` (what the user called it), `hidden` (removed from the list without the folder being deleted) and `runtime` (which credential and model the user picked for it). None is a SQLite column — all three live in that agent's state file under `<userData>` — but each is exactly the same *kind* of thing as `enabled`: a user's choice about a folder, which the folder cannot be asked to record. A rescan reproduces everything else about a bare agent and would silently undo those three if they were not kept.

The reason the exception list is short and enumerated is that each entry costs something: it is a value a rebuild cannot recover, so it has to be stored somewhere that survives, and every such place is a second source of truth to keep honest. Four is the whole list.

**The launcher recorded on the row is not a fifth.** `driver_config.launcher` names the engine the folder's runtime declares, and a rescan reads that back — from the manifest for a kit agent, and from the bare agent's own state (already where `runtime` lives) for a bare one. It is written by the index like `name` and `description`; see [The row names the engine its folder's runtime names](#the-row-names-the-engine-its-folders-runtime-names). (`agents.driver` itself is `acp` for every folder agent and says nothing about the folder at all.)

Its corollary is the rule the pruning code is written around: **a scan can only speak for the folder it walked.** A scan has evidence about the agents under a root's *current* path at *this* moment, and about nothing else — not about a folder it could not parse, and not about a location the root used to have.

## Core Concepts

- **Folder Agent** — An agent that *is* a folder on disk (`agents.source = 'folder'`, row id `folder:<manifest uuid>`). Contrast with `'local'` (a hand-added A2A URL) and `'remote'` (Cinna-synced)
- **Agents Root** — A registered folder agents are scanned from. Two kinds, in the `agent_roots.kind` column: **workshop** (the kit shape — `Local/` with one directory per agent, `Cloud/`, the root markdown files and a `.cinna-kit/` copy of the kit, downloaded by the user or installed by the desktop) and **external** (a folder the user pointed at, walked for `AGENT.md`, with nothing installed into it). Unqualified, "root" and "workshop" in this document mean the first
- **Agents Home** — The one root marked default: `~/CinnaAgents` unless the `localAgentsHome` app setting says otherwise (the default used to be `~/Documents/CinnaAgents`; installs using it keep it, see `pinLegacyAgentsHome` in the tech doc). Where the New Agent button writes. Cannot be removed, only moved. Always a workshop. Created when the Agents tab opens, never by a list read; a home in a macOS-guarded folder is gated on an in-app explainer — [The Agents Folder Question](home_access.md)
- **Bare Agent** — An agent found in an external root: a folder holding an `AGENT.md`, `AGENTS.md` or `CLAUDE.md` and no manifest (the last two do not count in a kit-shaped folder at all). Same DTO, same rows, same prune, same watcher — see [Bare Agents & External Roots](bare_agents.md)
- **Folder Index** — The `agents` rows derived from a scan, plus the `agent_roots` rows saying where to look
- **Readiness** — How ready a folder is to run: `ok`, `credentials_needed`, `invalid`, `contract_too_new`. A *state*, never an exception
- **Scan** — One walk of `Local/*/` in a root: parse each manifest, validate, derive readiness, fold in `app-data/storage/STATUS.md` and `app-data/desktop.json`, rebuild that root's slice of the index in one transaction
- **Turn Lock** — A per-agent, in-process readers-writer lock. Turns and commands hold it shared for their length, so several chats can run the same agent at once; the desktop's own writes hold it exclusive, so editors refuse to save while any turn runs (a runtime save from the Runs with panel holds it shared and is not refused); the watcher defers its rescan until the last holder has left
- **Stamp** — `{mtimeMs, size, hash}` for a file the page can edit, round-tripped through a save so a write over a file that changed underneath is refused
- **Desktop State** — The per-machine state of one agent: `app-data/desktop.json`, the one file in a *kit* agent folder the desktop owns, and a file under `<userData>/external-agents/` for a bare one, whose folder gains nothing the user did not type there themselves — which is why a bare agent's name, its membership of the list and its runtime are in there too
- **Counterparty** — An agent the user can pick and then expect an answer from. A folder agent is one, on the same terms as every other source: the pickers filter on `enabled` and nothing else. See [Folder Agents as Counterparties](counterparty.md)

## User Stories / Flows

### Opening the Agents tab for the first time
1. The home is resolved from the `localAgentsHome` setting, or the built-in default
2. The list never creates the home: it reports `homeMissing` and `homePath`. If the home is missing and unguarded (the default `~/CinnaAgents` on every platform), the tab asks main to create it once as it opens, with nothing to answer. On macOS, where the home sits in a folder the system guards and this install has never created it, **nothing is written**: the list reports the home access reason while retaining any other registered roots. The explainer opens only from an explicit folder setup action, such as **+ → New agent** or **Set one up**. See [The Agents Folder Question](home_access.md)
3. Once access is ready (after consent when required), the folder is created if missing (by the tab's one request, **+ → New agent**, or any write that needs it), the root templates (`AGENTS.md`, `CLAUDE.md`, `README.md`, `.gitignore`, `Local/`, `Cloud/`) are installed, and the bundled kit is installed into `.cinna-kit/` when that is missing or broken
4. Each root is scanned; every folder becomes a list entry and (where its identity could be read) an `agents` row
5. Each root starts being watched

### Creating an agent
1. The user supplies a name, and optionally one sentence describing what the agent should do. Absent or blank, the name is written as the description — the kit schema requires a non-empty one, and a folder invalid from its first second is a worse start than a redundant sentence. The index row's `description` column is `null` in that case, so no picker renders the name twice
2. A slug is derived from the name unless one was given
3. The agent skeleton is copied out of the active contract's `templates/agent/` into a hidden staging directory, `{{TOKEN}}` placeholders are substituted, the dotless `gitignore` files are restored to their dotted names, and a manifest is written carrying a fresh UUID `id`, the contract version and the kit version
4. The staging directory is renamed into `Local/<slug>/` — all-or-nothing, so no half-agent is ever visible to the scanner or the watcher
5. The root is rescanned, which is what inserts the row

### An assistant edits the folder while the app is open
1. Claude Code / Codex / OpenCode rewrites files in `Local/<slug>/` — including, for a moment, an invalid `cinna-agent.json`
2. The watcher debounces the burst, attributes it to that agent, and rescans just that folder
3. While the manifest is unparseable the agent shows as `invalid` with a finding naming the file; its row, its id and its chats are untouched
4. When the manifest parses again the next event restores it to its real readiness

### Saving an edit from the agent page
1. The page sends the field, the new value, and the stamp it last read **for the file that write touches** — the manifest, or one prompt document. A save that handed back the manifest's stamp for a prompt document would be waved through by a guard comparing two unrelated files, so the mapping from field to file is shared rather than main-private
2. The turn lock is taken — a save that arrives mid-turn is refused with "this agent is busy", never queued. **The runtime field is the exception**: it is taken shared, so it saves while a turn runs and applies from the next message (the running turn keeps the engine and model its plan was built with). Editing the manifest's `runtime` for a model, effort, complexity or Runs on is not a write the turn reads back; refusing it would have forced the user to stop a long run to change a setting for the next one
3. The file on disk is re-stamped and compared; a mismatch refuses the write with a stale-write code and asks the page to reload
4. The write is atomic (temp file → fsync → rename), the folder is re-read, and what the folder now says is returned — never an echo of what was sent

### Adopting an existing workshop
1. The user picks a folder in a **native directory dialog opened in main** — the renderer never supplies the path
2. The path is validated against the path rules, then against the roots already registered (no nesting in either direction)
3. If the folder is non-empty and does not already look like a workshop, a native confirmation explains that template files will be added and nothing existing will be changed
4. The templates and `.cinna-kit/` are installed, the root is registered, scanned and watched

### Adopting a folder that is already full of agents
1. The user picks a folder the same way, in a native dialog in main
2. It is **walked** for instructions files (`AGENT.md`, `AGENTS.md`, `CLAUDE.md`) rather than converted, and what was found is previewed before anything is registered
3. The whole picked folder is registered as an **external** root, scanned and watched. Step 4 above — the one that writes — does not happen at all. See [Bare Agents & External Roots](bare_agents.md)

### Moving the agents home
1. The path comes from the OS directory picker opened in main (`local-agent:home-choose`) — the only way the home changes today, and the same rule as adopting a root: the renderer never supplies a path
2. The setting is validated at the boundary and rejected if it is not a usable root
3. The default root row is repointed at the new path and the new location is scanned
4. Rows still pointing under the old location are **kept**, not pruned — the setting moved, the agents did not. Pointing the home back re-adopts them, sessions intact
5. A new location that cannot be created leaves the setting where it was: a home the app could not make must not stay configured, or the next resolve would repoint the home root at a folder that does not exist. See [The Agents Folder Question](home_access.md)

### Removing an extra root
1. The home cannot be removed. Moving it is a different action, and today it is offered only where the home could not be created — the picker in [The Agents Folder Question](home_access.md) is the one path that writes `localAgentsHome`. A home that is working has no move affordance
2. An extra root's index rows are pruned in one transaction, its watcher is closed, and the row is deleted
3. **The folder on disk is never touched**

## Business Rules

### Roots and the agents home

- Exactly one root per user is the home. It is created lazily and idempotently: everything missing is created, everything present is left alone (every root file is `survives_update: true` in the contract layout)
- **The first creation of a home inside a macOS-guarded folder is neither lazy nor automatic.** It raises the system's Files-and-Folders prompt, so it is refused until the user has been shown what the folder is, and the refusal lives in the one function every path to the home goes through. What is withheld is the **home row alone** — an adopted workshop still lists, still scans and still works, because the app being unable to make *its* folder says nothing about the folder the user chose. See [The Agents Folder Question](home_access.md)
- A root already registered at the home's path is adopted as the home rather than duplicated
- **A kit the user downloaded into a workshop keeps working exactly as before.** The desktop installs the **whole bundled kit** — contract, guides, assistant notes and `tools/kit.py` — into `.cinna-kit/` only when it is missing or broken (no readable contract version, or no `kit.json`, `VERSION`, `README.md`, `tools/kit.py` or `guides/` — a contract-only copy from an older build is broken by this rule), and marks what it installs with `.cinna-kit/.desktop_install`. A complete tree without the marker came from `kit.py refresh`, the CLI or an adopted workshop, and is never touched, whatever its contract version. A strictly newer workshop contract is never touched, whether marked or complete or not, because a newer core may lay its kit out differently. A marked tree is the desktop's: a different kit hash (`VERSION`) is reinstalled at most once per root per process (so a dev build and the installed release sharing one home do not swap kits back and forth), and a failed install waits for the next launch. An install is staged beside the tree and swapped in whole, so a file dropped upstream disappears and a local edit in a replaced tree does not survive. The "leave it" answers cost a few `stat`s and no copy, since this runs on nearly every request and copying each time would defeat the contract cache. Only in a tree it owns does the desktop keep `.cinna-kit/.last_refresh_check` under a day old, so the root `AGENTS.md` never sends an assistant to `kit.py refresh` there. See [The workshop copy](kit_contract.md#the-workshop-copy-installed-where-missing-kept-current-only-where-the-desktop-put-it)
- The configured home is re-validated on **every read**, not trusted. A value that no longer passes the path rules falls back to the default and is logged; the user keeps a working Agents tab instead of an app that refuses to open one
- Folder agents are **machine-local**: they live in the default (settings) scope alongside hand-added A2A agents and follow every profile. See [Settings Scope](../../core/settings_scope/settings_scope.md)

### Root containment is a security rule

`addRoot` refuses a folder that **contains, or is contained by**, a root already registered.

- Every registered root is handed to the "Open in" path guard as an allowed area. Adopting `~/Documents` — the parent of the default home — would widen that guard to the whole subtree, so anything that can reach the open-in channel could open any folder beneath it. The guard is careful, but it is only ever as good as the roots it is given, and nothing else validates those. See [Open in Tools](open_in_tools.md)
- Overlap also sets the per-root prune scoping against itself: two roots would claim the same folders, and each scan would see the other's agents as absent

The rule is kept identically by `addExternalRoot`, and it matters *more* there: an external root is by definition somewhere outside the agents home, so it is the one a user is most likely to point at a parent of. It is also checked **first** in the adopt preview, before anything about what the folder contains.

### Two kinds of root, one index

`agent_roots.kind` is `'workshop'` or `'external'`, and `scanRoot` dispatches on it in its first line. Everything downstream is shared on purpose — the same `LocalAgentDto`, the same `replaceFolderIndex` transaction, the same prune, the same turn lock, the same watcher plumbing — so the list, the page, the pickers and the engine need no branch of their own.

What the external branch changes, and why, is [Bare Agents & External Roots](bare_agents.md). The four facts that belong here, because they are facts about the index:

- **Nothing is installed into an external root.** No templates, no `.cinna-kit/`, no `Local/`, no `app-data/`; its agents' state lives under `<userData>` instead. The one file that is ever written there is an agent's own instructions file, and only when the user edits it on the agent page
- **Identity is positional** (`folder:external:<rootId>:<relPath>`) and there is no `unresolved` case to protect from the prune: the id is a pure function of where the folder sits, so as long as the folder is there the scan reproduces the same id and the row survives on ordinary ground. Membership is defined by the walk, so a folder that has lost its `AGENT.md` is simply not an agent any more and is pruned like any other absent folder
- **Hidden agents are dropped before the index is built**, which is what makes "remove from the list" outlive a rescan. The scan counts them as it goes: `ScanRootResult` carries `hiddenCount` and `truncated`, and the settings row reads both off the cached scan (`scannerService.cachedScan`) rather than walking the tree a second time for a count the scan already has
- **An unavailable root leaves its index untouched**, exactly as a workshop does, and is not cached — an unmounted volume should be retried, not remembered

### Scanning never throws for a bad folder

- A half-written manifest, a folder with no manifest, a `STATUS.md` full of nonsense: each is a *state* the list can render, because the alternative is one broken folder taking the whole tab with it
- The only thing that stops a scan is the **root** being unreadable — an unmounted volume, a folder the user moved. That is reported, and the index is left **untouched**: writing an empty index would prune every row of that root and cascade their sessions away
- Dot-directories are skipped: that is where the scaffolder stages a folder before renaming it into place, and where editors leave their bookkeeping
- Symlinked agent folders are followed (a workshop assembled out of links still scans)

### Readiness, in the order the user cares about

1. `contract_too_new` — the folder records a contract major this build cannot operate. Read-only until the app is updated, and refused a turn
2. `invalid` — validation failed, or the manifest could not be read at all. Only the second stops the agent: a turn is refused for a manifest that does not parse (identity `unresolved`) or a duplicate manifest id, never for findings alone (`folderReadinessBlocksTurn` in `src/shared/localAgents.ts`). A folder that only fails validation runs, and the composer shows its first finding with **Reveal**, because an assistant editing a folder routinely leaves it failing a check for a while. **Skill findings do not count**: a broken `skills/<name>/SKILL.md`, a skill over budget or a bad `catalog_skills[]` pin is an error in the folder's findings, as `kit.py validate` reports it, but the agent works without that skill, and one bad skill is no reason to report the whole agent as broken ([Agent Skills](skills.md)). A command entry in `Local/<slug>/docs/CLI_COMMANDS.yaml` that could not be parsed also lands here: a dropped command is silent by construction, and "the list looks fine, it just lost one" is the worst way for that to surface
3. `credentials_needed` — valid, but a required `credentials/.env` variable is missing. A warning, not a refusal: the agent still takes chat turns and tasks, because a half-filled `.env` is normal while an agent is being built ([Agent Drivers & Readiness](../drivers/drivers.md#what-the-composer-refuses-and-what-it-deliberately-does-not))
4. `ok`

### A credential slot is filled exactly when the kit's reader would find it

Whether a slot is satisfied follows the kit's `scripts/cinna_credentials.py` step for step, because that script is what the agent's own code calls. A desktop that called a slot set when the script then skipped it would show the agent as ready and let its first run fail on the missing credential.

- **A matching attachment decides.** When a [service credential](../service_credentials/README.md) attached to the agent matches the slot, the slot is satisfied exactly when that attachment is ready, whatever `.env` holds
- **An empty value is not a value.** `credentials/.env` is read the way the script reads it: each line trimmed, an optional `export ` dropped, the value trimmed and one pair of matching quotes removed, the last assignment of a name winning. `KEY=`, `KEY=""` and `KEY=''` leave the name unset
- **A slot with no `env_prefix` gets the script's derived one**: the name with every run of non-letters-and-digits turned into `_`, trimmed of `_`, upper-cased, `C_` in front when it does not start with a letter, and `_` appended (`Vendor Portal` → `VENDOR_PORTAL_`)
- **A slot with `fields` needs every `<prefix><FIELD>`** set, except that an `api_token` slot expects only `<prefix>API_TOKEN`: its `api_token_type` and `api_token_template` fields describe the header shape and are not secrets, and without them the helper sends `Authorization: Bearer <token>`. A slot listing only those shape fields still needs the token. Since contract 1.39.0 `basic_username` and `query_param_name` are shape fields too, and `auth` says them, so they are never expected in `.env` either. The one thing an `api_token` slot adds is its **required declared fields** (`declared_fields`): each required one expects `<prefix>PARAM_<KEY>`, and the token is expected even for a slot with no `fields`, so the slot stays unready until they are set, as core calls such a credential incomplete. An optional declared field set in `.env` is reported as set and changes nothing else. The slot's `auth` is not applied to `.env` (no `<prefix>API_TOKEN_TYPE` is bearer), as the kit's reader does not either. The scanner carries a slot's normalised `auth` and declared fields on its credential state (`apiToken`) for Finish setup to draw; it never reads a value. Expecting them held bearer slots unready, and Finish setup and the `.env` seed asked for a type and template nothing needed. The trade-off is deliberate: a custom-header slot with only its token filled reads ready, and the helper then sends a bearer header
- **A slot without `fields` needs any one name under its prefix** set, since the script gathers every `<prefix>…` it finds
- **A slot whose name yields no prefix at all** can be filled only by a ready attachment; with none it is missing (a warning, like any other)
- An `optional` slot is always satisfied

Each of these changed a verdict the desktop used to give, always in the same direction: a folder that read `ok` because of a slot the script would not fill now reads `credentials_needed`. An empty `KEY=` used to count as set. A slot without `env_prefix` and a slot whose name gave no prefix used to count as satisfied, unchecked. A slot without `fields` used to expect the single name `<prefix>` without its trailing `_`, which the script never reads. Each was a folder shown as ready whose first run then asked for its credential.

Values are read only to tell an empty one from a set one. No value is returned, logged or sent to the renderer: only which names are set, and whether each slot is satisfied. The desktop writes `credentials/.env` in two places: the agent page seeds it when the user clicks through to fill it in ([Agents Tab & Agent Page](agents_tab.md)), with every declared name commented out and so no value; and the **Finish setup** dialog writes the values the user types, for names the manifest declares only ([Service Credentials](../service_credentials/README.md#finish-setup)).

### An unreadable manifest never changes an agent's identity

This is the rule with the sharpest failure mode behind it.

- A folder whose manifest cannot be parsed still gets a **list entry**, with the folder name standing in for the missing name and the finding that explains it
- That entry is **never written to the index**, and the row already at that path is **held back from the prune**
- The entry **adopts the id of the row already at that path**, so the list, the page and any open chat keep pointing at the same agent while it is being repaired
- The one thing that changes is **readiness**. Identity is protected by *path*

Why: a synthetic id would insert a substitute row and prune the real one, and `a2a_sessions` and `job_agents` both cascade from `agents.id`. A manifest that is unparseable for the second an assistant saves it would take the engine session with it — permanently, since no later fix brings it back. That editing window is the *designed* workflow, not an exotic case. See [A2A session continuity](../agents/agents.md).

A legacy manifest (no `id` at all — contract 1.0.0's one exemption from the identity requirement) is a *different* case, and does **not** travel that path. It parsed; it simply says no `id`, so the folder is a supported agent: it is indexed under a **positional** id (`folder:legacy:<rootId>:<folderName>`, keyed by root as well as folder name because two roots can each hold a `Local/assistant`), it opens, and it edits. What it cannot have is a durable identity — renaming or moving the folder produces a different agent — which is what "Stamp identity" fixes. See [Agents Tab & Agent Page](agents_tab.md).

### Pruning: three conditions, one rule

A folder row survives a scan's prune on any of three grounds:

1. **Its id was scanned** — the folder is there and readable
2. **Its folder is there but unreadable** — the path was passed to the prune as protected (the rule above)
3. **Its path is not under the root's current path** — the root moved, so this scan never examined it

The single rule behind all three: *a scan can only speak for the folder it walked.* Deleting on any of these grounds would cascade real sessions away for a condition that is merely "we did not look there".

Two more properties:

- Pruning is **scoped to one root**, so an agent folder moved between roots keeps its row (the upsert repoints `local_root_id`) and keeps its chats
- Removing a root is the explicit, unscoped prune — the only path that drops rows the scan did not disprove

**Deleting an agent from its page is not a fourth path.** The page's Delete moves the folder to the OS Trash (under the agent's turn lock, so a turn in flight refuses it) and then rescans the root; the row goes because the scan walked the root and the folder was not there — ground 1 failing, honestly. Nothing deletes an `agents` row by id.

**Removing a bare agent from the list is not a fourth path either.** The folder stays exactly where it is; what changes is a `hidden` flag in that agent's own state, and the scan then declines to offer the folder at all. The row goes through the same prune, on the same ground — the scan walked the root and did not produce that id. This is the one removal whose *cause* is a user's choice rather than a fact about the disk, which is why it is recoverable and why Settings says how many are held that way. A second removal path with its own idea of what to drop is how the cascade reasoning above would stop being the whole story. See [Agents Tab & Agent Page](agents_tab.md#delete-goes-to-the-trash-and-through-the-prune).

### What `enabled` means

**`enabled` means exactly one thing: the user's choice.**

- It is never overwritten by a rescan and no file states it — it is deliberately the one column the folder does not own. Newly indexed folder agents insert **enabled**
- The scanner cannot know it, so the service overlays the row's value back onto every scanned snapshot before it reaches the renderer

The "folder agents have no runner yet" restriction was therefore never carried by `enabled`. It lived in a separate named predicate applied at exactly two places — the `@`-mention list in `src/renderer/src/components/chat/ChatInput.tsx` and the agent list in `src/renderer/src/components/jobs/JobEditForm.tsx` — and both of those filters now read `a.enabled` alone. Borrowing `enabled` would have made the two meanings indistinguishable exactly when the runner arrived: nothing could then have safely turned back on the agents that were only ever off because the feature did not exist.

**That is why lifting the restriction was a deletion rather than a migration** — no column had to be rewritten and no user's toggle had to be guessed at. See [Folder Agents as Counterparties](counterparty.md).

Every other consumer of the agents list looks an agent up by id for display, which is already correct for a folder agent.

### The row names the engine its folder's runtime names

For a folder agent, `agents.driver` is always `acp` — every local CLI agent runs on one [driver](../drivers/drivers.md) — and `driver_config.launcher` names the **engine** its runtime names. The launcher is index data like `name`: written by the scan, never the source of truth.

- **Every scan writes it**, both when a whole root is rebuilt and when a single folder is updated. Implemented folder launchers are `opencode`, `claude` and `codex`. For a kit agent the engine comes from the manifest's runtime; for a bare agent, from its desktop state. A folder naming an engine this build cannot run (`gemini`, `custom`, a newer tool's name) is indexed as OpenCode, which is what it runs on; one naming none keeps OpenCode when it declares a credential/model, otherwise follows the saved machine default. See [runtime precedence](engine.md#the-machine-default-is-selected-once-and-explicit-agents-keep-their-choice)
- **A folder whose manifest cannot be read keeps the row's value.** This is the identity rule above, applied to one more column: a scan changes readiness, never identity. A Claude folder whose manifest is unparseable for the second an assistant saves it must not come back as an OpenCode row. A new row with no readable engine takes the default, because there is no earlier value to keep
- **An engine chosen in the app is written at once.** A kit agent's runtime save re-reads the folder and updates the row. A bare agent's runtime lives in its desktop state, which no watcher sees, so its runtime write sets the row directly
- **No turn trusts the column.** The driver re-reads the folder's engine when a turn starts, because the row can still lag an edit an assistant made a moment ago. This used to matter more than it does: with a driver per engine, an agent dispatched on a stale value had to be handed to its sibling, and while that hand-off was missing it answered "try again in a moment" for ever

### Watching a folder

- One debounced watcher per root. Nothing ever watches a **file**: almost every editor writes `file.tmp` and renames it over the target, which replaces the inode and kills a file watcher. Directories survive their contents being replaced
- Recursive watching is macOS/Windows only; on Linux a per-directory fallback watches `Local/`, each agent folder, each agent's `docs/`, `credentials/` and `skills/`, and each `skills/<name>/` (where a `SKILL.md` is edited, one level below anything else watched; see [Agent Skills](skills.md)) — re-armed after each root scan so a newly scaffolded folder is covered
- A watcher that errors is closed and re-armed **once**, after a delay, so an unmounted volume that returns is picked up while a permanently gone folder stops retrying

Every event is classified into exactly **three** outcomes — `ignore`, `root`, `agent`:

| Outcome | When | Response |
|---|---|---|
| `ignore` | A dot-entry, anything under `app-data/`, or anything under the agent's top-level `artifacts/` | Nothing at all |
| `root` | No filename from the platform, or a bare agent-folder name (membership changed) | Rescan the whole root |
| `agent` | A path inside one agent folder | Rescan that agent only |

An **external** root is classified by a different function (`classifyExternalEvent`) with the filter inverted: it is watched recursively at its own path — the user's ordinary working directory, churning constantly — so only an `AGENT.md` / `AGENTS.md` / `CLAUDE.md` / `README.md` basename, one of the kit markers that decide whether the weak names count (`cinna-agent.json`, a `.cinna-kit` last segment), or a **directory** appearing or disappearing within the scan depth is acted on, everything else is ignored, and the answer is always `root`. Directory-ness is stat'd rather than assumed, because assuming it turned every ordinary file an agent wrote into a whole-root rescan. There is no `agent` outcome, because a bare agent's id comes from the walk and an event cannot be attributed to one without redoing it. See [Bare Agents & External Roots](bare_agents.md#the-watchers-filter-is-inverted-for-an-external-root).

The three-way result is load-bearing, not a stylistic choice. Collapsing "ignore this", "cannot attribute this" and "root membership changed" into one nullable value **inverts the ignore rule**: `app-data/` and the top-level `artifacts/` (the kit's 1.13.0 folder an agent builds what it will publish in) — the directories deliberately not watched, and the ones the agent writes constantly while a turn runs — then triggers the most expensive response available on every `STATUS.md` write or file the agent builds. A single-value assertion also cannot tell the three apart in a test.

**Both** rescan branches honour the turn lock:

- The per-agent branch defers its rescan until that agent's lock is free
- The **whole-root** branch waits on the first held lock in the root and **re-evaluates on each release**, so several concurrent turns need no tracking — the scan runs when the last one is gone

The whole-root branch is the easy one to miss, and it is also where an unattributable event lands: a per-agent-only guard could be bypassed by nothing more than a platform that declined to name the file that changed.

### Platform note: a rescan can fire with nothing having changed

macOS FSEvents replays a backlog of changes made shortly **before** a watcher is armed. That happens on every arm, not only the first:

- the initial arm of a root,
- the one-shot re-arm after a watcher error,
- each Linux-fallback refresh when the agent set changes.

So a rescan can be triggered by a watcher's own recovery, with no user action and no file having changed. **Idempotent, non-destructive rescans are therefore load-bearing** — it is why the identity and pruning rules above matter at cold start, not only during editing. A watcher test must drain and reset before asserting, or it will see its own setup writes and fail for the wrong reason.

### Writes into an agent folder

- The desktop writes only through the page editors and the scaffolder, never anywhere else
- Every write takes the **turn lock** exclusively, which never queues: a save arriving mid-turn tells the user the agent is running rather than landing silently seconds later. An exclusive hold is refused while any turn holds the lock shared, and a turn is kept out while the write holds it. Two writes are deliberately shared (one atomic rename each): Finish setup's `credentials/.env` and the Runs with panel's runtime (manifest `runtime` block, or a bare agent's own state), so neither stops at a running turn. A runtime save also takes a stale stamp when the runtime block is what the panel saw (`expectedRuntime`): the stamp covers the whole file, an agent may have edited another part of it during its run, and the panel cannot reload until the run ends
- Every write is guarded by the **stamp the caller read**, not one taken at write time — a stamp taken microseconds before the write would guard nothing. Metadata is only a pre-check; the SHA-256 of the bytes decides, because a second writer that replaces a file at equal size with preserved timestamps (`cp -p`, `rsync -t`, `git checkout`, a backup restore) passes an mtime+size comparison
- A refused write carries a **stale-write code** of its own (`file_modified` for a prompt document, `manifest_modified` for the manifest), distinct from "you typed something unusable", so the page can show a reload prompt. It must never be retried with a fresh stamp — that retry is exactly the clobber the guard exists to prevent
- The lock coordinates this process with itself only. A coding assistant editing from a terminal is covered by the stamp instead — the two guards are complementary, and both are needed

### `app-data/desktop.json`

The **only** file in a kit agent folder the desktop owns. Everything else belongs to the kit, the assistant, or the agent.

**A bare agent's state is the same record kept somewhere else** — `<userData>/external-agents/<basename>-<hash of realpath>.json` — because its folder is the user's own and Cinna installs nothing into it. Which location applies is decided by the **root**, through `kindOf(root)`, and passed to `desktopStateService` explicitly; it is deliberately not probed from the folder, because a folder can gain or lose a `cinna-agent.json` under a running app and an agent's sessions, token and standing grants must not move when it does. Deleting such a record is `forgetAt(path)` rather than `forget(dir)`, because the path has to be resolved *before* the folder moves to the Trash — `realpathSync` throws on a folder that is gone, and the fallback key misses the file under any symlinked component. The three extra fields such a record carries (`displayName`, `hidden`, `runtime`) are described in [Bare Agents & External Roots](bare_agents.md#the-state-lives-outside-the-folder-and-the-root-decides-that).

- Holds per-machine runtime state nobody else needs: where the agent's local API answered, the token it was linked with, engine session ids per chat, the standing permission grants the user has given this agent ([Local Agent Permissions](permissions.md)), and the last status snapshot
- Created **lazily** — a freshly scaffolded folder does not have one, and a folder that never ran should not gain one — and written atomically, because a scan may read it while a turn writes it
- Reading it is **total**: a file another build wrote degrades to defaults rather than throwing, since the scanner reads it for every agent on every pass. A permission grant is the sharpest case of that rule: a row naming no action or no pattern is **dropped** rather than shown, and a row with no `scope` reads as the narrowest one — a rule that answers a permission ask without asking must not be able to widen itself by omission
- `agentToken` is a secret and never leaves the main process. The renderer gets a summary reporting *presence* only

### Paths that arrive from outside

Two different questions, answered by two different mechanisms that must not be merged:

| | `pathGuard` (`src/main/services/pathGuard.ts`) | `pathRules` (`src/main/services/localAgents/pathRules.ts`) |
|---|---|---|
| Question | "Did the user hand us this exact path just now?" | "May this location be an agents root?" / "Is this file inside one?" |
| Shape | TTL allowlist populated by file dialogs and drop events | Stateless allowlist of locations + containment test |
| Lifetime | One hour per recorded path | Permanent rule |
| Used by | File ingest for chat attachments | Roots, the home setting, agent-relative reveals |

Both are real and both stay. Further rules:

- `local-agent:root-add` **never accepts a renderer-supplied path.** It opens a native directory dialog in main and uses what the user picked — the pattern any future path-taking channel should follow. Adopting a folder needs two calls (preview, then confirm), so the path does travel out and back; the rule is kept by main recording what the picker returned and refusing anything else. See [Bare Agents & External Roots](bare_agents.md#adopting-is-two-calls-and-the-pick-is-what-authorises-the-second)
- The git update check takes a **root id** and runs `git` in that row's path, never in a path the renderer named — see [Agents Folder Updates](folder_updates.md)
- A root may live in the user's home directory, on a mounted volume (`/Volumes`, `/media`, `/mnt`, `/run/media`) or in the temp dir, and nowhere else. Not the home directory itself, not `/`. Existing paths are re-checked after `realpath`, so a symlink at an allowed location pointing at `/etc` is refused
- An agent-relative path from the renderer (the "reveal in Finder" affordance) must be relative, must not climb, and must still be inside the agent folder **after** symlink resolution
- A refused path is never logged — only its length. A hostile renderer must not be able to use the log as a filesystem-layout oracle

### A folder agent is not editable through the agents form

- `agent:upsert` rejects a `folder:` id the way it rejects `remote:`: a folder agent is edited by writing the files its row is derived from
- Deleting the row is refused with its own error code (`folder_immutable`, distinct from the sync-managed `remote_immutable`, which the renderer explains with an entirely different story). Deleting the row would only make the next scan re-create it — the folder *is* the agent

## Architecture Overview

```
Agents tab / agent page (renderer)
  -> useLocalAgents, useLocalAgentWatch   (window.api.localAgents.*)
       -> local-agent:list | :get | :create | :update-field | :rescan
                           | :validate | :open-path
                           | :roots-list | :root-add | :root-remove
            -> localAgentService                (composition root of the slice)
                 -> agentsHomeService   the home, extra roots, .cinna-kit kit copy
                 -> scaffoldService     templates/agent -> Local/<slug>/
                 -> scannerService      folder -> DTO -> agents rows (one transaction)
                 -> desktopStateService app-data/desktop.json
                 -> turnLock            per-agent write / rescan gate
                 -> pathRules           may this be a root / is this inside one
                 -> watcherService      fs.watch per root
                                          -> local-agent:changed -> renderer

Files on disk  ── truth ──►  agents rows + agent_roots rows  ── derived index
      ▲                                   │
      └── assistant, agent, scaffolder ───┘ (rebuildable at any time)
```

## Integration Points

- [Kit Contract & Manifest Layer](kit_contract.md) — the manifest reader, validator, layout rules and templates every scan and scaffold runs on; also the stamp used by every write
- [The Agents Folder Question](home_access.md) — the gate in front of the *first* creation of the home on macOS: why the app asks before the system does, and what the rest of the app shows while the question stands
- [Bare Agents & External Roots](bare_agents.md) — the second kind of root: what the walk finds, where a manifest-less agent's identity and state come from, and everything a folder gives up by keeping none of the contract
- [Agents Folder Updates](folder_updates.md) — fast-forwarding a registered root that is a git working tree, and the rescan that follows
- [Open in (Local Agent Tools)](open_in_tools.md) — the registered roots are exactly the allowed area of its path guard, registered by this slice at IPC registration. Until that runs, open-in refuses everything
- [Agents](../agents/agents.md) — folder agents join the same merged agents list, the same id-prefix scope resolution, and the same `enabled` toggle
- [Agent Drivers & Readiness](../drivers/drivers.md) — the `driver` and `driver_config` columns the scan writes, the driver that re-reads the folder's engine on every turn, and folder readiness as the first rung of an agent's readiness
- [Settings Scope](../../core/settings_scope/settings_scope.md) — folder agents are machine-local and live in the default (settings) scope
- [Database Migrations](../../development/migrations/migrations_llm.md) — `agent_roots`, the `agents` columns, and why the chain moved into its own module
- [Resource Activation](../../core/resource_activation/resource_activation.md) — every channel here requires an activated user session, except `local-agent:home-state`, which the onboarding copy needs before there is one
- [Jobs](../../jobs/jobs/jobs.md) and [Orchestrated Agents](../../chat/orchestrated_agents/orchestrated_agents.md) — both pick counterparties from the agents list, and both offer folder agents; see [Folder Agents as Counterparties](counterparty.md)

Sub-doc: [Technical Details](folder_index_tech.md)
