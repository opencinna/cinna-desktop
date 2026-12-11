# Kit Contract & Manifest Layer

## Purpose

Cinna Desktop ships a pinned copy of the cinna-core **agent kit** — the same tree core's kit tarball serves, and what `kit.py refresh` would download — plus a TypeScript reader, validator and exporter for the kit's machine-readable half, the **contract**: the manifest schema, the folder-layout rules, the root/agent templates and the conformance set. The contract is what lets the desktop scaffold, read, validate and export kit-shaped agent folders entirely offline: no Python, no network, no cinna-core.

The rest of the kit — `README.md`, `START.md`, `guides/`, `assistants/`, `tools/kit.py`, `desktop_contract_answers.md` — is carried for the workshops, not read by the app. A workshop without a usable kit gets the whole tree as its `.cinna-kit/`, so a coding assistant opening the folder finds the guides and the tool the kit's own documents send it to; a kit the user downloaded there is left alone. See [The workshop copy](#the-workshop-copy-installed-where-missing-kept-current-only-where-the-desktop-put-it).

The copy is **core's, byte for byte**. `make kit-sync` renders it from a cinna-core checkout and a unit test fails on any hand edit; the desktop mints no contract version and keeps no template of its own. See [The bundle is core's](#the-bundle-is-cores-and-is-never-edited-here).

This is Phase 1 of [Local Agents](#integration-points): the foundation every later phase reads. It has no UI, no IPC and no database.

## The governing principle

**Files are the truth; the database is an index.** Nothing in this layer writes to SQLite, and nothing definitional about an agent lives there. An agent folder on disk is the agent; the `agents` row a later phase derives from it is a cache that can be dropped and rebuilt at any time. If a rule here and a row there disagree, the folder wins.

Three parties write these folders and never talk to each other — this desktop, a coding assistant working in the folder, and cinna-core at import time. Every rule below exists because of that.

## A folder that keeps none of it

Everything in this document describes a **kit** folder: one that has a `cinna-agent.json`, and with it an identity, a contract version, prompt documents at known paths, credential slots, a command catalog, a runtime it names and an export tree that can be published.

A folder can also be an agent by keeping **none** of that. A directory holding an `AGENT.md`, `AGENTS.md` or `CLAUDE.md` is a [bare agent](bare_agents.md): no manifest, no layout, no version, no validation against this contract. The desktop reads that one file as the system prompt and keeps its own state — including the runtime the user picks for it — outside the folder.

The two are not a spectrum, and nothing here is relaxed to accommodate the other:

- **Nothing in this layer runs on a bare folder.** The reader, the validator, the contract gate, the exporter and the scaffolder are all kit-only. `local-agent:validate` short-circuits before reaching them, because this validator run on a bare folder reports a wall of errors about a contract the folder never agreed to keep
- **A kit folder's own `AGENTS.md` and `CLAUDE.md` never make it bare.** The template scaffolds both into every agent and workshop root, so neither counts as a bare agent's instructions in a folder holding `cinna-agent.json` or `.cinna-kit/`. Otherwise every kit agent in an adopted tree would lose its commands, credential slots and declared runtime
- **The contract is not loosened to make bare folders legal.** A bare agent's instructions file is not a manifest with fewer fields; it is not read by the schema, not versioned, and not part of `layout.json`. A folder either makes the manifest's promises or makes none of them
- **The kit is what a folder gains by being scaffolded**, and this is the clearest statement of what that is worth: commands, credential slots, example prompts, publications, a content hash, a durable UUID identity, and a runtime **the folder itself carries** — one that travels with it to another machine or a Cinna instance. A bare folder has none of them; it still gets a runtime, but the desktop keeps that answer beside its own state rather than in the folder, so it does not travel. The trade is deliberate — the folder is somebody's existing repository, and asking it to be converted first is asking for a change nobody wanted

The contract carries one field registered to this host: `handovers[].target_kind` (`x-scope: host:cinna-desktop`), an optional coordinator role on a handover. The exact target_kind/target_slug pair preserves a plain sibling named coordinator; it supports [desktop handback notes](../../jobs/tasks/manifest_handback.md) without rewriting existing folders.

## Core Concepts

- **Agent Kit (bundle)** — The bundled tree at `resources/cinna-agent-kit/`: core's whole kit, rendered with its public-cloud values. Its `VERSION` is the kit content hash (core's `_content_version`, the same value as `kit.json`'s `kit_version`), which is what decides whether a workshop copy the desktop installed is current
- **Kit Contract** — The members of that tree the desktop reads: `kit.json` (core's kit descriptor, carrying `contract_version` and `kit_version`), `CONTRACT_VERSION`, `CHANGELOG.md`, `schema/cinna-agent.schema.json` and `schema/publications.schema.json`, `layout.json`, `conformance/`, the two template trees, and since 1.6.0 the [Cinna Task Protocol](../../jobs/tasks/task_protocol.md)'s `protocols/tasks.schema.json` (read by a parity test, never at runtime) and the platform skill `skills/cinna-tasks/` (handed to every folder agent's engine; never copied into an agent folder). Its version is whatever core minted — `CONTRACT_VERSION` says which
- **Conformance Set** — `conformance/manifests/*.json`: manifests paired with the field paths a validator must report for them. `kit.py` and this desktop's validator both run the whole set, so the two cannot disagree about a manifest without a test failing. Manifest-level checks only — nothing that needs a folder
- **Field scope** — every schema property carries `x-scope` (`portable`, `host`, or `host:<name>`) and `x-import` (what `cinna agent import` does with it). Annotations only: they change no validation outcome, and the desktop's code reads neither
- **Agent Manifest** — `cinna-agent.json` at an agent folder's root. The one file every tool that touches the folder agrees on: identity, prompts paths, credential slots, schedules, handovers, publications
- **Agents Root** (a.k.a. workshop) — The folder agent folders live under. Carries a `.cinna-kit/` copy of the kit: one the user downloaded (`kit.py refresh`, the CLI), which the desktop never touches, or one the desktop installed because none was usable, which it keeps current
- **Contract Version** — Semver on the folder and on the tool. The compatibility gate — see [Three versions, three questions](#three-versions-three-questions)
- **Kit Version** — Which start-kit scaffolded the agent (core's content hash of the kit, e.g. `kit.json`'s `kit_version`). Informational, never a gate
- **Content Hash** — A stable SHA-256 over the files that would travel to a Cinna instance. Answers "has this agent changed since it was pushed to that instance?"
- **Legacy Manifest** — A manifest carrying the integer `schema_version` and neither `contract_version` nor `id`. Predates contract 1.0.0; read and warned about, never rejected
- **Export Tree** — The cloud-import view of an agent folder: the sorted list of files that travel, their total size, the content hash, and any files that could not be read
- **Finding** — One validation result: a stable dotted `code`, a message, and an optional agent-relative `path`. Graded `error` / `warning` / `info`

## Three versions, three questions

Three version-ish values live on an agent, and confusing them is the classic way this breaks. Each answers exactly one question.

| Value | Question it answers | Behaviour |
|-------|--------------------|-----------|
| `contract_version` | *Can this tool operate this folder?* | The gate. Folder major **newer** than the tool's → refuse, tell the user to update the app. Folder major **older** → run, and offer migration if the CHANGELOG documents the gap. **Same major** → run as-is, whatever the minor. Absent or unparseable → `unknown`: read the folder, ask for a re-stamp |
| `kit_version` | *Which kit scaffolded this agent?* | Informational only. **Never** branch on it, never gate on it |
| `content_hash` | *Has this agent changed since it was pushed to that instance?* | Recorded per publication. A mismatch against the current export means the instance is behind |

The gate is applied identically by the desktop, by `kit.py validate` and by cinna-core — the rules table lives in `resources/cinna-agent-kit/CHANGELOG.md` under "Compatibility", and the desktop's copy is `src/shared/kit/contractVersion.ts`.

Core's CHANGELOG also records, under 1.5.0, the versions the desktop minted on its own before the contract was unified (its 1.1.0 for `runtime.complexity`, 1.2.0 for `runtime.engine`, 1.3.0 for `target_kind`). 1.1.0 was minted on both sides with different meanings — the collision that is the reason versions are now minted only in core. None of them gates anything: every one is a minor of the same major.

`schema_version` is a fourth, retired value: still parsed so an old folder opens, but it decides nothing.

## User Stories / Flows

### Reading a folder
1. A caller resolves the active contract for the workshop the folder lives in
2. It reads `cinna-agent.json` and gets back the manifest plus a **stamp** — the fingerprint a later write will compare
3. It validates the folder against the contract, getting `{errors, warnings, infos}` back. The validator never throws
4. The contract gate runs as part of validation: a folder from a newer contract major surfaces as an error, not a crash

### Saving an edit to a manifest
1. The page holds the manifest and the stamp it was read with
2. On save the layer re-stamps the file on disk and compares
3. If it still matches, the manifest is written atomically (temp file → fsync → rename), unknown keys and key order intact
4. If it does not match, the write is **refused** with `manifest_modified` and the page prompts a reload — an assistant's edit is never clobbered

### Preparing a folder for publish
1. The folder is walked, dropping what the contract's `cloud_import_excludes` lists and every file its `secret_files` rules call secret. Symlinks are never followed and never listed
2. The surviving paths are sorted and hashed into a single `sha256:<hex>` content hash
3. Any file whose bytes could not be read lands in `unreadable`
4. **Publish must refuse while `unreadable` is non-empty** — the hash is still stable and comparable, but it no longer describes the bytes that would be uploaded

### Offering an agent's commands
1. `docs/CLI_COMMANDS.yaml` is read with the small hand-rolled YAML reader <!-- nocheck -->
2. Any entry the reader knows it would mis-read is **dropped**, and reported as a validation **error**
3. Only entries read exactly as written are offered as `/run:<name>`

## Business Rules

### The bundle is core's, and is never edited here

`resources/cinna-agent-kit/` is a render of the whole of cinna-core's `docs/local_agent_kit/`, produced by `make kit-sync` exactly as core's own kit service renders it, with core's public-cloud placeholder values — byte-identical to core's kit tarball. `scripts/kit-sync/kit.lock.json` records the core commit it came from and a tree hash over every file; `contractBundle.test.ts` recomputes the hash, so a hand edit fails the unit suite and points at `make kit-sync`.

The rule exists because the desktop used to keep its own copy, with its own templates, CHANGELOG and version numbers, and the two histories drifted: the same version number meant different things on each side, and core's templates and the desktop's scaffolded different folders. A change the desktop needs in the contract is made in core first and then synced; the desktop only chooses *when* to take a new render.

**The bundle is the whole kit, not the contract members.** It used to be only the contract, and the workshop templates' `AGENTS.md` sends an assistant to the kit's index, its guides and `tools/kit.py` — so every build request an assistant took in a desktop workshop came back saying the kit was missing. `contractBundle.test.ts` now fails if `README.md`, `START.md`, `VERSION`, `tools/kit.py`, `assistants/cinna-desktop.md` or any guide is absent.

**The render proves itself against core's own version stamp.** Core writes the kit content hash into `VERSION` while rendering; the sync computes the same hash independently, and stops if the two differ. A mismatch means the sync no longer reproduces core's render: the bundle would not be the tarball core serves, and the hash the workshop sync compares on would name a kit that exists nowhere else.

**Every file of the render is committed, whatever a global ignore says.** The repository's `.gitignore` un-ignores `resources/cinna-agent-kit/**`. Without it, a developer's global ignore of `.claude/settings.local.json` silently dropped `templates/agent/.claude/settings.local.json` from the commit: the lock counted one file more than the repository held, and a clean checkout failed the tree-hash test.

What stays the desktop's own is the code that reads the contract — the validator, the exporter, the scaffolder — and a few rules the desktop keeps a second copy of so they hold without a layout (the secret-file check below). Those copies are checked against the bundle by `contractBundle.test.ts`, not trusted to agree. Nothing in the app reads the guides, the assistant notes or `kit.py`; the one place it points at them is building mode, which names `assistants/cinna-desktop.md` in the workshop copy and lists the guide rows of the bundled `README.md` index with their triggers (see [The Local Engine](engine.md#the-desktop-context-block-and-building-mode)).

### The workshop copy: installed where missing, kept current only where the desktop put it

A workshop's `<root>/.cinna-kit/` is where an assistant working in the folder reads its rules, guides and `tools/kit.py`. The desktop installs the bundled kit there when it is missing or broken, and keeps current only the copies it installed itself. **A kit the user downloaded — with `kit.py refresh` or the CLI, or brought along in an adopted workshop — keeps working exactly as before**: it may come from a self-hosted or newer core, and replacing it with this build's public-cloud render would undo their kit.

Each pass over a workshop decides, in this order:

0. **A strictly newer contract → never touched**, marked or not, complete by today's layout or not: a newer core may lay its kit out differently, and [contract resolution](#contract-resolution) prefers it. The version is read as contract resolution reads it — `kit.json`, then `CONTRACT_VERSION`
1. **Missing or broken → install.** Broken means any of these is absent: a readable contract version, `kit.json`, `VERSION`, `README.md`, `tools/kit.py`, `guides/`. That covers a fresh workshop, a contract-only copy an older build left (the case that motivated this: the workshop templates send assistants to guides and a tool those copies did not have), and a damaged tree — whoever made it
2. **Complete, without the `.cinna-kit/.desktop_install` marker → never touched**, whatever its contract version, and no stamp written. The app reads its bundled contract regardless, so an older downloaded kit costs the app nothing, and overlaying it would only mix two kits
3. **Complete, with the marker → the desktop's own.** A `VERSION` other than the bundled one is reinstalled, **at most once per root per process**: two builds sharing one home — a dev build and the installed release — bundle different hashes, and without the limit each would swap its own kit back in on every call. Otherwise the tree is current: no copy, no cache invalidation, only the stamp below

This runs on the hot path — the home is ensured on every list, rescan and create — so the "leave it" answers cost a few `stat`s and small reads, never a copy.

Every install is built in a staging directory beside `.cinna-kit/`, gets the marker (holding the bundled `VERSION` it installed), and is swapped in by rename, so the workshop never holds half a kit and a file core dropped upstream disappears with the old tree. **A local edit inside a tree the desktop replaces is not preserved** — `layout.json` declares `.cinna-kit` replaced wholesale and never edited by hand. Staging left by an interrupted install is removed on the next one. **A failed install only logs, and is not retried until the next launch**: the previous tree stays, the app reads its bundled copy regardless, and a folder that refuses the copy would otherwise be copied into, and warned about, on every call.

**In a tree it owns, the desktop keeps the kit's freshness stamp current, so no assistant runs `kit.py refresh` there.** The root `AGENTS.md` tells an assistant to run `kit.py refresh --check` when `.cinna-kit/.last_refresh_check` is missing or older than seven days — and a refresh in a desktop-owned tree would swap the app's kit behind its back. So the desktop writes that stamp, in `kit.py`'s own format, on every install and whenever it is older than a day. A failed write is swallowed; the worst case is that the rule fires. **A tree the desktop does not own never gets the stamp**: whether it refreshes is its owner's business, and a downloaded kit refreshing itself is exactly what "keeps working as before" means. A tree with a strictly newer contract is left without it too.

What it deliberately does not do: the desktop never runs `kit.py`, never fetches a kit, and puts nothing ahead of the user's own tools on anyone's PATH. It does append Cinna's managed `uv` to the end of the `PATH` of every local-agent child (so the user's own uv always wins) and pre-warms that uv and the template's Python, so a kit agent's `uv run` works on a machine with none ([Developer Tools on a Bare Machine](../../development/shell_environment/developer_tools.md#the-managed-uv)). `kit.py` still needs `uv` (or a `python3` of 3.10 or newer) on the machine; an assistant without one can read the guides but not run the tool.

### The legacy exemption, and the three places that must agree

A manifest carrying `schema_version` but neither `contract_version` nor `id` is a legacy folder. It must still parse — it is read, reported, and re-stamped, never rejected. Every *other* manifest requires both fields.

That is why `contract_version` and `id` are **not** in the schema's top-level `required`. The requirement is expressed instead as a conditional `allOf` in `resources/cinna-agent-kit/schema/cinna-agent.schema.json`: *if* legacy, nothing extra; *else* require both.

Three artefacts encode this same rule and must be changed in the same commit:

1. The schema's conditional `allOf`
2. `checkIdentity()` in `src/main/kit/validator.ts`
3. The Compatibility section and the 1.0.0 Breaking entry in `resources/cinna-agent-kit/CHANGELOG.md`

The schema carries a `$comment` saying exactly this. Two of the three are core's, so a change to the rule starts in core and reaches this repository through `make kit-sync`; `checkIdentity()` then follows, and the conformance set's `legacy-manifest` case fails until it does. **The coupling is load-bearing**: an earlier mismatch between the schema and the validator would have made cinna-core reject folders the desktop happily accepts — the folder travels, the import fails, and nothing on the desktop side saw it coming.

### Secret files never travel

Anything that can hold a credential **value** is excluded from what travels and from what is committed:

- `credentials.json`, at any depth — the cloud's own credential file (slot → field → *value*), injected by the platform at the **agent root**, and what `scripts/cinna_credentials.py` reads in the cloud. A folder that has ever run in the cloud can otherwise carry live values home
- Every dotenv shape — `.env`, `.env.<suffix>` (`.env.local`, `.env.prod`) and `<name>.env` — **except** a name ending `.example`, `.sample` or `.template`
- `*.pem`, `*.key`, `*.p12`

**`layout.json`'s `secret_files` is the authority** for the dotenv half. It is a rule rather than a glob list because a glob list cannot say "any `.env.<suffix>` except `.example`": enumerating suffixes leaks the first one nobody thought of. `cloud_import_excludes` still carries `**/.env`, `**/.env.local` and `**/*.env` as a belt-and-braces subset for hosts that do not read `secret_files` yet. A rule clause this build cannot evaluate fails toward *secret* — an unknown `match` clause counts as a hit, an unknown `unless` clause as a miss — and a layout with no usable rules falls back to the built-in dotenv rule.

Enforced at independent layers, so no single mistake leaks:

| Layer | File | What it stops |
|-------|------|---------------|
| Export exclusion | `cloud_import_excludes` **and** `secret_files` in `resources/cinna-agent-kit/layout.json`, both applied by `isExcludedFromExport()` | The file travelling to a Cinna instance |
| Agent ignore template | `resources/cinna-agent-kit/templates/agent/gitignore` | The file being committed from an agent folder |
| Workshop ignore template | `resources/cinna-agent-kit/templates/root/gitignore` | The same, from the workshop root |
| Validator secret check | `isSecretFile()` in `src/main/kit/validator.ts`, with `isIgnoredPath()` deciding whether a rule already covers it | The user shipping or committing one unknowingly |
| Team-sharing guard | The agent template's rules forced into a shared agent's `.git/info/exclude` as a managed block, and a `secrets_tracked` refusal when `isSecretFile()` or `desktop_owned` matches a file already tracked — see [Team Sharing](team_sharing.md#a-file-that-can-hold-a-secret-is-never-sent) | The file being sent to the team, whatever `.gitignore` the folder carries |

**Some paths never go to a team library, secret or not.** `layout.json`'s `shared_remote.never_travels` lists `credentials/` and `app-data/` (whole folders, since 1.8.0), and since 1.13.0 `artifacts/` (what a person's runs built to publish) and, since contract 1.9.0, the single file `.claude/settings.local.json` — one machine's Claude permission allow rules. An entry ending in `/` is a folder, any other one file matched exactly, and both match in any case. The team library's server refuses a version whose latest tree still holds the file and accepts one that removes it; the desktop leaves all of them out of what it shares, and keeps the file in its list for a workshop kit older than 1.9.0. See [Team Sharing](team_sharing.md#the-credentials-and-app-data-folders-never-travel-to-a-team-library-whole).

**The export applies the rule to the files it hashes, not only to the files it copies.** A secret left out of the upload but counted in the content hash would make the hash move for a change that can never be published, which reads as "unpublished changes" for ever.

**The validator walks dotfiles for this check and no other.** Every dotenv shape is a dotfile, and the walk used to skip them all and add back only `credentials/.env` and `.env` by name — so a `.env.local` anywhere, or a `.env` in `scripts/`, was never looked at. Dot *directories* (`.git`, `.venv`, `.claude`) are still never walked.

**An uncovered secret is an error or a warning depending on whose fault it is.** `credentials.json`, `.env`, `*.env`, `*.pem`, `*.key` and `*.p12` are what the agent `.gitignore` template the desktop scaffolded from has always covered, so one of those outside every ignore rule means someone removed the rule — an **error**, which makes the folder `invalid`. `.env.<suffix>` is a **warning** naming the `.env.*` line to add: templates before contract 1.5.0 did not ignore it, and an agent scaffolded then, with a `.env.local` beside it, would otherwise be reported broken on every chat over its own template's gap. A shape a newer contract's `secret_files` adds is a warning for the same reason. Either way the export withholds the file.

The copies of this rule are the agent and root `gitignore` templates, `cloud_import_excludes`, `secret_files`, and `isSecretFile()`. All but the last are core's and arrive through `make kit-sync`; `isSecretFile()` keeps the rule itself so it holds without a layout, and applies the layout's rules on top when it has one. `contractBundle.test.ts` checks it against the bundled copies — the expected secret set, the export, and each `gitignore` template on its own — so a new render that disagrees fails there rather than in someone's commit.

Two files in `credentials/` **deliberately travel**: `credentials/README.md` and `credentials/.env.example`. They document slot names and variable naming and carry no value. `credentials/.env` never travels. That asymmetry is intentional — an imported agent should still explain what credentials it needs.

`templates/agent/credentials/.gitignore` keeps its dot on purpose, while the other ignore templates ship dotless and have the dot restored at scaffold time (see [Scaffold ignore files](#scaffold-ignore-files)). It names files no repository should ever track, and that has to be true of the contract's own repository too.

### Manifest writes are content-hash guarded

A stamp is `{mtimeMs, size, hash}`. Metadata is a cheap pre-check — different mtime or size already proves a change, so the file is not re-read — but the **SHA-256 decides**.

The failure this prevents: a concurrent writer replacing the file at **equal size with preserved timestamps**. `cp -p`, `rsync -t`, `git checkout` and several editors do exactly this, which defeats an mtime+size stamp entirely — the guard would report "unchanged" for precisely the writers it exists to catch, and the desktop would silently overwrite an assistant's edit.

`mtimeNs` plus inode was considered and rejected: it is platform-variable, still metadata, and still loses to a preserving writer.

### Orphaned temp files are swept

Writes are atomic through a temp file in the same directory. If the process is killed between `open` and `rename`, no catch block runs and the temp file survives forever. So temp files older than **60 seconds** are swept on **both read and write** — younger ones may belong to another process writing the same folder right now. The exclude list also drops `**/*.tmp`, so an orphan can never reach a Cinna instance; the sweep is about not confusing whoever opens the folder next.

### The YAML reader fails loudly rather than parsing cleverly

`src/main/kit/miniYaml.ts` handles a deliberately small subset — indentation maps and sequences, scalars, comments, quotes, simple inline lists. It does **not** handle block scalars (`|`, `>`), inline mappings, anchors, tags, or multi-document streams.

The danger is not that unsupported input fails. It is that **it comes back as a plausible wrong value**. A block scalar yields the marker `"|"`. An unquoted `python x.py --tag #1 --keep` yields `"python x.py --tag"` — a *different, shorter command*, and Phase 7 hands that value straight to a subprocess.

So the three shapes that do this are detected, not guessed at:

- a bare block-scalar marker
- an over-indented line with no key to attach it to, dropped silently
- an unquoted value containing `" #"`

`parseWithIssues()` returns `{data, issues}` flagging them by line. `readCommandCatalog()` returns `{commands, unreadable}` and **drops only the entry an issue falls inside**, blaming it by line span rather than discarding the whole file. The validator reports each as `commands.unparseable` — an **error**, not a warning, because a host would otherwise offer a `/run:` button that executes something other than what is written.

**`parseMiniYaml()` remains, and discards issues.** It is for display-only callers that never execute the result — reading STATUS.md frontmatter, for instance. If a value will be run, published, or otherwise acted on, use `parseWithIssues()`. This distinction is the whole point of the module having two entry points.

**The module also writes one thing**, and the same danger runs backwards through it. `formatFrontmatter()` renders the `---` block above a markdown body for the [exported handoff note](../../jobs/tasks/handoff_note_export.md), and its contract is the round trip: what it writes, this reader reads back as the same data, the same body and **no issues**. So it quotes every string rather than deciding when to, folds anything that would end a line early, and refuses a key or a number it could not promise to read back — because a writer that emits a line this reader would mangle is writing a file the app cannot read, in the module whose whole purpose is that such a value never passes silently.

### Validation severity

Since contract 1.18.0 the kit has no Makefile: commands run through `layout.json`'s `local_command_runner`, so the validator neither reads nor reports a Makefile. An older agent's Makefile is ignored, and still left out of an export.

- **error** — the folder is broken or would import wrong: a missing required field, a prompt file that is not there, an exposed secret, an unresolvable `/run:`, an unreadable command. The agent is not run — **except for skill findings** (below), which are errors that do not stop it
- **warning** — it runs, but is stale or not cloud-ready: no example prompts, an uncatalogued script, an unrecognised credential `type` (the platform's list grows independently, so an unknown one is reported, never rejected), a legacy manifest, a `.env.<suffix>` no ignore rule covers
- **info** — worth knowing: the folder predates the active contract, or still carries the deprecated `cloud` stamp

The validator **never throws**. Its callers are a scanner and a page, and neither may crash on a file someone is mid-edit.

#### `runtime.effort`

A desktop-side key in the `runtime` block: the reasoning effort to run `runtime.model` at on Claude Code (its `effort` option) or Codex (`reasoning_effort`), a value that tool's own model list offers. The kit schema allows additional `runtime` properties, so a folder carrying it stays valid, but **core's contract does not define it yet**; it is a follow-up to propose in cinna-core (not made here: the bundled kit is never hand-edited). An effort is the effort *of* a model, so the desktop writes it only beside `runtime.model`, and a manifest carrying it without one gets a validator **warning** and the key is ignored at run time — a warning, for the reason `complexity` warns. Antigravity has no effort; OpenCode ignores it. On Codex a declared effort wins over the effort derived from `complexity`.

#### Reading is tolerant, writing is strict

The two grades are not interchangeable, and an `error` is not a stronger message — it is a decision about whether the folder is what its manifest promises. The scanner turns any error into readiness `invalid`, which the composer, the agent page and the sidebar all report as a problem with the folder. The agent still runs: only a manifest that does not parse, a duplicate id or a newer contract stops a turn (`folderReadinessBlocksTurn`). So an error is "this folder is broken, fix it", shown on every chat with the agent.

**Skill findings are the one carve-out.** A broken `skills/<name>/SKILL.md`, a skill over the agent's budget, a malformed `catalog_skills[]` pin and a pin whose name clashes are errors, exactly as `kit.py validate` grades them — the platform leaves such a skill out and refuses to publish it, and the contract asks hosts for validator parity. But they do not make the agent `invalid`: a broken skill is already withheld from every engine, and the agent runs without it. Grading them as ordinary errors would report a working agent as broken because one of its skills has a typo. The scanner tells them apart by code (`skills.*`, `manifest.catalog_skills*`); see [Agent Skills](skills.md).

That is why everything a **newer minor** of the contract might add is reported as a warning. The `runtime.complexity` and `runtime.engine` cases are the worked examples: a value outside the three tiers the contract defines, a manifest carrying `model` *and* `complexity` at once, an `engine` this build has never heard of, and `engine: "claude"` or `engine: "codex"` sitting beside a `credential`. Erroring on any of them would flag as broken a folder written by a future 1.x tool, which is precisely what "minor bumps are additive and safe to ignore" promises against and what the compatibility gate — same major, run as-is — says will not happen. Each has defined behaviour instead of a refusal: an unrecognised tier reads as no tier, an unrecognised engine **runs on OpenCode** — the contract makes `runtime.engine` a preference, and a named engine the host cannot run falls back to OpenCode rather than to the machine default (see [runtime precedence](engine.md#the-machine-default-is-selected-once-and-explicit-agents-keep-their-choice)) — where a model and a tier are both present the **model wins**, and where an engine that uses no credential names one the **credential is ignored**.

Writing is the other half, and it is strict: this desktop refuses to write any of those shapes. Tolerating what another tool wrote and being careless about what we write are different jobs, and a tool that emitted a manifest its own validator then flagged would be teaching the user to ignore its own findings.

### Catalog skills and published skills (1.10.0)

Contract 1.10.0 adds two records. The desktop reads and checks both, and writes each only through one verb of [Agent Skills](skills.md): pins through Add to agent, Update and Remove, the ledger through Share.

- **`catalog_skills[]` in `cinna-agent.json`** pins skills from the platform's catalog by reference (`package_id`, `package_uuid`, `name`, `revision_number`, optional `version`, `archive_sha256`). A catalog skill's files never live under `skills/`. The validator checks each pin field by field and for clashes with `skills/`, platform skills and other pins, as `kit.py` does; the Addons tab lists each pin as a skill marked **From the catalog**. The desktop downloads the pinned revision into a shared read-only cache outside the folder, accepts it only when its bytes match both the server's digest and `archive_sha256`, and delivers it like an own skill. It writes a pin only through the manifest guard (re-read, written only if unchanged underneath), always the latest version on Add, keeping the pin's name and unknown keys on Update, and never in a team agent the person may only use.
- **`publications.json` → `skills[]`**, beside `publications[]`, records each of the agent's skills published to a catalog (`platform_url`, `name`, `package_id`, `package_uuid`, `revision_number`, `content_hash`). Its entries are checked at the same severity as `publications[]`. Publishing a skill upserts its entry for that server and name (unknown keys kept), and creates the file as `{"publications": [], "skills": [...]}` when absent, because the schema still requires `publications`; a file that is not a JSON object is never overwritten. Because such a file may record only skills, **a `publications.json` without a `publications` array is a warning** ("nothing is recorded"), not an error; it once read as a malformed ledger and stopped the agent
- **Both must survive a rewrite**, which the contract asks of every host. The desktop rewrites `cinna-agent.json` from the whole parsed object, so a key it does not model is kept, and rewrites `publications.json` the same way, so its other keys and `publications[]` survive a publish. Publishing also rewrites one line of the skill's `SKILL.md` — its `version:` — byte for byte as core writes it, so the folder hashes as the published snapshot did

`layout.json` → `shared_remote.local_state.fields` gains `bundle_id`, the catalog id of a shared agent, kept per machine in `app-data/desktop.json`. The desktop writes the catalog's own id when it gets or shares the agent, and shows it read-only in the Sharing tab; one another host wrote is kept when the desktop rewrites the file's other fields, while replacing the link itself writes the entry's id (Get, Share with the team) or clears the whole link (Remove sharing) ([Team Sharing](team_sharing_tech.md)).

### Marketplace skills (1.15.0)

Contract 1.15.0 adds `marketplace_skills[]` to `cinna-agent.json`: skills from the skills-format marketplaces connected to cinna-core, pinned by reference like `catalog_skills[]` but **content-addressed** (`entry_uuid`, `marketplace_uuid`, `marketplace_name`, `name`, `archive_sha256`; `commit_hash` and `version` for display). The files never live under `skills/`. One name space covers `skills/`, platform skills, catalog pins and marketplace pins; the validator reports each clash and a duplicate `entry_uuid` as errors, as `kit.py` does. Unknown keys on a pin survive a rewrite. Behaviour: [Agent Skills](skills.md).

### Conversation-owned tasks (1.16.0)

Contract 1.16.0 lets an agent say that the conversation it is in is the one working on a task: `tasks_create` with `category: active` for new work, or an `in_progress` / `blocked` `tasks_report` from a conversation with no current task for one it already has. It changes the task protocol and its skill, not the manifest or the folder model, so no folder needs changing and a tool built against an earlier 1.x keeps operating a 1.16.0 folder. The task is settled by the agent's reports and a person's moves, never by a turn ending. The desktop's side of it is [Agent Task Tools](../../jobs/tasks/agent_task_tools.md#taking-a-task-on-attach); the schema and skill text arrive in the bundle only through `make kit-sync`.

### Marketplace plugins and MCP requirements (1.17.0)

Contract 1.17.0 adds two arrays to `cinna-agent.json`. The desktop validates both as `kit.py` does and acts on both. Unknown keys on either survive a rewrite.

- **`marketplace_plugins[]`** pins plugins from the claude- and codex-format marketplaces connected to cinna-core, content-addressed like marketplace skills: `entry_uuid`, `marketplace_uuid`, `marketplace_name`, `name` (one pin per name, and one per entry), `archive_sha256`, `version` and `commit_hash` for display, and an optional `disabled` block (`hooks: true`, `mcp_servers[]`, `skills[]` by name) for what the user turned off *on this agent*. A plugin is not a skill, so its name is not checked against the skill name space. The files never live in the folder: the desktop downloads the snapshot, checks it against its digest twice, unpacks it into a shared read-only cache and delivers the parts each engine can use. Pin, update, switch and remove are written only through the manifest guard and only where the user may change the agent. Behaviour: [Marketplace Plugins](plugins.md)
- **`mcp_servers[]`** lists MCP servers the agent needs as **requirements, never secrets**: a name, the directory `ref` it came from (null for a custom server), the transport, the URL or the command and args, the auth kind and env variable *names*. An env item that carries a `value` is a validator error whatever the value, so a manifest cannot smuggle a secret through a shared agent. The desktop writes a requirement when a connector from a directory is added to a kit agent, with the portable command (`uvx`, never the managed binary's path), and drops it when the connector is removed or detached; custom connectors and a plugin's own servers (the pin carries those) are not written. A shared agent therefore arrives listing the connectors it uses, and on a computer that lacks one the Addons tab shows a **Needs setup** row ([Agent Addons](addons.md#connector-requirements-in-the-manifest)). A requirement is a note, not an install: it never creates a connector by itself
- **A plugin that is missing, blocked or changed on disk is a row with its reason, not a reason to stop the agent**, as for skills

### Agent Details page (1.28.0)

Contract 1.28.0 is additive: `layout.json`'s `agent.details_files` names the reserved paths `docs/AGENT_DETAILS.html` and `docs/AGENT_DETAILS.md` (HTML wins), the `docs` role's description mentions them, `guides/16-agent-details.md` says when to write one (only when the user asks), the authoring rules and the 1 MiB cap, and one `templates/agent/AGENTS.md` line sends the Builder there. Existing folders keep their `AGENTS.md`; a folder without the file is valid. The desktop does not read `details_files` from the layout: it holds the two paths itself (`AGENT_DETAILS_FILES` in `shared/agentDetails.ts`) and reads them to show the page. See [Agent Details](../agent_details/agent_details.md). <!-- nocheck -->

### The `file` credential type (1.30.0)

Contract 1.30.0 is additive: a manifest slot's `type` may be `file` (a Secret file: one certificate, keystore or key, at most 1 MiB, at most 10 MiB per agent), and a slot gains an optional `filename` (`^[A-Za-z0-9._-]{1,128}$`, not `.` or `..`) that only matches an attached credential by the file's original name; a skill may declare a `file` slot too. The kit's credential reader (`HELPER_VERSION` 1.30.0) adds `credential_file_path(name)` and `credential_file_bytes(name)`, and guide 04 tells a locked agent to read files with them and never by path. The desktop validator accepts `file` as a slot type, and the folder index and the Finish setup scan match by `filename` as the last tier. A helper older than 1.30.0 fails a script that calls the new function with an `AttributeError` and nothing else, which is why Credentials Lock will not move a file in `credentials/` until the helper is updated. Delivery, limits and the lock's file protection are in [Service credentials](../service_credentials/README.md#secret-files-the-file-type) and [Credentials Lock](../credentials_lock/credentials_lock.md#automatic-protection-of-files-in-credentials).

### API token auth and parameters (1.39.0)

Contract 1.39.0 is additive: an `api_token` slot of `cinna-agent.json` may declare `auth` (`{scheme, template?, username?, query_param?}`, scheme `bearer`, `custom`, `basic` or `query`) and `declared_fields` (the parameters the slot needs: key, label, description, required, secret, default, placeholder), and a plugin's `plugin.json` calls the list `fields`. The kit's reader (`HELPER_VERSION` 1.39.0) adds `api_token_auth(slot)` and `credential_param(slot, key)` and reads `<P>PARAM_<KEY>`, `<P>BASIC_USERNAME` and `<P>QUERY_PARAM_NAME` from `.env`; two conformance cases (`credentials-api-token-auth-invalid`, `credentials-api-token-basic-declared`) hold both ends. An older tool accepts the keys (the schema allows unknown ones) and an older helper still sends bearer, custom and basic through the header pair, but not parameters or a query token.

The validator follows `kit.py` and **only warns**, never errors: a malformed `auth` or `declared_fields` (not an object or array, an unknown scheme, a field key that is not `^[a-z][a-z0-9_]{0,39}$` or is declared twice, text over its limit, a non-boolean `required` or `secret`, more than 20 fields), `basic` without a `username`, `query` without a `query_param` matching `^[A-Za-z0-9_.-]{1,64}$`, a `{param.<key>}` in the template or username that no declared field names, and a `default` on a secret field (a secret never has one in a manifest). Both keys on a slot of another type are ignored with a warning. The reason is the one for every minor addition: a host that ignores both keys still runs the slot as a plain token slot, so a mistake in them must never mark the folder invalid and put it in front of the user as broken. What the desktop does with them: [API token credentials](../service_credentials/README.md#api-token-credentials-schemes-and-parameters).

### Plugin requirements (1.40.0)

Contract 1.40.0 is additive: a plugin's `.cinna-plugin/plugin.json` may name `repositories` and `mcp` it needs, a plugin pin of `cinna-agent.json` may hold `repositories` (role to the URL the user chose for a role the plugin left open), and the agent template gains `scripts/cinna_repos.py`, the helper that reads `CINNA_REPOS_FILE` ([Marketplace Plugins](plugins.md#plugin-requirements-repositories-and-connectors)). The desktop validator checks the pin's `repositories` (an object of strings, else an error) and skips a top-level `cinna_repos.py` in the script catalog check, because Cinna itself creates that file in an agent made before it existed, so it may not be the author's. A new agent that has the script still counts as unbuilt.

### Messages protocol (1.42.0)

Contract 1.42.0 is additive: `protocols/messages.schema.json` (`kit.json` → `protocols.messages`) states one tool, `messages_send {to, title, summary, body, files?}`, on the `cinna` server, and says it is for a message to another person the user explicitly asked for, that every call waits for the user's approval, and that there is no tool to list or read messages. It adds a conditional property, `reply_to`, under `x-conditional-properties`, which the desktop adds to the tool only in a chat a message was opened in. Cloud agents do not have it. The desktop registers the tool only for a folder agent's own session on a signed-in server that advertises `messages: 1`, and a ratchet test holds it to the schema. Since 1.43.0 the `files` description says that files under `app-data/storage/` may be attached and the rest of `app-data/` may not, which the desktop's pre-send check mirrors ([User Messages](../../chat/user_messages/user_messages.md)).

### Scaffold ignore files

Ignore rules ship **dotless** in the template trees and the scaffolder restores the dot in the created folder — shipping them dotted would make them live ignore rules wherever the contract is stored, hiding scaffold files from that repository. The pairs are declared in `layout.json`'s `scaffold_ignore_files`, per template tree, and a scaffolder must read that list rather than hard-code it: the set has already grown once (`app-data/cache/gitignore`), and a scaffolder that missed the addition left a cache folder tracked by git.

### Contract resolution

The bundled contract is always present. A workshop may additionally carry `.cinna-kit/` — the kit the desktop installed, one `kit.py` or the CLI installed or refreshed, or a contract-only tree an older build left (which the desktop replaces). A tree's contract version is `kit.json`'s `contract_version`, else its `CONTRACT_VERSION` file, and **never** its `VERSION` file: that is the *kit* content hash, in the bundle as in every full kit, and reading it as a contract version would compare a hash against a semver. `VERSION` is read only by the [workshop sync](#the-workshop-copy-installed-where-missing-kept-current-only-where-the-desktop-put-it), as the kit hash it is. The workshop copy wins **only** when its major matches the bundled one *and* its version is newer. A workshop copy with a newer major is deliberately not adopted — a newer major means the app itself is out of date, and the per-agent gate reports `app_too_old` rather than the app quietly running against a contract this build does not understand.

### Content hash construction

Precise enough to reimplement, because cinna-core must compute the same value:

- Walk the agent folder, applying `cloud_import_excludes` and `secret_files`
- **Symlinks are never followed and never listed**
- Sort the surviving agent-relative paths, POSIX separators
- Feed the digest one line per file: `<relative path>\0<sha256 hex of the file bytes>\n`
- Emit `sha256:<hex>` of that stream

No mtime, no inode, no size, no directory order, nothing machine-specific. Two machines holding the same files produce the same hash. A file whose bytes cannot be read folds in a fixed marker instead of a digest — the hash stays stable and comparable, but the file is reported in `unreadable`, and publish must refuse until that list is empty.

### Local command localization

`docs/CLI_COMMANDS.yaml` is written cloud-first (`python scripts/x.py`). `layout.json`'s `local_command_runner` rules turn such a command into the one a local host should run — `python ` / `python3 ` → `uv run `, conditional on the agent having a `pyproject.toml`. Every scaffolded agent ships one for exactly that reason. A rule whose condition this build cannot evaluate runs the command **unchanged** (the safe direction) and logs a warning once, because a silently skipped rule is how a rule stops working without anyone noticing. <!-- nocheck -->

## Architecture Overview

```
cinna-core docs/local_agent_kit/  ($CINNA_CORE_PATH)
            |  make kit-sync — render, pin in scripts/kit-sync/kit.lock.json
            v
resources/cinna-agent-kit/          (core's whole kit; never hand-edited)
  kit.json  CONTRACT_VERSION  CHANGELOG.md   <- contract
  schema/cinna-agent.schema.json       <- the manifest rules (+ publications.schema.json)
  layout.json                          <- the folder model as data, incl. secret_files
  conformance/manifests/               <- cases every validator must agree on
  templates/root/  templates/agent/    <- what a scaffold copies
  VERSION  README.md  START.md  guides/  assistants/  tools/kit.py
  desktop_contract_answers.md          <- kit-only: carried for workshops, not read here
            |
            +--> agentsHomeService.syncWorkshopKit -> <root>/.cinna-kit/ (whole tree; only where missing, broken or ours)
            v
  contractStore  ->  resolves bundled vs. workshop .cinna-kit/
            |
   +--------+---------+----------+-----------+
   |        |         |          |           |
 layout  validator  manifestIo  exportTree  miniYaml
   |        |         |          |           |
   +--------+---------+----------+-----------+
            |
   agent folder on disk  <-- the source of truth
            |
   (Phase 2+) scanner -> agents row  <-- a derived index only
```

No IPC, no renderer, no SQLite in this layer.

## Integration Points

- [Open in (Local Agent Tools)](open_in_tools.md) — Phase 4 of the same feature; hands a validated agent folder to the user's own assistant or editor. Shares the Agents Root concept
- [Agents Home, Scanner & Folder Index](folder_index.md) — owns the workshops, and with them the install of the bundled kit into a `.cinna-kit/` that is missing, broken or the desktop's own
- [Bare Agents & External Roots](bare_agents.md) — the other kind of folder agent: what a folder with only an instructions file is, and everything in this document it does not keep
- [Main-Process Layering](../../development/main_layering/main_layering_llm.md) — `KitError` follows the standard `DomainError` code convention
- [Database Migrations](../../development/migrations/migrations_llm.md) — relevant only to note that this layer adds *none*

## Technical Details

See [Kit Contract (tech)](kit_contract_tech.md).

## Local schedule execution

Manifest schedule declarations are descriptive until the user reviews and enables one for this profile/device. The Schedules tab creates and edits `static_prompt` and `script_trigger` declarations using presets, weekday/hour selections, or advanced numeric cron, with a saved explicit timezone. Prompt schedules create ordinary task attempts; script schedules run the reviewed command and create a task only when the result is not a successful exact `OK`. While Cinna is open, one overdue execution covers missed times after sleep, downtime, or profile inactivity; enabling starts a future-only baseline. Enablement, timing cursors, editor metadata, and execution receipts stay local. See [Local schedules](../../jobs/tasks/local_schedules.md) for consent, catch-up, and recovery rules.
