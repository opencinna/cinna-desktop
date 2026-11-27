import type { ServiceCredentialAttachmentRef, ServiceCredentialAttachments } from '../../../shared/serviceCredentials'
import { runtimeHost } from '../../host/runtimeHost'
/**
 * `app-data/desktop.json` — the **one** file in an agent folder Cinna Desktop
 * owns (Invariant 2, and `desktop_owned` in the contract's `layout.json`).
 *
 * Everything else in the folder belongs to the kit, to the assistant working in
 * it, or to the agent itself. This file holds the per-machine runtime state the
 * desktop needs and nobody else does: where the agent's local API answered,
 * the token it was linked with, engine session ids per chat, permission
 * decisions the user made, and the last status snapshot.
 *
 * It is created lazily — a freshly scaffolded folder does not have one, and a
 * folder that never ran should not gain one — and written atomically, because a
 * scan may read it at the same moment a turn writes it.
 *
 * `agentToken` is a secret. It stays in the main process: {@link summarize} is
 * what the renderer sees, and it reports presence only.
 */

import { createHash } from 'node:crypto'
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { DESKTOP_STATE_FILE } from '../../../shared/kit/manifest'
import type { AgentRuntimeRef } from '../../../shared/kit/manifest'
import { coerceRunsOnChoice, isClaudeApproval, type ClaudeApproval, type RunsOnChoice } from '../../../shared/engine'
import type { HandoverSetting } from '../../../shared/handovers'
import type { LocalAgentDesktopSummary, LocalAgentKind } from '../../../shared/localAgents'
import type { LocalPermissionGrant } from '../../../shared/localAgentRequests'
import { DEFAULT_CREDENTIALS_LOCK_AFTER_MS, isCredentialsLockAfterMs, type CredentialsLockSetting } from '../../../shared/credentialsLock'
import { LocalAgentError } from '../../errors'
import { createLogger } from '../../logger/logger'

const logger = createLogger('local-agent-state')

/** One engine session, keyed by chat id. Mirrors `a2a_sessions` for folders. */
export interface DesktopSessionState {
  /** Engine session id — carried as `context_id` by `agentSessionRepo`. */
  sessionId: string
  updatedAt: number
}

/** `shared_remote` in `app-data/desktop.json`, as contract 1.8.0 names its fields. */
export interface DesktopSharedRemote {
  kind: 'cinna' | 'external'
  repo_id: string | null
  clone_url: string
  /**
   * The catalog id of the shared agent (contract 1.10.0), written when this
   * machine shares or gets it; one another host wrote is kept through every
   * rewrite of the file. Shown in the Sharing tab, never asked for.
   */
  bundle_id?: string | null
}

/**
 * An adoption session — Bring together — in progress on this machine: the
 * app combined the team's versions with this folder's and a chat with the
 * agent reconciles what git could not see. Written by `sharingService`
 * **before** history moves, so Discard can always restore `headBefore`;
 * cleared by Finish or Discard, and by nothing else. Lives in `app-data/`,
 * which never travels and which git ignores, so a `reset --hard` or a `clean`
 * in the folder never touches it.
 */
export interface DesktopAdoption {
  /** ISO 8601. */
  startedAt: string
  /** This folder's tip when the session began, after its loose edits were recorded: what Discard restores. */
  headBefore: string
  /** The team's version the session brought in: Finish requires it in HEAD's history. */
  teamHead: string
  /** Where the two last matched: the brief's "since" point on both sides. */
  base: string
  /** The session's chat, once the renderer made one; only serves the "Open the session" link. */
  chatId: string | null
  /** Phase 1 combines by a clean rebase only; `merge` is Phase 2's collision session. */
  mode: 'rebase'
}

