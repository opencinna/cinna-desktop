import { publishEvent } from '../host/events'
import { runtimeHost } from '../host/runtimeHost'
/**
 * Getting one Cinna profile from "signed in" to "can develop agents locally",
 * and keeping it there.
 *
 * ## One entry point
 *
 * {@link localDevService.reconcile} is the only workspace setup entry point, and
 * it is idempotent — the same rule the engine's `ensureRunning` follows, for
 * the same reason. It runs after a Cinna user is activated, after a re-auth,
 * when the machine wakes, and when the user presses Repair. Every step checks
 * whether it is already satisfied and skips itself if so, so the common case (a
 * profile that was ready yesterday) is a discovery request, a `--version` probe
 * and a token check.
 *
 * There is deliberately no `install()`, no `createWorkspace()`, no `repair()`
 * that does something different: a second door into a state machine is a second
 * place for it to be entered halfway.
 *
 * ## What it does, in order
 *
 * 1. **Discover.** No `local_dev` block in `/.well-known/cinna-desktop` → the
 *    instance is not offering this. That is `unsupported/server`, a supported
 *    answer, and the end of it.
 * 2. **Consent.** Nothing is downloaded and nothing is written outside
 *    `userData` before the user has agreed, per host. Declining is remembered
 *    too, so the prompt does not come back every launch.
 * 3. **Toolchain.** uv, Mutagen and cinna-cli into `<userData>/localdev`.
 * 4. **Workspace.** `<AgentsHome>/Cloud/<host>~<account id>/`, one per
 *    account, created by cinna-cli from a setup token this app mints with its
 *    own OAuth bearer. The single-use token is the thing that removes the
 *    second browser login. A legacy shared `Cloud/<host>/` is handed to its
 *    owner first. Before any of it, `/users/me` is asked whether this account
 *    may build at all.
 * 5. **Token.** An existing workspace is checked, not recreated; an expired
 *    token is refreshed in place with a fresh mint. A workspace cinna-cli says
 *    belongs to another account is never `ready`.
 *
 * A workspace someone created from a terminal at the same path is simply
 * adopted at step 5 — it is the same thing cinna-cli would have made.
 *
 * ## What it does not do
 *
 * It does not clone an agent, start a Mutagen session, or run `cinna dev`.
 * First run prepares; syncing an agent is a later, explicit action. And it does
 * not reimplement anything cinna-cli owns: no workspace layout, no token
 * exchange, no sync. The desktop is installer and orchestrator.
 *
 * ## The setup command is a secret
 *
 * `setup_command` carries a single-use token valid for fifteen minutes. It goes
 * from `cinnaFetch` into an argv array and nowhere else — never into a log,
 * never into an error `detail`, never into a state the renderer can read. The
 * `logArgs` parameter on {@link runCinnaCli} exists to make that a decision
 * someone has to take rather than a default someone can forget.
 */

import { homedir, hostname } from 'node:os'
import { lstat, mkdir, readlink, rename, stat, symlink, unlink } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { userRepo } from '../db/users'
import { appSettingsRepo } from '../db/appSettings'
import { cinnaFetch } from '../services/cinna-http'
import { getStoredCinnaSubject } from '../auth/cinna-tokens'
import { clearEndpointCache, discoverCinnaEndpoints } from '../auth/cinna-oauth'
import { cliWorkspaceRequirement } from '../../shared/cinnaCli'
import { agentsHomeService } from '../services/localAgents/agentsHomeService'
import { getLayout } from '../kit/contractStore'
import { CinnaApiError, ToolchainError } from '../errors'
import { createLogger } from '../logger/logger'
import { prefetchEngineBinary } from '../engine/binaryResolver'
import { engineBinaryService } from '../engine/engineBinaryService'
import { runCinnaCli, type CliRunOutcome } from './cliRunner'
import {
  clearCliCapabilityCache,
  probeCliCapabilities,
  type CliCapabilities
} from './cliCapabilities'
import {
  toolchain,
  type ToolchainPins,
  type ToolchainProgressUpdate
} from './toolchain'
import {
  LOCAL_DEV_STATE_CHANNEL,
  type CinnaLocalDev,
  type LocalDevState,
  type LocalDevTask,
  type LocalDevTaskId
} from '../../shared/localDevState'

const logger = createLogger('local-dev')

/** cinna-cli's exit-code contract. Text is for people; these are for us. */
const EXIT_OK = 0
const EXIT_SETUP_TOKEN = 10
const EXIT_ACCOUNT_MISMATCH = 11
const EXIT_NETWORK = 12

/** The route that turns a desktop OAuth session into a cinna-cli setup token. */
const SETUP_TOKEN_PATH = '/api/v1/cli/account/setup-tokens'

interface SetupTokenCreated {
  setup_command: string
  expires_at?: string
}

/** `cinna account status --json`'s final line, as much of it as we read. */
interface AccountStatus {
  result: string
  workspace?: string
  token?: 'valid' | 'expired' | 'unreachable'
  context_package?: { state?: string }
  /**
   * The account that owns the workspace: `id` is the token's `owner_id` claim, the user id. Newer
   * cinna-cli only — absent means "unknown", never "nobody", and the desktop
   * then relies on the per-account folder alone. Field presence is the
   * capability check; there is no version compare.
   */
  account?: { id?: string; email?: string }
}

/** The core route that names the signed-in user and their role. */
const USERS_ME_PATH = '/api/v1/users/me'

/** Roles core lets mint an account setup token — the ones that can build. */
const BUILD_ROLES = new Set(['agent-developer', 'admin'])

/**
 * Whether `/users/me` says this account may build agents.
 *
 * `denied` only on a positive answer: a `role` string outside the build roles
 * and no superuser flag. Anything else — a missing or non-string role, a body
 * that is not an object — is `unknown`, and the reconciler carries on exactly
 * as before, so an older core or an odd response never locks anyone out.
 */
export function buildRoleFrom(body: unknown): 'allowed' | 'denied' | 'unknown' {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return 'unknown'
  const { role, is_superuser: superuser } = body as { role?: unknown; is_superuser?: unknown }
  if (superuser === true) return 'allowed'
  if (typeof role !== 'string') return 'unknown'
  return BUILD_ROLES.has(role) ? 'allowed' : 'denied'
}

/** The owning account cinna-cli reported, when it is new enough to report one. */
export function accountOwnerOf(result: unknown): { id: string; email?: string } | null {
  const account = (result as AccountStatus | null | undefined)?.account
  if (!account || typeof account !== 'object' || typeof account.id !== 'string' || !account.id) return null
  return {
    id: account.id,
    ...(typeof account.email === 'string' && account.email ? { email: account.email } : {})
  }
}

/**
 * The `detail` of an `account_mismatch`, built here so every surface shows the
 * same sentence. `owner` is the owning account's email (never a bare id) when cinna-cli
 * named it.
 */
export function accountMismatchDetail(current: string, owner?: string): string {
  return owner
    ? `This workspace belongs to ${owner}; you're signed in as ${current}.`
    : `This workspace belongs to a different Cinna account; you're signed in as ${current}.`
}

/**
 * Name both accounts on an `account_mismatch`, whatever produced it. Any other
 * state passes through untouched — `fromCliOutcome` has no identity to add,
 * so the reconcile adds it at the call site.
 */
function withAccounts(next: LocalDevState, current: string, owner?: string): LocalDevState {
  if (next.phase !== 'attention' || next.reason !== 'account_mismatch') return next
  return {
    phase: 'attention',
    reason: 'account_mismatch',
    detail: accountMismatchDetail(current, owner),
    currentEmail: current,
    ...(owner ? { ownerEmail: owner } : {})
  }
}

/**
 * How the reconcile's two measurable halves share one bar.
 *
 * The toolchain reports 0..100 for itself and cinna-cli reports `step n of m`
 * for the workspace, and showing each on its own scale would send the bar back
 * to near-zero the moment the toolchain finished — which reads as a restart,
 * and is worse than no bar at all. So each is scaled into a slice of one
 * monotonic 0..100.
 *
 * The toolchain gets the larger share because on a cold profile it *is* the
 * wait: hundreds of megabytes against three short HTTP calls.
 */
const TOOLCHAIN_SHARE = 0.7
const WORKSPACE_FROM = 70
const WORKSPACE_TO = 97

/**
 * How much of the overall bar the engine pre-fetch is worth.
 *
 * It runs alongside everything else rather than in sequence, so it cannot have
 * a *range* the way the toolchain and the workspace do — it is a share, added
 * to whatever the sequential part has reached. Without it the bar would sit at
 * 97% for the length of a 46 MB download, which is the one shape a progress bar
 * exists to avoid.
 *
 * 0.15 because it is one download against a toolchain that is several, and
 * because it is very often already satisfied: a developer with their own
 * `opencode` reports 100 immediately and simply starts the bar at 15.
 */
