/**
 * The wire contract for **folder agents** — agents that are a plain folder on
 * disk laid out the way the kit contract describes (`src/shared/kit/`).
 *
 * Shared between main and renderer, so everything here is type-only or a plain
 * constant. Two rules shape the shapes below:
 *
 * 1. **Files are the truth.** The `agents` row is a derived index; a
 *    {@link LocalAgentDto} is a snapshot of what the folder said at scan time,
 *    carrying the parsed manifest verbatim so the agent page can render every
 *    card from one round trip.
 * 2. **Secrets never cross.** A manifest declares credential *slots*; it never
 *    holds a value. {@link LocalAgentCredentialState} reports which environment
 *    variable names are present in `credentials/.env` and nothing else, and the
 *    desktop-owned `app-data/desktop.json` is summarised without its token.
 */

import { buildName, type LocalAgentVaultInfo } from './vault/types'
import type { HelperFlavor } from './vault/protocol'
import type { ApiTokenSlotDeclaration } from './serviceCredentials'
import type {
  AgentPublication,
  AgentRuntimeRef,
  CinnaAgentManifest
} from './kit/manifest'
import { MANIFEST_FILE, SLUG_PATTERN } from './kit/manifest'
import type { ContractCompatibilityStatus } from './kit/contractVersion'
import type { AgentEngine, ClaudeApproval, LocalAgentRuntimeInput, RunsOnChoice } from './engine'
import type { HandoverSetting } from './handovers'

/** Id prefix of a folder agent's `agents` row: `folder:<manifest id>`. */
export const FOLDER_AGENT_ID_PREFIX = 'folder:'

/** `agents.source` value for a folder agent. Joins `'local'` and `'remote'`. */
export const FOLDER_AGENT_SOURCE = 'folder'

/**
 * `agents.protocol` for a folder agent. Not `'a2a'` on purpose — a folder agent
 * is spoken to through the local engine, and the A2A-only paths
 * (`agentService.testAgent`, `listCliCommands`) already gate on `'a2a'`.
 */
export const FOLDER_AGENT_PROTOCOL = 'local-folder'

/** Main → renderer push when a watched folder changed on disk. */
export const LOCAL_AGENT_CHANGED_CHANNEL = 'local-agent:changed'

/** Directory inside a root that holds the agents, per `layout.json`. */
export const AGENTS_SUBDIR = 'Local'

/**
 * The files that make an arbitrary folder an agent, in priority order.
 *
 * A folder holding one of them is a **bare** agent: outside the kit contract,
 * with no manifest, no credential slots and no command catalog, but with a
 * system prompt — the first of these the folder has — and a folder the engine
 * can run a session in. See {@link LocalAgentKind}.
 *
 * `AGENT.md` is the strong match; `AGENTS.md` and `CLAUDE.md` are weak ones,
 * and two rules keep them from misreading a tree (see `externalScan`):
 *
 * - They do not count in a kit-shaped folder — one holding `cinna-agent.json`
 *   or a `.cinna-kit/` — because the kit scaffolds both into every agent and
 *   workshop root, and counting them would demote kit agents to bare ones.
 * - A weak folder with an `AGENT.md` folder below it, within the walk's reach,
 *   is not an agent: a repository of `local_agents/<x>/AGENT.md` very often
 *   carries a root `CLAUDE.md`, and reading that root as the one agent would
 *   prune every agent already adopted from it.
 */
export const BARE_AGENT_INSTRUCTION_FILES = ['AGENT.md', 'AGENTS.md', 'CLAUDE.md'] as const

/** One of {@link BARE_AGENT_INSTRUCTION_FILES}. */
export type BareInstructionsFile = (typeof BARE_AGENT_INSTRUCTION_FILES)[number]

/**
 * The instruction files as a sentence — "AGENT.md, AGENTS.md or CLAUDE.md" —
 * for copy that has no one file to name. `format` wraps each name (backticks
 * in a prompt).
 */
export function bareInstructionsFileList(format: (file: string) => string = (file) => file): string {
  const names = BARE_AGENT_INSTRUCTION_FILES.map(format)
  return `${names.slice(0, -1).join(', ')} or ${names[names.length - 1]}`
}

/**
 * The document a *builder* reads first in a bare agent folder.
 *
 * A bare folder's `README.md` is written for the person developing the agent,
 * not for the agent: it explains what the folder is, how to run it and what it
 * needs. So it is the entry document of the init prompt — the briefing handed
 * to an assistant opening the folder — and deliberately **not** part of the
 * agent's own system prompt, which is its instructions file alone.
 */
export const BARE_AGENT_README_FILE = 'README.md'

/**
 * How deep {@link discoverBareAgents} looks for instruction files under a
 * folder the user added.
 *
 * Depth 0 is the folder itself, so a repository laid out as
 * `<repo>/local_agents/<agent>/AGENT.md` — the shape this was built against —
 * is found at depth 2. Deeper than that and an ordinary source tree starts
 * matching: a fixture, a vendored dependency, a docs example.
 */
export const BARE_AGENT_MAX_DEPTH = 2

/**
 * What kind of folder an agent is.
 *
 * - `kit` — a kit-contract folder: `cinna-agent.json` at its root, validated,
 *   with prompts, credential slots, commands and a runtime the manifest names.
 * - `bare` — any folder holding an `AGENT.md`, `AGENTS.md` or `CLAUDE.md`. It
 *   has none of the above; the desktop reads that file as the system prompt,
 *   runs it on the default
 *   runtime, and keeps its own per-agent state outside the folder. Adopted by
 *   path from an `external` root, never scaffolded.
 *
 * The distinction is not cosmetic: every surface that reads the manifest —
 * the Runs-with pickers, Commands, Prompts, the validation findings — has
 * nothing to render for a bare agent, and the engine must not offer it a
 * manifest-derived runtime it does not have.
 */
export type LocalAgentKind = 'kit' | 'bare'

/**
 * What a registered root is.
 *
 * - `workshop` — the kit shape: templates and a `.cinna-kit/` copy installed
 *   into it, agents scanned from `Local/*​/`, each with a manifest.
 * - `external` — a folder the user pointed at. **Nothing is written into it**:
 *   no templates, no `.cinna-kit/`, no `app-data/`. It is walked up to
 *   {@link BARE_AGENT_MAX_DEPTH} for folders holding an instructions file
 *   ({@link BARE_AGENT_INSTRUCTION_FILES}), and each
 *   one becomes a bare agent.
 *
 * A single adopted agent folder is an external root whose only agent is the
 * root itself, which is why there is no third kind: "one folder" and "a folder
 * of folders" differ only in what the walk finds.
 */
export type AgentRootKind = 'workshop' | 'external'

/** True for an `agents` row id that names a folder agent. */
export function isFolderAgentId(agentId: string): boolean {
  return agentId.startsWith(FOLDER_AGENT_ID_PREFIX)
}

/** The `agents` row id for a manifest id. */
export function folderAgentId(manifestId: string): string {
  return `${FOLDER_AGENT_ID_PREFIX}${manifestId}`
}

/**
 * Where a folder agent's identity comes from.
 *
 * - `manifest` — the manifest states an `id`. The row id is `folder:<id>`, and
 *   it follows the folder through renames, moves between roots and a copy onto
 *   another machine.
 * - `legacy` — the manifest parsed but states no `id`. The kit contract
 *   deliberately tolerates this (contract 1.0.0, "Breaking": `schema_version`
 *   manifests are *read*, not rejected), so the folder is a supported agent —
 *   it is indexed, opens, edits and runs. Its identity is **positional**,
 *   derived from the root it sits in and its folder name, so renaming or moving
 *   the folder produces a different agent and its chats do not follow. "Stamp
 *   identity" ({@link LocalAgentFieldUpdate}) is the fix, and it is never
 *   applied automatically: writing to a user's manifest unprompted breaks
 *   Invariant 3, and an assistant may have that file open.
 * - `unresolved` — the manifest could not be read at all. There is no identity
 *   to key a row on, so the folder lists but is never indexed; the row it
 *   already had is held back rather than replaced.
 * - `external` — a bare folder, which has no manifest to state an id and never
 *   will. Positional like `legacy`, and deliberately a *different* value: the
 *   fix offered for a legacy folder is "Stamp identity", which writes a UUID
 *   into a manifest. There is no manifest here to write one into, so a surface
 *   that keyed off `legacy` would offer a button that cannot work.
 */
