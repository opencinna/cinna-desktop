import { describe, it, expect } from 'vitest'
import { existsSync, readdirSync, readFileSync, type Dirent } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * The kind-branch ratchet — how many places decide what to do by asking *what
 * kind of agent* something is.
 *
 * Today the unit of abstraction is the transport. Whether a turn goes over A2A,
 * into the OpenCode engine or through the Claude SDK, whether a folder is a kit
 * or a bare directory, whether a job's run has a local chat — each is answered
 * by comparing `source`, `engine`, `kind` or `type` to a string literal at the
 * spot where the answer matters: the service that syncs, the IPC handler that
 * builds a client, the settings card that hides a tab. The agent runtime plan
 * (`drafts/agent_runtime/`) moves that decision behind an
 * `AgentDriver` that reports `capabilities()`, so a caller asks what an agent
 * can do rather than what it is. This test is the floor under that move: it
 * counts the literal comparisons and fails when a category grows.
 *
 * **Each phase lowers these limits.** A phase that removes branches sets the
 * numbers to the new count in the same commit. Raising one is allowed only with
 * a comment beside it naming the phase that pays it back; a limit raised
 * without one is a ceiling, and nobody reads a ceiling. The limits are per
 * category so a phase that lowers `source` cannot spend the headroom on a rise
 * in `kind`.
 *
 * What is counted, per file, in `src/main`, `src/shared` and `src/renderer/src`
 * (`.ts` / `.tsx`; never `*.test.*`, `node_modules`, `__golden__`,
 * `__snapshots__`), with either quote style, `===`/`!==` (and the loose forms),
 * on a bare identifier or a property access (`agent.source`, `row?.kind`), and
 * with the operands either way round (`'folder' === agent.source`):
 *
 * - `source`       — `source` / `…Source` against `'local' | 'remote' | 'folder'` or
 *                    the `FOLDER_AGENT_SOURCE` constant, plus every `isFolderAgent(` /
 *                    `isFolderAgentId(` call (definitions excluded)
 * - `engine`       — `engine` / `…Engine` against `'opencode' | 'claude'`
 *                    (`declaredEngine` in the runtime panel is one)
 * - `kind`         — `kind` / `…Kind` against `'kit' | 'bare' | 'workshop' | 'external'`
 * - `jobType`      — the bare name `type` against `'local' | 'cinna_task'`; no
 *                    `…Type` suffix, because `remoteTargetType === 'agent'` and
 *                    every `mimeType` would come with it
 * - `providerType` — `providerType` against `'mcp' | 'agent' | 'coordinator'`
 * - `remoteAdapter` — an **equality comparison against an adapter id** (`'cinna'`,
 *                    and the ids §5.6 names as the reason the seam is an
 *                    interface): `remoteAdapter === 'cinna'`, `adapter.id ===
 *                    'cinna'`. Deliberately *not* every read of
 *                    `remote_adapter` — `taskRepo`, `taskService` and
 *                    `schema.ts` legitimately read it to ask *whether* a task
 *                    is bound and to pass the opaque id through to the DTO, and
 *                    a category that counted those would enter non-zero on code
 *                    that branches on nothing. Comparing it to a literal is the
 *                    thing that turns `cinna` from a file into a concept.
 * - `routing`      — every read of `.orchestrated`, the boolean that used to say
 *                    who answers in a chat. `chat.agentId && !chat.orchestrated`
 *                    was re-derived in five places before phase 4; the legacy
 *                    mirror is retired after its guarded migration backfill.
 *                    Keep the pattern to catch a reintroduced runtime read.
 *
 * Comments are blanked before matching: a doc comment quoting
 * `source === 'remote'` is not a branch, and three of them were in the first
 * measurement. The walk and the count happen here, in Node, and never in shell
 * `grep` — the `grep` in this environment is a ugrep wrapper that silently
 * misses matches, so a number from it is a guess.
 *
 * Noise the first measurement turned up. `'local'` is also a value of two
 * unrelated `'local' | 'cinna'` unions: an attachment's `FileScope` (fileService,
 * fileStore) and the account type chosen in `RegisterForm`. Those comparisons
 * are dropped by `NOT_A_KIND_BRANCH`, which names the file, the category and the
 * value, so a `source === 'folder'` added to fileService still counts. A file-
 * wide heuristic ("`'local'` counts only where `'cinna_task'` also appears")
 * was rejected: `JobEditForm` branches on job type without ever naming it.
 * Every other match was read and is a real branch.
 *
 * Known blind spots — branches on kind that are *not* counted:
 * - `switch (x.source) { case 'folder': … }`. Parsing the switch subject is not
 *   worth it for one site today (`sync/identity.ts`, allowlisted anyway).
 * - Membership and lookup: `['local', 'folder'].includes(a.source)`,
 *   `LABELS[agent.kind]`, a `Record<AgentSource, …>`.
 * - **A subject renamed off the word the pattern looks for.** `adapterId ===
 *   'cinna'`, `service === 'cinna'`, a bare `id === 'cinna'` — every one a
 *   quoted-literal comparison, which is exactly what `remoteAdapter` claims to
 *   count, defeated by a one-word variable name. Worse in kind than the rest of
 *   this list, which is why it is spelled out: the category's own description
 *   would otherwise imply that literal comparisons are all caught. Widening the
 *   subject to any identifier would count `id === 'cinna'` in the auth and
 *   account-type code that legitimately compares against that string
 *   (`auth.ipc.ts`, `fileService`, `RegisterForm`), so the subject stays narrow
 *   and this stays a known gap.
 * - A branch behind a helper other than those two. A new helper is
 *   invisible until its call pattern is added here — which is the honest thing
 *   to do in the commit that introduces it.
 */

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../../..')