const ENGINE_SHARE = 0.15

/** This run's engine progress, 0..100. Reset with the checklist. */
let enginePercent = 0

/**
 * The engine was not cached this run, and its row must survive the closing
 * tick. See {@link prefetchEngine} for why that is `pending` rather than a
 * failure.
 */
let engineSkipped = false

/**
 * The last figure the *sequential* part reported, kept so the engine can move
 * the bar on its own.
 *
 * Without it the blended percentage only changes when something sequential
 * calls `setState`, and the one moment that matters is the one where nothing
 * does: a warm toolchain and a warm workspace reach the token check in seconds
 * and then wait on a cold 46 MB download, with the bar frozen at the token
 * check's number. That is exactly the stuck bar {@link ENGINE_SHARE} exists to
 * prevent. It has to be the *raw* figure, too — re-blending an already-blended
 * `state.percent` would fold the engine's share in twice and move the bar
 * backwards.
 */
let sequentialPercent: number | undefined

/** The highest figure published this run. Nothing may be published below it. */
let publishedPercent = 0

/**
 * The sequential part's figure, plus the engine's share of its own, and never
 * less than the last number the user saw.
 *
 * The two inputs each only move forward, but the *sequence* of sequential
 * figures does not: the token check publishes 97, and a token that turns out to
 * be expired sends the refresh back to 70. A bar that jumps back reads as a
 * restart — worse than no bar — so the clamp is here rather than at the one
 * call site that needs it today, in the same shape as the toolchain's own
 * aggregation.
 */
function overall(sequential: number | undefined): number | undefined {
  if (sequential === undefined) return undefined
  sequentialPercent = sequential
  const blended = Math.round(sequential * (1 - ENGINE_SHARE) + enginePercent * ENGINE_SHARE)
  publishedPercent = Math.max(publishedPercent, blended)
  return publishedPercent
}

/** The toolchain's own 0..100, as a fraction of the whole reconcile. */
function toolchainPercent(percent: number | undefined): number | undefined {
  return percent === undefined ? undefined : Math.round(percent * TOOLCHAIN_SHARE)
}

/** cinna-cli's `step n of m`, as a fraction of what is left after the toolchain. */
function workspacePercent(step: number | undefined, total: number | undefined): number {
  if (!step || !total || total <= 0) return WORKSPACE_FROM
  const fraction = Math.max(0, Math.min(1, step / total))
  return Math.round(WORKSPACE_FROM + (WORKSPACE_TO - WORKSPACE_FROM) * fraction)
}

/**
 * The checklist, in the order the reconciler actually does the work.
 *
 * Held beside the phase rather than derived from it: a phase says what is
 * happening *now*, and the question the checklist answers — what is already
 * done, and which step is the one that broke — needs the history the phase
 * throws away on every transition.
 */
const TASK_LABELS: { id: LocalDevTaskId; label: string; measurable: boolean }[] = [
  { id: 'uv', label: 'uv', measurable: true },
  { id: 'mutagen', label: 'Mutagen', measurable: true },
  { id: 'cinna-cli', label: 'cinna-cli', measurable: true },
  { id: 'engine', label: 'opencode engine', measurable: true },
  { id: 'workspace', label: 'Account workspace', measurable: true },
  // One round trip. A bar for it would be decoration, and a bar that never
  // moves is exactly the thing the checklist exists to remove.
  { id: 'token', label: 'Account token', measurable: false }
]

/** The ids in order, exported so the ordering rule can be asserted. */
export const TASK_ORDER: LocalDevTaskId[] = TASK_LABELS.map((t) => t.id)

let tasks: LocalDevTask[] = []

/**
 * The checklist as it looks before anything has happened.
 *
 * A measurable row starts at `percent: 0` rather than undefined so its (empty)
 * bar is on screen from the first frame. The alternative — bars appearing as
 * each row starts — makes the list reflow under the user precisely while they
 * are trying to read how much is left.
 */
function resetTasks(): void {
  enginePercent = 0
  engineSkipped = false
  sequentialPercent = undefined
  publishedPercent = 0
  tasks = TASK_LABELS.map(({ id, label, measurable }) => ({
    id,
    label,
    status: 'pending',
    ...(measurable ? { percent: 0 } : {})
  }))
}

function patchTask(id: LocalDevTaskId, patch: Partial<LocalDevTask>): void {
  tasks = tasks.map((task) => (task.id === id ? { ...task, ...patch } : task))
}

/**
 * Mark `id` as the thing being worked on right now.
 *
 * Several rows can be active at once: uv, Mutagen and cinna-cli no longer run
 * in single file. So this says nothing about the rows around it — completion is
 * always reported explicitly by whoever finished the work, because with
 * concurrent installs "a later step started" is no longer evidence that an
 * earlier one ended.
 */
function markActive(id: LocalDevTaskId, detail?: string, percent?: number): void {
  patchTask(id, { status: 'active', detail, ...(percent === undefined ? {} : { percent }) })
}

/** This component is finished. A full bar, and no leftover progress detail. */
function markDone(id: LocalDevTaskId, detail?: string): void {
  const task = tasks.find((t) => t.id === id)
  if (!task) return
  patchTask(id, {
    status: 'done',
    detail,
    // Only rows that had a bar keep one; the token row's tick is the whole
    // report.
    ...(task.percent === undefined ? {} : { percent: 100 })
  })
}

/**
 * Everything done, with an optional closing detail on the last one.
 *
 * A `failed` row is left alone, and so is the engine row when its pre-fetch did
 * not happen. Local development can be ready while the engine was not cached —
 * it is an optimisation, and the engine is fetched at first use exactly as it
 * always was — and painting either row green on the way past would be claiming
 * something this run knows to be untrue.
 */
function markAllDone(detail?: string): void {
  tasks = tasks.map((task, i) => {
    if (task.status === 'failed') return task
    if (task.id === 'engine' && engineSkipped) return task
    return {
      ...task,
      status: 'done',
      ...(task.percent === undefined ? {} : { percent: 100 }),
      detail: i === tasks.length - 1 ? (detail ?? task.detail) : task.detail
    }
  })
}

/**
 * A component became the reason the run stopped.
 *
 * `id` when the caller knows which one — a toolchain error names the tool it
 * was installing — and otherwise the first row still in flight. Whichever it
 * is, the *other* in-flight rows drop back to pending: their work may well
 * still be running in the background, but a spinner beside a failure reads as
 * "and this part is fine", which is not something this run can claim.
 */
function markFailed(detail: string, id?: LocalDevTaskId): void {
  const named = id ? tasks.findIndex((task) => task.id === id) : -1
  const active = tasks.findIndex((task) => task.status === 'active')
  const fallback = active === -1 ? tasks.findIndex((task) => task.status === 'pending') : active
  const index = named === -1 ? fallback : named
  if (index === -1) return
  tasks = tasks.map((task, i) => {
    if (i === index) return { ...task, status: 'failed', detail }
    return task.status === 'active' ? { ...task, status: 'pending' } : task
  })
}

/** `Could not reach X.` → `could not reach X.`, so it reads mid-sentence. */
function lowerFirst(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1)
}

/**
 * The checklist row a toolchain failure belongs to, from the component the
 * error names.
 *
 * `ToolchainError.tool` and {@link LocalDevTaskId} share these three spellings
 * on purpose, but the check is a membership test rather than a cast: `tool` is
 * a plain string on the error, and a row is not something to guess at when
 * getting it wrong marks a healthy download as the failure.
 */
function taskForTool(tool: string | undefined): LocalDevTaskId | undefined {
  return tool === 'uv' || tool === 'mutagen' || tool === 'cinna-cli' ? tool : undefined
}

/**
 * One toolchain report → a checklist tick and an `installing` state, for the
 * run identified by `generation`.
 *
 * The tool id comes from the toolchain rather than being parsed out of the
 * step text, so renaming a user-facing label cannot silently stop the checklist
 * advancing.
 *
 * The generation check is not defensive tidiness. The toolchain installs
 * concurrently, so a failure in one component returns while another is still
 * downloading, and that survivor keeps reporting progress afterwards — without
 * this, its next line would overwrite the `attention` state the user is being
 * shown with a cheerful `installing`, and the failure would vanish from the
 * screen while remaining true.
 */
