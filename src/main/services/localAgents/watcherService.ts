import { publishEvent } from '../../host/events'
import { runtimeHost } from '../../host/runtimeHost'
/**
 * Folder watching — how an edit made outside the app reaches the agents list.
 *
 * Three parties write these folders (the desktop, an assistant, the agent
 * itself), so the app cannot assume the index it wrote is still true. One
 * debounced watcher per root notices a change, works out which agent it belongs
 * to, rescans just that agent, and pushes `local-agent:changed` to the renderer
 * the way `mcp:status-changed` and `agents:remote-sync-complete` do.
 *
 * ## What `fs.watch` actually gives us, and what is done about it
 *
 * `fs.watch` is the fastest thing available and the least reliable. Four
 * specific weaknesses, and the response to each:
 *
 * 1. **Atomic saves and renames.** Almost every editor writes `file.tmp` and
 *    renames it over the target, which replaces the inode. A watcher attached
 *    to a *file* dies at that moment. So nothing here ever watches a file —
 *    only directories, whose identity survives their contents being replaced.
 *    The rename shows up as a `rename` event on the parent, which is exactly
 *    the signal wanted.
 * 2. **Missing and ambiguous event paths.** The `filename` argument is optional
 *    by contract, absent on some platforms, and on macOS can arrive
 *    Unicode-decomposed. Any event whose path cannot be mapped to a specific
 *    agent falls back to rescanning the whole root, so a lost path costs a
 *    little work rather than a stale list.
 * 3. **Recursive watching is not portable.** `{ recursive: true }` is macOS and
 *    Windows only; on Linux it throws `ERR_FEATURE_UNAVAILABLE_ON_PLATFORM`.
 *    The recursive watcher is attempted first and, when it is refused, a
 *    per-directory fallback is used: one watcher on `Local/` plus one per agent
 *    folder, re-armed after each scan so a newly created agent is covered.
 * 4. **Watchers die silently.** A watched directory that is deleted, renamed or
 *    unmounted emits `error` (or simply stops). Every watcher carries an error
 *    handler that closes it and re-arms once, with a delay — so an unmounted
 *    volume that comes back is picked up without a restart, and a permanently
 *    gone folder stops after one retry instead of looping.
 *
 * Two things it deliberately does **not** act on: `app-data/`, which the agent
 * itself writes constantly (a status refresh mid-turn would otherwise loop the
 * scanner), and anything while a turn holds the per-agent lock — the rescan is
 * deferred to `turnLock.whenFree` instead, so the index is rebuilt from a
 * settled folder rather than a half-written one.
 *
 * **Both** rescan branches defer, not just the per-agent one. A whole-root scan
 * touches every agent in the root, so running it mid-turn is the same hazard at
 * a larger scale — and it is the branch an unattributable event falls back to,
 * so a per-agent-only guard could be sidestepped by a platform that simply did
 * not name the file that changed.
 *
 * "Does not act on" is load-bearing and is why {@link classifyEvent} returns a
 * three-way result rather than a nullable path. `ignore`, `root` and `agent` are
 * three different instructions; folding the first two together made every write
 * under `app-data/` schedule a full walk, parse and re-index of every agent in
 * the root — the most expensive response available, on the one directory the
 * paragraph above says is not watched.
 *
 * Watchers are process-lifetime resources: `stopAll()` runs on `will-quit`, and
 * removing a root closes its watcher immediately.
 */

import { readdirSync, statSync, watch, type FSWatcher } from 'node:fs'
import { dirname, join, sep } from 'node:path'
import type { AgentRootRow } from '../../db/agentRoots'
import { createLogger } from '../../logger/logger'
import {
  AGENTS_SUBDIR,
  BARE_AGENT_INSTRUCTION_FILES,
  BARE_AGENT_MAX_DEPTH,
  BARE_AGENT_README_FILE,
  LOCAL_AGENT_CHANGED_CHANNEL,
  type LocalAgentChangedPayload
} from '../../../shared/localAgents'
import { MANIFEST_FILE } from '../../../shared/kit/manifest'
import { discoverBareAgents, KIT_WORKSHOP_DIR } from './externalScan'
import { isWithin } from './pathRules'
import { turnLock } from './turnLock'
import { HANDOVERS_DIR } from '../../../shared/handovers'
import { FOLDER_TASKS_DIR } from '../../../shared/folderTasks'
import { isSecureAgentsName } from '../../../shared/vault/types'