export type LocalAgentIdentity = 'manifest' | 'legacy' | 'unresolved' | 'external'

/**
 * The `agents` row id of a folder whose manifest states no `id`.
 *
 * Keyed by **root id and folder name**, not folder name alone: two roots can
 * each hold a `Local/assistant`, and a name-only key would hand them the same
 * row — the second scan would then re-point the first one's row at the second
 * one's folder.
 */
export function legacyFolderAgentId(rootId: string, folderName: string): string {
  return `${FOLDER_AGENT_ID_PREFIX}legacy:${rootId}:${folderName}`
}

/**
 * The list id of a folder that lost a fight over a manifest `id`.
 *
 * When two folders claim the same `id` — which is what copying an agent folder
 * to start a new one produces, so it is ordinary rather than exotic — only the
 * first can own `folder:<id>`. The loser still has to *appear*, because the
 * finding naming the collision is attached to it and the agents list is the
 * only place the user can read it. It therefore needs an id of its own: the
 * list keys rows by this value **and selects by it**, so handing both rows the
 * same one gives React a duplicate key and sends a click on the loser to the
 * winner's page — where the editors then write to a different agent's files
 * than the one the user clicked.
 *
 * Positional, like {@link legacyFolderAgentId}, and never indexed: `locate()`
 * finds no row, so the page shows its "could not be read" state with a Rescan
 * button instead of silently opening somebody else's folder.
 */
export function duplicateFolderAgentId(rootId: string, folderName: string): string {
  return `${FOLDER_AGENT_ID_PREFIX}duplicate:${rootId}:${folderName}`
}

/**
 * The `agents` row id of a bare agent — a folder adopted for its instructions
 * file.
 *
 * Positional, like {@link legacyFolderAgentId}, and for the same reason: there
 * is no manifest and therefore no durable id to key on. Keyed by **root id and
 * the root-relative path**, not the folder name: an external root can hold
 * `a/support` and `b/support`, and two roots can each hold the same layout.
 *
 * The path is POSIX-separated so the id a folder gets does not depend on which
 * platform scanned it — a row written on Windows and read on macOS would
 * otherwise be a different agent, and `a2a_sessions` cascades from this value.
 */
export function externalFolderAgentId(rootId: string, relPath: string): string {
  const posix = relPath.split('\\').join('/').replace(/^\/+|\/+$/g, '')
  return `${FOLDER_AGENT_ID_PREFIX}external:${rootId}:${posix === '' ? '.' : posix}`
}

/**
 * How ready a folder is to run.
 *
 * - `ok` — validates, and every required credential slot is filled.
 * - `credentials_needed` — valid, but a required `.env` variable is missing.
 * - `invalid` — the manifest or the folder failed validation (this includes an
 *   unparseable manifest; a half-written file is a state, never a crash).
 * - `contract_too_new` — the folder records a contract major this build does
 *   not understand. Read-only until the app is updated.
 */
export type LocalAgentReadiness = 'ok' | 'credentials_needed' | 'invalid' | 'contract_too_new'

/**
 * Whether a folder's readiness stops it from taking a turn.
 *
 * Validation findings do not: a folder an assistant is still editing routinely
 * fails a check for a while, and the engine runs in it all the same. The
 * findings are shown beside the composer instead. What does stop a turn is a
 * folder that cannot be read as an agent at all — an unparseable manifest
 * (`unresolved`) or a second folder claiming the same id, which is never
 * indexed — and a contract this build does not understand.
 */
export function folderReadinessBlocksTurn(agent: {
  readiness: string
  identity?: LocalAgentIdentity
  validation?: { errors: { code: string }[] }
}): boolean {
  if (agent.readiness === 'contract_too_new') return true
  if (agent.readiness !== 'invalid') return false
  return agent.identity === 'unresolved' ||
    (agent.validation?.errors.some((finding) => finding.code === 'manifest.id.duplicate') ?? false)
}

/**
 * What a folder whose required credential slots are not all filled is told:
 * the scanner's `credentials_needed` reason, and the composer's credentials
 * row, which reads the slots itself so it still shows on an `invalid` folder.
 */
export function missingCredentialsReason(missing: readonly { name: string }[], locked = false): string {
  const names = missing.map((c) => c.name).join(', ')
  // A locked agent's values live in Cinna, not in `.env` (Credentials Lock R3-9).
  return `Add the credentials for ${names} by attaching them or configuring ${locked ? 'agent’s credentials' : 'credentials/.env'}.`
}

/**
 * The attachment state of a credential stored under a Cinna account that cannot supply it now
 * (signed out, locked, session expired, removed). The slot it fills is not satisfied, but it is not
 * missing either: attaching another credential would duplicate it under the current account.
 */
export const ACCOUNT_UNAVAILABLE = 'account_unavailable'

/** Whether a slot's only matching attachment is held by an unavailable account. */
export function heldByUnavailableAccount(slot: { attachment?: { state: string } | null }): boolean {
  return slot.attachment?.state === ACCOUNT_UNAVAILABLE
}

/**
 * The required slots nothing fills and that no unavailable account holds: what Finish setup,
 * Authorize and the `credentials_needed` reason ask for. A slot an unavailable account holds is
 * told by the composer's account row instead.
 */
export function missingCredentialSlots<T extends { satisfied: boolean; attachment?: { state: string } | null }>(slots: readonly T[]): T[] {
  return slots.filter((slot) => !slot.satisfied && !heldByUnavailableAccount(slot))
}

/**
 * The attachment state of a record sealed by a Credentials Lock key this build cannot open
 * (another build of Cinna sharing the profile, another Mac). Its values are still saved, and
 * the build that sealed them can open them; here the slot needs them entered again.
 */
export const SEALED_OTHER_BUILD = 'sealed_other_build'

/** Whether a slot's attachment is sealed by another build: unsatisfied here, but not a credential that was never set. */
export function sealedByOtherBuild(slot: { attachment?: { state: string } | null }): boolean {
  return slot.attachment?.state === SEALED_OTHER_BUILD
}

/**
 * What a folder whose only unfilled slots are sealed by another build is told (the scanner's
 * reason, the composer's credentials row, Finish setup's slot line): the values exist, and are
 * entered again to be used here. `sealedBy`: that build's helper flavor, when known.
 */
export function otherBuildCredentialsReason(slots: readonly { name: string }[], sealedBy?: HelperFlavor | null): string {
  const names = slots.map((c) => c.name).join(', ')
  return `${names} — sealed by ${buildName(sealedBy)}; enter ${slots.length > 1 ? 'them' : 'it'} again to use ${slots.length > 1 ? 'them' : 'it'} here.`
}

/** The scanner's `credentials_needed` reason when every unsatisfied slot is held by an unavailable account. */
export function unavailableCredentialsReason(count: number): string {
  return count === 1
    ? 'A credential this agent uses comes from a Cinna account that isn’t available right now.'
    : `${count} credentials this agent uses come from a Cinna account that isn’t available right now.`
}

/** A validator finding, flattened for the renderer. */
export interface LocalAgentFinding {
  /** Stable dotted identifier — key messages off this, not the text. */
  code: string
  message: string
  /** Agent-relative path the finding is about, when there is one. */
  path?: string
}

export interface LocalAgentValidation {
  errors: LocalAgentFinding[]
  warnings: LocalAgentFinding[]
  infos: LocalAgentFinding[]
}

/**
 * One credential slot's local state. `presentFields` names the `.env` keys that
 * exist; no value is ever read, let alone sent.
 */