function progressFor(generation: number): (update: ToolchainProgressUpdate) => void {
  return ({ step, percent, tool, toolPercent, toolStatus }) => {
    if (generation !== activeRun) return
    if (tool) {
      if (toolStatus === 'done') markDone(tool)
      else markActive(tool, step, toolPercent)
    }
    setState({ phase: 'installing', step, percent: overall(toolchainPercent(percent)) })
  }
}

/**
 * Fetch the opencode engine alongside everything else, and tick its row.
 *
 * The engine is not part of the cinna-cli toolchain and this module does not
 * install it — {@link prefetchEngineBinary} resolves it through the engine's
 * own three sources, so a configured path or a developer's own `opencode`
 * answers the row in milliseconds and downloads nothing. What is decided here
 * is only *when*: a user who has just asked for local development is about to
 * sync an agent and run it, and the alternative is meeting a 46 MB download at
 * the moment they press send.
 *
 * Best effort by design. A failure marks the row and nothing else: local
 * development is genuinely ready without it, and the engine is fetched at first
 * use exactly as it was before this existed. Returning a promise rather than
 * awaiting inline is the point — it runs while the toolchain installs and the
 * workspace is created, and is only waited on at the end.
 */
function prefetchEngine(generation: number): Promise<void> {
  markActive('engine', 'Checking…', 0)
  const mb = (bytes: number): string => (bytes / 1_000_000).toFixed(1)
  return prefetchEngineBinary((received, total) => {
    if (generation !== activeRun) return
    enginePercent = total === null ? enginePercent : Math.round((received / total) * 100)
    const step =
      total === null
        ? `Downloading opencode — ${mb(received)} MB`
        : `Downloading opencode — ${mb(received)} of ${mb(total)} MB`
    markActive('engine', step, total === null ? undefined : enginePercent)
    // Progress *within* whatever the reconcile is already doing rather than a
    // transition of its own — but the bar and the headline still have to move,
    // because for the last stretch of a run this is the only thing happening.
    // Every other component narrates the same way while it works.
    setState(
      state.phase === 'installing'
        ? { phase: 'installing', step, percent: overall(sequentialPercent) }
        : state
    )
  }).then((result) => {
    if (generation !== activeRun) return
    enginePercent = 100
    if (result.ok) {
      // **Tell the binary service what just happened.** `prefetchEngineBinary`
      // resolves through the resolver directly, which the service does not
      // observe — so Settings went on saying "Not resolved yet" after a
      // localdev setup that had a binary in hand. True of the service, not of
      // the machine. Fire-and-forget: the row above is already correct, and a
      // cache refresh that fails must not turn a done step into a failed one.
      void engineBinaryService.ensure().catch(() => undefined)
      // Where it came from matters on this row: "we did not download 46 MB
      // because you already have one" is the good outcome, and a tick with no
      // explanation reads like the download simply flashed past.
      markDone('engine', result.source === 'managed' ? undefined : 'Already on this machine')
    } else {
      // `pending`, not `failed`. Nothing is broken: the engine is fetched at
      // first use exactly as it was before this pre-fetch existed, so a red row
      // would sit under a green "ready" for the rest of the session,
      // contradicted by an app that works. Not-yet-done is the truth, and the
      // detail says who will do it.
      engineSkipped = true
      patchTask('engine', {
        status: 'pending',
        percent: 0,
        detail: `Not cached — ${lowerFirst(result.error)} It will be fetched the first time you run an agent.`
      })
    }
    setState(state)
  })
}

let state: LocalDevState = { phase: 'idle' }
/**
 * The reconcile whose progress reports are worth listening to, or `null`
 * between runs.
 *
 * Cleared when a run ends or its profile is invalidated. Engine prefetch can
 * outlive a failed reconcile, and an old profile's work drains before the next
 * run starts. Neither may replace the current state with late progress.
 */
let activeRun: number | null = null
let runGeneration = 0
let profileUserId: string | null = null
let profileGeneration = 0
/** The latest reconciliation, including a request waiting for an old profile. */
let inFlight: Promise<LocalDevState> | null = null
let inFlightProfileGeneration: number | null = null
/** Tool updates and workspace reconciliation share the same installation. */
let operationTail: Promise<unknown> | null = null

function enqueueOperation<T>(work: () => Promise<T> | T): Promise<T> {
  const run = Promise.resolve(operationTail).catch(() => undefined).then(work).finally(() => {
    if (operationTail === run) operationTail = null
  })
  operationTail = run
  return run
}

class SupersededReconcile extends Error {}

function assertCurrentRun(generation: number): void {
  if (activeRun !== generation) throw new SupersededReconcile()
}

function invalidateProfile(): void {
  profileGeneration += 1
  profileUserId = null
  activeRun = null
  tasks = []
  setState({ phase: 'idle' })
}

function selectProfile(userId: string): void {
  if (profileUserId === userId) return
  if (profileUserId !== null) invalidateProfile()
  profileUserId = userId
}

/** Last logged phase and percent decade, so progress ticks do not flood the log. */
let lastLogged = { phase: '', decade: -1 }

/**
 * What is worth a log line, out of the hundreds of progress reports a download
 * produces.
 *
 * Every transition used to be logged, which for one install meant two hundred
 * identical `{ phase: 'installing' }` lines — a log that says nothing, at the
 * one moment somebody reading it wants to know what happened. A phase change is
 * always worth a line; a progress tick is worth one every ten percent.
 */
function shouldLog(next: LocalDevState): boolean {
  const decade =
    next.phase === 'installing' && next.percent !== undefined
      ? Math.floor(next.percent / 10)
      : -1
  if (next.phase === lastLogged.phase && decade === lastLogged.decade) return false
  lastLogged = { phase: next.phase, decade }
  return true
}

function setState(next: LocalDevState): void {
  // Attached here rather than at every call site: the checklist is a property
  // of the run, not of any one transition, and threading it through forty
  // `setState` calls is forty chances to drop it.
  state = { ...next, tasks: tasks.length ? tasks : undefined }
  if (shouldLog(next)) {
    logger.info('local dev state', {
      phase: next.phase,
      ...(next.phase === 'installing' ? { step: next.step, percent: next.percent } : {}),
      ...(next.phase === 'attention' ? { reason: next.reason, detail: next.detail } : {}),
      ...(next.phase === 'unsupported' ? { reason: next.reason } : {}),
      ...(next.phase === 'ready' ? { workspacePath: next.workspacePath, cliVersion: next.cliVersion, protocol: next.protocol } : {})
    })
  }
  // `state`, not `next`: the checklist is attached two lines above and the
  // renderer replaces its whole copy on every push. Sending `next` published a
  // task-less state on every transition, so the per-component list existed in
  // main and never survived a single broadcast — which is what left the UI
  // showing one "Installing…" line for a five-part install.
  publishEvent(LOCAL_DEV_STATE_CHANNEL, state, 'all')
}

// ── Consent, per host ───────────────────────────────────────────────────────

function readConsent(): Record<string, boolean> {
  const raw = appSettingsRepo.get('localDevConsent')
  if (!raw) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
    const out: Record<string, boolean> = {}
    for (const [host, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'boolean') out[host] = value
    }
    return out
  } catch {
    // A corrupt value means "nobody has been asked", which is the safe reading:
    // the worst case is asking once more, never acting without an answer.
    return {}
  }
}

function writeConsent(next: Record<string, boolean>): void {
  appSettingsRepo.set('localDevConsent', JSON.stringify(next))
}

// ── Paths ───────────────────────────────────────────────────────────────────

/**
 * A host as a directory name. Only the port separator needs replacing — a
 * hostname cannot contain a path separator, and cinna-core's own default for
 * this folder normalizes the domain the same way.
 */
export function hostDirName(host: string): string {
  return host.replace(/:/g, '_')
}

/**
 * An account id as one path segment. Core's ids are UUIDs and pass through
 * unchanged; anything else — a separator, a dot-dot — is flattened, because the
 * id comes from a token or from cinna-cli and either may surprise us.
 */
function accountDirSegment(accountId: string): string {
  const safe = accountId.replace(/[^A-Za-z0-9_-]/g, '_')
  return safe || '_'
}

/** `<host>~<account id>` — one account's workspace folder name under `Cloud/`. */
export function accountWorkspaceDirName(host: string, accountId: string): string {
  return `${hostDirName(host)}~${accountDirSegment(accountId)}`
}

/** `<AgentsHome>/<Cloud>` — the parent every account workspace sits in. */
function cloudPathFor(userId: string): string {
  const home = agentsHomeService.ensureHome(userId)
  const cloudDir = getLayout(home.path).workshop.cloud_dir
  return join(home.path, cloudDir)
}