const logger = createLogger('local-agent-watch')

/**
 * How long to wait after the last event before acting. Long enough to collapse
 * the burst a multi-file save produces, short enough that the list feels live.
 */
const DEBOUNCE_MS = 400

/** Delay before re-arming a watcher that errored, so a dead path cannot spin. */
const REARM_DELAY_MS = 2_000

/** Directory whose churn is the agent's own runtime noise, never a definition. */
const IGNORED_SEGMENT = 'app-data'

/**
 * The kit's `artifacts/` role (contract 1.13.0): what the agent builds to
 * publish, written while a turn runs like `app-data/`. Ignored only as the
 * agent's top-level folder — a `docs/artifacts/` is the agent's definition.
 */
const ARTIFACTS_DIR = 'artifacts'

/**
 * Sub-directories the per-directory fallback watches in addition to the agent
 * root. Without recursion a change one level down is invisible, and both of
 * these change readiness:
 *
 * * `docs/` holds the three prompt documents the page edits.
 * * `credentials/` holds `.env`, whose contents flip an agent between
 *   `credentials_needed` and `ok` — the transition the composer's notice panel
 *   exists to show. Only key *names* are ever read from it (Invariant 4); the watcher
 *   reacts to the file changing, never to what is in it.
 * * `skills/` holds the agent's own skills, which the Addons tab lists. A
 *   skill is a folder, so `skills/` itself sees one appear or go, and each
 *   `skills/<name>/` is watched too ({@link SKILLS_SUBDIR}) — that is where its
 *   `SKILL.md` is edited.
 */
const WATCHED_SUBDIRS = ['docs', 'credentials', 'skills'] as const

/** The one watched sub-directory whose own sub-directories are watched as well. */
const SKILLS_SUBDIR = 'skills'

/**
 * The two path segments that make a dot-directory ours. `.cinna/handovers/` is
 * the folder's inbox (`drafts/file_handovers` §3.2) and the one thing under a
 * dot-entry this watcher acts on; `.cinna/` alone is not enough, because
 * `localDevService` writes an unrelated `.cinna/account.json` in a workspace.
 */
const [CINNA_DIR, HANDOVERS_SUBDIR] = HANDOVERS_DIR.split('/')
/** `.cinna/tasks/` — the folder's task queue (`shared/folderTasks.ts`); the same pair rule. */
const TASKS_SUBDIR = FOLDER_TASKS_DIR.split('/')[1]

interface RootWatch {
  root: AgentRootRow
  watchers: FSWatcher[]
  /** Agent directories with a rescan pending, or `null` for "the whole root". */
  pending: Set<string>
  pendingWholeRoot: boolean
  /**
   * Agent directories whose handovers need a look. A set of its own because
   * these are not rescans and must not be collapsed into one: a whole-root
   * rescan answers every `pending` entry, and it answers none of these.
   */
  pendingHandovers: Set<string>
  /** A task file moved somewhere in this root: one sync refresh, whichever agent. */
  pendingTasks: boolean
  /** The last agent folder that event named, for the callback's log line. */
  pendingTasksDir: string | null
  timer: NodeJS.Timeout | null
  /**
   * True when one recursive handle covers the whole root. The per-directory
   * fallback needs re-arming as agents come and go; a recursive watcher does
   * not, and tracking it explicitly beats inferring it from the handle count
   * (a root with no agents yet has exactly one fallback handle too).
   */
  recursive: boolean
  /** One re-arm attempt per watcher generation; cleared by a successful scan. */
  rearmed: boolean
  closed: boolean
}

/** What the watcher calls when a change has settled. Injected, so this module
 *  never imports the scanner and the two cannot form a cycle. */