export interface DesktopState {
  serviceCredentials?: ServiceCredentialAttachments
  /** Loopback base URL the engine last served this agent's API on. */
  localApiBaseUrl: string | null
  /** Token the agent authenticates its own callbacks with. Never leaves main. */
  agentToken: string | null
  sessions: Record<string, DesktopSessionState>
  /**
   * The permissions the user has told this agent it may take without asking
   * again, keyed by {@link permissionGrantKey} (`<action>::<pattern>`).
   *
   * **This file is the authoritative store, and that is the whole design.**
   * OpenCode's own `always` writes `{projectID: "global", action, resource: "*"}`
   * into `~/.local/share/opencode/opencode.db` — no directory, no session, no
   * agent, shared with the user's own OpenCode install, surviving restarts. One
   * grant made in one agent folder was observed silently authorising a
   * *different* folder agent. So the desktop never sends `always`; it records the
   * decision here, beside the folder it was made in, and answers a matching ask
   * with `once` — which was verified to persist nothing engine-side.
   *
   * The canonical record of that observation is
   * `docs/agents/local_agents/opencode_contract.md` §4, which supersedes this
   * comment if the two disagree; `src/shared/localAgentRequests.ts` carries the
   * short version and the matching rules.
   *
   * Living in the agent folder rather than in app data is what makes a grant
   * *the agent's*: deleting the folder takes its grants with it, and a folder
   * that moves keeps them. `app-data/` is in the contract's
   * `cloud_import_excludes`, so a grant cannot travel in a published bundle and
   * arrive pre-approved on somebody else's machine.
   */
  permissionGrants: Record<string, LocalPermissionGrant>
  lastStatus: { at: number; summary: string | null; state: string | null } | null
  /**
   * Bare agents only: the name the user gave this folder.
   *
   * A kit agent's name is in its manifest, and the folder is the truth. A bare
   * folder has no file that states one, and the desktop must not invent a place
   * inside the user's own repository to write it — so the name is held here,
   * beside the rest of that agent's machine-local state. Null means "use what
   * instructions file or the folder name says", which is what a fresh adoption does.
   */
  displayName: string | null
  /**
   * Bare agents only: the user removed this folder from the agents list without
   * deleting it.
   *
   * The folder is still on disk and still inside a registered external root, so
   * every rescan would find it again. This is what makes "remove from the list"
   * mean something — and it is recorded rather than forgotten so the root can
   * offer to put it back.
   */
  hidden: boolean
  /**
   * Bare agents only: which credential and model the user picked for it.
   *
   * A kit agent's runtime is a `runtime` block in `cinna-agent.json` — a file
   * that travels, which is why it holds a credential *name* and never a key. A
   * bare folder has no such file, and the desktop must not create one inside a
   * repository it promised to leave alone, so the same three values live here
   * instead. The shape is deliberately identical (`AgentRuntimeRef`) so
   * `runtimeService.resolve` and the engine's config source read one field for
   * both kinds and neither has to know where it came from.
   *
   * The consequence of living beside the rest of the bare state is the one that
   * state already has: the key is the folder's path, so moving the folder starts
   * a different agent, which runs on the Default runtime until it is told
   * otherwise. Null means exactly that — no choice made, use the default.
   */
  runtime: AgentRuntimeRef | null
  /**
   * Claude engine only: who answers this agent's permission asks before the
   * desktop does — see `ClaudeApproval` in `shared/engine.ts`.
   *
   * Kept here, beside the grants, rather than in the runtime block: which
   * engine and model run an agent is what the agent *is* and travels in a kit
   * manifest, while how far this machine trusts it is the same kind of fact as
   * a standing grant — the desktop's own decision, kept beside the folder it
   * was made about and never written into a file that is published. Null is
   * "no choice made" and reads as the default, so a change of default reaches
   * every agent that never chose.
   */
  claudeApproval: ClaudeApproval | null
  /**
   * Kit agents only: the Runs-on choice the user made in this app
   * (`RunsOnChoice` in `shared/engine.ts`). It outranks the manifest's
   * `runtime` block for the engine and credential — the app decides what a
   * session starts on — and lives here rather than in the file because the
   * file travels and an assistant edits it. Null (or absent) is no choice
   * recorded: the agent follows its file, as every agent did before this.
   * Set by every Runs-on pick (`localAgentService.updateField`) and to
   * `default` when the app scaffolds the agent.
   */
  runsOn?: RunsOnChoice | null
  codexApproval?: ClaudeApproval | null
  /** The same choice for the Antigravity engine; null reads as `ask`. */
  antigravityApproval?: ClaudeApproval | null
  /**
   * Bare agents only: whether a `brief.md` dropped into this folder's
   * `.cinna/handovers/` may run without asking (`drafts/file_handovers` §3.4).
   *
   * **This field is the security boundary, and the brief's own `execution:
   * auto` is not.** A brief is a file in a project folder: anything that can
   * write there can plant one, `git pull` included, and running it is arbitrary
   * code execution under that folder's own permission settings — which a bare
   * folder's `.claude/settings.json` can set to bypass. So the permission lives
   * here, under `userData`, beside the rest of what *this machine* decided about
   * this folder, where the folder itself cannot reach it.
   *
   * Null is "no choice made" and reads as `DEFAULT_HANDOVER_SETTING`, so a
   * future change of default reaches every agent that never chose. `auto` is
   * additionally refused while git tracks or fails to ignore `.cinna/handovers`
   * (`localAgentService.setHandovers`).
   */
  handovers: HandoverSetting | null
  delegations?: HandoverSetting | null
  cloudDelegations?: HandoverSetting | null
  /**
   * Credentials Lock (`shared/credentialsLock.ts`): present means on. Kept with the
   * delegation permissions under `userData`, never in the folder's own state file:
   * anything that can write the folder (the agent itself, a `git pull`) must not be
   * able to turn the lock off by editing a file beside it. Null (or absent) is off.
   */
  credentialsLock?: CredentialsLockSetting | null
  /**
   * The contract's per-machine link to a shared remote (`layout.json` →
   * `shared_remote.local_state`, 1.8.0): written when this machine shares or
   * gets the agent, snake_case because the contract names the fields. Kept
   * for other hosts reading the folder; the desktop itself reads a shared
   * agent's remote from `origin`, which a developer's own clone also has.
   */
  shared_remote?: DesktopSharedRemote | null
  /** The Bring together session in progress, or null ({@link DesktopAdoption}). Only `sharingService` writes it. */
  adoption?: DesktopAdoption | null
  /**
   * The team head Not now was answered for: the chat banner offering Bring
   * together stays away while the team's version is still this one, and
   * returns once the team moves. Only `sharingService` writes it.
   */
  teamChangesDeclinedHead?: string | null
}