/**
 * `<AgentsHome>/<Cloud>/<host>~<sub>` — where this account's cinna-cli
 * workspace goes. `subject` is the profile's backend user id (its access
 * token's `sub`, {@link getStoredCinnaSubject}).
 *
 * One folder per *account*, not per server: two profiles on one server used to
 * share `<host>/`, and whichever set it up first was the account every other
 * profile built as. The folders are siblings on purpose — cinna-cli finds a
 * workspace by walking up parent folders, and the kit's `kit.py list` and its
 * guides (`../../.cinna-kit`) assume a workspace is a direct child of `Cloud/`.
 *
 * The `Cloud` segment comes from the kit contract's layout rather than a
 * literal, because the workshop layout is the contract's to define: `Local/` and
 * `Cloud/` are declared there, and a second spelling of one of them in this file
 * is a second thing to keep in step.
 */
function workspacePathFor(userId: string, host: string, subject: string): string {
  return join(cloudPathFor(userId), accountWorkspaceDirName(host, subject))
}

/**
 * The profile's backend user id, read from its stored access token — a local
 * decrypt, no network. `null` when there is no token to read, which the callers
 * treat as the expired-session state it is.
 */
async function storedSubject(userId: string): Promise<string | null> {
  try {
    return await getStoredCinnaSubject(userId)
  } catch (err) {
    logger.warn('could not read the Cinna account id for local development', {
      error: err instanceof Error ? err.message : String(err)
    })
    return null
  }
}

const SESSION_EXPIRED = {
  phase: 'attention',
  reason: 'token_expired',
  detail: 'Your Cinna session expired. Sign in again, then Repair.'
} as const satisfies LocalDevState

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

/**
 * `20260920-143000`, for the name a moved-aside workspace keeps.
 *
 * UTC and no colons: the folder lands in the user's agents home, which syncs
 * to machines whose filesystems disagree about what a filename may contain,
 * and a name that sorts is the one thing that makes a row of them readable.
 */
function archiveStamp(now = new Date()): string {
  return now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, '').replace('T', '-')
}

/** The file whose presence means "cinna-cli has set this workspace up". */
function accountConfigPath(workspacePath: string): string {
  return join(workspacePath, '.cinna', 'account.json')
}

// ── Failure mapping ─────────────────────────────────────────────────────────

/**
 * Turn a toolchain failure into what the user is told.
 *
 * `download_failed` is the only one that is really about the network; the rest
 * are about *this app* — a platform with no pinned build, a Mutagen version
 * shipped after this release, bytes that did not match. Lumping them together
 * would offer "try again" for a condition no amount of trying fixes.
 */
export function fromToolchainError(err: ToolchainError): LocalDevState {
  if (err.code === 'download_failed') {
    return { phase: 'attention', reason: 'network', detail: err.message }
  }
  return { phase: 'attention', reason: 'toolchain', detail: err.message }
}

/**
 * Turn a cinna-cli run into a state, by **exit code**.
 *
 * `10` means the setup token was rejected. From here that is almost always a
 * token that expired between minting and use, and re-running mints a new one —
 * so it is `token_expired`, whose Repair does exactly that, rather than a dead
 * end. `11` is an account mismatch: the workspace at that path belongs to a
 * different Cinna account, which no retry fixes — it gets its own reason so the
 * surfaces can offer {@link localDevService.reconnectWorkspace}, the one action
 * that does, rather than a Repair button that will fail identically.
 */
export function fromCliOutcome(outcome: CliRunOutcome, what: string): LocalDevState {
  const detail = outcome.result?.detail ?? outcome.stderr ?? ''
  if (outcome.timedOut) {
    return { phase: 'attention', reason: 'network', detail: `${what} timed out.` }
  }
  switch (outcome.exitCode) {
    case EXIT_NETWORK:
      return {
        phase: 'attention',
        reason: 'network',
        detail: detail || 'Could not reach your Cinna server.'
      }
    case EXIT_SETUP_TOKEN:
      return {
        phase: 'attention',
        reason: 'token_expired',
        detail: detail || 'The setup token was rejected. Try Repair.'
      }
    case EXIT_ACCOUNT_MISMATCH:
      return {
        phase: 'attention',
        reason: 'account_mismatch',
        detail:
          detail ||
          'The workspace folder for this server belongs to a different Cinna account.'
      }
    default:
      return {
        phase: 'attention',
        reason: 'workspace',
        detail: detail || `${what} failed.`
      }
  }
}

// ── The reconciler ──────────────────────────────────────────────────────────

async function mintSetupCommand(
  userId: string,
  localDev: CinnaLocalDev
): Promise<{ ok: true; command: string } | { ok: false; state: LocalDevState }> {
  // The instance names its own endpoint, which matters on a split-host
  // deployment where the API is not on the origin the user typed. Falling back
  // to the well-known path keeps a server that publishes an empty string
  // working rather than failing on a technicality.
  const endpoint = localDev.setup_token_endpoint || SETUP_TOKEN_PATH
  try {
    const created = await cinnaFetch<SetupTokenCreated>(userId, endpoint, { method: 'POST' })
    if (!created.setup_command) {
      return {
        ok: false,
        state: {
          phase: 'attention',
          reason: 'workspace',
          detail: 'The server returned no setup command.'
        }
      }
    }
    return { ok: true, command: created.setup_command }
  } catch (err) {
    if (err instanceof CinnaApiError) {
      // 403 is the role gate, not a dead session: cinna-core restricts account
      // setup tokens to `agent-developer` / `admin`. An `agent-user` gets
      // everything else the desktop offers and this one thing they cannot have,
      // which the UI explains rather than treating as a failure.
      if (err.code === 'reauth_required' && err.detail === '403') {
        return { ok: false, state: { phase: 'unsupported', reason: 'role' } }
      }
      if (err.code === 'reauth_required') {
        return { ok: false, state: SESSION_EXPIRED }
      }
    }
    return {
      ok: false,
      state: {
        phase: 'attention',
        reason: 'network',
        detail: err instanceof Error ? err.message : String(err)
      }
    }
  }
}

/**
 * The flags that only a cinna-cli new enough to have them may be given.
 *
 * Passing `--json` to one that does not is not a no-op — it is a usage error
 * that fails before the command does any work, which is precisely how a
 * server pinning an older cinna-cli would break every one of these calls.
 */
function protocolFlags(caps: CliCapabilities): string[] {
  return caps.json ? ['--no-input', '--json'] : []
}

async function createWorkspace(
  userId: string,
  localDev: CinnaLocalDev,
  workspacePath: string,
  env: NodeJS.ProcessEnv,
  cinnaBin: string,
  caps: CliCapabilities,
  generation: number
): Promise<LocalDevState | null> {
  const minted = await mintSetupCommand(userId, localDev)
  assertCurrentRun(generation)
  if (!minted.ok) return minted.state

  setState({
    phase: 'installing',
    step: 'Creating your account workspace…',
    percent: overall(WORKSPACE_FROM)
  })
  const outcome = await runCinnaCli({
    bin: cinnaBin,
    // The setup command is argv element 2 and appears nowhere else.
    args: [
      'account',
      'setup',
      minted.command,
      '--dir',
      workspacePath,
      '--name',
      hostname(),
      ...protocolFlags(caps)
    ],
    logArgs: ['account', 'setup', '<setup-command>', '--dir', workspacePath, ...protocolFlags(caps)],
    env,
    // `--dir` is absolute, so cinna-cli does not consult the working directory
    // — but a spawn that inherits whatever the OS launched Electron from is a
    // loose end worth not having.
    cwd: dirname(workspacePath),
    onProgress: (line) => {
      if (generation !== activeRun || line.status !== 'start') return
      // cinna-cli's own `step n of m` — the only progress the desktop has for
      // this half, and it is real: each line is a step actually beginning.
      const within =
        line.step && line.total ? Math.round((line.step / line.total) * 100) : undefined
      markActive('workspace', line.message, within)
      setState({
        phase: 'installing',
        step: line.message,
        percent: overall(workspacePercent(line.step, line.total))
      })
    }
  })
  assertCurrentRun(generation)
  if (outcome.exitCode !== EXIT_OK) return fromCliOutcome(outcome, 'Creating the workspace')
  return null
}