export interface WatcherDeps {
  /** Rescan one agent folder and update its index row. */
  rescanAgent: (root: AgentRootRow, agentDir: string) => void
  /** Rescan the whole root. */
  rescanRoot: (root: AgentRootRow) => void
  /** The `agents` row id for a folder, so the push names the agent. */
  agentIdForPath: (agentDir: string) => string | null
  /** Every indexed agent of a root, so a root rescan can wait for their turns. */
  agentIdsForRoot: (root: AgentRootRow) => string[]
  /**
   * Which weak folders of an external root stay agents whatever appears below
   * them — the scanner's `knownBareAgentFilter`, so the fallback watch set is
   * built from the same agents the scan indexes. Optional only so a test can
   * configure the watcher without a database.
   */
  keepBareAgent?: (root: AgentRootRow) => (absPath: string) => boolean
  /**
   * Something changed under `<agentDir>/.cinna/handovers/`. Optional: a test
   * (and the kit-only path) can configure the watcher without it.
   */
  onHandover?: (root: AgentRootRow, agentDir: string) => void
  /**
   * Something changed under `<agentDir>/.cinna/tasks/`. The folder adapter's
   * pull reads it; this only asks for that pull now rather than in five
   * seconds. Optional, as `onHandover` is.
   */
  onTasks?: (root: AgentRootRow, agentDir: string) => void
}

const watches = new Map<string, RootWatch>()
let deps: WatcherDeps | null = null

/**
 * Called with an agent's id whenever something under its `credentials/` changed, and once for
 * every agent of a root when the root starts being watched. Credentials Lock auto-protection
 * listens (registered by `hub/core.ts`, so this module imports nothing of it). Not debounced
 * here: the listener waits for the file to hold still itself. A listener that throws is logged.
 */
type CredentialsDirListener = (agentId: string) => void
const credentialsListeners: CredentialsDirListener[] = []
const CREDENTIALS_SEGMENT = 'credentials'

function notifyCredentials(agentId: string): void {
  for (const listener of credentialsListeners) {
    try {
      listener(agentId)
    } catch (err) {
      logger.error('a credentials listener failed', { agentId, error: err })
    }
  }
}

/**
 * The agent folder an event under `<agent>/credentials/` belongs to, or null. `dir` is the
 * directory the watcher is on (a recursive watcher names the file relative to it, a
 * per-directory one by its bare name), so the path is rebuilt from there rather than from
 * the root, and the agent is the folder holding the first `credentials` segment below the root.
 */
export function credentialsAgentDir(rootPath: string, dir: string, filename: string | null): string | null {
  if (!filename) return null
  const full = join(dir, filename.replace(/\\/g, sep))
  if (!isWithin(rootPath, full)) return null
  const rel = full.slice(rootPath.length).split(sep).filter((s) => s !== '' && s !== '.')
  const at = rel.indexOf(CREDENTIALS_SEGMENT)
  if (at < 0) return null
  return join(rootPath, ...rel.slice(0, at))
}

function credentialsEvent(state: RootWatch, dir: string, filename: string | null): void {
  if (!deps || credentialsListeners.length === 0) return
  const agentDir = credentialsAgentDir(state.root.path, dir, filename)
  if (!agentDir) return
  const agentId = deps.agentIdForPath(agentDir)
  if (agentId) notifyCredentials(agentId)
}
let quitHookInstalled = false

/** Push a change to the renderer. Mirrors `notifyRemoteSyncComplete`. */
function broadcast(payload: LocalAgentChangedPayload): void {
  publishEvent(LOCAL_AGENT_CHANGED_CHANNEL, payload)
}

/**
 * What a watch event means. Three genuinely different answers, and collapsing
 * them loses the distinction that matters most: `ignore` and `root` are not the
 * same instruction, and treating both as "rescan everything" makes the one
 * directory this service deliberately does not watch trigger the single most
 * expensive response it has.
 */
export type WatchTarget =
  /** Nothing to do. The agent's own runtime churn, or bookkeeping. */
  | { kind: 'ignore' }
  /** The root's membership may have changed, or the event was unattributable. */
  | { kind: 'root' }
  /** One agent's definition may have changed. */
  | { kind: 'agent'; dir: string }
  /**
   * Something happened under a bare agent's `.cinna/handovers/` — a brief
   * arrived, or a report was written. Not a change to what the agent *is*, so
   * it rescans nothing; it asks `handoverService` to look at that one folder
   * now instead of waiting for the minute scan.
   */
  | { kind: 'handover'; agentDir: string }
  /**
   * Something happened under a bare agent's `.cinna/tasks/` — a task file
   * written, renamed or deleted, or `_board.yaml` edited. Rescans nothing; it
   * asks the task sync for a pass now.
   */
  | { kind: 'tasks'; agentDir: string }