const EMPTY_STATE: DesktopState = {
  localApiBaseUrl: null,
  agentToken: null,
  sessions: {},
  permissionGrants: {},
  lastStatus: null,
  displayName: null,
  hidden: false,
  runtime: null,
  claudeApproval: null,
  runsOn: null,
  codexApproval: null,
  antigravityApproval: null,
  handovers: null
}

/** A fresh empty state: what an agent with no state file (a vault agent, whose state is in the vault) shows. */
export function emptyDesktopState(): DesktopState {
  return { ...EMPTY_STATE, sessions: {}, permissionGrants: {} }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null
}

/**
 * Coerce whatever is on disk into {@link DesktopState}. Deliberately total: a
 * file another build (or a bad merge) wrote must degrade to defaults, never
 * throw — the scanner reads this for every agent on every pass.
 */
function coerce(raw: unknown): DesktopState {
  if (!isRecord(raw)) return { ...EMPTY_STATE }

  const sessions: Record<string, DesktopSessionState> = {}
  if (isRecord(raw.sessions)) {
    for (const [chatId, value] of Object.entries(raw.sessions)) {
      if (!isRecord(value)) continue
      const sessionId = asString(value.sessionId)
      if (!sessionId) continue
      sessions[chatId] = {
        sessionId,
        updatedAt: typeof value.updatedAt === 'number' ? value.updatedAt : 0
      }
    }
  }

  const permissionGrants: Record<string, LocalPermissionGrant> = {}
  if (isRecord(raw.permissionGrants)) {
    for (const [key, value] of Object.entries(raw.permissionGrants)) {
      if (!isRecord(value)) continue
      const action = asString(value.action)
      const pattern = asString(value.pattern)
      // A row that names no action or no pattern cannot be matched against an
      // ask, and a grant that cannot be matched must not be *displayed* either
      // — the agent page would be offering the user a rule that never fires.
      // This is also what drops the shape an earlier build declared and never
      // wrote (`{granted, scope}`) rather than carrying it forward as a grant
      // of nothing in particular.
      if (!action || !pattern) continue
      permissionGrants[key] = {
        action,
        pattern,
        // **A missing scope reads as `exact`, never as a wildcard.** A row
        // written by another build, or edited by hand, must not be able to
        // widen itself by omission: the narrowest reading is the only safe
        // default for a rule that answers a permission ask without asking.
        scope:
          value.scope === 'action' || value.scope === 'origin' ? value.scope : 'exact',
        decidedAt: typeof value.decidedAt === 'number' ? value.decidedAt : 0
      }
    }
  }

  let lastStatus: DesktopState['lastStatus'] = null
  if (isRecord(raw.lastStatus) && typeof raw.lastStatus.at === 'number') {
    lastStatus = {
      at: raw.lastStatus.at,
      summary: asString(raw.lastStatus.summary),
      state: asString(raw.lastStatus.state)
    }
  }

  return {
    serviceCredentials: coerceServiceCredentials(raw.serviceCredentials),
    localApiBaseUrl: asString(raw.localApiBaseUrl),
    agentToken: asString(raw.agentToken),
    sessions,
    permissionGrants,
    lastStatus,
    displayName: asString(raw.displayName),
    hidden: raw.hidden === true,
    runtime: coerceRuntime(raw.runtime),
    // Anything but the two known values reads as no choice — the default —
    // never as the more permissive of the two by accident.
    claudeApproval: isClaudeApproval(raw.claudeApproval) ? raw.claudeApproval : null,
    runsOn: coerceRunsOnChoice(raw.runsOn),
    codexApproval: isClaudeApproval(raw.codexApproval) ? raw.codexApproval : null,
    antigravityApproval: isClaudeApproval(raw.antigravityApproval) ? raw.antigravityApproval : null,
    // The same reading, and here it matters most: anything but the literal
    // `'auto'` is no choice at all. A file another build wrote, or a hand edit,
    // must not be able to grant a standing permission to run code by writing
    // something that merely looks affirmative.
    handovers: raw.handovers === 'auto' || raw.handovers === 'ask' ? raw.handovers : null,
    delegations: raw.delegations === 'auto' || raw.delegations === 'ask' ? raw.delegations : null,
    cloudDelegations: raw.cloudDelegations === 'auto' || raw.cloudDelegations === 'ask' ? raw.cloudDelegations : null,
    shared_remote: coerceSharedRemote(raw.shared_remote),
    adoption: coerceAdoption(raw.adoption),
    teamChangesDeclinedHead: asString(raw.teamChangesDeclinedHead),
    credentialsLock: coerceCredentialsLock(raw.credentialsLock)
  }
}