type Category =
  | 'source'
  | 'engine'
  | 'kind'
  | 'jobType'
  | 'providerType'
  | 'routing'
  | 'remoteAdapter'

const CATEGORIES: Category[] = [
  'source',
  'engine',
  'kind',
  'jobType',
  'providerType',
  'routing',
  'remoteAdapter'
]

/**
 * The ids a `RemoteTaskAdapter` can have. `cinna` is the only one implemented;
 * the other three are the worked examples in §5.6 that the seam exists for, and
 * naming them here means the first `remoteAdapter === 'linear'` is counted the
 * day it is written rather than the day someone remembers to add it.
 */
const ADAPTER_IDS = ['cinna', 'linear', 'github', 'a2a']

/**
 * The two ways an adapter is named **without a string literal**: a
 * screaming-case constant with ADAPTER in it (`CINNA_ADAPTER_ID`), and a
 * concrete adapter's own `id` (`cinnaTaskAdapter.id`).
 */
const ADAPTER_CONSTANT = '(?:[A-Z][A-Z0-9_]*ADAPTER[A-Z0-9_]*|[a-z]\\w*Adapter\\.id)'

/** Non-allowlisted branch sites per category, exactly as measured. Lowered by each phase. */
const LIMITS: Record<Category, number> = {
  // Phase 7: all four status consumers ask the data owner's intent contract.
  // The source factory's two ownership resolutions are pinned separately.
  source: 0,
  // **Zero, and the four reads that remain are pinned in `OWNERSHIP`.**
  //
  // Phase 3 owned this target and paid it: the config source no longer filters
  // by engine (the launcher is asked about one agent it was chosen for), and
  // the shared engine's own state — a row that said Running and offered Start —
  // went with the server. What is left is not behaviour dispatched on kind. It
  // is the *manifest's* `runtime.engine`, read by the two places that own that
  // field (the service that resolves and validates it, the panel that edits it)
  // and by the one card whose control exists only on one engine. Those are
  // pinned per file below, for the same reason sync's `source` reads are:
  // pretending they can be answered by `capabilities()` would mean hiding what
  // a file says from the code whose job is that file.
  engine: 0,
  // Phase 2: the `bare` prompt branch moved with the Claude wiring into
  // `agents/drivers/index.ts`.
  // Phase 7 classifies 42 existing format/authoring cases; no removal claim.
  kind: 0,
  // Phase 7: eight behavioral consumers replaced; 22 existing provenance/schema
  // comparisons and three new definition/adoption ownership sites are pinned.
  jobType: 0,
  // Two behavior sites now consume provider attribution/event delivery.
  // Presentation and trusted coordinator authority remain exactly pinned.
  providerType: 0,
  // Phase 4 replaced runtime reads with chats.router. Phase 7 retires the
  // mirror column and its writers; this pattern prevents reintroduction.
  routing: 0,
  // **Zero from the day it was added**, and phase 5 step 8 is the step that
  // added it. `cinna` is a file, not a concept: `adapterFor(id)` is the one
  // lookup, `capabilities()` is what a caller asks, and nothing outside
  // `src/main/tasks/adapters/` (allowlisted) names a service. The category
  // exists so that the first `if (task.remoteAdapter === 'cinna')` — the
  // cheapest thing to write when step 11 folds in the `cinna_task` job path —
  // fails this test instead of shipping.
  remoteAdapter: 0
}

/** The sum of `LIMITS`, stated on its own so the headline number is greppable in a diff. */
const LIMIT = 0

/**
 * Files where branching on kind is the job, not a leak. Still counted and
 * printed, never held against a limit. An entry ending in `/` covers a folder.
 *
 * Sync is here because ownership is exactly what it decides: a remote row is
 * the server's, a folder row is the manifest's, a local row is the user's.
 * `source` keeps that meaning after the plan; it only stops meaning "how it runs".
 */
const ALLOWLIST: string[] = [
  // A driver is where a kind branch belongs (phase 2).
  'src/main/agents/drivers/',
  // And an adapter is where a *remote* branch belongs (phase 5). The registry
  // and the null adapter name ids because looking one up is their whole job.
  'src/main/tasks/adapters/',
  'src/main/sync/collections.ts',
  'src/main/sync/identity.ts',
  'src/main/sync/manifest.ts',
  // Re-resolves a job's manifest descriptors after a folder rescan, as the pull does.
  'src/main/sync/relinkFolderJobs.ts',
  'src/main/sync/resolvers.ts'
]