/**
 * Classify an event path. Exported because it is the rule that decides what a
 * watch event *means*, and that rule is worth testing without a filesystem race.
 */
export function classifyEvent(rootPath: string, filename: string | null): WatchTarget {
  // No filename: the platform did not tell us what changed (it is optional by
  // contract). A whole-root rescan is the safe fallback — costly, but the
  // alternative is missing a change entirely.
  if (!filename) return { kind: 'root' }

  // A recursive watcher reports paths relative to the watched directory; a
  // per-directory one reports a bare name. Both are handled by taking the first
  // segment.
  const normalized = filename.replace(/\\/g, sep)
  const segments = normalized.split(sep).filter((s) => s !== '' && s !== '.')
  if (segments.length === 0) return { kind: 'root' }

  const [slug, ...rest] = segments
  // Dot-entries: the scaffolder's staging directory, editor bookkeeping,
  // `.DS_Store`. None of them is an agent.
  if (slug.startsWith('.')) return { kind: 'ignore' }
  // `SecureAgents/` is Agent Vault's (disk images); never an agent, never scanned.
  if (segments.some(isSecureAgentsName)) return { kind: 'ignore' }

  // `app-data/` is the agent's own runtime storage — `update_status.py` and
  // `desktop.json` churn there constantly while a turn runs. Scanning on that
  // churn is precisely the scanner loop this service exists to avoid, so it is
  // dropped outright rather than downgraded to a root rescan.
  if (rest.includes(IGNORED_SEGMENT)) return { kind: 'ignore' }
  if (rest[0] === ARTIFACTS_DIR) return { kind: 'ignore' }

  // A bare slug is the agent folder itself appearing or disappearing — that
  // changes the root's membership, and only a root scan can insert or prune.
  if (rest.length === 0) return { kind: 'root' }

  return { kind: 'agent', dir: join(rootPath, AGENTS_SUBDIR, slug) }
}

/**
 * Basenames whose change rescans an external root: what an agent is (its
 * instructions or README), and the manifest whose presence decides whether the
 * weak instruction names count in that folder.
 *
 * Lower-cased, and compared lower-cased: on a case-insensitive disk (macOS by
 * default) a `claude.md` *is* the folder's `CLAUDE.md` to the scan, so an edit
 * to it has to rescan too. On a case-sensitive disk the same match costs a
 * rescan that finds nothing new, which is harmless.
 */
const EXTERNAL_ROOT_FILES: ReadonlySet<string> = new Set<string>(
  [...BARE_AGENT_INSTRUCTION_FILES, BARE_AGENT_README_FILE, MANIFEST_FILE].map((name) =>
    name.toLowerCase()
  )
)

/**
 * The agent-relative segments before `.cinna/handovers`, or null when this path
 * is not inside one.
 *
 * Matched on the *pair* rather than on `.cinna` alone: `.cinna/account.json` in
 * a local-dev workspace is not a handover, and neither is anything else that
 * might land in that directory later. Returns the (possibly empty) prefix, so
 * an empty array means the root is itself the agent.
 */
function handoverSegments(segments: string[]): string[] | null {
  return cinnaSegments(segments, HANDOVERS_SUBDIR)
}

/** The same, before `.cinna/tasks` — matched on the pair for the same reason. */
function tasksSegments(segments: string[]): string[] | null {
  return cinnaSegments(segments, TASKS_SUBDIR)
}

function cinnaSegments(segments: string[], subdir: string): string[] | null {
  const index = segments.findIndex(
    (segment, at) => segment === CINNA_DIR && segments[at + 1] === subdir
  )
  return index === -1 ? null : segments.slice(0, index)
}