export interface LocalAgentCredentialState {
  name: string
  type: string
  optional: boolean
  /**
   * The prefix the kit reads the slot's `.env` names under: its `env_prefix`,
   * else one derived from its name (`deriveEnvPrefix`). Null when the name
   * yields none.
   */
  envPrefix: string | null
  /** The slot's `service_uri`, when it declares one: what a cloud credential is matched by. */
  serviceUri?: string | null
  /** A `file` slot's `filename`, when it declares one: a record holding that file fits it last. */
  filename?: string | null
  /** `<envPrefix><FIELD>` names the slot declares; empty when it declares no `fields`. */
  expectedKeys: string[]
  /**
   * The names `credentials/.env` sets for the slot: the set subset of
   * `expectedKeys`, or — for a slot with no `fields` — every set name under
   * `envPrefix`, any one of which fills it.
   */
  presentKeys: string[]
  /** Environment fields shadowed by a matching attachment. Names only. */
  overlappingKeys?: string[]
  /**
   * The attached service credential this slot is judged by, when one matches
   * it (a ready one preferred); its readiness decides `satisfied` over `.env`.
   * `sealedBy`: for `sealed_other_build`, the build whose lock key sealed it, when main can tell.
   */
  attachment?: { credentialId: string; state: string; sealedBy?: HelperFlavor | null } | null
  satisfied: boolean
  /** An `api_token` slot's `auth` / `declared_fields` (contract 1.39.0), normalised; absent when it declares neither. */
  apiToken?: ApiTokenSlotDeclaration
}

/**
 * One entry of `docs/CLI_COMMANDS.yaml`. The catalog is cloud-first — commands
 * are written as the platform runs them — so `localCommand` carries the same
 * command rewritten by the contract's `local_command_runner` rules, which is
 * what a local run and the "copy" affordance should use.
 */
export interface LocalAgentCommand {
  name: string
  description: string
  /** Verbatim from the catalog. */
  command: string
  /** Localised: `python …` becomes `uv run …` where a `pyproject.toml` exists. */
  localCommand: string
}

/** Frontmatter of `app-data/storage/STATUS.md`, when the file exists. */
export interface LocalAgentStatusSummary {
  /** One-line summary the agents list shows under the name. */
  summary: string | null
  /** Free-form state word the agent writes (`healthy`, `blocked`, …). */
  state: string | null
  /** `updated`/`updated_at` frontmatter value, verbatim. */
  updatedAt: string | null
  /** The markdown after the frontmatter, for the Status card. */
  body: string
}

/**
 * What the desktop's own `app-data/desktop.json` says, minus the secret. The
 * agent token stays in the main process — only its presence crosses.
 */
export interface LocalAgentDesktopSummary {
  localApiBaseUrl: string | null
  hasAgentToken: boolean
  sessionCount: number
  lastStatusAt: number | null
  /**
   * Who answers this agent's permission asks on the Claude engine — see
   * {@link ClaudeApproval}. Null is "no choice made", which the Permissions
   * card and the runner both read as `DEFAULT_CLAUDE_APPROVAL`; the
   * null survives the round trip so a future change of default reaches the
   * agents that never chose.
   */
  claudeApproval: ClaudeApproval | null
  codexApproval?: ClaudeApproval | null
  /**
   * The same choice on the Antigravity engine (`auto` → its `yolo` mode, `ask`
   * → `default`). Null reads as `ask`, Codex's default.
   */
  antigravityApproval?: ClaudeApproval | null
  /**
   * Bare agents only: whether a brief dropped into this folder's
   * `.cinna/handovers/` runs without asking. Null is "no choice made", read as
   * `DEFAULT_HANDOVER_SETTING`; `auto` is refused while git tracks the
   * directory, so a surface offering it asks
   * `window.api.localAgents.handoversCheck` first.
   */
  handovers?: HandoverSetting | null
  delegations?: HandoverSetting | null
  cloudDelegations?: HandoverSetting | null
}

/**
 * "Did this file change" fingerprint, round-tripped by the editors. Structurally
 * `manifestIo.ManifestStamp`: metadata to short-circuit, a content hash to
 * decide. Kept as its own type because it crosses the IPC boundary and covers
 * the prompt documents as well as the manifest.
 */
export interface FileStamp {
  mtimeMs: number
  size: number
  /** SHA-256 of the exact bytes the stamp was taken from. */
  hash: string
}

/**
 * Where a skill came from. `authored` is a folder the agent's own author wrote
 * under `skills/<name>/`; `catalog` is a pin in the manifest's
 * `catalog_skills[]` (contract 1.10.0), a platform catalog skill referenced by
 * package and revision whose files never live in the folder; `marketplace` is
 * a pin in `marketplace_skills[]` (contract 1.15.0), a skill from one of the
 * platform's skills marketplaces referenced by entry and snapshot digest. A
 * pinned row is deliverable once its cached copy is on this computer.
 */
/**
 * Where a skill row comes from. `plugin` rows are a pinned marketplace
 * plugin's skills: delivered to every engine like a pinned skill, but never in
 * the agent's scanned skill list — the plugin's own row carries them.
 */
export type LocalAgentSkillSource = 'authored' | 'catalog' | 'marketplace' | 'plugin'

/**
 * One condition a skill is flagged with — cinna-core's `skill_manifest.py`
 * issue vocabulary, codes and sentences verbatim. An `error` keeps the skill
 * from every engine; a `warning` is worth knowing and changes nothing.
 */
export interface LocalAgentSkillIssue {
  code: string
  message: string
  severity: 'error' | 'warning'
  /** Skill-relative files that tripped it — only `secrets` carries any. */
  paths?: string[]
}

/** A credential slot a skill's `SKILL.md` declares under `credentials:`. */
export interface LocalAgentSkillCredential {
  slot: string
  type: string
  description: string | null
  /** An `api_token` slot's `auth` / `fields` from a plugin's `.cinna-plugin/plugin.json` (contract 1.39.0, C5); absent when it declares neither. */
  apiToken?: ApiTokenSlotDeclaration
  /**
   * Whether an attached credential of this `type` whose Service URI is exactly `slot` is ready
   * (strict, as Core's `require_slot`), or, on an authored skill, the agent's own slot of the same
   * type and Service URI (or name) is filled, by `credentials/.env` too. Set by the scan of a kit agent; absent elsewhere. Never
   * decides readiness: an unfilled skill slot is a warning.
   */
  filled?: boolean
  /** The attachment it was judged by, ready one first; null when none (with `filled`: `credentials/.env` fills it). */
  attachment?: { credentialId: string; state: string } | null
}

/**
 * The credential slots one **delivered** marketplace plugin of a kit agent declares (cached,
 * unmodified, not turned off for the agent): its `.cinna-plugin/plugin.json` slots first, then
 * the `credentials:` of its delivered skills (one turned off with `disabled.skills`, or skipped
 * for a name clash, contributes nothing), one entry per `(type, slot)` — the file's description
 * wins. Judged like a skill row's (`filled`, `attachment`). Never decides readiness.
 */
export interface LocalAgentPluginCredentials {
  /** The pin's `name`. */
  plugin: string
  /** The pin's `entry_uuid`. */
  entryUuid: string
  credentials: LocalAgentSkillCredential[]
  /** Why `.cinna-plugin/plugin.json` declares nothing although it is there (a warning); null otherwise. */
  problem: string | null
}