/**
 * Files outside sync whose `source` reads are about **ownership** — who may
 * edit or delete a row, which settings page lists it, which account a synced
 * job's dependency belongs to — plus presentation of that identity and its
 * connection details, never choosing how a turn runs or authenticates.
 *
 * `source` keeps exactly that meaning after the plan, so these are not debt a
 * later phase pays back. They are not allowlisted either: a file-wide pass
 * would hide the next *behavioural* branch added beside them. Each entry pins
 * the file's count for its category **exactly**; the rows it covers are
 * printed and kept out of `LIMITS`, and a count that moves either way fails
 * until someone reads the new or vanished branch and decides which kind it is.
 * A behavioural one moves into a driver.
 */
const OWNERSHIP: { file: string; category: Category; count: number; why: string }[] = [
  { file: 'src/shared/localJobSchedules.ts', category: 'jobType', count: 1, why: 'Device-local scheduling eligibility is shared Job ownership policy, not driver behavior.' },
  // Credentials Lock round 2 (Secret files, 203a9b6b..fdf42e80) added 3: a secret file's path, Cinna's own `<id>/.gitignore` (written and reserved) in kit folders only.
  { file: 'src/main/services/serviceCredentials/files.ts', category: 'kind', count: 8, why: 'Owns credential placement, bare orphan cleanup, service-account and secret-file paths, and the kit-only <id>/.gitignore beside a secret file: kit folders versus Desktop-owned bare storage.' },
  { file: 'src/main/services/serviceCredentials/service.ts', category: 'kind', count: 1, why: 'Kit attachment admission must check the authored git policy before writing intent.' },
  // Credentials Lock round 2 (P4 helper gate, fdf42e80) added 1: a kit folder with no helper is too old for secret files.
  { file: 'src/main/services/serviceCredentials/helper.ts', category: 'kind', count: 3, why: 'Only kit folders own a portable helper that Desktop can offer to update, and only a kit folder without one is too old for secret files.' },
  { file: 'src/renderer/src/components/agents/local/ServiceCredentialsTab.tsx', category: 'kind', count: 4, why: 'Presents actual credential location, kit-only helper/manifest slots and the kit-only note that attachments override .env fields.' },
  { file: 'src/main/services/agentRunModels.ts', category: 'kind', count: 1, why: 'A bare folder naming no model runs on its user’s own Claude settings, so its next run’s model is theirs, not the desktop’s floor.' },
  { file: 'src/main/services/delegationService.ts', category: 'kind', count: 8,
    why: 'the delegation bus owns target directory, file-versus-task carrier choice (including a repeated bare brief answered from its file at the task cap), bare-folder Git admission and source/target trust policy; engine execution remains behind taskExecutionService' },
  { file: 'src/main/services/conductorBridge.ts', category: 'source', count: 1,
    why: 'offers session-authenticated delegation tools only to adopted folder owners; synthetic conversational runtimes have no folder authority' },
  // Runtime conductor: these sites own saved runtime fields, presentation, or
  // trusted tool authority. Engine execution/policy remains in ACP drivers.
  { file: 'src/main/services/chatConductorService.ts', category: 'engine', count: 1,
    why: 'owns the saved runtime credential binding; its human-readable engine identity is a per-engine table now' },
  { file: 'src/main/services/conductorBridge.ts', category: 'providerType', count: 1,
    why: 'accepts task-control authority only from the desktop-owned coordinator provider, never tool text' },
  { file: 'src/shared/chatRouting.ts', category: 'source', count: 1,
    why: 'classifies the local connection identity for conductor eligibility in the shared routing policy' },
  { file: 'src/renderer/src/components/settings/ChatModeCard.tsx', category: 'engine', count: 2,
    why: 'presents a saved mode runtime name and CLI subscription identity' },
  { file: 'src/renderer/src/components/settings/ChatModeRuntimeFields.tsx', category: 'engine', count: 2,
    why: 'edits authored engine fields and their credential/catalogue controls' },
  { file: 'src/renderer/src/components/settings/ChatModeForm.tsx', category: 'engine', count: 1,
    why: 'validates credential selection only for the mode engine that owns that field' },
  { file: 'src/renderer/src/hooks/useNewChatFlow.ts', category: 'engine', count: 1,
    why: 'preserves a mode CLI model identifier without interpreting it as an API credential catalogue id' },
  { file: 'src/renderer/src/hooks/useRuntimeModelCatalog.ts', category: 'engine', count: 1,
    why: 'selects the engine-owned catalogue for CLI model fields; OpenCode keeps its credential catalogue' },
  // Agents UI refactor: exact lifecycle/identity/presentation pins, not a
  // transport exception. Location icons and auth labels describe a connection;
  // sending, authenticating and answering its turns remain driver-owned.
  { file: 'src/shared/agentDevelopment.ts', category: 'source', count: 1,
    why: 'development eligibility belongs to a Cinna-owned agent workspace, with publisher versus consumer ownership checked separately' },
  { file: 'src/shared/developmentSession.ts', category: 'source', count: 1,
    why: 'internal builder identity belongs to a locally owned row; the guard protects its Local Development configuration from generic custom-agent edits' },
  { file: 'src/shared/agentPresentation.ts', category: 'source', count: 1,
    why: 'consumer bundle ownership selects uninstall instead of deleting a connection or publisher working copy' },
  { file: 'src/renderer/src/components/agents/AgentTypeIcon.tsx', category: 'source', count: 2,
    why: 'presents a folder or network type icon; protocol and ACP transport refine identity without dispatching work' },
  { file: 'src/renderer/src/components/agents/ExternalAgentActionsMenu.tsx', category: 'source', count: 1,
    why: 'asks once whether the agent lives on a server; visibility, the link to its page there and removal eligibility all read that one answer, since nothing server-hosted is deleted from the desktop' },
  { file: 'src/renderer/src/components/agents/ExternalAgentPage.tsx', category: 'source', count: 2,
    why: 'excludes folder-owned pages and presents the owning Cinna profile domain link' },
  { file: 'src/renderer/src/components/agents/local/useSidebarExternalAgents.ts', category: 'source', count: 3,
    why: 'applies server-owned visibility and groups Cinna versus directly registered A2A rows in sidebar order, for the sidebar and the empty agent pane' },
  { file: 'src/renderer/src/components/chat/AgentConnectionDetails.tsx', category: 'source', count: 3,
    why: 'presents location, folder runtime details, the owning profile domain fallback and an authentication label; it never resolves or sends turn credentials' },
  { file: 'src/renderer/src/hooks/useAgentDesktopVisibility.ts', category: 'source', count: 4,
    why: 'restricts hiding to server-owned rows, preserves folder selections and filters hidden server rows before choosing the next folder or external page' },
  { file: 'src/renderer/src/utils/agentNavigation.ts', category: 'source', count: 4,
    why: 'mirrors server visibility and Cinna versus direct A2A sidebar groups to select a neighboring page after hiding; `openAgentTab` (Dashboards D6, moved from componentParts) opens the page that owns the agent row (folder page or synced agent page): navigation, not behaviour' },
  { file: 'src/main/services/customAgentService.ts', category: 'source', count: 1,
    why: 'Command configuration, probes and private runtime state belong only to locally owned external rows; folder and synced rows retain their own authority.' },
  { file: 'src/main/vault/moveService.ts', category: 'engine', count: 4,
    why: 'Agent Vault pre-check per engine: OpenCode needs an OpenAI or Anthropic model (its key and recorded provider follow it), and only the host Claude login is asked whether it is an API key; Codex, OpenCode and Antigravity always need one.' },
  { file: 'src/main/vault/moveService.ts', category: 'kind', count: 2,
    why: 'A kit agent moves in sealed with the prompt the host assembled; a bare one runs native inside the vault.' },
  { file: 'src/main/vault/moveService.ts', category: 'source', count: 1,
    why: 'Only a folder agent can move into a vault; vault and other rows are refused by their source.' },
  { file: 'src/main/db/agents.ts', category: 'source', count: 2,
    why: 'External runtime edits may update only a locally owned row; sync and folder ownership remain immutable. Only a folder row may become a vault row (`markVault`, Agent Vault).' },
  { file: 'src/main/tasks/jobDefinitionPolicy.ts', category: 'jobType', count: 2, why: 'selects the stored definition policy and its owning executor' },
  { file: 'src/main/db/jobRunRefresh.ts', category: 'jobType', count: 1, why: 'only legacy remote-origin pointer rows without a Task require adoption' },
  { file: 'src/main/services/jobService.ts', category: 'jobType', count: 5, why: 'validates authored type values and projects historical hidden-chat provenance' },
  { file: 'src/main/services/jobFormService.ts', category: 'jobType', count: 1, why: 'the local job form saves only ordinary local jobs; Cinna Task and autonomous definitions keep their own editors' },
  { file: 'src/main/services/jobExecution/noAgent.ts', category: 'jobType', count: 1, why: 'only an ordinary local job runs on its attached agents, so only it can lack one' },
  { file: 'src/main/db/jobs.ts', category: 'jobType', count: 1, why: 'deletion preserves remote provenance and owns only local-origin chats' },
  { file: 'src/renderer/src/components/jobs/JobRunRow.tsx', category: 'jobType', count: 3, why: 'picks the saved deep link for a run with no task: its chat, or the service run view' },
  { file: 'src/renderer/src/components/jobs/CinnaTaskRunView.tsx', category: 'jobType', count: 3, why: 'presents the original remote conversation using its saved pointer' },
  { file: 'src/renderer/src/components/jobs/JobDetail.tsx', category: 'jobType', count: 1, why: 'presents the authored definition and dependency editing affordances' },
  { file: 'src/renderer/src/components/jobs/JobEditPage.tsx', category: 'jobType', count: 1, why: 'opens the authored definition in its own form: the local job form, or the Cinna Task form' },
  { file: 'src/main/services/jobExecution/dependencies.ts', category: 'source', count: 2, why: 'resolves the account or folder owning portable dependency descriptors' },
  // Phase 7 audit: classification is reported separately from behavior removal.
  { file: 'src/main/engine/engineConfigSource.ts', category: 'kind', count: 1, why: 'owns kit versus bare prompt assembly' },
  { file: 'src/main/services/localAgents/agentsHomeService.ts', category: 'kind', count: 3, why: 'normalizes root layout and its count/cache' },
  { file: 'src/main/services/localAgents/desktopStateService.ts', category: 'kind', count: 1, why: 'owns the actual kit versus userData desktop-state path' },
  { file: 'src/main/services/localAgents/localAgentService.ts', category: 'kind', count: 13, why: 'owns folder schema, instruction edits, adoption, trash and kit-only folder rename semantics' },
  { file: 'src/main/services/handoverService.ts', category: 'kind', count: 1, why: 'handover targets are bare folders by definition: a kit folder is published and Cinna writes into it, so a .cinna/handovers there would travel' },
  { file: 'src/main/services/localAgents/scannerService.ts', category: 'kind', count: 1, why: 'owns root layout traversal' },
  { file: 'src/main/services/localAgents/sharingService.ts', category: 'kind', count: 2, why: 'owns which folder agents can be shared with a team: kit agents directly under a workshop root\'s Local/' },
  { file: 'src/main/services/localAgents/watcherService.ts', category: 'kind', count: 3, why: 'owns folder layout event classification and watch paths' },
  { file: 'src/renderer/src/hooks/useAgentRepositories.ts', category: 'kind', count: 1, why: 'only a kit folder has the app-data/repos convention the list reads; nothing is run or sent' },
  { file: 'src/renderer/src/components/agents/local/AgentActionsMenu.tsx', category: 'kind', count: 1, why: 'offers Share with the team only for a kit folder' },
  { file: 'src/renderer/src/components/agents/local/AgentDialogs.tsx', category: 'kind', count: 7, why: 'owns folder Remove versus Trash consent, the delete label, the team-version rule and whether a rename may move the folder' },
  { file: 'src/renderer/src/components/agents/local/FolderTab.tsx', category: 'kind', count: 6, why: 'presents actual file and state ownership' },
  { file: 'src/renderer/src/components/agents/local/LocalAgentPage.tsx', category: 'kind', count: 3, why: 'owns manifest versus bare Overview cards and declaration tabs' },
  { file: 'src/renderer/src/components/agents/local/PermissionsCard.tsx', category: 'kind', count: 1, why: 'presents the actual grants state source' },
  { file: 'src/renderer/src/components/agents/local/PermissionsCard.tsx', category: 'engine', count: 1,
    why: 'shows only the approvals of the engine the agent runs on, which for an Agent Vault agent is its vault\'s engine' },
  { file: 'src/renderer/src/components/agents/local/ReadOnlyCards.tsx', category: 'kind', count: 1, why: 'presents the actual desktop state storage' },
  { file: 'src/renderer/src/components/agents/local/RuntimePanel.tsx', category: 'kind', count: 1, why: 'writes manifest versus desktop-owned runtime configuration' },
  { file: 'src/renderer/src/components/settings/LocalAgentsSettingsSection.tsx', category: 'kind', count: 3, why: 'owns registered root layout and adoption controls' },
  { file: 'src/main/db/dashboards.ts', category: 'source', count: 1,
    why: 'Dashboards D6: a tile row\'s own `source` says whether core holds it (a block on the backing dashboard) or this device does; `isCloudTileRow` is the one reader, and no agent behaviour is dispatched on it' },
  { file: 'src/main/agents/status/index.ts', category: 'source', count: 2, why: 'resolves ownership of optional folder or synced Cinna status data; source implementations own read/refresh behavior' },
  { file: 'src/renderer/src/components/chat/MessageStream.tsx', category: 'providerType', count: 1, why: 'presents agent subthreads from the persisted/wire tool representation' },
  {
    file: 'src/main/services/dashboards/dashboardService.ts',
    category: 'kind',
    count: 2,
    why: 'only a kit folder has the dashboards/ layout role; a bare folder has no components to list, and running one goes through the endpoint runner, not kind. The second branch lists bare folders only so a reference to one says not_kit_agent'
  },
  {
    file: 'src/main/services/localScheduleService.ts',
    category: 'kind',
    count: 1,
    why: 'only a kit manifest owns schedule declarations; this validates the definition source, while execution uses the script and driver seams'
  },
  {
    file: 'src/main/services/localAgents/runtimeService.ts',
    category: 'engine',
    // 3: the credential refusal names its engine from a per-engine table (Antigravity).
    count: 3,
    why: "Codex support: this service owns CLI credential validation plus engine-specific model defaults and validation labels; execution stays in the ACP launcher. The manifest's own `runtime.engine`, read by the service that resolves it (a Claude runtime has no credential ladder) and refused by the one that validates it (an engine and a credential together)"
  },
  {
    file: 'src/renderer/src/components/agents/local/RuntimePanel.tsx',
    category: 'engine',
    count: 1,
    why: "the editor for that field: the panel offering the choice has to name the values it writes, and the one read is of what the *file* declares — which option is selected. (Whether the Claude option is offered at all was a second read; the option is now always offered, marked unavailable when its CLI failed, so that branch is gone.) What the agent effectively *runs* on is no longer a comparison here: it comes from `effectiveEngine`, the shared rule the launcher applies, because this machine's Default Runtime can now decide it"
  },
  // **Gone, and not into a driver**: the approvals control still exists on one
  // engine only, but the card no longer asks which engine the *manifest* names.
  // It asks `effectiveEngine` — the shared rule the launcher applies — because
  // this machine's Default Runtime can now put an agent that declares nothing on
  // Claude, and a card reading the file alone described the OpenCode permission
  // profile while the CLI's own reviewer was the one actually in force.
  {
    file: 'src/main/services/agentService.ts',
    category: 'source',
    count: 7,
    why: 'listMerged picks each scope by owner (4), setEnabled logs which scope it wrote (1), delete refuses a row sync or a folder owns (2)'
  },
  {
    file: 'src/main/services/localAgents/localAgentService.ts',
    category: 'source',
    count: 3,
    why: '`locate` refuses an id or row that is not a folder agent (2), and a rekey drops the stale folder descriptor from a synced job (1)'
  },
  {
    file: 'src/main/services/jobService.ts',
    category: 'source',
    count: 2,
    why: "a synced job manifest's dependency descriptors name the account or workshop that owns them"
  },
  {
    file: 'src/renderer/src/components/settings/AgentsSettingsSection.tsx',
    category: 'source',
    count: 1,
    why: 'Profile Agents lists only Cinna-owned rows; direct connections moved to the sidebar and their own settings pages'
  },
  {
    file: 'src/renderer/src/components/settings/AgentCard.tsx',
    category: 'source',
    count: 1,
    why: 'the bundle-install pill and update belong to a Cinna-synced install'
  },
  {
    file: 'src/renderer/src/components/jobs/LocalJobForm.tsx',
    category: 'source',
    count: 1,
    why: 'the agent picker is grouped by owner (My Agents, Shared with Me, People, Local)'
  },
  {
    file: 'src/renderer/src/components/jobs/JobDetail.tsx',
    category: 'source',
    count: 1,
    why: '"Set up" opens the settings tab that owns the dependency'
  },
  {
    file: 'src/renderer/src/hooks/useOpenAgentPage.ts',
    category: 'source',
    count: 2,
    why: 'shared by the task page (assignee, handover origin) and the job page (its agents): a server-owned row hidden from the desktop has a name and no page, and a folder id opens the local page where any other opens the external one — the sidebar’s own split; nothing is run or sent'
  },
  {
    file: 'src/renderer/src/components/agents/local/QuickActionsMenu.tsx',
    category: 'kind',
    count: 2,
    why: 'offers "Open credentials/.env" only where the folder format has that file: a bare folder declares no credential slots and the desktop never seeds one — the same format fact that hides the Folder tab’s Credentials card — and "Add schedule" only where the page has a Schedules tab, which a bare folder’s does not'
  }
]

