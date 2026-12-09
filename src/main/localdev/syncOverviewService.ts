/**
 * What syncs on this computer: every running Mutagen session and every turn
 * running in a local build session, for the sidebar's Local development icon;
 * and the signed-in profile's synced agents, for Settings.
 *
 * **Machine-wide.** A profile switch stops schedulers only: Mutagen sessions,
 * running turns and their ACP processes keep going, so the overview lists them
 * for every profile, grouped by the one they belong to. It never installs,
 * never calls `toolchain.ensure` and never starts the Mutagen daemon (a
 * starting daemon resumes every saved session): with no managed `cinna` there
 * is simply nothing to list.
 *
 * Every cinna-cli answer here comes back as data. A thrown error's code does
 * not survive IPC, and a Stop that failed is something the row renders.
 */

import { existsSync } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join, resolve, sep } from 'node:path'
import { publishEvent, onPublishedEvent } from '../host/events'
import { runtimeHost } from '../host/runtimeHost'
import { createLogger } from '../logger/logger'
import { userRepo } from '../db/users'
import { chatRepo } from '../db/chats'
import { agentRepo } from '../db/agents'
import { getStoredCinnaSubject } from '../auth/cinna-tokens'
import { getProfileScopeUserId } from '../auth/scope'
import { getLayout } from '../kit/contractStore'
import { agentsHomeService } from '../services/localAgents/agentsHomeService'
import { activeRunsByChat } from '../services/runExecutionState'
import { taskRunnersByChat } from '../services/taskRunnerState'
import { compareVersionStrings } from '../../shared/kit/contractVersion'
import { isDevelopmentAgent } from '../../shared/developmentSession'
import { AGENT_SESSIONS_CHANGED_CHANNEL } from '../../shared/agentSessions'
import type { LocalDevState } from '../../shared/localDevState'
import {
  EMPTY_SYNC_OVERVIEW,
  SYNC_OVERVIEW_CHANNEL,
  type SyncedAgentActionResult,
  type SyncedAgentRow,
  type SyncedAgentsResult,
  type SyncOverview,
  type SyncOverviewGroup,
  type SyncSessionRow,
  type SyncStopResult
} from '../../shared/syncOverview'
import { runCinnaCli, type CliRunOptions, type CliRunOutcome } from './cliRunner'
import { toolchain, type ToolchainPins } from './toolchain'
import { accountWorkspaceDirName, hostDirName, localDevService } from './localDevService'

const logger = createLogger('sync-overview')

const POLL_MS = 30_000
const SESSIONS_TIMEOUT_MS = 20_000
const STOP_TIMEOUT_MS = 60_000
const SYNCED_AGENTS_TIMEOUT_MS = 30_000
const SYNCED_AGENTS_SIZES_TIMEOUT_MS = 3 * 60_000
const FREE_SPACE_TIMEOUT_MS = 5 * 60_000
const UNSYNC_TIMEOUT_MS = 10 * 60_000

/** A Mutagen session identifier or a cloud agent id: never an option, never a path. */
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/

export const UNKNOWN_GROUP_KEY = 'unknown'
export const UNKNOWN_GROUP_LABEL = 'Unknown profile'

// ── The CLI's shapes ────────────────────────────────────────────────────────

/** One row of `cinna sync sessions --json` (`sync_overview.describe`). Unknown fields are null. */
export interface CliSyncSession {
  identifier: string
  name: string | null
  kind: 'cinna' | 'other'
  agent_id: string | null
  agent_name: string | null
  platform_url: string | null
  workspace_path: string | null
  account_root: string | null
  state: 'connected' | 'connecting' | 'paused' | 'error'
  mode: 'foreground' | 'background' | null
  last_sync_at: string | null
  conflict_count: number
}

const str = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null)