/** One skill of a kit agent, as the Addons tab lists it. */
export interface LocalAgentSkill {
  /**
   * The folder name — the name every engine is given the skill under. For a
   * `catalog` row, the pin's `name`.
   */
  name: string
  /** Frontmatter `description`; `''` when the skill is broken before it. */
  description: string
  /** Frontmatter `version`, when it states one; a `catalog` row's pinned `version` label. */
  version: string | null
  source: LocalAgentSkillSource
  /**
   * Agent-relative POSIX path of its `SKILL.md`. For a `catalog` row, the
   * absolute path of the cached copy's `SKILL.md` once its revision is on
   * this computer, else `''`.
   */
  path: string
  /** No error: every engine gets it. */
  deliverable: boolean
  /** Errors first, then warnings. Empty when the skill is fine. */
  issues: LocalAgentSkillIssue[]
  credentials: LocalAgentSkillCredential[]
  /** `plugin` rows only: the pinned plugin's name, and its marketplace entry. */
  pluginName?: string
  /** `catalog` rows only: the pin's `package_id` (`''` when the pin has none that is text). */
  packageId?: string
  /** `catalog` rows only: the pin's `package_uuid`, as written. */
  packageUuid?: string
  /** `catalog` rows only: the pinned `revision_number`; null when the pin's is not a whole number of 1 or more. */
  revisionNumber?: number | null
  /**
   * `catalog` rows only: the package's latest revision in the active
   * profile's cached catalog listing; null when the listing does not have it.
   * Read at list time, not from the folder.
   */
  latestRevision?: number | null
  /** `catalog` rows only: the publisher's label of {@link latestRevision} (`1.2.0`), null when it has none or the listing lacks it. */
  latestVersion?: string | null
  /**
   * `catalog` rows only: the skill's title in the cached catalog listing
   * (`display_name`), the name the catalog and the Inbox show it under; null
   * when the listing does not have it. The folder {@link name} stays what
   * every engine is given.
   */
  title?: string | null
  /**
   * `catalog` rows only: {@link latestRevision} is past the pinned one **and**
   * this person may change the agent — not a shared agent they may only use
   * (catalog U9), whose skills move with the team's next version.
   */
  updatable?: boolean
  /**
   * `catalog` rows only: the person's access to the pinned package in the
   * active profile's cached catalog listing; null when the listing does not
   * have it. `edit` or `maintain` offers Edit (the pin becomes a linked copy
   * under `skills/`), `maintain` also Who can use. Never on a marketplace row.
   */
  access?: 'use' | 'edit' | 'maintain' | null
  /**
   * `authored` rows only: this skill's `skills[]` entry in the agent's
   * `publications.json` for the active Cinna account's server — it was shared
   * to that catalog — or null. Read at list time, not from the folder scan.
   */
  shared?: LocalAgentSkillShared | null
  /**
   * `authored` rows only: Share (or, once {@link shared}, Share a new version)
   * is offered — a deliverable skill and an active Cinna account and, for a
   * shared one, `edit` or `maintain` on its package in the cached listing.
   */
  shareable?: boolean
  /**
   * `authored` rows with a {@link shared} record only: where the folder stands
   * against the catalog (skill co-maintainers S4). `in_sync` — it holds the
   * recorded version unchanged; `changed` — edits not shared yet; `behind` —
   * the catalog has a newer version and the folder is unchanged (Get Version
   * N); `diverged` — both (Replace with Version N…); `unknown` — the listing
   * does not have the package, or the folder could not be hashed.
   */
  sync?: LocalAgentSkillSync
  /** `authored` rows with a {@link shared} record only: the package's latest version in the cached listing, or null. */
  latest?: LocalAgentSkillLatest | null
  /** `marketplace` rows only: the pin's `entry_uuid` (the marketplace entry), as written. */
  entryUuid?: string
  /** `marketplace` rows only: the pin's `marketplace_uuid`, as written. */
  marketplaceUuid?: string
  /** `marketplace` rows only: the marketplace's name when the pin was written (`''` when it has none). */
  marketplaceName?: string
  /** `marketplace` rows only: the pinned snapshot's `archive_sha256`, as written. */
  archiveSha256?: string
  /** `marketplace` rows only: the repository commit the snapshot was read at, or null. */
  commitHash?: string | null
}

/** Where a linked own skill stands against its catalog package (`LocalAgentSkill.sync`). */
export type LocalAgentSkillSync = 'in_sync' | 'changed' | 'behind' | 'diverged' | 'unknown'

/** A package's latest version as the cached listing gives it. */
export interface LocalAgentSkillLatest {
  revisionNumber: number
  /** The publisher's label, e.g. `1.0.1`, or null. */
  version: string | null
  /** The display name of who shared it, or null. */
  publishedBy: string | null
}

/**
 * Where an authored skill is linked: the package, and the version the folder
 * holds (written by a share, an Edit skill or a Get Version N).
 */
export interface LocalAgentSkillShared {
  packageUuid: string
  packageId: string
  revisionNumber: number
  /**
   * The person's access to the package as the active account's cached
   * listing gives it; null when the listing does not carry it. `maintain`
   * is what offers "Who can use <skill>…" on the row.
   */
  access?: 'use' | 'edit' | 'maintain' | null
}

/**
 * A folder agent as the renderer sees it. `manifest` is the parsed
 * `cinna-agent.json` verbatim (unknown keys included) so the agent page can
 * render every card without a second call.
 */
export interface LocalAgentDto {
  /** `folder:<manifest id>` — also the `agents` row id. */
  id: string
  /** The manifest's own `id` (UUID), without the prefix. `''` when it has none. */
  manifestId: string
  /** Where {@link id} came from — see {@link LocalAgentIdentity}. */
  identity: LocalAgentIdentity
  /**
   * Kit folder or bare folder — see {@link LocalAgentKind}. A `bare` agent
   * carries an empty `manifest`, no credentials, no commands and no
   * publications. Its `runtime` is not from a file — it has none that states
   * one — but from the desktop state the Runs-with panel writes for it, so it
   * is null only until the user makes a choice.
   */
  kind: LocalAgentKind
  /**
   * A bare agent's instructions file — the first of
   * {@link BARE_AGENT_INSTRUCTION_FILES} its folder has, resolved in main.
   * Null for a kit agent, and for a bare folder that has none of them right
   * now. Surfaces name this file rather than assuming `AGENT.md`.
   */
  instructionsFile: BareInstructionsFile | null
  rootId: string
  rootPath: string
  /** Absolute path of the agent folder. */
  path: string
  /** Folder name; equals `manifest.slug` when the folder validates. */
  slug: string
  name: string
  description: string
  enabled: boolean
  readiness: LocalAgentReadiness
  /** One sentence explaining a non-`ok` readiness. */
  readinessReason: string | null
  contractStatus: ContractCompatibilityStatus
  manifest: CinnaAgentManifest
  publications: AgentPublication[]
  /**
   * The runtime block a turn launches with. For a kit agent this is the
   * **effective** block main resolved from the file and the stored Runs-on
   * choice ({@link LocalAgentResolvedRuntime}): the file verbatim unless a
   * stored choice changes the outcome, and then the choice's form. The file
   * itself stays on `manifest.runtime`. A bare agent's comes from its desktop
   * state.
   */
  runtime: AgentRuntimeRef | null
  /**
   * What this agent runs on, resolved **in main** — the renderer never derives
   * the engine itself (`effectiveEngine` is forbidden under `src/renderer`).
   */
  resolvedRuntime: LocalAgentResolvedRuntime
  credentials: LocalAgentCredentialState[]
  /** `docs/CLI_COMMANDS.yaml`, parsed — what the Commands card renders. */
  commands: LocalAgentCommand[]
  /**
   * A kit agent's skills (`skills/<name>/SKILL.md`) and its pinned catalog
   * skills (`catalog_skills[]`), name-sorted, valid or not.
   * **Absent for a bare agent**, which has no `skills/` convention: the field
   * is the capability, so the Addons tab, the badge, the engine config and the
   * Claude plugin ask whether it is there rather than what kind the agent is.
   */
  skills?: LocalAgentSkill[]
  /**
   * A kit agent's delivered marketplace plugins with the credential slots each declares
   * ({@link LocalAgentPluginCredentials}), in pin order; `[]` when it has none. Absent for a
   * bare or vault agent. The slots join the skill slots under the same `skill:<slot>` key
   * (Finish setup, auto-attach, Authorize); plugin skills never become `skills` rows.
   */
  pluginCredentials?: LocalAgentPluginCredentials[]
  status: LocalAgentStatusSummary | null
  validation: LocalAgentValidation
  /**
   * A kit agent that is still what the scaffold made — only the scaffold's
   * scripts and skills, no credential slots, no schedules — and whose guided
   * first build was neither done nor dismissed (`guidedBuild.isUnbuiltKitAgent`).
   * Always false for a bare, shared or catalog agent. Its first chat may be a
   * guided one.
   */
  unbuilt: boolean
  desktop: LocalAgentDesktopSummary
  /**
   * Stamps of the files the page can edit, keyed by agent-relative POSIX path.
   * An editor round-trips the stamp into `updateField` so a save over a file
   * that changed underneath is refused instead of clobbering it.
   */
  stamps: Record<string, FileStamp | null>
  /** When this snapshot was taken (epoch ms). */
  scannedAt: number
  /**
   * Set for an agent moved into an Agent Vault. Such an agent has no folder
   * here: `path` is `''`, `manifest` is empty, and everything read from files
   * (commands, credentials, skills, validation) is empty too.
   */
  vault?: LocalAgentVaultInfo
}