/**
 * Strict, and failing safe: a record with a known window is that window; a record
 * with anything else (a newer build's value, a hand edit) still reads as **on**, with
 * the default window, since a malformed lock must never read as no lock. Anything
 * that is not a record is off.
 */
function coerceCredentialsLock(raw: unknown): CredentialsLockSetting | null {
  if (!isRecord(raw)) return null
  return { lockAfterMs: isCredentialsLockAfterMs(raw.lockAfterMs) ? raw.lockAfterMs : DEFAULT_CREDENTIALS_LOCK_AFTER_MS }
}

/**
 * A malformed record reads as no session: the badge would otherwise offer
 * Finish and Discard on points that cannot be restored. `mode` other than
 * `rebase` is a record a newer build wrote; this one cannot finish it.
 */
function coerceAdoption(raw: unknown): DesktopAdoption | null {
  if (!isRecord(raw)) return null
  const startedAt = asString(raw.startedAt)
  const headBefore = asString(raw.headBefore)
  const teamHead = asString(raw.teamHead)
  const base = asString(raw.base)
  if (!startedAt || !headBefore || !teamHead || !base || raw.mode !== 'rebase') return null
  return { startedAt, headBefore, teamHead, base, chatId: asString(raw.chatId), mode: 'rebase' }
}

function coerceSharedRemote(raw: unknown): DesktopSharedRemote | null {
  if (!isRecord(raw)) return null
  const cloneUrl = asString(raw.clone_url)
  if (!cloneUrl || (raw.kind !== 'cinna' && raw.kind !== 'external')) return null
  const bundleId = asString(raw.bundle_id)
  return {
    kind: raw.kind,
    repo_id: asString(raw.repo_id),
    clone_url: cloneUrl,
    ...(bundleId ? { bundle_id: bundleId } : {})
  }
}

/**
 * The keys a runtime may carry, and nothing else (engine, credential, model,
 * its effort, complexity).
 *
 * Narrower than `AgentRuntimeRef` allows on purpose: a manifest's block is
 * round-tripped whole because another tool may have written keys we do not know
 * about, while this file has exactly one writer. Keeping only what the picker
 * can set is what stops a stale `permissions` map — or anything else a future
 * build once wrote here — being handed to the engine long after the surface
 * that produced it is gone.
 *
 * An object with none of the three reads as no choice at all, so `{}` on disk
 * and a missing key mean the same thing.
 */