function parseSession(value: unknown): CliSyncSession | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  const identifier = str(raw.identifier)
  if (!identifier) return null
  const state = raw.state === 'connected' || raw.state === 'connecting' || raw.state === 'paused' ? raw.state : 'error'
  return {
    identifier,
    name: str(raw.name),
    kind: raw.kind === 'cinna' ? 'cinna' : 'other',
    agent_id: str(raw.agent_id),
    agent_name: str(raw.agent_name),
    platform_url: str(raw.platform_url),
    workspace_path: str(raw.workspace_path),
    account_root: str(raw.account_root),
    state,
    mode: raw.mode === 'foreground' || raw.mode === 'background' ? raw.mode : null,
    last_sync_at: str(raw.last_sync_at),
    conflict_count: typeof raw.conflict_count === 'number' && raw.conflict_count > 0 ? raw.conflict_count : 0
  }
}

function parseSyncedAgent(value: unknown): SyncedAgentRow | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  const agentId = str(raw.agent_id)
  const workspacePath = str(raw.workspace_path)
  if (!agentId || !workspacePath) return null
  const state = raw.state === 'live' || raw.state === 'paused' || raw.state === 'attention' ? raw.state : 'not_syncing'
  const heldBack = Array.isArray(raw.held_back)
    ? raw.held_back.flatMap((entry) => {
        const item = entry as Record<string, unknown> | null
        return item && typeof item.path === 'string' ? [{ path: item.path, size: typeof item.size === 'number' ? item.size : 0 }] : []
      })
    : []
  const sizesRaw = raw.sizes as Record<string, unknown> | null | undefined
  const sizes = sizesRaw && typeof sizesRaw.workspace === 'number' && typeof sizesRaw.reclaimable === 'number'
    ? { workspace: sizesRaw.workspace, reclaimable: sizesRaw.reclaimable }
    : null
  return {
    agentId,
    name: str(raw.name) ?? agentId,
    workspacePath,
    state,
    detail: str(raw.detail),
    lastSyncAt: str(raw.last_sync_at),
    heldBack,
    sizes
  }
}

// ── Grouping (pure) ─────────────────────────────────────────────────────────

export interface OverviewProfile {
  id: string
  /** `Ada Lovelace · cinna.example.com`. */
  label: string
  /** `new URL(cinnaServerUrl).host`. */
  host: string
  /** The access token's `sub`; null when it could not be read. */
  subject: string | null
}

export interface OverviewBuild {
  chatId: string
  title: string | null
  /** The development agent's `developmentProfileId`. */
  profileId: string
}

export interface GroupSyncOverviewInput {
  available: boolean
  sessions: CliSyncSession[]
  profiles: OverviewProfile[]
  /** The signed-in profile; null when none is. */
  activeProfileId: string | null
  /** `<AgentsHome>/<Cloud>`; null when it cannot be resolved (then every session is unknown). */
  cloudDir: string | null
  builds: OverviewBuild[]
}

function hostOf(url: string | null): string | null {
  if (!url) return null
  try {
    return new URL(url).host || null
  } catch {
    return null
  }
}

/** Which profile's account workspace a cinna session's `account_root` is, if any. */
function profileFor(session: CliSyncSession, profiles: OverviewProfile[], cloudDir: string | null): string | null {
  if (session.kind !== 'cinna' || !session.account_root || !cloudDir) return null
  const root = resolve(session.account_root)
  for (const profile of profiles) {
    if (!profile.subject) continue
    const own = resolve(cloudDir, accountWorkspaceDirName(profile.host, profile.subject))
    // A workspace moved aside by Reconnect (`<host>~<sub>.old-<stamp>`) is still that account's.
    if (root === own || root.startsWith(`${own}.old-`)) return profile.id
  }
  // The legacy layout, one `<host>/` per server: only unambiguous with one profile on that host.
  const onHost = profiles.filter((profile) => resolve(cloudDir, hostDirName(profile.host)) === root)
  return onHost.length === 1 ? onHost[0].id : null
}

function sessionRow(session: CliSyncSession): SyncSessionRow {
  return {
    identifier: session.identifier,
    label: session.agent_name ?? session.name ?? session.identifier,
    kind: session.kind,
    agentId: session.agent_id,
    state: session.state === 'paused' ? 'error' : session.state,
    mode: session.mode,
    folder: session.workspace_path ? basename(session.workspace_path) || null : null,
    server: hostOf(session.platform_url),
    lastSyncAt: session.last_sync_at,
    conflictCount: session.conflict_count
  }
}