/**
 * One side of a {@link LocalAgentRuntimeConflict}: what that side would run,
 * by engine, credential name (OpenCode only) and the model it would resolve.
 */
export interface LocalAgentRuntimeSide {
  engine: AgentEngine
  credentialName: string | null
  modelId: string | null
}

/**
 * The file and the app disagree about what this agent runs on — compared by
 * **outcome** (engine, and on OpenCode the credential), never by keys.
 *
 * - `choice` — a Runs-on choice is stored and the file, read alone, would run
 *   something else. Launch follows the choice.
 * - `unrecorded` — no choice is stored and the file resolves to an engine other
 *   than this machine's Default runtime. Launch still follows the file.
 *
 * `app` is what the app would run: the stored choice, or for `unrecorded` the
 * Default runtime.
 */
export interface LocalAgentRuntimeConflict {
  kind: 'choice' | 'unrecorded'
  file: LocalAgentRuntimeSide
  app: LocalAgentRuntimeSide
}

/**
 * An answer to a {@link LocalAgentRuntimeConflict}, from the panel's status
 * line, the composer's notice or the publish warning
 * (`local-agent:resolve-runtime-conflict`).
 *
 * - `update_file` (a `choice` conflict) — rewrite the file's `runtime` to the
 *   stored choice (`runtimeForChoice`). The choice is unchanged.
 * - `use_file` (either kind) — record the file's own outcome as the choice:
 *   "Use OpenCode" / "Keep OpenCode". No file write.
 * - `use_default` (an `unrecorded` conflict) — record the Default runtime
 *   and rewrite the file to follow it.
 */
export type RuntimeConflictAction = 'update_file' | 'use_file' | 'use_default'

export interface ResolveRuntimeConflictInput {
  agentId: string
  action: RuntimeConflictAction
  /** The manifest stamp the notice was computed from; a changed file is refused. */
  stamp: FileStamp
}

/**
 * The outcome, as data (a thrown code never reaches the renderer):
 * `turn_in_progress`, `manifest_modified`, `no_conflict`, `invalid_input`,
 * `not_found`, `write_failed`. `note` says what the file lost ("Dropped “gpt-5.5-pro”.").
 */
export type RuntimeConflictOutcome =
  | { ok: true; note?: string }
  | { ok: false; code: string; name: string; message: string }

/** {@link LocalAgentDto.resolvedRuntime}. */
export interface LocalAgentResolvedRuntime {
  /** The engine a turn starts on. A vault agent's is its vault engine. */
  engine: AgentEngine
  /** The AI credential an OpenCode turn spends; null on every other engine. */
  credentialId: string | null
  /**
   * What decided the engine: a stored choice (`choice`, whenever one is
   * stored), the file naming an engine, credential or model (`file`), or this
   * machine's Default runtime (`default`).
   */
  source: 'choice' | 'file' | 'default'
  /** The stored Runs-on choice; null when none is recorded (and always for bare and vault agents). */
  choice: RunsOnChoice | null
  conflict: LocalAgentRuntimeConflict | null
}

/**
 * Whether the agents home is usable, and if not, why not.
 *
 * Only ever anything but `ready` on macOS, and there only for a home inside a
 * TCC-protected folder — one the user pointed at `~/Documents`, or the
 * `~/Documents/CinnaAgents` default older installs keep. The first write there
 * raises the system's "would like to access files in your Documents folder"
 * prompt — a dialog that arrives with no context unless the app has said what
 * it is about to do. The built-in default, `~/CinnaAgents`, is not guarded.
 *
 * * `ready` — the folder can be created (or already was). Nothing to ask.
 * * `needs_consent` — nothing has touched the folder yet and macOS is about to
 *   ask. The app explains first; **no code path may write until it has.**
 * * `denied` — the user said no, or macOS refused. The folder has to move.
 */
export type AgentsHomeAccess = 'ready' | 'needs_consent' | 'denied'

/**
 * Where the agents home is and whether it can be used — answered **without
 * touching the filesystem**, which is the whole point: a `readdir` on a path
 * inside Documents is itself the thing that raises the prompt, so a state
 * query that statted the folder could not be asked before the explainer.
 */
export interface AgentsHomeState {
  /** Absolute path of the home — the configured one, or the built-in default. */
  path: string
  access: AgentsHomeAccess
  /** True when the path sits in a macOS location TCC guards. */
  guarded: boolean
}

/** A registered agents root — the default home, or one the user added. */
export interface AgentRootDto {
  id: string
  path: string
  label: string
  isDefault: boolean
  /** Workshop or external — see {@link AgentRootKind}. */
  kind: AgentRootKind
  /** False when the directory has gone missing since it was registered. */
  exists: boolean
  /**
   * Set by the agent list only: false when the last scan could not list the root's agents (EPERM, or
   * its `Local/` gone for the moment of a git branch switch) though the directory is there, so the
   * listing is missing whatever agents it holds.
   */
  listable?: boolean
  agentCount: number
  /**
   * External roots only: the walk stopped at its cap, so this root's agents are
   * the first N by path. Without this, an agent added to the repository later
   * never appears and no rescan fixes it, with nothing on screen saying why.
   */
  truncated: boolean
  /**
   * External roots only: bare agents the user removed from the list without
   * deleting their folder. They are still on disk and would come back on a
   * re-add, so the count is shown with a way to restore them.
   */
  hiddenAgentCount: number
  /**
   * Whether this folder is inside a git working tree, from a cheap stat walk.
   *
   * Carried on the root rather than discovered by the update panel's own query,
   * so the panel's *existence* is known at first paint. Discovered later it
   * appeared after the settings rows had drawn and pushed everything below it
   * down — a control moving under a pointer. An approximation: the panel is
   * what asks git properly, and a false positive simply renders nothing.
   */
  isGitRepo: boolean
  /** Kit contract this root resolves — the workshop's copy, else the bundled one. */
  contractVersion: string
  createdAt: number
}

export interface CreateLocalAgentInput {
  /** Human name. The slug is derived from it unless `slug` is given. */
  name: string
  /**
   * One sentence: what the agent does. Optional — a name is all that is needed
   * to scaffold a folder, and the description is usually written later by the
   * assistant that builds the agent. Absent or blank, main writes the name in
   * its place, because the kit schema requires a non-empty `description` and
   * an invalid folder would be a worse start than a redundant one.
   */
  description?: string
  /** Lower-case, hyphenated folder name. Derived from `name` when absent. */
  slug?: string
  /** Root to scaffold into. The default home when absent. */
  rootId?: string
}

/** The three document-backed prompts, by their manifest key. */
export type LocalAgentPromptKind = 'workflow' | 'entrypoint' | 'refiner'

/**
 * One in-place edit from the agent page. Every variant writes exactly one file
 * — the manifest, or one prompt document.
 */