async function refreshAccountToken(
  userId: string,
  localDev: CinnaLocalDev,
  workspacePath: string,
  env: NodeJS.ProcessEnv,
  cinnaBin: string,
  caps: CliCapabilities,
  generation: number
): Promise<LocalDevState | null> {
  if (!caps.accountSetToken) {
    // Nothing to fall back on: the top-level `cinna set-token` refreshes an
    // *agent* workspace and would refuse this one. Say so rather than running
    // it and reporting whatever it made of the attempt.
    return {
      phase: 'attention',
      reason: 'token_expired',
      detail:
        'The account token has expired, and the cinna-cli version your server pins cannot refresh one in place. Repair sets the workspace up again.'
    }
  }
  const minted = await mintSetupCommand(userId, localDev)
  assertCurrentRun(generation)
  if (!minted.ok) return minted.state

  setState({
    phase: 'installing',
    step: 'Refreshing your account token…',
    percent: overall(WORKSPACE_FROM)
  })
  const outcome = await runCinnaCli({
    bin: cinnaBin,
    args: ['account', 'set-token', minted.command, ...protocolFlags(caps)],
    logArgs: ['account', 'set-token', '<setup-command>', ...protocolFlags(caps)],
    env,
    cwd: workspacePath
  })
  assertCurrentRun(generation)
  if (outcome.exitCode !== EXIT_OK) return fromCliOutcome(outcome, 'Refreshing the account token')
  return null
}

async function readAccountStatus(
  workspacePath: string,
  env: NodeJS.ProcessEnv,
  cinnaBin: string,
  caps: CliCapabilities
): Promise<CliRunOutcome> {
  return runCinnaCli({
    bin: cinnaBin,
    args: ['account', 'status', ...protocolFlags(caps)],
    logArgs: ['account', 'status', ...protocolFlags(caps)],
    env,
    cwd: workspacePath,
    timeoutMs: 60_000
  })
}

/**
 * The owner cinna-cli named on the last `account_mismatch`, so Reconnect can
 * hand the folder to that account instead of archiving it. Only ever set from
 * a status that carried `account.id`; cleared at the start of every reconcile.
 */
let mismatchOwner: { userId: string; workspacePath: string; ownerId: string } | null = null

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch {
    return false
  }
}

/**
 * Give a legacy shared `Cloud/<host>/` workspace to the account that owns it.
 *
 * Called only while this account's own folder has no workspace and the legacy
 * one does. The owner is decided by cinna-cli, never by reading `account.json`
 * here:
 *
 * 1. `cinna account status` names it (`account.id`, newer cinna-cli). Ours →
 *    rename it to our folder. Someone else's → rename it to theirs, if that is
 *    free, and set up fresh for us.
 * 2. Otherwise (no `account.id`) → leave it untouched and set up fresh. No
 *    token is minted or tried against it: core puts a fresh token-row id in a
 *    CLI token's `sub`, so `set-token`'s exit 0 / 11 says nothing about
 *    ownership.
 *
 * Nothing is deleted, `.old-<stamp>` archives are never looked at, and every
 * outcome is logged. Returns a state only when the reconcile must stop there
 * (a rename the filesystem refused); `null` continues.
 */
async function migrateLegacyWorkspace(
  subject: string,
  host: string,
  workspacePath: string,
  env: NodeJS.ProcessEnv,
  cinnaBin: string,
  caps: CliCapabilities,
  generation: number
): Promise<LocalDevState | null> {
  const cloud = dirname(workspacePath)
  const legacy = join(cloud, hostDirName(host))
  if (!(await isFile(accountConfigPath(legacy)))) return null
  assertCurrentRun(generation)

  const moveTo = async (target: string, why: string): Promise<LocalDevState | null> => {
    try {
      await rename(legacy, target)
    } catch (err) {
      assertCurrentRun(generation)
      logger.warn('could not move the shared workspace folder', { legacy, target, error: err instanceof Error ? err.message : String(err) })
      return {
        phase: 'attention',
        reason: 'workspace',
        detail: `Could not move the shared workspace folder ${legacy} to ${target}: ${err instanceof Error ? err.message : String(err)}`
      }
    }
    assertCurrentRun(generation)
    logger.info('moved the shared workspace folder to its account', { legacy, target, why })
    return null
  }

  markActive('workspace', 'Checking the existing workspace…')
  const status = await readAccountStatus(legacy, env, cinnaBin, caps)
  assertCurrentRun(generation)
  const owner = status.exitCode === EXIT_OK ? accountOwnerOf(status.result) : null
  if (owner) {
    if (owner.id === subject) {
      if (await pathExists(workspacePath)) {
        assertCurrentRun(generation)
        logger.info('left the shared workspace folder in place: this account\'s folder already exists', { legacy, workspacePath })
        return null
      }
      assertCurrentRun(generation)
      return moveTo(workspacePath, 'status names this account')
    }
    const theirs = join(cloud, accountWorkspaceDirName(host, owner.id))
    if (await pathExists(theirs)) {
      assertCurrentRun(generation)
      logger.info('left the shared workspace folder in place: its owner already has a folder', { legacy })
      return null
    }
    assertCurrentRun(generation)
    return moveTo(theirs, 'status names another account')
  }

  // `account status` did not name the owner (an older cinna-cli, or a failure
  // reading it). A set-token probe would tell nothing against core, so the
  // folder is left alone and this account sets up fresh.
  logger.info('left the shared workspace folder in place: cinna-cli did not name its owner', { legacy })
  return null
}

async function runReconcile(userId: string, force: boolean): Promise<LocalDevState> {
  const generation = ++runGeneration
  activeRun = generation
  try {
    return await reconcileOnce(userId, force, generation)
  } catch (err) {
    // A former profile may finish or fail, but can no longer publish a result.
    if (activeRun !== generation || err instanceof SupersededReconcile) return state
    logger.error('local dev reconcile threw', err)
    setState({
      phase: 'attention',
      reason: 'workspace',
      detail: err instanceof Error ? err.message : String(err)
    })
    return state
  } finally {
    // Only if nothing newer has claimed it: `reconcile` serializes runs, but a
    // future caller that does not must not have its generation retired here.
    if (activeRun === generation) activeRun = null
  }
}