/**
 * Classify an event under an **external** root.
 *
 * A separate rule because an external root is not kit-shaped: there is no
 * `Local/`, agents sit at any depth up to {@link BARE_AGENT_MAX_DEPTH}, and the
 * tree around them is the user's ordinary working directory — a `.venv`, a
 * `data/` an agent writes to on every run, a `node_modules`. A recursive watch
 * over that reports constant churn, and the kit classifier would turn most of
 * it into a whole-root rescan.
 *
 * So the filter is inverted: **only what can change the agents list is acted
 * on.** That is the files that say what an agent *is* — `AGENT.md`,
 * `AGENTS.md`, `CLAUDE.md` or a `README.md` — plus the two kit markers that
 * decide whether the weak instruction names count (a `cinna-agent.json`, or a
 * path ending in `.cinna-kit`, checked before dot-entries are ignored); and a
 * directory appearing or disappearing within the scan depth (which agents there
 * *are*). Everything else is ignored outright.
 *
 * The answer is always a whole-root rescan rather than a per-agent one. A bare
 * agent's id is derived from its path by the walk, not read out of a file, so
 * there is no way to attribute an event to an agent without redoing the walk —
 * which is the scan. And the scan is idempotent and non-destructive, which is
 * what makes "rescan everything" a safe answer rather than a lazy one.
 */
export function classifyExternalEvent(rootPath: string, filename: string | null): WatchTarget {
  if (!filename) return { kind: 'root' }

  const normalized = filename.replace(/\\/g, sep)
  const segments = normalized.split(sep).filter((s) => s !== '' && s !== '.')
  if (segments.length === 0) return { kind: 'root' }
  // `SecureAgents/` is Agent Vault's (disk images); never an agent, never scanned.
  if (segments.some(isSecureAgentsName)) return { kind: 'ignore' }
  const last = segments[segments.length - 1]
  // A `.cinna-kit` appearing or going decides whether that folder's `AGENTS.md`
  // and `CLAUDE.md` count, so it is the one dot-entry acted on — and only as
  // the last segment, never for what is written inside it.
  if (last === KIT_WORKSHOP_DIR) return { kind: 'root' }

  // **Before the dot-segment rule**, which would otherwise drop every handover
  // path: `.cinna/handovers/` is the one dot-directory in a project folder that
  // is ours, and its whole purpose is to be written into from outside. The
  // agent folder is whatever comes before `.cinna`, which is the root itself
  // when the root *is* the agent (`segments` starting at `.cinna`).
  const handover = handoverSegments(segments)
  if (handover) return { kind: 'handover', agentDir: join(rootPath, ...handover) }
  const tasks = tasksSegments(segments)
  if (tasks) return { kind: 'tasks', agentDir: join(rootPath, ...tasks) }
  // A dot-entry anywhere on the path: `.git` writing an index, `.venv`, an
  // editor's bookkeeping. `.git` alone would otherwise fire on every command
  // the update check runs.
  if (segments.some((segment) => segment.startsWith('.'))) return { kind: 'ignore' }

  if (EXTERNAL_ROOT_FILES.has(last.toLowerCase())) return { kind: 'root' }
  if (segments.length > BARE_AGENT_MAX_DEPTH) return { kind: 'ignore' }

  // Within the walk's reach, a **directory** appearing or disappearing changes
  // which agents there are; a file at the same depth cannot. The two are told
  // apart by a stat rather than assumed, because assuming made this branch fire
  // for every ordinary file an agent writes: `notes.md` at the root of an
  // adopted single-agent folder, or `out/result.json` one level down, each cost
  // a full walk, one state read per agent, a DB transaction and a renderer
  // refetch that replaced an identical list — invisible, and therefore never
  // attributed to anything.
  //
  // A path that cannot be stat'd rescans. That is the *removed* directory,
  // which is the case this branch exists for and the one that cannot be
  // inspected: erring towards a rescan there is erring towards a scan that is
  // idempotent and non-destructive by design.
  try {
    return statSync(join(rootPath, ...segments)).isDirectory()
      ? { kind: 'root' }
      : { kind: 'ignore' }
  } catch {
    return { kind: 'root' }
  }
}

/** The classifier this root's kind uses. */
function classifierFor(root: AgentRootRow): (rootPath: string, name: string | null) => WatchTarget {
  return root.kind === 'external' ? classifyExternalEvent : classifyEvent
}