/** Comparisons that match a pattern but are not about agents or jobs. See the header. */
const NOT_A_KIND_BRANCH: { file: string; category: Category; value: string; why: string }[] = [
  {
    file: 'src/main/services/fileService.ts',
    category: 'source',
    value: 'local',
    why: "`opts.source` is an attachment's FileScope ('local' | 'cinna')"
  },
  {
    file: 'src/main/services/fileStore.ts',
    category: 'source',
    value: 'local',
    why: "`attachment.source` is an attachment's FileScope ('local' | 'cinna')"
  },
  {
    file: 'src/renderer/src/components/auth/RegisterForm.tsx',
    category: 'jobType',
    value: 'local',
    why: "`type` is the account being registered ('local' | 'cinna')"
  },
  {
    file: 'src/renderer/src/hooks/useInbox.ts',
    category: 'source',
    value: 'remote',
    why: "`entry.source` is an InboxSource ('local' | 'remote') — which side an ask is answered on, not who owns an agent row; the retention rule it selects is about a cache main deliberately does not keep"
  },
  {
    file: 'src/renderer/src/hooks/useSharing.ts',
    category: 'kind',
    value: 'external',
    why: "`remoteKind` is an AgentRemoteKind ('cinna' | 'external') — where a shared agent's team version lives; only an external one may fetch when its page opens, since a cinna one is counted from the library listing"
  },
  {
    file: 'src/renderer/src/components/agents/local/sharing/useShareActions.tsx',
    category: 'kind',
    value: 'external',
    why: "`status.remote.kind` is an AgentRemoteKind ('cinna' | 'external') — an external team version has no library listing to say the caller's access, so Share changes is offered and the server answers"
  },
  {
    file: 'src/main/services/localAgents/desktopStateService.ts',
    category: 'kind',
    value: 'external',
    why: "`raw.kind` in `shared_remote` is the contract's remote kind ('cinna' | 'external', layout.json shared_remote.local_state) — validating a stored link, not who owns an agent row"
  }
]