export type LocalAgentFieldUpdate =
  | { field: 'name'; value: string }
  | { field: 'schedules'; value: import('./kit/manifest').AgentSchedule[] }
  | { field: 'description'; value: string }
  | { field: 'example_prompts'; value: string[] }
  | { field: 'router_trigger_prompt'; value: string | null }
  | { field: 'status_refresh_command'; value: string | null }
  | { field: 'prompt'; prompt: LocalAgentPromptKind; value: string }
  /**
   * A **bare** agent's instructions file — its whole system prompt. Carries no
   * file name: main resolves it at write time, and the stamp guard refuses a
   * save whose stamp was read from a different file.
   *
   * A separate field rather than a fourth {@link LocalAgentPromptKind}, because
   * the kinds are the kit's three documents and every kit surface enumerates
   * them: adding a fourth would put an "Instructions" card on the Prompts tab
   * of every kit agent, naming a file those folders do not have.
   */
  | { field: 'bare_prompt'; value: string }
  /**
   * Which credential and model this agent runs on.
   *
   * A **reference** and a model id, never a key — `runtimeService` refuses a
   * value matching the validator's own secret-lookalike pattern rather than
   * trusting the renderer, because this lands in a file the user commits.
   * Clearing both removes the `runtime` block and the agent falls back to the
   * Default runtime derived from the default chat mode.
   */
  | {
      field: 'runtime'
      value: LocalAgentRuntimeInput
      /**
       * The file's `runtime` block the panel was drawn from (null: none). A
       * runtime save lands while the agent runs, when it may have rewritten the
       * rest of the file and the watcher has not re-read it yet: with the block
       * still equal to this, a stale stamp does not refuse the save, and what
       * the agent wrote is kept. Absent: the stamp alone decides.
       */
      expectedRuntime?: AgentRuntimeRef | null
    }
  /**
   * Give a legacy folder a durable identity: a fresh UUID `id`, plus the active
   * `contract_version` when the manifest has none.
   *
   * Carries no value — the UUID is minted in main. The renderer has no business
   * choosing an agent's identity, and a `value` here would be an id-setter that
   * any other card could reach.
   *
   * Both keys, not just `id`: the validator reads "`schema_version` and neither
   * `contract_version` nor `id`" as the legacy shape and warns; writing `id`
   * alone leaves that shape behind and the manifest becomes *invalid* for a
   * missing `contract_version`. The contract's own migration note says the same
   * — "re-stamp a legacy manifest by adding `contract_version` and `id`".
   */
  | { field: 'stamp_identity' }

export interface UpdateLocalAgentFieldInput {
  agentId: string
  update: LocalAgentFieldUpdate
  /**
   * The stamp the editor last read for the file this update writes, from
   * {@link LocalAgentDto.stamps}. Required: without it the desktop cannot tell
   * an unchanged file from one an assistant rewrote while the editor was open.
   */
  expectedStamp: FileStamp
}

/** Payload of {@link LOCAL_AGENT_CHANGED_CHANNEL}. */
export interface LocalAgentChangedPayload {
  rootId: string
  /** The agent that changed, or null when the whole root was rescanned. */
  agentId: string | null
  /**
   * `vault`: the agent moved into or out of an Agent Vault; its chats' detail (their vault readiness) changed too.
   * `runtime-defaults`: every agent was re-resolved because what they run on moved outside their folders
   * (the Default runtime, the credentials); the Default runtime's own answer may have moved with it.
   */
  reason: 'watch' | 'rescan' | 'create' | 'vault' | 'runtime-defaults'
}

/** What a rescan did, for the caller's log line. */
export interface RescanResult {
  rootId: string
  scanned: number
  indexed: number
  pruned: number
}

/** `local-agent:open-path` — reveal a file or folder inside an agent. */
/**
 * The description worth showing, or `''` when it is only the name repeated.
 *
 * A folder created from a name alone carries that name as its `description`
 * — the kit schema requires one — and every surface that renders a sub-line
 * under the name (the agent page header, the Agents tab, the `@` and `[+]`
 * pickers' `agents.description` column) would otherwise say the name twice.
 * Applied where the index row is built as well as where it is rendered, so
 * the two agree.
 */
export function describedAs(agent: { name: string; description: string }): string {
  const description = agent.description.trim()
  return description === agent.name.trim() ? '' : description
}

/**
 * What the user chose in the delete dialog.
 *
 * A **kit** agent *is* its folder — the row is a derived index, so there is
 * nothing to remove but the folder, and `trashFolder` is always true for one.
 * A **bare** agent is a folder the user pointed at and still works in, so the
 * two are genuinely separate: forgetting it must not touch a repository the
 * desktop merely reads.
 */
export interface DeleteLocalAgentInput {
  agentId: string
  /**
   * Move the folder to the OS Trash as well as dropping the agent. False
   * removes only the entry — the folder is left exactly as it is.
   *
   * Accepted for a bare agent only; a kit agent refuses `false`, because a row
   * the scan would immediately re-create is not a removal.
   */
  trashFolder: boolean
}

/**
 * `local-agent:rename-kit` — rename a **kit** agent, and optionally its folder.
 *
 * One call so the folder and the manifest's `name` and `slug` move together:
 * the validator requires `slug` to equal the folder name, so a folder renamed
 * without its manifest (or the reverse) is an invalid agent. A bare agent
 * renames through `local-agent:rename` and never moves a folder.
 */
export interface RenameKitAgentInput {
  agentId: string
  name: string
  /**
   * Move the folder to `<parent>/<slugifyAgentName(name)>` as well. Main
   * refuses it for a legacy identity (the row id is the folder name), a folder
   * with a team version, and a target that already exists.
   */
  renameFolder: boolean
  /** The manifest stamp the dialog read — `agent.stamps['cinna-agent.json']`. */
  expectedStamp: FileStamp
}

/** What `local-agent:delete` returns on success. */
export interface DeleteLocalAgentResult {
  agentId: string
  /**
   * True when the folder went to the OS trash — never `rm -rf`, so it can be
   * put back. False when only the list entry was removed and the folder is
   * untouched.
   */
  trashed: boolean
}

/** One folder holding an instructions file, found under a folder the user picked. */
export interface DiscoveredBareAgent {
  /**
   * Root-relative POSIX path, `'.'` for the picked folder itself. It is what
   * {@link externalFolderAgentId} keys on, so the renderer sends it back
   * verbatim rather than re-deriving it.
   */
  relPath: string
  /** Absolute path — shown, never sent back as the thing to adopt. */
  path: string
  /**
   * What to call it: the user's own name for the agent where they have given
   * one, else the heading in its instructions file, else the folder name.
   *
   * The stored name comes first because this list is answering "which of these
   * do you want" — an agent the user renamed, listed under the heading in its
   * file, is a row they cannot recognise.
   */
  name: string
  /** The instructions file that made this folder an agent. */
  instructionsFile: BareInstructionsFile
  /** Whether the folder also has a `README.md` to brief a builder with. */
  hasReadme: boolean
  /** True when this exact folder is already an agent in some registered root. */
  alreadyAdded: boolean
  /**
   * Already an agent under a **different** root than the one being picked.
   *
   * The dialog keeps such a row ticked and disabled even while re-selecting:
   * this pick speaks for one folder's contents, and that agent belongs to
   * another. Registered roots may not overlap, so it takes a symlink to reach —
   * which is exactly why it is a field rather than an assumption.
   */
  addedElsewhere: boolean
}