function flush(state: RootWatch): void {
  state.timer = null
  if (state.closed || !deps) return

  const whole = state.pendingWholeRoot
  const dirs = [...state.pending]
  const handoverDirs = [...state.pendingHandovers]
  const tasksDir = state.pendingTasks ? state.pendingTasksDir : null
  state.pendingWholeRoot = false
  state.pending.clear()
  state.pendingHandovers.clear()
  state.pendingTasks = false
  state.pendingTasksDir = null

  // One refresh for any number of task-file events in this window: the pull
  // reads every folder anyway, and its stamp cache skips what did not move.
  if (tasksDir !== null) {
    try {
      deps.onTasks?.(state.root, tasksDir)
    } catch (err) {
      logger.error('a task sync after a watch event failed', { rootId: state.root.id, error: err })
    }
  }

  // **Not deferred through `turnLock.whenFree`, and not skipped when a whole-
  // root rescan is pending either.** The turn holding the lock is very often
  // the thing that just wrote `report.md`; waiting for it to finish would delay
  // exactly the event that says how it is going. Nothing here reads the agent's
  // definition, so there is no half-written folder to misread — the scan parses
  // two files and reconciles a table row.
  for (const agentDir of handoverDirs) {
    try {
      deps.onHandover?.(state.root, agentDir)
    } catch (err) {
      logger.error('a handover scan after a watch event failed', {
        rootId: state.root.id,
        error: err
      })
    }
  }

  if (whole) {
    runWholeRootRescan(state)
    return
  }

  for (const agentDir of dirs) {
    const agentId = deps.agentIdForPath(agentDir)
    const run = (): void => {
      if (state.closed || !deps) return
      try {
        deps.rescanAgent(state.root, agentDir)
        state.rearmed = false
        broadcast({ rootId: state.root.id, agentId, reason: 'watch' })
      } catch (err) {
        logger.error('agent rescan after a watch event failed', {
          rootId: state.root.id,
          error: err
        })
      }
    }
    // Never rebuild the index from a folder a turn is still writing.
    if (agentId && turnLock.isLocked(agentId)) {
      logger.debug('deferring a rescan until the turn finishes', { agentId })
      turnLock.whenFree(agentId, run)
    } else {
      run()
    }
  }
}

/**
 * Rescan a whole root, but never while a turn is streaming into one of its
 * agents.
 *
 * A root rescan walks, parses, validates and re-indexes *every* agent in the
 * root, so running it mid-turn reads folders an agent is still writing — the
 * same hazard the per-agent branch defers for, multiplied by the number of
 * agents. It is also the branch an unattributable event lands on, so without
 * this the deferral could be bypassed by nothing more than a platform that
 * declined to name the file that changed.
 *
 * Waiting on the first held lock and re-checking on release handles several
 * concurrent turns without tracking them: each release re-evaluates, and the
 * scan runs when the last one is gone.
 */
function runWholeRootRescan(state: RootWatch): void {
  if (state.closed || !deps) return

  const locked = deps.agentIdsForRoot(state.root).filter((id) => turnLock.isLocked(id))
  if (locked.length > 0) {
    logger.debug('deferring a root rescan until the turns finish', {
      rootId: state.root.id,
      lockedCount: locked.length
    })
    turnLock.whenFree(locked[0], () => runWholeRootRescan(state))
    return
  }

  try {
    deps.rescanRoot(state.root)
    // The root read cleanly, so this generation of watchers is healthy again
    // and has earned another re-arm if it later dies.
    state.rearmed = false
    broadcast({ rootId: state.root.id, agentId: null, reason: 'watch' })
  } catch (err) {
    logger.error('root rescan after a watch event failed', { rootId: state.root.id, error: err })
  }
  // The agent set may have changed, so the per-directory fallback needs new
  // handles. A recursive watcher already covers them.
  if (!state.closed) armFallbackWatchers(state)
}

function schedule(state: RootWatch, target: WatchTarget): void {
  if (state.closed || target.kind === 'ignore') return
  if (target.kind === 'root') state.pendingWholeRoot = true
  else if (target.kind === 'handover') state.pendingHandovers.add(target.agentDir)
  else if (target.kind === 'tasks') {
    state.pendingTasks = true
    state.pendingTasksDir = target.agentDir
  }
  else state.pending.add(target.dir)
  if (state.timer) clearTimeout(state.timer)
  state.timer = setTimeout(() => flush(state), DEBOUNCE_MS)
}