const ROOTS = ['src/main', 'src/shared', 'src/renderer/src']
const SKIP_DIRS = new Set(['node_modules', '__golden__', '__snapshots__'])

const OP = '(?:===|!==|==|!=)'
const QUOTE = "(['\"`])"
const RECEIVER = '(?:[\\w$]+!?\\??\\.)*'

/** `subject === 'value'` and `'value' === receiver.subject`, value captured as `value`. */
function comparisons(subject: string, values: string[]): RegExp[] {
  const value = `(?<value>${values.join('|')})`
  return [
    new RegExp(`\\b${subject}\\s*${OP}\\s*${QUOTE}${value}\\1`, 'g'),
    new RegExp(`${QUOTE}${value}\\1\\s*${OP}\\s*${RECEIVER}\\b${subject}\\b`, 'g')
  ]
}

const PATTERNS: Record<Category, RegExp[]> = {
  source: [
    ...comparisons('(?:source|\\w*Source)', ['local', 'remote', 'folder']),
    /(?<!function\s+)\bisFolderAgent\s*\(/g,
    /(?<!function\s+)\bisFolderAgentId\s*\(/g,
    // The same comparison against the constant for `'folder'`. Unseen until
    // phase 2 read the tree by hand and found two outside sync.
    new RegExp(`\\b(?:source|\\w*Source)\\s*${OP}\\s*FOLDER_AGENT_SOURCE\\b`, 'g'),
    new RegExp(`\\bFOLDER_AGENT_SOURCE\\s*${OP}\\s*${RECEIVER}\\b(?:source|\\w*Source)\\b`, 'g')
  ],
  engine: comparisons('(?:engine|\\w*Engine)', ['opencode', 'claude']),
  kind: comparisons('(?:kind|\\w*Kind)', ['kit', 'bare', 'workshop', 'external']),
  jobType: comparisons('type', ['local', 'cinna_task']),
  providerType: comparisons('providerType', ['mcp', 'agent', 'coordinator']),
  remoteAdapter: [
    ...comparisons('(?:adapter|\\w*Adapter)', ADAPTER_IDS),
    // The same branch reached through the object: `adapter.id === 'cinna'`.
    new RegExp(
      `\\b(?:adapter|\\w*Adapter)!?\\??\\.id\\s*${OP}\\s*${QUOTE}(?<value>${ADAPTER_IDS.join('|')})\\1`,
      'g'
    ),
    // **And the same branch with no literal in it at all.** `source` has this
    // exact hole and closed it with the two `FOLDER_AGENT_SOURCE` patterns
    // above — whose comment records that it went unseen until someone read the
    // tree by hand. The trigger here is step 9: the moment `cinnaTaskAdapter`
    // exists, `binding.adapter === cinnaTaskAdapter.id` is the *natural* way to
    // write the branch, and it reads more correct than the literal does — no
    // magic string — which is what makes it likely rather than merely possible.
    // A screaming-case constant naming an adapter is the other shape.
    new RegExp(`\\b(?:adapter|\\w*Adapter)!?\\??(?:\\.id)?\\s*${OP}\\s*${ADAPTER_CONSTANT}`, 'g'),
    new RegExp(`${ADAPTER_CONSTANT}\\s*${OP}\\s*${RECEIVER}\\b(?:adapter|\\w*Adapter)\\b`, 'g')
  ],
  // Any read of the property, not a comparison: the re-derivations that phase 4
  // removed were `chat.agentId && !chat.orchestrated` and `chatData?.orchestrated
  // ? … : …`, neither of which compares it to a literal. A `key: value` write
  // (`orchestrated: router === 'coordinator'`) is excluded by the `.` — the
  // writers name the column, they do not read it off an object.
  routing: [/(?:\.|\?\.)orchestrated\b/g]
}

/**
 * Blank `//` and `/* *\/` comments, keeping strings, template literals (and the
 * code inside `${…}`) and every newline. Not a parser: a regex literal holding
 * a quote or `//` can confuse it for the rest of that line, which is as far as
 * an unterminated quote is allowed to reach.
 */
function stripComments(src: string): string {
  let out = ''
  let mode: 'code' | 'line' | 'block' | 'single' | 'double' | 'template' = 'code'
  const holes: number[] = [] // brace depth inside each open `${`
  for (let i = 0; i < src.length; i++) {
    const c = src[i]
    const next = src[i + 1]
    if (mode === 'line') {
      if (c === '\n') mode = 'code'
      out += c === '\n' ? c : ' '
      continue
    }
    if (mode === 'block') {
      if (c === '*' && next === '/') {
        mode = 'code'
        out += '  '
        i++
      } else {
        out += c === '\n' ? c : ' '
      }
      continue
    }
    if (mode !== 'code') {
      out += c
      if (c === '\\' && next !== undefined) {
        out += next
        i++
      } else if (mode === 'template') {
        if (c === '`') mode = 'code'
        else if (c === '$' && next === '{') {
          out += next
          i++
          holes.push(0)
          mode = 'code'
        }
      } else if (c === (mode === 'single' ? "'" : '"') || c === '\n') {
        mode = 'code'
      }
      continue
    }
    if (c === '/' && (next === '/' || next === '*')) {
      mode = next === '/' ? 'line' : 'block'
      out += '  '
      i++
      continue
    }
    out += c
    if (c === "'") mode = 'single'
    else if (c === '"') mode = 'double'
    else if (c === '`') mode = 'template'
    else if (holes.length > 0 && c === '{') holes[holes.length - 1]++
    else if (holes.length > 0 && c === '}') {
      if (holes[holes.length - 1] === 0) {
        holes.pop()
        mode = 'template'
      } else {
        holes[holes.length - 1]--
      }
    }
  }
  return out
}

function sourceFiles(dir: string, out: string[] = []): string[] {
  const entries: Dirent[] = readdirSync(join(repoRoot, dir), { withFileTypes: true })
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  for (const entry of entries) {
    const rel = `${dir}/${entry.name}`
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) sourceFiles(rel, out)
    } else if (entry.isFile() && /\.tsx?$/.test(entry.name) && !/\.test\./.test(entry.name)) {
      out.push(rel)
    }
  }
  return out
}