/**
 * Sessions and build turns into per-profile groups: the signed-in profile
 * first, then the others by label, "Unknown profile" last; empty groups
 * omitted. Paused sessions are not listed at all.
 */
export function groupSyncOverview(input: GroupSyncOverviewInput): SyncOverview {
  const byId = new Map(input.profiles.map((profile) => [profile.id, profile]))
  const groups = new Map<string, SyncOverviewGroup>()
  const groupFor = (profileId: string | null): SyncOverviewGroup => {
    const profile = profileId ? byId.get(profileId) : undefined
    const key = profile ? profile.id : UNKNOWN_GROUP_KEY
    let group = groups.get(key)
    if (!group) {
      group = profile
        ? { key, profileId: profile.id, label: profile.label, active: profile.id === input.activeProfileId, builds: [], sessions: [] }
        : { key, profileId: null, label: UNKNOWN_GROUP_LABEL, active: false, builds: [], sessions: [] }
      groups.set(key, group)
    }
    return group
  }
  for (const build of input.builds) groupFor(build.profileId).builds.push({ chatId: build.chatId, title: build.title })
  for (const session of input.sessions) {
    if (session.state === 'paused') continue
    groupFor(profileFor(session, input.profiles, input.cloudDir)).sessions.push(sessionRow(session))
  }
  const ordered = [...groups.values()].sort((a, b) => {
    const rank = (g: SyncOverviewGroup): number => (g.active ? 0 : g.profileId ? 1 : 2)
    return rank(a) - rank(b) || a.label.localeCompare(b.label)
  })
  return {
    available: input.available,
    connected: ordered.some((group) => group.sessions.some((session) => session.state === 'connected')),
    active: ordered.length > 0,
    groups: ordered
  }
}

// ── The service ─────────────────────────────────────────────────────────────

export interface SyncOverviewDeps {
  /** `<userData>/localdev` (`toolchain.root()`). */
  root: () => string
  /** Size and mtime of a regular file; null when it is missing or not a file. */
  statFile: (path: string) => Promise<{ mtimeMs: number; size: number } | null>
  exists: (path: string) => boolean
  readdir: (path: string) => Promise<string[]>
  toolchainEnv: (pins: ToolchainPins) => Promise<NodeJS.ProcessEnv>
  runCli: (opts: CliRunOptions) => Promise<CliRunOutcome>
  profiles: () => Promise<OverviewProfile[]>
  activeProfileId: () => string | null
  cloudDir: () => string | null
  builds: () => OverviewBuild[]
  publish: (overview: SyncOverview) => void
  localDevState: () => LocalDevState
  openPath: (path: string) => Promise<string>
  /** Starts the poll timer; answers a stop. Injected so a test never waits 30 s. */
  setInterval: (fn: () => void, ms: number) => () => void
}

export interface SyncOverviewService {
  /** The overview now; the first call starts the poll and waits for its first read. */
  get(): Promise<SyncOverview>
  /** Read the sessions again now (the popover opened). */
  refresh(): Promise<SyncOverview>
  /** Recompute the groups from the last read, without spawning anything. */
  regroup(): Promise<void>
  stop(identifier: string): Promise<SyncStopResult>
  syncedAgents(sizes: boolean): Promise<SyncedAgentsResult>
  freeSpace(agentId: string): Promise<SyncedAgentActionResult>
  removeLocalCopy(agentId: string): Promise<SyncedAgentActionResult>
  openFolder(agentId: string): Promise<SyncStopResult>
  /** Tests: stop the timer and forget everything. */
  dispose(): void
}

function cliError(outcome: CliRunOutcome, what: string): string {
  if (outcome.timedOut) return `${what} took too long. Try again.`
  if (outcome.result?.code === 'spawn_failed') return 'Could not run the Cinna CLI.'
  if (typeof outcome.result?.detail === 'string' && outcome.result.detail) return outcome.result.detail
  return `${what} failed.`
}