/** What `local-agent:folder-pick` reports about the folder the user chose. */
export type PickAgentFolderResult =
  | { cancelled: true }
  | {
      cancelled: false
      /** Absolute path of the picked folder. */
      path: string
      /** Its basename — the default name when it is itself the one agent. */
      folderName: string
      /** Everything found, deepest-first ordering never matters: sorted by path. */
      found: DiscoveredBareAgent[]
      /**
       * The walk stopped at its cap, so `found` is the first N by path and not
       * all of them. Surfaced rather than logged: a list that is silently
       * partial reads as the scanner having *missed* the folders the user came
       * for, which is the diagnosis the cap exists to prevent.
       */
      truncated: boolean
      /**
       * Set when the picked folder is **already registered** as an external
       * root: the user is re-selecting which of its agents are in the app, not
       * adopting it for the first time.
       *
       * Re-picking used to be refused outright ("This folder is already
       * registered as …"), which left no way at all to add the agents that were
       * not ticked the first time — the ⋯ menu can only take one *out* of the
       * list, and Settings' "Add them" puts *all* of them back. The folder
       * picker is the only surface that lists them one by one, so it is where
       * re-selecting belongs.
       *
       * What it changes for the dialog: rows already in the app are ticked and
       * **editable** rather than ticked and disabled, because unticking one is
       * how it leaves the list. Rows added under a *different* root stay locked
       * — this pick cannot speak for another root's contents — and that is why
       * this field exists rather than the dialog inferring it from
       * {@link DiscoveredBareAgent.alreadyAdded}.
       */
      reselecting: { rootId: string; label: string } | null
      /**
       * Why nothing can be added, or null when something can. A *state*, not an
       * error: the dialog stays open and says this rather than closing.
       */
      refusal: string | null
    }

/**
 * What adopting a folder produced.
 *
 * The agent ids as well as the root, so the dialog can land the user on the
 * agent they just added. Rule 3 — creating something lands you on the thing
 * created — and adopting is a create in every sense the user cares about: they
 * named it, they confirmed it, it appeared.
 */
export interface AddAgentFolderResult {
  root: AgentRootDto
  /**
   * The agents the user ticked and that are now in the list, **newly added
   * first** and each group in the order the walk found them.
   *
   * Empty only for a re-selection that took every agent out of the list, which
   * is a real answer rather than a failure — the caller lands the user nowhere
   * instead of on an agent they did not ask for.
   *
   * The ordering is what the dialog lands on, and it only matters when the
   * folder was already registered: re-selecting a repository to add its
   * sixteenth agent must land on that agent, not on whichever of the fifteen
   * sorts first. On a first adopt every entry is new and the order is the
   * walk's.
   */
  agentIds: string[]
}

/** Adopt a folder the user has already picked and previewed. */
export interface AddAgentFolderInput {
  /**
   * Absolute path of the folder, as returned by `local-agent:folder-pick`.
   * Main re-checks it against the picker's own record before using it — the
   * renderer may not name a folder the user did not just choose.
   */
  path: string
  /**
   * Root-relative paths to adopt, from {@link DiscoveredBareAgent.relPath}.
   *
   * On a re-pick of a folder that is already registered
   * ({@link PickAgentFolderResult.reselecting}) this is the **whole** list the
   * user wants in the app, not an addition to it: a path left out of it is
   * removed from the list, exactly as ⋯ → Remove from the list would, and an
   * empty list takes all of them out. The folder itself is never touched either
   * way. On a first adopt an empty list is refused — there would be nothing to
   * adopt.
   */
  relPaths: string[]
  /**
   * Display name for the single agent being added. Ignored when more than one
   * `relPath` is given — there is one field in the form, and naming fifteen
   * folders at adoption time is work the user has not asked to do.
   */
  name?: string
}

/** What `local-agent:open-credentials` reports back about the click. */
export interface OpenLocalAgentCredentialsResult {
  /** The file was not there and was seeded with the declared variable names. */
  created: boolean
  /**
   * Nothing on this machine would open the file, so it was revealed in the
   * file manager instead. The renderer says so rather than claiming an editor
   * opened somewhere the user cannot see.
   */
  revealed: boolean
  /**
   * The agent's Credentials Lock is on, so nothing was seeded or opened: the
   * renderer opens **Edit credentials** instead (R3-6). `created` and `revealed`
   * are both false then. The backstop for a caller whose lock status was stale or
   * not loaded yet; never a refusal.
   */
  editCredentials: boolean
}

export interface OpenLocalAgentPathInput {
  agentId: string
  /**
   * Agent-relative POSIX path. Omitted or empty reveals the agent folder
   * itself. Never absolute, never containing `..` — the main process refuses
   * both rather than trusting the renderer.
   */
  relPath?: string
}

/**
 * Agent-relative paths of the three document-backed prompts, keyed the way
 * {@link LocalAgentFieldUpdate} names them.
 *
 * Shared rather than main-private because the editor has to look the *right*
 * stamp up in {@link LocalAgentDto.stamps} before it can save: a save that
 * hands back the manifest's stamp for a prompt document would be waved through
 * by a guard that is comparing two unrelated files.
 */
export const LOCAL_AGENT_PROMPT_PATHS: Record<LocalAgentPromptKind, string> = {
  workflow: 'docs/WORKFLOW_PROMPT.md',
  entrypoint: 'docs/ENTRYPOINT_PROMPT.md',
  refiner: 'docs/REFINER_PROMPT.md'
}

/**
 * Agent-relative path each fixed-path {@link LocalAgentDocKind} reads. Built
 * from {@link LOCAL_AGENT_PROMPT_PATHS} rather than repeating it, so the two
 * cannot disagree about where a kit prompt lives.
 *
 * `bare_prompt` is not here: its file differs per folder
 * ({@link LocalAgentDto.instructionsFile}), so a static lookup would name the
 * wrong one. Leaving it out makes such a lookup a type error.
 */
export const LOCAL_AGENT_DOC_PATHS: Record<Exclude<LocalAgentDocKind, 'bare_prompt'>, string> = {
  ...LOCAL_AGENT_PROMPT_PATHS,
  bare_readme: BARE_AGENT_README_FILE
}

/**
 * The one file a given update writes, as a key into {@link LocalAgentDto.stamps}.
 * For `bare_prompt` this is `AGENT.md`, the strong name; the file actually
 * written differs per folder, so a surface keying a bare agent's stamp reads
 * {@link LocalAgentDto.instructionsFile} instead.
 */
export function fieldFilePath(update: LocalAgentFieldUpdate): string {
  if (update.field === 'prompt') return LOCAL_AGENT_PROMPT_PATHS[update.prompt]
  if (update.field === 'bare_prompt') return BARE_AGENT_INSTRUCTION_FILES[0]
  return MANIFEST_FILE
}

/**
 * A result that can carry a **failure code across the IPC boundary**.
 *
 * Electron serialises a rejected `ipcMain.handle` as `{message, stack}` and
 * nothing else. `_wrap.ts` faithfully attaches `err.code` to the error it
 * throws, and that property is dropped in transit — the renderer receives a
 * plain `Error` whose only own properties are `stack` and `message`, and whose
 * message is wrapped as *"Error invoking remote method '<channel>': …"*.
 *
 * Everything that branches on a code therefore has to see it in the **payload**
 * rather than on the error. The channels that need one return this, and the
 * preload bridge turns a failure back into a rejected `Error` carrying `code`,
 * so callers keep their ordinary try/catch and `isStaleWriteError` and
 * {@link isBlockedWriteError} answer truthfully.
 *
 * Only the channels whose codes drive behaviour use this. A channel whose
 * failure is only ever shown as a sentence keeps throwing.
 */
export type LocalAgentOutcome<T> =
  | { ok: true; value: T }
  | { ok: false; code: string; name: string; message: string }

/** The failure half of a {@link LocalAgentOutcome}, from a coded error. */
export function localAgentFailure(err: {
  code: string
  name: string
  message: string
}): LocalAgentOutcome<never> {
  return { ok: false, code: err.code, name: err.name, message: err.message }
}

/**
 * Turn an outcome back into a value or a thrown error carrying its `code`.
 *
 * Lives here, not in preload, so the two halves of the contract can be driven
 * against each other in a test. The property being restored is invisible at
 * every call site — `isStaleWriteError` simply starts returning the truth — so
 * nothing else would notice it breaking again.
 */