function coerceRuntime(raw: unknown): AgentRuntimeRef | null {
  if (!isRecord(raw)) return null
  // `engine` joins the allowlist for the same reason `complexity` did at 1.1.0:
  // the narrowing keeps "only what the picker can set", and this is about to be
  // one. Left out, a bare agent set to run on Claude writes the choice, reads
  // back `runtime: null`, and the picker snaps to Default in front of the user
  // with nothing reporting a failure — the write succeeded, the read forgot.
  const engine = asString(raw.engine)
  const credential = asString(raw.credential)
  const model = asString(raw.model)
  const complexity = asString(raw.complexity)
  // Effort rides with a model and means nothing without one.
  const effort = model ? asString(raw.effort) : null
  if (!engine && !credential && !model && !complexity) return null
  const runtime: AgentRuntimeRef = {}
  if (engine) runtime.engine = engine
  if (credential) runtime.credential = credential
  if (model) runtime.model = model
  if (effort) runtime.effort = effort
  if (complexity) runtime.complexity = complexity
  return runtime
}

/**
 * Where bare agents keep their state.
 *
 * `runtimeHost.getPath` is called inside the try because this module is imported by
 * pure unit tests that never boot Electron; in the running app it cannot fail,
 * and a temp fallback keeps a test from having to mock Electron to read a file
 * it does not care about.
 */
function externalStateRoot(): string {
  try {
    return join(runtimeHost.getPath('userData'), 'external-agents')
  } catch {
    return join(tmpdir(), 'cinna-desktop-external-agents')
  }
}

/**
 * Absolute path of the desktop state file for an agent folder.
 *
 * **Two locations, and the caller says which.** A `kit` folder keeps its state
 * at `app-data/desktop.json` inside itself — the contract says that file is the
 * desktop's, and a folder that moves takes its sessions and its permission
 * grants with it.
 *
 * A `bare` folder is not ours. It is very often a git working tree the user
 * shares with other people, and dropping an untracked `app-data/` into fifteen
 * agent folders of one repository is a change to their repository that nobody
 * asked for — visible in `git status` forever, and the exact noise the update
 * check beside this feature exists to keep clean. So a bare agent's state lives
 * under `userData/external-agents/`, keyed by the folder's real path.
 *
 * ### Why `kind` is a parameter and not a probe
 *
 * This decided itself, from `existsSync(cinna-agent.json)`, so that every
 * existing caller could keep its one-argument signature. That was wrong twice,
 * and both are reachable:
 *
 * - `discoverBareAgents` counts an `AGENT.md` whatever sits beside it, so a
 *   folder carrying **both** it and a manifest is adopted as a bare agent — and
 *   the probe would
 *   then send `addAgentFolder`'s own `hidden` write *into* it, creating the
 *   untracked `app-data/` this location exists to avoid, on the very first
 *   action of adopting the folder.
 * - A bare folder that later **gains** a manifest — one `git pull` away, with
 *   the update check shipped beside this — would silently change where its
 *   state lives: `hidden` reverts (an agent the user removed comes back),
 *   `displayName` reverts (the rename is lost), and its sessions, token and
 *   standing permission grants are orphaned.
 *
 * Every caller already knows: the scanner and the service have `root.kind`, and
 * the turn runner has the agent's DTO. Re-deriving it from a file that another
 * writer can add, remove or replace bought nothing and cost both of the above.
 *
 * Keyed by `realpath` so a symlinked folder and its target are one agent, with
 * the basename kept in the filename because a directory of pure hashes is
 * impossible to reason about when something goes wrong.
 */
export function desktopStatePath(agentDir: string, kind: LocalAgentKind): string {
  if (kind !== 'bare') return join(agentDir, DESKTOP_STATE_FILE)
  let real = agentDir
  try {
    real = realpathSync(agentDir)
  } catch {
    /* a folder that has gone missing still needs a stable, derivable key */
  }
  const digest = createHash('sha256').update(real).digest('hex').slice(0, 16)
  const readable = basename(real).replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 40) || 'agent'
  return join(externalStateRoot(), `${readable}-${digest}.json`)
}