export function createSyncOverviewService(deps: SyncOverviewDeps): SyncOverviewService {
  let overview: SyncOverview = EMPTY_SYNC_OVERVIEW
  let published = JSON.stringify(EMPTY_SYNC_OVERVIEW)
  let sessions: CliSyncSession[] = []
  let available = false
  let lastError: string | null = null
  /** `mtimeMs:size` of a `cinna` that answered `sync sessions` with usage: not asked again until it changes. */
  let unsupportedBinary: string | null = null
  let polled: Promise<void> | null = null
  let inFlight: Promise<void> | null = null
  let stopTimer: (() => void) | null = null
  /** Per profile: the last synced-agents list, agent id → workspace path. */
  const syncedAgentsByProfile = new Map<string, Map<string, string>>()

  const cinnaBin = (): string => join(deps.root(), 'bin', 'cinna')

  /** Installed managed Mutagen versions, newest first. */
  async function mutagenVersions(): Promise<string[]> {
    const root = deps.root()
    const versions: string[] = []
    try {
      for (const name of await deps.readdir(root)) {
        const match = /^mutagen-(.+)$/.exec(name)
        if (match && deps.exists(join(root, name, 'mutagen'))) versions.push(match[1])
      }
    } catch {
      /* no toolchain folder: the CLI falls back to PATH */
    }
    return versions.sort((a, b) => compareVersionStrings(b, a))
  }

  /** The toolchain env with one managed Mutagen on PATH: the pins are a profile's, this is the machine's. */
  async function envFor(mutagenVersion: string): Promise<NodeJS.ProcessEnv> {
    const base = await deps.toolchainEnv({ cinnaCliVersion: '', mutagenVersion })
    // The CLI sets it itself; belt and braces, since a starting daemon resumes every saved session.
    return { ...base, MUTAGEN_DISABLE_AUTOSTART: '1' }
  }

  /**
   * A Mutagen daemon started by another version refuses this client
   * (`mutagen_unavailable`), and the pins are a profile's, unknown here. So the
   * newest version goes first, or the one that answered last time; on that
   * refusal each other installed version is tried, and the one that answers is
   * remembered for the next polls.
   */
  let workingMutagen: string | null = null
  /**
   * The installed set when every version was refused. While it is unchanged
   * only the first version is tried, so a stale socket or a foreign daemon
   * costs one CLI start per poll, not one per installed version.
   */
  let allRefused: string | null = null
  async function runCliWithMutagen(
    opts: Omit<CliRunOptions, 'env'>,
    { retry = true }: { retry?: boolean } = {}
  ): Promise<{ outcome: CliRunOutcome; env: NodeJS.ProcessEnv }> {
    const installed = await mutagenVersions()
    const key = installed.join(',')
    const all = installed.length === 0 ? [''] : workingMutagen && installed.includes(workingMutagen)
      ? [workingMutagen, ...installed.filter((version) => version !== workingMutagen)]
      : installed
    const order = retry && allRefused !== key ? all : all.slice(0, 1)
    let last: { outcome: CliRunOutcome; env: NodeJS.ProcessEnv } | null = null
    for (const version of order) {
      const env = await envFor(version)
      const outcome = await deps.runCli({ ...opts, env })
      last = { outcome, env }
      if (outcome.result?.code !== 'mutagen_unavailable') {
        if (version && outcome.result?.result === 'ok') {
          workingMutagen = version
          allRefused = null
        }
        return last
      }
    }
    if (retry && order.length > 1) allRefused = key
    return last as { outcome: CliRunOutcome; env: NodeJS.ProcessEnv }
  }

  async function regroup(): Promise<void> {
    let profiles: OverviewProfile[] = []
    let cloudDir: string | null = null
    let builds: OverviewBuild[] = []
    try { profiles = await deps.profiles() } catch (err) { logger.warn('could not read the profiles', { error: err }) }
    try { cloudDir = deps.cloudDir() } catch { cloudDir = null }
    try { builds = deps.builds() } catch (err) { logger.warn('could not read the running build sessions', { error: err }) }
    const next = groupSyncOverview({ available, sessions, profiles, activeProfileId: deps.activeProfileId(), cloudDir, builds })
    overview = next
    const text = JSON.stringify(next)
    if (text === published) return
    published = text
    deps.publish(next)
  }

  async function readSessions(): Promise<void> {
    const bin = cinnaBin()
    const binary = await deps.statFile(bin)
    if (!binary) {
      available = false
      sessions = []
      return
    }
    const signature = `${binary.mtimeMs}:${binary.size}`
    if (unsupportedBinary === signature) return
    unsupportedBinary = null
    const childEnv = await envFor((await mutagenVersions())[0] ?? '')
    available = true
    // Mirrors the CLI's own `running_sessions()`: no socket, no daemon, no
    // sessions. Saves a Python start every 30 s on a Mac that never synced.
    const dataDir = childEnv.MUTAGEN_DATA_DIRECTORY || join(childEnv.HOME || homedir(), '.mutagen')
    if (!deps.exists(join(dataDir, 'daemon', 'daemon.sock'))) {
      sessions = []
      lastError = null
      return
    }
    const { outcome } = await runCliWithMutagen({
      bin, args: ['sync', 'sessions', '--json'], timeoutMs: SESSIONS_TIMEOUT_MS,
      logArgs: ['sync', 'sessions', '--json']
    })
    // Only usage (exit 2, no result line) is an old CLI; a crash or a traceback is transient.
    if (!outcome.timedOut && outcome.exitCode === 2 && outcome.result === null) {
      // An older cinna-cli: usage text, no result line. Not an error to show.
      unsupportedBinary = signature
      available = false
      sessions = []
      logger.info('this cinna-cli has no sync sessions command')
      return
    }
    if (outcome.result?.result !== 'ok') {
      const error = cliError(outcome, 'Reading the sync sessions')
      if (error !== lastError) logger.warn('could not read the sync sessions', { error, code: outcome.result?.code })
      lastError = error
      sessions = []
      return
    }
    lastError = null
    const list = Array.isArray(outcome.result.sessions) ? outcome.result.sessions : []
    sessions = list.flatMap((entry) => {
      const parsed = parseSession(entry)
      return parsed ? [parsed] : []
    })
  }

  /** One read at a time: a refresh while one runs joins it. */
  function poll(): Promise<void> {
    inFlight ??= (async () => {
      try {
        await readSessions()
      } catch (err) {
        logger.warn('sync overview read failed', { error: err })
        sessions = []
      }
      await regroup()
    })().finally(() => { inFlight = null })
    return inFlight
  }

  function start(): Promise<void> {
    if (!polled) {
      polled = poll()
      stopTimer = deps.setInterval(() => { void poll() }, POLL_MS)
    }
    return polled
  }

  // A turn taking or leaving a chat changes the build rows; no CLI spawn for that.
  const unsubscribe = onPublishedEvent(AGENT_SESSIONS_CHANGED_CHANNEL, () => {
    if (polled) void regroup()
  })

  /** The signed-in profile's ready workspace, or null. */
  function readyState(): Extract<LocalDevState, { phase: 'ready' }> | null {
    const state = deps.localDevState()
    return state.phase === 'ready' ? state : null
  }

  /** The cached workspace of `agentId` for the active profile, when everything checks out. */
  function knownAgent(agentId: unknown): { state: Extract<LocalDevState, { phase: 'ready' }>; workspace: string; agentId: string } | null {
    if (typeof agentId !== 'string' || !ID_PATTERN.test(agentId)) return null
    const state = readyState()
    const profileId = deps.activeProfileId()
    if (!state || !profileId) return null
    const workspace = syncedAgentsByProfile.get(profileId)?.get(agentId)
    return workspace ? { state, workspace, agentId } : null
  }

  async function agentAction(
    agentId: unknown, args: (id: string) => string[], timeoutMs: number, what: string, retry = true
  ): Promise<SyncedAgentActionResult> {
    const known = knownAgent(agentId)
    if (!known) return { ok: false, code: 'unknown_agent', error: 'This agent is not in the list of synced agents. Reload the list and try again.' }
    const { outcome } = await runCliWithMutagen({
      bin: known.state.cinnaBinPath, args: args(known.agentId), cwd: known.state.workspacePath, timeoutMs,
      logArgs: args(known.agentId)
    }, { retry })
    void poll()
    const result = outcome.result
    if (result?.result === 'ok') {
      const kept = Array.isArray(result.kept)
        ? result.kept.flatMap((entry) => typeof entry === 'string' ? [entry] : entry && typeof (entry as { path?: unknown }).path === 'string' ? [(entry as { path: string }).path] : [])
        : []
      return { ok: true, ...(typeof result.freed_bytes === 'number' ? { freedBytes: result.freed_bytes } : {}), kept }
    }
    if (!outcome.timedOut && outcome.exitCode === 2 && !result) {
      return { ok: false, code: 'unsupported', error: 'This version of the Cinna CLI cannot do that. Update it in Settings.' }
    }
    const files = Array.isArray(result?.files) ? result.files.filter((file): file is string => typeof file === 'string') : undefined
    return {
      ok: false,
      code: typeof result?.code === 'string' ? result.code : outcome.timedOut ? 'timeout' : 'failed',
      error: cliError(outcome, what),
      ...(files ? { files } : {}),
      ...(typeof result?.file_count === 'number' ? { fileCount: result.file_count } : {})
    }
  }

  return {
    async get() {
      await start()
      return overview
    },

    async refresh() {
      if (!polled) await start()
      else await poll()
      return overview
    },

    // Nothing to regroup before the first read: the first `get` publishes it.
    async regroup() { if (polled) await regroup() },

    async stop(identifier) {
      if (typeof identifier !== 'string' || !ID_PATTERN.test(identifier) ||
          !sessions.some((session) => session.identifier === identifier && session.state !== 'paused')) {
        return { ok: false, error: 'This sync session is no longer listed.' }
      }
      const { outcome } = await runCliWithMutagen({
        bin: cinnaBin(), args: ['sync', 'stop', identifier, '--json'], timeoutMs: STOP_TIMEOUT_MS,
        logArgs: ['sync', 'stop', identifier, '--json']
      })
      await poll()
      if (outcome.result?.result === 'ok') return { ok: true }
      return { ok: false, error: cliError(outcome, 'Stopping the sync session') }
    },

    async syncedAgents(sizes) {
      const state = readyState()
      const profileId = deps.activeProfileId()
      if (!state || !profileId) return { supported: false }
      const args = ['account', 'synced-agents', '--json', ...(sizes ? ['--sizes'] : [])]
      const { outcome } = await runCliWithMutagen({
        bin: state.cinnaBinPath, args, cwd: state.workspacePath,
        timeoutMs: sizes ? SYNCED_AGENTS_SIZES_TIMEOUT_MS : SYNCED_AGENTS_TIMEOUT_MS, logArgs: args
      })
      // Profile id and workspace path, not object identity: the state object is rebuilt on every read.
      const now = readyState()
      if (deps.activeProfileId() !== profileId || !now || now.workspacePath !== state.workspacePath) {
        return { supported: true, agents: null, error: 'The active profile changed. Reopen Settings to see its synced agents.' }
      }
      if (!outcome.timedOut && outcome.exitCode === 2 && !outcome.result) return { supported: false }
      if (outcome.result?.result !== 'ok') return { supported: true, agents: null, error: cliError(outcome, 'Reading the synced agents') }
      const list = Array.isArray(outcome.result.agents) ? outcome.result.agents : []
      const agents = list.flatMap((entry) => {
        const parsed = parseSyncedAgent(entry)
        return parsed ? [parsed] : []
      })
      syncedAgentsByProfile.set(profileId, new Map(agents.map((agent) => [agent.agentId, agent.workspacePath])))
      return { supported: true, agents }
    },

    freeSpace(agentId) {
      return agentAction(agentId, (id) => ['agent', 'free-space', id, '--json'], FREE_SPACE_TIMEOUT_MS, 'Freeing up space')
    },

    async removeLocalCopy(agentId) {
      const result = await agentAction(agentId, (id) => ['agent', 'unsync', id, '--delete-files', '--yes', '--json'], UNSYNC_TIMEOUT_MS, 'Removing the local copy',
        // Never run twice: a removal refused late may already have deleted part of the copy.
        false)
      if (result.ok && typeof agentId === 'string') syncedAgentsByProfile.get(deps.activeProfileId() ?? '')?.delete(agentId)
      return result
    },

    async openFolder(agentId) {
      const known = knownAgent(agentId)
      if (!known) return { ok: false, error: 'This agent is not in the list of synced agents. Reload the list and try again.' }
      const inside = resolve(known.workspace)
      const parent = resolve(known.state.workspacePath)
      if (!inside.startsWith(parent + sep)) return { ok: false, error: 'This agent’s folder is outside the Cinna workspace.' }
      const error = await deps.openPath(inside)
      if (error) logger.warn('could not open a synced agent folder', { error })
      return error ? { ok: false, error: 'Could not open the folder.' } : { ok: true }
    },

    dispose() {
      stopTimer?.()
      stopTimer = null
      unsubscribe()
      polled = null
      sessions = []
      overview = EMPTY_SYNC_OVERVIEW
      published = JSON.stringify(EMPTY_SYNC_OVERVIEW)
      syncedAgentsByProfile.clear()
    }
  }
}