function isAllowlisted(file: string): boolean {
  return ALLOWLIST.some((entry) => (entry.endsWith('/') ? file.startsWith(entry) : file === entry))
}

interface Row {
  file: string
  category: Category
  count: number
  allowlisted: boolean
  /** Covered by an {@link OWNERSHIP} entry: printed and pinned there, not held against `LIMITS`. */
  ownership: boolean
}

function countFile(file: string, code: string): Row[] {
  const rows: Row[] = []
  for (const category of CATEGORIES) {
    let count = 0
    for (const pattern of PATTERNS[category]) {
      for (const match of code.matchAll(pattern)) {
        const value = match.groups?.value
        const noise = NOT_A_KIND_BRANCH.some(
          (n) => n.file === file && n.category === category && n.value === value
        )
        if (!noise) count++
      }
    }
    if (count > 0) {
      rows.push({
        file,
        category,
        count,
        allowlisted: isAllowlisted(file),
        ownership: OWNERSHIP.some((o) => o.file === file && o.category === category)
      })
    }
  }
  return rows
}

function sum(rows: Row[]): number {
  return rows.reduce((total, row) => total + row.count, 0)
}

function report(rows: Row[]): string {
  const pad = (s: string | number, n: number): string => String(s).padStart(n)
  const held = (r: Row): boolean => !r.allowlisted && !r.ownership
  const columns = (subset: Row[], limit: number): string =>
    `${pad(sum(subset.filter(held)), 8)}${pad(limit, 7)}` +
    `${pad(sum(subset.filter((r) => r.allowlisted)), 13)}${pad(sum(subset.filter((r) => r.ownership)), 11)}`
  const lines = [
    'Kind branches over the limit. Remove the branch, or raise the limit with a comment',
    'naming the phase that pays it back.',
    '',
    `${'category'.padEnd(14)}${pad('counted', 8)}${pad('limit', 7)}${pad('allowlisted', 13)}${pad('ownership', 11)}`
  ]
  for (const category of CATEGORIES) {
    lines.push(`${category.padEnd(14)}${columns(rows.filter((r) => r.category === category), LIMITS[category])}`)
  }
  lines.push(
    `${'total'.padEnd(14)}${columns(rows, LIMIT)}`,
    '',
    `${pad('count', 5)}  ${'category'.padEnd(14)}file`
  )
  const sorted = [...rows].sort(
    (a, b) =>
      b.count - a.count ||
      (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) ||
      CATEGORIES.indexOf(a.category) - CATEGORIES.indexOf(b.category)
  )
  for (const row of sorted) {
    lines.push(
      `${pad(row.count, 5)}  ${row.category.padEnd(14)}${row.file}` +
        `${row.allowlisted ? '  (allowlisted)' : ''}${row.ownership ? '  (ownership)' : ''}`
    )
  }
  // Vitest appends ": expected [...]" to the message; give it a line of its own.
  lines.push('', 'over the limit')
  return lines.join('\n')
}