function closeWatchers(state: RootWatch): void {
  for (const watcher of state.watchers) {
    try {
      watcher.close()
    } catch {
      /* already closed, or the handle is gone with its directory */
    }
  }
  state.watchers = []
}

/**
 * Re-arm after a watcher error. Once per generation: a directory that is really
 * gone must not produce an endless retry loop, while an unmounted volume that
 * comes back is picked up on its own.
 */
function rearm(state: RootWatch): void {
  if (state.closed || state.rearmed) return
  state.rearmed = true
  closeWatchers(state)
  setTimeout(() => {
    if (state.closed) return
    logger.info('re-arming the folder watcher', { rootId: state.root.id })
    armWatchers(state)
    // A watcher that died may have missed events; assume the worst.
    schedule(state, { kind: 'root' })
  }, REARM_DELAY_MS)
}

function addWatcher(state: RootWatch, dir: string, recursive: boolean): boolean {
  try {
    const watcher = watch(dir, { recursive, persistent: false }, (_event, filename) => {
      const name = filename ? String(filename) : null
      schedule(state, classifierFor(state.root)(state.root.path, name))
      credentialsEvent(state, dir, name)
    })
    watcher.on('error', (err) => {
      logger.warn('a folder watcher errored', {
        rootId: state.root.id,
        error: err instanceof Error ? err.message : String(err)
      })
      rearm(state)
    })
    state.watchers.push(watcher)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code !== 'ENOENT' && code !== 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM') {
      logger.warn('could not watch a directory', { rootId: state.root.id, code })
    }
    return false
  }
}

/**
 * One watcher per directory — the Linux path, and the fallback anywhere the
 * recursive watcher is refused. Rebuilt from scratch each time the agent set may
 * have changed, so a newly scaffolded folder is covered without restarting the
 * app; stale handles are closed first rather than accumulating.
 */
function armFallbackWatchers(state: RootWatch): void {
  if (state.closed || state.recursive) return
  closeWatchers(state)
  if (state.root.kind === 'external') {
    if (!addWatcher(state, state.root.path, false)) return
    for (const dir of externalFallbackDirs(
      state.root.path,
      discoverBareAgents(state.root.path, undefined, {
        keep: deps?.keepBareAgent?.(state.root)
      }).found.map((folder) => folder.path)
    )) {
      addWatcher(state, dir, false)
    }
    return
  }
  const agentsDir = join(state.root.path, AGENTS_SUBDIR)
  if (!addWatcher(state, agentsDir, false)) return
  for (const agentDir of listAgentDirsSafely(agentsDir)) {
    addWatcher(state, agentDir, false)
    for (const sub of WATCHED_SUBDIRS) {
      addWatcher(state, join(agentDir, sub), false)
    }
    for (const skillDir of listAgentDirsSafely(join(agentDir, SKILLS_SUBDIR))) {
      addWatcher(state, skillDir, false)
    }
  }
}

/**
 * Which directories the non-recursive fallback watches under an external root,
 * besides the root itself.
 *
 * Every agent folder the walk found, and each agent's parent — the parent is
 * what notices a *new* agent folder appearing beside its siblings.
 *
 * **Nothing above the root, ever.** When the root *is* the agent — a single
 * adopted folder — that agent's parent is the directory *containing* the
 * registered root, which nothing else in this feature is allowed to touch: the
 * path guard, the scanner and `openInService` all draw the line at "at or under
 * a registered root".
 *
 * Worse than the scope breach is what the events would then mean. `fs.watch`
 * names a file relative to the directory it is watching, and the callback
 * classifies against the *root's* path — a different directory for such a
 * watcher — so a sibling project's file would arrive as if it were a path
 * inside the root, and `classifyExternalEvent` would stat it against the wrong
 * base. A build in an unrelated checkout next door would rescan this root.
 *
 * Dropping it costs nothing: the root has its own watcher, and a new sibling of
 * a single adopted folder is not an agent of that root — the walk starts at the
 * root and stops there.
 *
 * Pure, so the rule can be asserted without arming a real watcher on a platform
 * where the recursive one would have attached instead.
 */