// ── Real wiring ─────────────────────────────────────────────────────────────

/** Per profile: the access token ciphertext the subject was read from, and the subject. */
const subjects = new Map<string, { enc: Buffer; subject: string | null }>()

async function subjectOf(userId: string): Promise<string | null> {
  const enc = userRepo.getCinnaTokenState(userId)?.accessTokenEnc ?? null
  if (!enc) return null
  const cached = subjects.get(userId)
  if (cached && Buffer.compare(cached.enc, enc) === 0) return cached.subject
  let subject: string | null = null
  try {
    subject = await getStoredCinnaSubject(userId)
  } catch {
    subject = null
  }
  subjects.set(userId, { enc: Buffer.from(enc), subject })
  return subject
}

async function realProfiles(): Promise<OverviewProfile[]> {
  const profiles: OverviewProfile[] = []
  for (const user of userRepo.list()) {
    if (user.type !== 'cinna_user' || !user.cinnaServerUrl) continue
    const host = hostOf(user.cinnaServerUrl)
    if (!host) continue
    // As the profile switcher names a profile: the Cinna full name, else the display name.
    profiles.push({ id: user.id, label: `${user.cinnaFullName ?? user.displayName} · ${host}`, host, subject: await subjectOf(user.id) })
  }
  return profiles
}