export function unwrapLocalAgentOutcome<T>(outcome: LocalAgentOutcome<T>): T {
  if (outcome.ok) return outcome.value
  const error = new Error(outcome.message) as Error & { code: string }
  error.name = outcome.name
  error.code = outcome.code
  throw error
}

/**
 * Error codes a write carries when it was refused because the file changed
 * since the editor read it.
 *
 * Two codes because two writers report it: `manifestIo.writeIfUnchanged`
 * throws `KitError('manifest_modified')` for the manifest, and the prompt
 * documents go through `LocalAgentError('file_modified')`. Both mean the same
 * thing to the user — reload before saving — and neither may be retried.
 */
export const STALE_WRITE_ERROR_CODES: readonly string[] = ['manifest_modified', 'file_modified']

/** True when a rejected save must become a reload prompt rather than a retry. */
export function isStaleWriteError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' && STALE_WRITE_ERROR_CODES.includes(code)
}

/**
 * Error code a write carries when a **turn holds the agent** — `turnLock`
 * refuses rather than queueing, so the desktop never writes mid-stream
 * (Invariant 3).
 *
 * Deliberately *not* in {@link STALE_WRITE_ERROR_CODES}. Those two mean the
 * file changed and the edit can never be applied; this one means *not yet*.
 * Nothing was written, the stamp is still valid, and the identical save will
 * succeed once the run finishes — so the right response is to keep the text and
 * try again, never a reload prompt (which discards it) and never a dead-end
 * error (which strands it until the user happens to type another character).
 */
export const BLOCKED_WRITE_ERROR_CODE = 'turn_in_progress'

/** True when a rejected save should be retried once the agent is free. */
export function isBlockedWriteError(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === BLOCKED_WRITE_ERROR_CODE
}

/**
 * Folder name for an agent name. The scaffolder applies exactly this rule, so
 * the slug the new-agent form shows is the folder the user will get; an empty
 * result means "no usable slug", which the caller must surface rather than
 * silently substituting one.
 */
export function slugifyAgentName(name: string): string {
  const slug = reduceToSlugCharacters(name)
  return SLUG_PATTERN.test(slug) ? slug : ''
}

/** The ASCII reduction, before the contract's pattern gets a vote. */
function reduceToSlugCharacters(name: string): string {
  return name
    .normalize('NFKD')
    // Strip combining marks so "Café" becomes "cafe", not "caf".
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63)
    .replace(/-+$/, '')
}

/**
 * Why a name produced no folder name, and what to offer instead.
 *
 * {@link slugifyAgentName} returns `''` for three unrelated reasons, and a form
 * that reports them with one sentence tells two of those users something false.
 * "日本語エージェント" has plenty of letters; "X" has one and it is fine. Saying
 * *"no letters or digits"* to either is wrong, and for a user typing in a
 * non-Latin script it is also a wall — there is no hint that an ASCII folder
 * name is what is wanted, and the folder field is the way through.
 *
 * So each case gets its own sentence and, crucially, its own **editable
 * suggestion**: the caller prefills it and the user proceeds, rather than being
 * stopped by a form that will not say what it wants.
 */
export type AgentSlugProblem = 'ok' | 'empty' | 'too_short' | 'not_transliterable'

export interface AgentSlugCheck {
  /** The folder name to use — the derived one, else {@link suggestion}. */
  slug: string
  problem: AgentSlugProblem
  /** One sentence for the form, or null when the name produced a slug. */
  message: string | null
  /** An ASCII starting point when the name could not produce one. */
  suggestion: string | null
}

export function describeAgentSlug(name: string): AgentSlugCheck {
  if (name.trim() === '') {
    return { slug: '', problem: 'empty', message: null, suggestion: null }
  }
  const reduced = reduceToSlugCharacters(name)
  if (SLUG_PATTERN.test(reduced)) {
    return { slug: reduced, problem: 'ok', message: null, suggestion: null }
  }
  if (reduced === '') {
    // Cyrillic, CJK, Greek, emoji — letters the ASCII fold cannot carry.
    // Transliterating them properly is a library-sized problem and guessing
    // badly is worse than asking, so offer a name and let the user edit it.
    return {
      slug: 'agent',
      problem: 'not_transliterable',
      message:
        'Folder names use Latin letters and digits, which this name has none of. Edit the folder name below — the agent keeps the name you typed.',
      suggestion: 'agent'
    }
  }
  // One usable character. The contract's pattern wants at least two.
  const suggestion = `${reduced}-agent`
  return {
    slug: suggestion,
    problem: 'too_short',
    message: `Folder names need at least two letters or digits, so this one becomes "${suggestion}". Edit it below if you would rather it were something else.`,
    suggestion
  }
}

/** `local-agent:read-doc` — one of the three prompt documents. */
/**
 * A document the agent page reads on its own, rather than through the DTO.
 *
 * The three kit prompt kinds, plus a bare folder's two files. A union rather
 * than two more {@link LocalAgentPromptKind} members: the prompt kinds are the
 * kit's three documents and several kit surfaces enumerate them, so a fourth
 * would put an "Instructions" card on every kit agent's Prompts tab.
 */
export type LocalAgentDocKind = LocalAgentPromptKind | 'bare_prompt' | 'bare_readme'

export interface ReadLocalAgentDocInput {
  agentId: string
  prompt: LocalAgentDocKind
}

/**
 * One prompt document, with the stamp taken from the **same read** as the text.
 *
 * The prompt documents are not carried in {@link LocalAgentDto} — the list
 * would then haul three markdown files per agent around for a sub-line — so the
 * page reads the one it is showing. Pairing the text with its own stamp here is
 * what lets the editor satisfy Invariant 3 exactly: what it renders and what it
 * hands back at save time came from one read of one file.
 */
export interface LocalAgentDocDto {
  /** Agent-relative POSIX path, matching the key in {@link LocalAgentDto.stamps}. */
  relPath: string
  text: string
  /** `null` when the document does not exist; such a document cannot be saved. */
  stamp: FileStamp | null
}

/** Which half of the draft the AI managed to write. */
export interface LocalAgentDraftParts {
  workflowPrompt: boolean
  examplePrompts: boolean
  routerTrigger: boolean
}

/**
 * Outcome of the one-shot AI draft that follows a scaffold.
 *
 * Never an exception for the ordinary cases: a machine with no AI credential
 * configured still gets its folder, and the page says what to add. `agent` is
 * always the freshly-scanned folder, drafted or not, so the caller can seed its
 * cache from one round trip.
 */
export interface DraftLocalAgentResult {
  status: 'drafted' | 'skipped' | 'failed'
  parts: LocalAgentDraftParts
  /** One sentence explaining a `skipped` or `failed` outcome. */
  reason: string | null
  agent: LocalAgentDto
}

/**
 * Which AI credential a folder agent's runtime actually resolves to.
 *
 * The renderer cannot work this out for itself, and the point of this shape is
 * that it must not try. Resolution is three chains deep — the manifest's own
 * `runtime.credential` (an id, a name or a provider type), this machine's
 * pinned default, and the user's default chat mode — and it lives in
 * `runtimeService.resolve`, which is also what the engine config is built from.
 * A second implementation on the other side of the bridge is exactly the drift
 * `shared/runtimeDefaults.ts` and `shared/runtimeMessages.ts` were carved out to
 * end: a screen that predicts a runtime the engine did not build.
 *
 * Two surfaces read it, from opposite directions. The agents sidebar asks "is
 * this agent's credential switched off?" and marks the row; the credential
 * card's off switch asks "which agents would this stop?" and names them in a
 * confirm dialog. Both are a join against the provider list the renderer already
 * has, which is why only the binding crosses and not a judgement about it.
 */
export interface AgentCredentialBinding {
  agentId: string
  /** The agent's display name, for a dialog that has to name what it will stop. */
  agentName: string
  /** Null when the runtime resolves to no credential at all. */
  credentialId: string | null
}