export function externalFallbackDirs(rootPath: string, agentDirs: readonly string[]): string[] {
  const dirs = new Set<string>()
  const parents = new Set<string>()
  for (const agentDir of agentDirs) {
    if (!isWithin(rootPath, agentDir)) continue
    if (agentDir !== rootPath) dirs.add(agentDir)
    parents.add(dirname(agentDir))
  }
  for (const parent of parents) {
    if (parent !== rootPath && isWithin(rootPath, parent)) dirs.add(parent)
  }
  return [...dirs]
}

function listAgentDirsSafely(agentsDir: string): string[] {
  try {
    return readdirSync(agentsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .map((entry) => join(agentsDir, entry.name))
  } catch {
    return []
  }
}

function armWatchers(state: RootWatch): void {
  // An external root has no `Local/`; its agents are wherever an instructions file is,
  // so the whole root is what has to be watched.
  const agentsDir =
    state.root.kind === 'external' ? state.root.path : join(state.root.path, AGENTS_SUBDIR)
  state.recursive = false
  if (addWatcher(state, agentsDir, true)) {
    state.recursive = true
    logger.debug('watching a root recursively', { rootId: state.root.id })
    return
  }
  armFallbackWatchers(state)
  if (state.watchers.length === 0) {
    logger.warn('no watcher could be attached to this root', { rootId: state.root.id })
  }
}

export const watcherService = {
  /** Wire the scanner in. Called once, from the feature's composition root. */
  configure(next: WatcherDeps): void {
    deps = next
    if (!quitHookInstalled) {
      quitHookInstalled = true
      try {
        runtimeHost.onShutdown(() => watcherService.stopAll())
      } catch {
        // A test may omit lifecycle wiring. `stopAll` remains callable directly.
      }
    }
  },

  /** Start watching a root. Idempotent per root id. */
  watchRoot(root: AgentRootRow): void {
    if (!deps) {
      logger.warn('watcher used before it was configured', { rootId: root.id })
      return
    }
    const existing = watches.get(root.id)
    if (existing) {
      // The path may have moved (the home setting changed); re-arm on the new one.
      if (existing.root.path === root.path) return
      this.unwatchRoot(root.id)
    }
    const state: RootWatch = {
      root,
      watchers: [],
      pending: new Set(),
      pendingWholeRoot: false,
      pendingHandovers: new Set(),
      pendingTasks: false,
      pendingTasksDir: null,
      timer: null,
      recursive: false,
      rearmed: false,
      closed: false
    }
    watches.set(root.id, state)
    armWatchers(state)
    // The watcher's start for each agent: what landed in `credentials/` while nobody watched.
    if (credentialsListeners.length > 0) {
      let ids: string[] = []
      try {
        ids = deps.agentIdsForRoot(root)
      } catch (err) {
        logger.error('listing a root\'s agents for the credentials listeners failed', { rootId: root.id, error: err })
      }
      for (const agentId of ids) notifyCredentials(agentId)
    }
  },

  /** Register a {@link CredentialsDirListener}. Returns its removal. */
  onCredentialsDirChanged(listener: CredentialsDirListener): () => void {
    credentialsListeners.push(listener)
    return () => {
      const at = credentialsListeners.indexOf(listener)
      if (at >= 0) credentialsListeners.splice(at, 1)
    }
  },

  /**
   * Re-arm the per-directory fallback for a root after its agent set changed.
   * A no-op where the recursive watcher is in use.
   */
  refreshRoot(rootId: string): void {
    const state = watches.get(rootId)
    if (!state || state.closed || state.recursive) return
    armFallbackWatchers(state)
  },

  /** Stop watching one root — it was removed, or its path moved. */
  unwatchRoot(rootId: string): void {
    const state = watches.get(rootId)
    if (!state) return
    state.closed = true
    if (state.timer) clearTimeout(state.timer)
    closeWatchers(state)
    watches.delete(rootId)
    logger.debug('stopped watching a root', { rootId })
  },

  /** Close every watcher. Runs on `will-quit`, and between tests. */
  stopAll(): void {
    for (const rootId of [...watches.keys()]) this.unwatchRoot(rootId)
  },

  /** Root ids currently watched. For diagnostics and tests. */
  watchedRootIds(): string[] {
    return [...watches.keys()]
  }
}