async function reconcileOnce(
  userId: string,
  force: boolean,
  generation: number
): Promise<LocalDevState> {
  // Whether Repair should reinstall the toolchain, decided *before* the first
  // `setState` overwrites the reason we are here.
  //
  // Repair is one button for every failure, and reinstalling uv, a Python and
  // the cinna-cli dependency tree takes minutes. Doing that because an account
  // token expired overnight would turn a two-second fix into a coffee break, so
  // the heavy path is reserved for the failure that is actually about the
  // tools. Everything else Repair does — look the server up again, re-check the
  // token, re-read the workspace — happens either way.
  const reinstallToolchain = force && state.phase === 'attention' && state.reason === 'toolchain'
  mismatchOwner = null

  const user = userRepo.get(userId)
  if (!user || user.type !== 'cinna_user' || !user.cinnaServerUrl) {
    // Not an error: a local profile simply has no Cinna server to develop
    // against, and saying "unsupported" would imply this one could not.
    setState({ phase: 'idle' })
    return state
  }

  // Discovery is cached for the session, which is right for a check that runs on
  // every activation — but wrong for Repair, whose whole point is "look again".
  // A server that has just started offering local development, or bumped a
  // pinned version, is exactly what the user is pressing the button about.
  if (force) {
    clearEndpointCache()
    // Repair may install a different cinna-cli, and a cached answer for the
    // previous one is wrong in exactly the case that matters.
    clearCliCapabilityCache()
  }

  let localDev: CinnaLocalDev | undefined
  try {
    localDev = (await discoverCinnaEndpoints(user.cinnaServerUrl)).local_dev
    assertCurrentRun(generation)
  } catch (err) {
    assertCurrentRun(generation)
    setState({
      phase: 'attention',
      reason: 'network',
      detail: err instanceof Error ? err.message : String(err)
    })
    return state
  }

  if (!localDev?.cinna_cli_version || !localDev.mutagen_version) {
    setState({ phase: 'unsupported', reason: 'server' })
    return state
  }

  const host = new URL(user.cinnaServerUrl).host
  const consent = readConsent()[host]
  // From here on there is real work to describe, so the checklist starts.
  // Before this point — no Cinna user, no `local_dev` block — there is nothing
  // to tick off and an empty list is the honest answer.
  resetTasks()
  if (!force) {
    // Never asked, or asked and declined. Both stop here; they are different
    // states because Settings offers different things for them.
    if (consent === undefined) {
      setState({ phase: 'consent', host })
      return state
    }
    if (consent === false) {
      setState({ phase: 'declined', host })
      return state
    }
  } else if (consent !== true) {
    // `force` reaches here only from Repair or Settings' "Set up" — the user
    // pressing a button that says what it will do. That *is* the consent, so
    // record it; otherwise pressing it would loop straight back to the prompt.
    writeConsent({ ...readConsent(), [host]: true })
  }

  const pins: ToolchainPins = {
    cinnaCliVersion: localDev.cinna_cli_version,
    mutagenVersion: localDev.mutagen_version
  }

  // Started here, awaited at the end: it shares the wait with the toolchain
  // install and the workspace creation rather than adding to it.
  const engine = prefetchEngine(generation)

  let cliVersion: string
  let env: NodeJS.ProcessEnv
  try {
    setState({
      phase: 'installing',
      step: 'Checking the local development toolchain…',
      percent: overall(0)
    })
    const onToolchainProgress = progressFor(generation)
    const result = reinstallToolchain
      ? await toolchain.repair(pins, onToolchainProgress)
      : await toolchain.ensure(pins, onToolchainProgress)
    assertCurrentRun(generation)
    cliVersion = result.cliVersion
    // Whatever the individual reports said, the three tools are installed once
    // this returns — belt and braces for a toolchain path that skipped work
    // without narrating it.
    for (const id of ['uv', 'mutagen', 'cinna-cli'] as const) markDone(id)
    // The version is the useful detail on that row once it is installed —
    // "which cinna-cli am I actually running" is the first thing anyone asks
    // when the behaviour surprises them.
    tasks = tasks.map((task) => (task.id === 'cinna-cli' ? { ...task, detail: cliVersion } : task))
    env = await toolchain.toolchainEnv(pins)
    assertCurrentRun(generation)
  } catch (err) {
    assertCurrentRun(generation)
    const failure =
      err instanceof ToolchainError
        ? fromToolchainError(err)
        : {
            phase: 'attention' as const,
            reason: 'toolchain' as const,
            detail: err instanceof Error ? err.message : String(err)
          }
    markFailed(
      failure.phase === 'attention' ? failure.detail : 'Failed.',
      err instanceof ToolchainError ? taskForTool(err.tool) : undefined
    )
    setState(failure)
    return state
  }

  const cinnaBin = toolchain.paths(pins).cinnaBin
  // Asked once per (binary, version), before the first real invocation: a
  // server may pin a cinna-cli older than the protocol this app prefers, and
  // handing that one `--json` fails it before it does anything.
  let caps: CliCapabilities
  try {
    caps = await probeCliCapabilities(cinnaBin, cliVersion, env)
    assertCurrentRun(generation)
  } catch (err) {
    assertCurrentRun(generation)
    const detail = err instanceof Error ? err.message : String(err)
    markFailed(detail, 'cinna-cli')
    setState({ phase: 'attention', reason: 'toolchain', detail })
    return state
  }

  // The role, asked up front. Core only lets `agent-developer` / `admin` mint a
  // setup token, but a workspace already on disk means no mint ever runs — so
  // without this an `agent-user` profile would reach `ready` in a builder's
  // workspace. Fail open: an older core without the route, a network blip or a
  // body we cannot read changes nothing, and the mint's own 403 still applies.
  let role: 'allowed' | 'denied' | 'unknown' = 'unknown'
  try {
    role = buildRoleFrom(
      await cinnaFetch<unknown>(userId, USERS_ME_PATH, { signal: AbortSignal.timeout(10_000) })
    )
  } catch (err) {
    logger.warn('could not read the account role; continuing', {
      error: err instanceof Error ? err.message : String(err)
    })
  }
  assertCurrentRun(generation)
  if (role === 'denied') {
    markFailed('Failed.', 'workspace')
    setState({ phase: 'unsupported', reason: 'role' })
    return state
  }

  // The agents home has to exist before its `Cloud/` can, and on macOS creating
  // it for the first time raises the Documents-folder prompt. `prepare` takes
  // that prompt asynchronously and records that the folder has been explained —
  // which it has: the consent screen that got us here names it. Without this,
  // `workspacePathFor` would reach `ensureHome` and be refused for want of an
  // explanation the user has already read.
  const home = await agentsHomeService.prepare(userId)
  assertCurrentRun(generation)
  if (home.access !== 'ready') {
    // `guarded` rather than the platform, and rather than assuming a refusal is
    // always TCC: a read-only or root-owned folder fails the same way on Linux,
    // where System Settings → Privacy & Security is not a place.
    const detail = home.guarded
      ? `macOS did not allow Cinna to create the agents folder at ${home.path}. Choose another folder under Settings → Local Agents, or allow it under System Settings → Privacy & Security → Files and Folders.`
      : `Cinna could not create the agents folder at ${home.path}. Choose another folder under Settings → Local Agents.`
    markFailed(detail, 'workspace')
    setState({ phase: 'attention', reason: 'workspace', detail })
    return state
  }

  // The account id names the folder. No token to read it from is the same
  // dead session the mint would report a moment later.
  const subject = await storedSubject(userId)
  assertCurrentRun(generation)
  if (!subject) {
    markFailed(SESSION_EXPIRED.detail, 'workspace')
    setState(SESSION_EXPIRED)
    return state
  }
  const currentEmail = user.username
  const workspacePath = workspacePathFor(userId, host, subject)

  // Only the `Cloud/` parent. cinna-cli creates the workspace directory itself
  // and refuses one that already holds a `.cinna/account.json`, so the split is
  // "the app owns the shape of the agents home, cinna-cli owns the workspace".
  // `ensureHome` does not make `Cloud/` — it is created on demand, here, the
  // first time a server needs one.
  try {
    await mkdir(dirname(workspacePath), { recursive: true })
    assertCurrentRun(generation)
  } catch (err) {
    assertCurrentRun(generation)
    const detail = `Could not create the agents folder: ${err instanceof Error ? err.message : String(err)}`
    // Through `markFailed` rather than straight to `setState`, like every other
    // stopping failure: it puts the reason on the workspace row and takes the
    // spinners off whatever was still running, which beside a red error would
    // read as "and those parts are fine".
    markFailed(detail, 'workspace')
    setState({ phase: 'attention', reason: 'workspace', detail })
    return state
  }

  // A shared `Cloud/<host>/` from before workspaces were per account goes to
  // its owner first, so the owner keeps their workspace rather than setting up
  // a second one. Only while this account has no workspace of its own.
  if (!(await isFile(accountConfigPath(workspacePath)))) {
    assertCurrentRun(generation)
    const stopped = await migrateLegacyWorkspace(
      subject, host, workspacePath, env, cinnaBin, caps, generation
    )
    assertCurrentRun(generation)
    if (stopped) {
      markFailed(stopped.phase === 'attention' ? stopped.detail : 'Failed.', 'workspace')
      setState(stopped)
      return state
    }
  }
  assertCurrentRun(generation)

  const hasAccount = await isFile(accountConfigPath(workspacePath))
  assertCurrentRun(generation)
  if (!hasAccount) {
    markActive('workspace', 'Creating…', 0)
    const created = await createWorkspace(userId, localDev, workspacePath, env, cinnaBin, caps, generation)
    assertCurrentRun(generation)
    if (created) {
      const failure = withAccounts(created, currentEmail)
      markFailed(failure.phase === 'attention' ? failure.detail : 'Failed.')
      setState(failure)
      return state
    }
  }

  markDone('workspace')
  markActive('token', 'Checking…')
  setState({
    phase: 'installing',
    step: 'Checking your account token…',
    percent: overall(WORKSPACE_TO)
  })
  let status = await readAccountStatus(workspacePath, env, cinnaBin, caps)
  assertCurrentRun(generation)
  if (status.exitCode !== EXIT_OK) {
    const failure = withAccounts(fromCliOutcome(status, 'Reading the workspace'), currentEmail)
    markFailed(failure.phase === 'attention' ? failure.detail : 'Failed.')
    setState(failure)
    return state
  }

  const parsed = status.result as unknown as AccountStatus | null
  if (parsed?.token === 'expired') {
    const refreshFailure = await refreshAccountToken(
      userId,
      localDev,
      workspacePath,
      env,
      cinnaBin,
      caps,
      generation
    )
    assertCurrentRun(generation)
    if (refreshFailure) {
      // Exit 11 here: the status before the refresh may already have named the owner.
      const named = accountOwnerOf(parsed)
      const foreign = named && named.id !== subject ? named : null
      if (foreign && refreshFailure.phase === 'attention' && refreshFailure.reason === 'account_mismatch') {
        mismatchOwner = { userId, workspacePath, ownerId: foreign.id }
      }
      // Exit 11 with no foreign owner named: cinna-cli ≤0.7.0 compares `sub` (a
      // token-row id in core), so it refuses even the rightful owner. This folder
      // is our own per-account one, so do not claim another account holds it.
      const refused = refreshFailure.phase === 'attention' && refreshFailure.reason === 'account_mismatch'
      const failure =
        refused && !foreign
          ? ({
              phase: 'attention',
              reason: 'account_mismatch',
              detail: `The account token in this workspace could not be refreshed. Reconnect sets the workspace up again for ${currentEmail}.`,
              currentEmail
            } as LocalDevState)
          : withAccounts(refreshFailure, currentEmail, foreign?.email)
      markFailed(failure.phase === 'attention' ? failure.detail : 'Failed.')
      setState(failure)
      return state
    }
    status = await readAccountStatus(workspacePath, env, cinnaBin, caps)
    assertCurrentRun(generation)
    if (status.exitCode !== EXIT_OK) {
      const readFailure = withAccounts(fromCliOutcome(status, 'Reading the workspace'), currentEmail)
      markFailed(readFailure.phase === 'attention' ? readFailure.detail : 'Failed.')
      setState(readFailure)
      return state
    }
  } else if (parsed?.token === 'unreachable') {
    // The workspace is fine; the server is not answering. Nothing to repair —
    // and calling this a workspace problem would send the user looking in the
    // wrong place.
    markFailed('Could not reach your Cinna server to check the account token.')
    setState({
      phase: 'attention',
      reason: 'network',
      detail: 'Could not reach your Cinna server to check the account token.'
    })
    return state
  }

  // Whose workspace this is, when cinna-cli is new enough to say. One that
  // belongs to another account is never `ready` — every `cinna` call in it would
  // run as that account while the build page names this one. Absent field:
  // identity unknown, and the per-account folder is the whole guarantee.
  const owner = accountOwnerOf(status.result)
  if (owner && owner.id !== subject) {
    mismatchOwner = { userId, workspacePath, ownerId: owner.id }
    const failure = withAccounts(
      { phase: 'attention', reason: 'account_mismatch', detail: '' },
      currentEmail,
      owner.email
    )
    logger.info('the account workspace belongs to another account', { workspacePath })
    markFailed(failure.phase === 'attention' ? failure.detail : 'Failed.', 'token')
    setState(failure)
    return state
  }

  // Best effort by design: a stale context package is a worse copy of the
  // platform docs, not a broken workspace, and failing readiness over it would
  // make an offline moment look like a setup failure.
  if ((status.result as unknown as AccountStatus | null)?.context_package?.state === 'behind') {
    const refreshed = await runCinnaCli({
      bin: cinnaBin,
      args: ['account', 'refresh-context', '--no-input', '--json'],
      logArgs: ['account', 'refresh-context', '--json'],
      env,
      cwd: workspacePath,
      timeoutMs: 5 * 60_000
    })
    assertCurrentRun(generation)
    if (refreshed.exitCode !== EXIT_OK) {
      logger.warn('context package refresh failed', { exitCode: refreshed.exitCode })
    }
  }

  // The last thing between a synced agent and a first turn, so `ready` waits
  // for it. It has usually finished long before this line; when it has not, the
  // engine row is the only one still moving and the bar says so.
  await engine
  assertCurrentRun(generation)

  markAllDone('Valid')
  setState({
    phase: 'ready',
    workspacePath,
    cliVersion,
    cinnaBinPath: cinnaBin,
    protocol: caps.json ? 'json' : 'legacy'
  })
  return state
}