describe('kind-branch ratchet', () => {
  const files = ROOTS.flatMap((root) => sourceFiles(root))
  const rows = files.flatMap((file) =>
    countFile(file, stripComments(readFileSync(join(repoRoot, file), 'utf8')))
  )
  const counted = (category?: Category): number =>
    sum(
      rows.filter(
        (r) => !r.allowlisted && !r.ownership && (category === undefined || r.category === category)
      )
    )

  it('walks the source tree', () => {
    // A wrong root counts zero branches and passes every limit.
    expect(files.length).toBeGreaterThan(300)
  })

  it('every category branches on kind exactly as often as its limit says', () => {
    // Equality, not a ceiling: a branch removed without lowering its limit
    // would leave room for a new one to arrive unnoticed in a later phase.
    const off = CATEGORIES.filter((c) => counted(c) !== LIMITS[c]).map((c) =>
      counted(c) > LIMITS[c]
        ? `${c}: ${counted(c)} > ${LIMITS[c]} (remove the branch, or raise the limit with a comment)`
        : `${c}: ${counted(c)} < ${LIMITS[c]} (lower LIMITS.${c} to ${counted(c)})`
    )
    if (counted() !== LIMIT) off.push(`total: ${counted()}, LIMIT says ${LIMIT}`)
    expect(off, report(rows)).toEqual([])
  })

  it('LIMIT is the sum of LIMITS', () => {
    expect(LIMIT).toBe(CATEGORIES.reduce((total, c) => total + LIMITS[c], 0))
  })

  it('every ownership file branches on ownership exactly as often as its entry says', () => {
    // Pinned both ways, like `LIMITS`: a new read in one of these files may be
    // behaviour, and a vanished one leaves room for one to arrive unread.
    const off = OWNERSHIP.flatMap((o) => {
      const actual = sum(rows.filter((r) => r.file === o.file && r.category === o.category))
      return actual === o.count
        ? []
        : [
            `${o.file} ${o.category}: ${actual}, entry says ${o.count} — read the branch that ` +
              'moved; a behavioural one belongs in a driver'
          ]
    })
    expect(off, report(rows)).toEqual([])
  })

  it('every allowlist and exclusion entry names a path that exists', () => {
    // A renamed file leaves a stale entry behind; delete it rather than carry it.
    const paths = [...ALLOWLIST, ...NOT_A_KIND_BRANCH.map((n) => n.file), ...OWNERSHIP.map((o) => o.file)]
    expect(paths.filter((p) => !existsSync(join(repoRoot, p)))).toEqual([])
  })
})