function writeAtomically(path: string, contents: string): void {
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`
  let fd: number | null = null
  try {
    fd = openSync(temp, 'w')
    writeSync(fd, contents)
    fsyncSync(fd)
    closeSync(fd)
    fd = null
    renameSync(temp, path)
  } catch (err) {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        /* the write already failed; the close error adds nothing */
      }
    }
    try {
      unlinkSync(temp)
    } catch {
      /* the temp file may never have been created */
    }
    logger.error('failed to write desktop state', { agentDir: dirname(dirname(path)), error: err })
    throw new LocalAgentError(
      'write_failed',
      'Could not save this agent’s local state.',
      err instanceof Error ? err.message : String(err)
    )
  }
}

/** The guided-build marker of a folder, under `userData` whatever its kind. */
function guidedBuildMarkerPath(agentDir: string): string {
  return `${desktopStatePath(agentDir, 'bare')}.guided-build`
}

/** External command state is keyed by captured ownership/configuration, never by a fake folder. */
export interface ExternalRuntimeStateKey { ownerId: string; agentId: string; binding: string }
export function externalRuntimeStatePath(key: ExternalRuntimeStateKey): string {
  const digest = createHash('sha256').update(JSON.stringify([key.ownerId, key.agentId, key.binding])).digest('hex')
  return join(externalStateRoot(), `runtime-${digest}.json`)
}

function readState(path: string): DesktopState {
    let text: string
    try {
      text = readFileSync(path, 'utf8')
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code !== 'ENOENT') {
        logger.warn('desktop state unreadable; using defaults', { path, code })
      }
      return { ...EMPTY_STATE }
    }
    try {
      return coerce(JSON.parse(text))
    } catch {
      logger.warn('desktop state is not valid JSON; using defaults', { path })
      return { ...EMPTY_STATE }
    }
}

export const desktopStateService = {
  readExternal(key: ExternalRuntimeStateKey): DesktopState { return readState(externalRuntimeStatePath(key)) },
  patchExternal(key: ExternalRuntimeStateKey, patch: Partial<DesktopState>): DesktopState {
    const state = { ...this.readExternal(key), ...patch }
    writeAtomically(externalRuntimeStatePath(key), `${JSON.stringify(state, null, 2)}\n`)
    return state
  },
  /** Delete a keyed state file, grants and all. Absent is fine. */
  removeExternal(key: ExternalRuntimeStateKey): void {
    rmSync(externalRuntimeStatePath(key), { force: true })
  },
  /** Read the state, or the empty state when the file is absent or unusable. */
  read(agentDir: string, kind: LocalAgentKind): DesktopState {
    const path = desktopStatePath(agentDir, kind)
    const state = readState(path)
    // Incoming kit content cannot grant local execution or cloud spending.
    const permissions = readState(`${desktopStatePath(agentDir, 'bare')}.delegations`)
    return { ...state, delegations: permissions.delegations ?? null, cloudDelegations: permissions.cloudDelegations ?? null,
      credentialsLock: permissions.credentialsLock ?? null }
  },

  /**
   * Credentials Lock: write only the `userData` sidecar's lock (null: off), leaving the
   * folder's own state file alone, so it never races a turn writing its sessions there.
   */
  setCredentialsLock(agentDir: string, lock: CredentialsLockSetting | null): void {
    const sidecar = `${desktopStatePath(agentDir, 'bare')}.delegations`
    const current = readState(sidecar)
    writeAtomically(sidecar, `${JSON.stringify({ delegations: current.delegations ?? null, cloudDelegations: current.cloudDelegations ?? null, ...(lock ? { credentialsLock: lock } : {}) })}\n`)
  },

  /** Replace the state wholesale. Creates the containing directory if needed. */
  write(agentDir: string, kind: LocalAgentKind, state: DesktopState): void {
    const { delegations, cloudDelegations, credentialsLock, ...folderState } = state
    writeAtomically(desktopStatePath(agentDir, kind), `${JSON.stringify(folderState, null, 2)}\n`)
    if (delegations !== undefined || cloudDelegations !== undefined || credentialsLock !== undefined) {
      const sidecar = `${desktopStatePath(agentDir, 'bare')}.delegations`
      // A state that does not name the lock keeps the one on disk: only a deliberate null turns it off.
      const lock = credentialsLock !== undefined ? credentialsLock : readState(sidecar).credentialsLock ?? null
      writeAtomically(sidecar, `${JSON.stringify({ delegations, cloudDelegations, ...(lock ? { credentialsLock: lock } : {}) })}\n`)
    }
    logger.debug('desktop state written', {
      sessions: Object.keys(state.sessions).length,
      hasToken: state.agentToken !== null
    })
  },

  /** Read-modify-write one or more fields. Returns the state as written. */
  patch(agentDir: string, kind: LocalAgentKind, patch: Partial<DesktopState>): DesktopState {
    const next: DesktopState = { ...this.read(agentDir, kind), ...patch }
    this.write(agentDir, kind, next)
    return next
  },

  /**
   * Delete a state file, by **path**.
   *
   * Only ever called for a **bare** agent whose folder has just gone to the
   * Trash. Its state does not live in the folder, so without this the sessions,
   * the token and the permission grants of a deleted agent would sit under
   * `userData` forever — and be inherited by whatever the user next creates at
   * the same path, since the key is that path.
   *
   * **It takes the path, not the folder, and that is the whole point.**
   * {@link desktopStatePath} keys a bare agent on `realpathSync(agentDir)`; once
   * the folder is in the Trash that call throws and the key falls back to the
   * raw path — a *different* digest wherever any component was a symlink, which
   * on macOS includes everything under `tmpdir()` (`/var` → `/private/var`), an
   * explicitly permitted root base. The unlink then raised `ENOENT` on a file
   * that was never there and the real one was left behind, which is exactly the
   * leak this function exists to prevent. So the caller resolves the path
   * *before* it moves the folder.
   *
   * A kit agent needs no equivalent: its state file was inside the folder and
   * went to the Trash with it. Failure is logged and swallowed — the folder is
   * already gone, and a leftover JSON file is not worth failing a delete over.
   */
  forgetAt(path: string): void {
    try {
      unlinkSync(path)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code !== 'ENOENT') logger.warn('could not remove desktop state', { path, code })
    }
  },

  /**
   * Whether this agent's guided first build was finished (Start building) or
   * dismissed (Skip guidance). Kept under `userData`, beside the delegation
   * permissions, and never in the folder: it is this machine's answer about
   * the person, not something the agent carries to anyone it is shared with.
   * Keyed by the folder's real path, so a moved folder asks again.
   */
  guidedBuildDone(agentDir: string): boolean {
    try {
      const raw: unknown = JSON.parse(readFileSync(guidedBuildMarkerPath(agentDir), 'utf8'))
      return isRecord(raw) && raw.done === true
    } catch {
      return false
    }
  },

  /** Record the guided build as done or dismissed. Idempotent. */
  markGuidedBuildDone(agentDir: string): void {
    writeAtomically(guidedBuildMarkerPath(agentDir), `${JSON.stringify({ done: true, at: Date.now() })}\n`)
  },

  /** What the renderer is allowed to know. The token is reported, never sent. */
  summarize(state: DesktopState): LocalAgentDesktopSummary {
    return {
      localApiBaseUrl: state.localApiBaseUrl,
      hasAgentToken: state.agentToken !== null,
      sessionCount: Object.keys(state.sessions).length,
      lastStatusAt: state.lastStatus?.at ?? null,
      claudeApproval: state.claudeApproval,
      codexApproval: state.codexApproval ?? null,
      antigravityApproval: state.antigravityApproval ?? null,
      handovers: state.handovers ?? null,
      delegations: state.delegations ?? null,
      cloudDelegations: state.cloudDelegations ?? null
    }
  }
}

function coerceServiceCredentials(raw: unknown): ServiceCredentialAttachments {
  // First entry of a ref wins; `auto` survives only as a `{ slot }` with a string slot (old state has none: manual).
  const refs = (value: unknown): ServiceCredentialAttachmentRef[] => {
    if (!Array.isArray(value)) return []
    const out: ServiceCredentialAttachmentRef[] = []
    for (const v of value.filter(isRecord)) {
      if (typeof v.ref !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(v.ref) || out.some(o => o.ref === v.ref)) continue
      const slot = isRecord(v.auto) && typeof v.auto.slot === 'string' && v.auto.slot !== '' ? v.auto.slot : null
      out.push(slot === null ? { ref: v.ref } : { ref: v.ref, auto: { slot } })
    }
    return out
  }
  if (!isRecord(raw)) return { local: [], accounts: {} }
  const accounts: ServiceCredentialAttachments['accounts'] = {}
  if (isRecord(raw.accounts)) for (const [key, value] of Object.entries(raw.accounts)) {
    if (/^[a-f0-9]{16}$/.test(key)) accounts[key] = refs(value)
  }
  return { local: refs(raw.local), accounts }
}