/** `<AgentsHome>/<Cloud>`, without creating anything (never `ensureHome`). */
function realCloudDir(): string {
  const home = agentsHomeService.homePath()
  return join(home, getLayout(home).workshop.cloud_dir)
}

/** Every chat a turn holds now, on every profile, kept when its agent is a development agent. */
function realBuilds(): OverviewBuild[] {
  const chatIds = new Set<string>(activeRunsByChat.keys())
  for (const [chatId, runner] of taskRunnersByChat) if (runner.working) chatIds.add(chatId)
  const builds: OverviewBuild[] = []
  for (const chatId of chatIds) {
    const chat = chatRepo.getAnyOwner(chatId)
    if (!chat || chat.deletedAt) continue
    const agentId = activeRunsByChat.get(chatId)?.agentId ?? chat.agentId
    if (!agentId) continue
    const agent = agentRepo.getAnyOwner(agentId)
    if (!agent || !isDevelopmentAgent(agent)) continue
    const title = chat.title?.trim()
    builds.push({
      chatId,
      title: title && title !== 'New Chat' ? title : null,
      profileId: agent.driverConfig?.developmentProfileId as string
    })
  }
  return builds
}

export const syncOverviewService: SyncOverviewService = createSyncOverviewService({
  root: () => toolchain.root(),
  statFile: async (path) => {
    try {
      const info = await stat(path)
      return info.isFile() ? { mtimeMs: info.mtimeMs, size: info.size } : null
    } catch {
      return null
    }
  },
  exists: (path) => existsSync(path),
  readdir: (path) => readdir(path),
  toolchainEnv: (pins) => toolchain.toolchainEnv(pins),
  runCli: runCinnaCli,
  profiles: realProfiles,
  activeProfileId: () => getProfileScopeUserId() || null,
  cloudDir: realCloudDir,
  builds: realBuilds,
  publish: (next) => publishEvent(SYNC_OVERVIEW_CHANNEL, next, 'all'),
  localDevState: () => localDevService.getState(),
  openPath: (path) => runtimeHost.shell.openPath(path),
  setInterval: (fn, ms) => {
    const timer = setInterval(fn, ms)
    // Never what keeps the process alive.
    timer.unref?.()
    return () => clearInterval(timer)
  }
})