export const localDevService = {
  /** Update shared managed tools; workspace setup and consent require their own action. */
  updateCli(userId: string, targetVersion: string): Promise<void> {
    selectProfile(userId)
    const profile = profileGeneration
    const assertProfile = (): void => {
      if (profileGeneration !== profile || profileUserId !== userId) {
        throw new Error('The active profile changed. Check the installed CLI version again.')
      }
    }
    return enqueueOperation(async () => {
      assertProfile()
      const user = userRepo.get(userId)
      if (user?.type !== 'cinna_user' || !user.cinnaServerUrl) {
        throw new Error('Connect a Cinna server before updating the managed CLI.')
      }
      clearEndpointCache()
      const localDev = (await discoverCinnaEndpoints(user.cinnaServerUrl)).local_dev
      assertProfile()
      if (localDev?.cinna_cli_version !== targetVersion || !localDev.mutagen_version) {
        throw new Error('The server’s required CLI version changed during the update. Check for updates again.')
      }
      const pins = { cinnaCliVersion: targetVersion, mutagenVersion: localDev.mutagen_version }
      const current = state
      const generation = ++runGeneration
      activeRun = generation
      try {
        if (current.phase === 'ready') {
          markActive('cinna-cli', 'Updating…', 0)
          setState({ phase: 'installing', step: 'Updating the managed Cinna CLI…' })
        }
        const result = await toolchain.ensure(pins)
        assertProfile()
        if (result.cliVersion !== targetVersion) {
          throw new Error(`The managed Cinna CLI reports ${result.cliVersion} after updating to ${targetVersion}.`)
        }
        const env = await toolchain.toolchainEnv(pins)
        assertProfile()
        const cinnaBin = toolchain.paths(pins).cinnaBin
        const caps = await probeCliCapabilities(cinnaBin, result.cliVersion, env, { fresh: true })
        assertProfile()
        if (current.phase === 'ready') {
          markDone('cinna-cli', result.cliVersion)
          setState({ ...current, cliVersion: result.cliVersion, cinnaBinPath: cinnaBin, protocol: caps.json ? 'json' : 'legacy' })
        }
      } catch (err) {
        assertProfile()
        if (current.phase === 'ready') {
          const detail = err instanceof Error ? err.message : String(err)
          markFailed(detail, err instanceof ToolchainError ? taskForTool(err.tool) : 'cinna-cli')
          setState(err instanceof ToolchainError ? fromToolchainError(err) : { phase: 'attention', reason: 'toolchain', detail })
        }
        throw err
      } finally {
        if (activeRun === generation) activeRun = null
      }
    })
  },

  /** Re-read the installed binary and its capabilities without reinstalling or changing consent. */
  async recheckCapabilities(userId: string): Promise<void> {
    const current = state
    const user = userRepo.get(userId)
    if (current.phase !== 'ready' || profileUserId !== userId || !user?.cinnaServerUrl) {
      throw new Error('Finish local development setup before checking CLI support.')
    }
    const localDev = (await discoverCinnaEndpoints(user.cinnaServerUrl)).local_dev
    if (!localDev) throw new Error('This server does not support local development.')
    const installed = await toolchain.installedCli()
    if (!installed?.version) throw new Error('Could not read the managed Cinna CLI version. Repair local development in Settings.')
    const env = await toolchain.toolchainEnv({ cinnaCliVersion: localDev.cinna_cli_version, mutagenVersion: localDev.mutagen_version })
    const caps = await probeCliCapabilities(installed.path, installed.version, env, { fresh: true })
    if (state !== current || profileUserId !== userId) throw new Error('Local development changed during the check. Try again.')
    setState({ ...current, cliVersion: installed.version, cinnaBinPath: installed.path, protocol: caps.json ? 'json' : 'legacy' })
  },

  /** Execution context for an explicitly requested agent development action. */
  async executionContext(userId: string) {
    const current = state
    const user = userRepo.get(userId)
    const subject = await storedSubject(userId)
    if (current.phase !== 'ready' || current.protocol !== 'json' || !user?.cinnaServerUrl || !subject ||
        current.workspacePath !== workspacePathFor(userId, new URL(user.cinnaServerUrl).host, subject)) {
      throw new Error(`Set up local development in Settings before developing this agent. ${cliWorkspaceRequirement(current.phase === 'ready' ? current.cliVersion : undefined)}`)
    }
    const localDev = (await discoverCinnaEndpoints(user.cinnaServerUrl)).local_dev
    if (!localDev?.cinna_cli_version || !localDev.mutagen_version) throw new Error('This server does not support local development.')
    const env = await toolchain.toolchainEnv({ cinnaCliVersion: localDev.cinna_cli_version, mutagenVersion: localDev.mutagen_version })
    if (state !== current) throw new Error('Local development changed. Try again once setup finishes.')
    return { state: current, env }
  },

  getState(): LocalDevState {
    return state
  },

  /**
   * Bring local development to its target state for `userId`.
   *
   * Concurrent calls for the same profile join the run already in flight —
   * activation, an OS resume and a Repair click can easily land together. A
   * different profile invalidates the old run and waits for it to drain: two
   * simultaneous `uv tool install`s into the same directory is not a race worth
   * having. `force` re-runs the installs and overrides a remembered decline;
   * it is what Repair and "Set up" pass.
   *
   * A `force` call while an ordinary run for the same profile is going joins that
   * run rather than starting a second one. That is deliberate: the case is a
   * user pressing Repair during a long download, and finishing the download is
   * what they want — restarting it would throw away the bytes already on disk
   * and look identical from the outside.
   */
  async reconcile(userId: string, force = false): Promise<LocalDevState> {
    selectProfile(userId)
    const profile = profileGeneration
    if (inFlight && inFlightProfileGeneration === profile) return inFlight
    const run = enqueueOperation(() => {
        // Capture before waiting: B queued behind A must not revive after C
        // or sign-out has superseded it. Downloads already running drain first.
        if (profileGeneration !== profile || profileUserId !== userId) return state
        return runReconcile(userId, force)
      }).finally(() => {
        if (inFlight === run) {
          inFlight = null
          inFlightProfileGeneration = null
        }
      })
    inFlight = run
    inFlightProfileGeneration = profile
    return run
  },

  /**
   * Record the consent answer for a host, then act on it.
   *
   * The wait matters. The answer now arrives from the connect screen, which
   * gives it moments after the account is activated — while the reconcile that
   * activation kicked off is very likely still running. That run read the
   * consent before this one wrote it, so joining it (which is what `reconcile`
   * does with a call already in flight) would return "still waiting for an
   * answer" and quietly drop the one just given. Letting it finish first costs
   * a discovery round trip and makes the accept always take effect.
   */
  async setConsent(userId: string, host: string, accepted: boolean): Promise<LocalDevState> {
    writeConsent({ ...readConsent(), [host]: accepted })
    logger.info('local dev consent recorded', { host, accepted })
    selectProfile(userId)
    const profile = profileGeneration
    if (inFlight) await inFlight.catch(() => undefined)
    if (profileGeneration !== profile || profileUserId !== userId) return state
    return this.reconcile(userId)
  },

  /**
   * Move the account workspace aside and set a fresh one up.
   *
   * The one failure Repair provably cannot clear. cinna-cli refuses a setup
   * token minted for account B inside a workspace that already belongs to
   * account A, and every Repair mints another token for B — which is why exit
   * `11` has its own attention reason and this has its own verb. cinna-cli's
   * own advice is to run `cinna account setup` in a new directory; this is that
   * advice, without the terminal.
   *
   * **Renamed, never deleted.** The old workspace holds a context package and
   * whatever else its owner put there, and an app that removes a folder from
   * the user's agents home to fix its own setup has chosen the wrong trade.
   * When cinna-cli named the owner and `<host>~<owner id>` is free, the folder
   * goes there, to its owner. Otherwise
   * `<host>~<sub>.old-<stamp>` lands beside the new one inside `Cloud/`, which the
   * agent scanner never walks — it only ever reads `Local/` — so nothing
   * adopts it and the user deletes it when they feel like it.
   *
   * Like `setConsent`, it waits for a reconcile already in flight rather than
   * racing it: that run is reading the very directory about to be renamed, and
   * may have a cinna-cli spawned with its cwd inside.
   */
  async reconnectWorkspace(userId: string): Promise<LocalDevState> {
    selectProfile(userId)
    const profile = profileGeneration
    // On the shared operation chain, not merely after whatever was in flight
    // when the click arrived. A reconcile started in the gap — a power resume,
    // an activation, the re-auth the button beside this one just finished —
    // would otherwise be spawning `cinna account status` with its cwd inside
    // the directory being renamed out from under it.
    const decision = await enqueueOperation(async (): Promise<'skip' | 'reconcile' | LocalDevState> => {
      if (profileGeneration !== profile || profileUserId !== userId) return 'skip'
      // Re-read, because the queue ahead of this can be a whole toolchain
      // install: the run that just drained may have reached `ready`, and
      // archiving a workspace that now works would throw away the thing the
      // user was trying to get back. Repair is the honest fallback.
      if (state.phase !== 'attention' || state.reason !== 'account_mismatch') return 'reconcile'
      const user = userRepo.get(userId)
      // `account_mismatch` implies a Cinna profile, so this means the row
      // changed underneath: nothing to reconnect and nothing to say about it.
      if (!user || user.type !== 'cinna_user' || !user.cinnaServerUrl) return 'skip'
      const subject = await storedSubject(userId)
      if (!subject) {
        setState(SESSION_EXPIRED)
        return state
      }
      try {
        const host = new URL(user.cinnaServerUrl).host
        const workspacePath = workspacePathFor(userId, host, subject)
        if (await isDirectory(workspacePath)) {
          // When cinna-cli named the owner, the folder goes to that account's
          // own folder — it is their workspace, and that is where their profile
          // will look for it — unless they already have one there.
          const owner = mismatchOwner?.userId === userId && mismatchOwner.workspacePath === workspacePath
            ? mismatchOwner.ownerId
            : null
          const theirs = owner ? join(dirname(workspacePath), accountWorkspaceDirName(host, owner)) : null
          if (theirs && theirs !== workspacePath && !(await pathExists(theirs))) {
            await rename(workspacePath, theirs)
            logger.info('moved a mismatched account workspace to its owner', { target: theirs })
          } else {
            // Two reconnects inside the same second would otherwise rename onto
            // an existing directory, which POSIX refuses once it is non-empty —
            // an `ENOTEMPTY` where the honest answer is "pick another name".
            const base = `${workspacePath}.old-${archiveStamp()}`
            let archived = base
            for (let n = 2; await isDirectory(archived); n += 1) archived = `${base}-${n}`
            await rename(workspacePath, archived)
            logger.info('moved a mismatched account workspace aside', { archived })
          }
          mismatchOwner = null
        }
        return 'reconcile'
      } catch (err) {
        // A locked or read-only folder is something the UI renders, not
        // something it catches — every other verb on this service answers with
        // a state, and the IPC surface promises callers exactly that. The
        // reason stays `account_mismatch` on purpose: it is still true, and it
        // is what keeps Reconnect on screen to press again once the folder is
        // free.
        setState({
          phase: 'attention',
          reason: 'account_mismatch',
          detail: `Could not move the old workspace aside: ${err instanceof Error ? err.message : String(err)}`
        })
        return state
      }
    })
    if (decision === 'skip') return state
    if (decision !== 'reconcile') return decision
    return this.reconcile(userId, true)
  },

  /** Forget the answer for a host, so the next reconcile asks again. */
  async resetConsent(userId: string, host: string): Promise<LocalDevState> {
    const next = readConsent()
    delete next[host]
    writeConsent(next)
    return this.reconcile(userId)
  },

  /** The consent answers, for the Settings screen. */
  consent(): Record<string, boolean> {
    return readConsent()
  },

  /** Reveal the account workspace in Finder / Explorer. */
  async openWorkspace(): Promise<{ ok: boolean }> {
    if (state.phase !== 'ready') return { ok: false }
    const error = await runtimeHost.shell.openPath(state.workspacePath)
    if (error) logger.warn('could not open the workspace folder', { error })
    return { ok: !error }
  },

  /**
   * Put the managed `cinna` on the user's own shell PATH, by symlinking it into
   * `~/.local/bin`.
   *
   * **Opt-in, never automatic.** The app's copy of cinna-cli exists so the
   * desktop can drive it; a developer's terminal is theirs, and silently
   * shadowing (or being shadowed by) a `cinna` they installed themselves is the
   * kind of surprise that costs an afternoon. Everything the desktop spawns
   * uses `toolchainEnv()` and is unaffected by this either way.
   *
   * An existing link that already points to the managed launcher is
   * refreshed — that is a version bump, and repointing it is the whole job. Any
   * other file at that path is left strictly alone and reported: it is
   * someone's real install.
   */
  async addToPath(): Promise<{ ok: boolean; path?: string; reason?: string }> {
    const installed = await toolchain.installedCli()
    if (!installed) return { ok: false, reason: 'The managed cinna-cli is not installed yet.' }
    const source = installed.path
    const targetDir = join(homedir(), '.local', 'bin')
    const target = join(targetDir, 'cinna')
    try {
      await mkdir(targetDir, { recursive: true })
      const existing = await lstat(target).catch(() => null)
      if (existing) {
        const managed =
          existing.isSymbolicLink() &&
          resolve(targetDir, await readlink(target)) === resolve(toolchain.root(), 'bin', 'cinna')
        if (!managed) {
          return {
            ok: false,
            reason: `Something else is already at ${target}. Remove it first if you want Cinna's copy there.`
          }
        }
        await unlink(target)
      }
      await symlink(source, target)
      logger.info('linked the managed cinna onto the user PATH')
      return { ok: true, path: target }
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) }
    }
  },

  /** Reset to `idle` on sign-out / profile switch, so no stale host is shown. */
  clear(): void {
    invalidateProfile()
  }
}
