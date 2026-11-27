/**
 * Credentials Lock: each locked agent's unlock window, the broker reads held while
 * the user is asked, and the one presence prompt in flight per agent.
 *
 * A locked agent's credentials are never written to disk; scripts read them from
 * the loopback broker (`POST /credentials/all` on the credential token server), and
 * `serviceCredentialService` asks {@link credentialsLockService.request} before it
 * answers. While the agent is unlocked the answer is immediate and restarts the
 * window. While it is locked the request is held (at most 90 s), the user is asked
 * once (requests arriving meanwhile join that prompt), and an approval unlocks the
 * agent for its window and answers every held request; a refusal or the hold's end
 * answers `locked`, which the broker sends as 423.
 *
 * The window (Lock after) counts from the agent's last broker request, turn or
 * command ({@link touch}); when it ends while a turn or command still holds the
 * agent, it is re-armed instead and restarts once the agent is free. A prompt the
 * host cannot cancel (macOS `promptTouchID`) may outlive its hold: its approval still
 * unlocks (it is real presence), and new requests join it rather than raise another.
 *
 * Locking clears the unlocked state, deletes the agent's scratch directory (where a
 * reader writes a service-account key file a library needs a path for) and fails
 * every held request. Quitting, screen lock, sleep and user switch lock every agent
 * ({@link lockAll}, wired by the hub and the desktop host).
 *
 * A held read answered `locked` while a scheduled run holds the agent is recorded in
 * `scheduledLockMisses`, so the run's failure can say why in the Inbox.
 *
 * Core module: no Electron. Presence is the host's optional `runtimeHost.presence`.
 */
import { chmodSync, existsSync, lstatSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { runtimeHost } from '../../host/runtimeHost'
import { publishEvent } from '../../host/events'
import { turnLock } from '../localAgents/turnLock'
import { agentCredentialKey } from '../serviceCredentials/files'
import { createLogger } from '../../logger/logger'
import { scheduledLockMisses } from './scheduledLockMisses'
import type { CredentialsLockMissReason } from '../../../shared/inbox'
import { CREDENTIALS_LOCK_CHANGED, type CredentialsLockMethod, type CredentialsLockStatusDto } from '../../../shared/credentialsLock'

const logger = createLogger('credentials-lock')

/** How long the broker holds a request for the user; under the readers' 120 s HTTP timeout. */
export const CREDENTIALS_LOCK_HOLD_MS = 90_000

/** What the caller knows of the agent at the time: its name, window and scratch directory. */
export interface CredentialsLockAgent { name: string; lockAfterMs: number; scratch: string }

/** Why a held read was answered `locked`; absent when nothing refused it (the client left, a reset). */
type LockedWhy = CredentialsLockMissReason
interface Waiter { names: string[]; settle(unlocked: boolean, why?: LockedWhy): void }
interface AgentState {
  unlocked: boolean
  /** Epoch ms the window ends; null while locked or with Until Cinna quits (0). */
  until: number | null
  lockAfterMs: number
  scratch: string | null
  name: string
  timer: ReturnType<typeof setTimeout> | null
  /** A free-wait is registered with the turn lock (the window ended while held). */
  awaitingFree: boolean
  /** The read's presence prompt in flight, if any. */
  prompt: Promise<boolean> | null
  /** The last sheet asked for this agent (a read's or the setter's): the next one waits for it. */
  sheet: Promise<unknown> | null
  waiters: Set<Waiter>
  pendingSince: number | null
}

const states = new Map<string, AgentState>()
/** Told when an agent locks (its in-memory delivery is dropped there). */
const lockedListeners: Array<(agentId: string) => void> = []

function entry(agentId: string, agent?: CredentialsLockAgent): AgentState {
  let s = states.get(agentId)
  if (!s) {
    s = { unlocked: false, until: null, lockAfterMs: 300_000, scratch: null, name: agentId, timer: null, awaitingFree: false, prompt: null, sheet: null, waiters: new Set(), pendingSince: null }
    states.set(agentId, s)
  }
  if (agent) { s.name = agent.name; s.lockAfterMs = agent.lockAfterMs; s.scratch = agent.scratch }
  return s
}

function changed(agentId: string): void { publishEvent(CREDENTIALS_LOCK_CHANGED, { agentId }) }

function presence(): NonNullable<typeof runtimeHost.presence> | undefined {
  try { return runtimeHost.presence } catch { return undefined }
}
function holdMs(): number {
  const ms = presence()?.holdMs
  return typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? ms : CREDENTIALS_LOCK_HOLD_MS
}

/** Ask the host for presence. Never rejects: no host presence, or any failure, is a refusal. */
async function ask(reason: string): Promise<boolean> {
  const host = presence()
  if (!host) { logger.warn('No presence check on this host: a locked agent stays locked'); return false }
  try { return (await host.prompt(reason)) === true }
  catch (error) { logger.warn('The presence prompt failed', { error: error instanceof Error ? error.message : String(error) }); return false }
}

/** `<userData>/credentials-scratch/`, every agent's scratch directory under it. */
export function credentialsScratchRoot(): string { return join(runtimeHost.getPath('userData'), 'credentials-scratch') }
/** `<userData>/credentials-scratch/<agent credential key>/`: the agent's scratch directory (made only at unlock). */
export function credentialsScratchDir(agentDir: string): string { return join(credentialsScratchRoot(), agentCredentialKey(agentDir)) }

function removeScratch(path: string | null): void {
  if (!path) return
  try { rmSync(path, { recursive: true, force: true }) }
  catch (error) { logger.warn('A credentials scratch directory was not removed', { error: error instanceof Error ? error.message : String(error) }) }
}
function makeScratch(path: string | null): void {
  if (!path) return
  try {
    const root = credentialsScratchRoot()
    if (!existsSync(root)) mkdirSync(root, { recursive: true, mode: 0o700 })
    chmodSync(root, 0o700)
    if (existsSync(path) && (lstatSync(path).isSymbolicLink() || !lstatSync(path).isDirectory())) rmSync(path, { recursive: true, force: true })
    if (!existsSync(path)) mkdirSync(path, { mode: 0o700 })
    chmodSync(path, 0o700)
  } catch (error) { logger.warn('A credentials scratch directory was not made', { error: error instanceof Error ? error.message : String(error) }) }
}

function clearTimer(s: AgentState): void { if (s.timer) { clearTimeout(s.timer); s.timer = null } }

/** Start (or restart) the window from now. */
function arm(agentId: string, s: AgentState): void {
  clearTimer(s)
  if (s.lockAfterMs === 0) { s.until = null; return }
  s.until = Date.now() + s.lockAfterMs
  s.timer = setTimeout(() => expire(agentId), s.lockAfterMs)
  s.timer.unref?.()
}

/** The window ended: lock, unless a turn or command still holds the agent. */
function expire(agentId: string): void {
  const s = states.get(agentId)
  if (!s || !s.unlocked) return
  s.timer = null
  if (turnLock.sharedOrigins(agentId).length > 0) {
    // Re-armed while the agent is held, and counted afresh once it is free.
    arm(agentId, s)
    if (!s.awaitingFree) {
      s.awaitingFree = true
      turnLock.whenFree(agentId, () => {
        s.awaitingFree = false
        if (states.get(agentId) === s && s.unlocked) { arm(agentId, s); changed(agentId) }
      })
    }
    changed(agentId)
    return
  }
  lockState(agentId, s, 'window ended')
}

function unlockState(agentId: string, s: AgentState): void {
  s.unlocked = true
  makeScratch(s.scratch)
  arm(agentId, s)
  logger.info('Credentials unlocked', { agentId })
}

function settleWaiters(s: AgentState, unlocked: boolean, why?: LockedWhy): void {
  const waiters = [...s.waiters]
  s.waiters.clear(); s.pendingSince = null
  for (const waiter of waiters) waiter.settle(unlocked, why)
}

function lockState(agentId: string, s: AgentState, why: string): void {
  const was = s.unlocked
  s.unlocked = false; s.until = null
  clearTimer(s)
  removeScratch(s.scratch)
  const held = s.waiters.size
  settleWaiters(s, false, 'locked')
  if (was || held) logger.info('Credentials locked', { agentId, why })
  for (const listener of lockedListeners) {
    try { listener(agentId) } catch (error) { logger.warn('A lock listener failed', { error: error instanceof Error ? error.message : String(error) }) }
  }
  changed(agentId)
}

/** "<Agent> wants to use <first>", "… and N more" when several distinct credentials wait. */
export function credentialsLockReason(agentName: string, names: string[]): string {
  const distinct = [...new Set(names.filter(n => n))]
  if (!distinct.length) return `${agentName} wants to use its credentials`
  return `${agentName} wants to use ${distinct[0]}${distinct.length > 1 ? ` and ${distinct.length - 1} more` : ''}`
}

function pendingNames(s: AgentState): string[] {
  return [...new Set([...s.waiters].flatMap(w => w.names))]
}

/**
 * One system sheet at a time per agent: `reason` is asked once the sheet before it (a read's
 * or the setter's) has been answered. The macOS sheet cannot be cancelled, so two would stack.
 */
function sheet(s: AgentState, reason: () => string): Promise<boolean> {
  // Asked at once when no sheet is up; otherwise once the one before it has been answered.
  const next = s.sheet ? s.sheet.catch(() => undefined).then(() => ask(reason())) : ask(reason())
  s.sheet = next
  void next.finally(() => { if (s.sheet === next) s.sheet = null })
  return next
}

/** Raise the agent's prompt unless one is in flight. Its answer settles every held request. */
function raise(agentId: string, s: AgentState, names: string[]): Promise<boolean> {
  if (s.prompt) return s.prompt
  // Worded when the sheet shows, with every read held by then.
  const prompt = sheet(s, () => credentialsLockReason(s.name, s.waiters.size ? pendingNames(s) : names)).then(approved => {
    if (s.prompt === prompt) s.prompt = null
    if (states.get(agentId) !== s) return approved
    if (approved) {
      // A late approval (after the hold ended) still unlocks: it is real presence.
      unlockState(agentId, s)
      settleWaiters(s, true)
    } else {
      logger.info('Credentials stay locked: the user did not confirm', { agentId })
      settleWaiters(s, false, 'refused')
    }
    changed(agentId)
    return approved
  })
  s.prompt = prompt
  return prompt
}

export const credentialsLockService = {
  /** The method this host confirms an unlock with. */
  method(): CredentialsLockMethod { return presence()?.method ?? 'in-app' },

  isUnlocked(agentId: string): boolean { return states.get(agentId)?.unlocked === true },

  /**
   * A broker read (or a locked agent's access-token request): resolves `true` once the
   * agent is unlocked (at once when it is, restarting the window), `false` when the user
   * refused, the hold ended, the agent was locked meanwhile, or `signal` aborted (the
   * client went away). `names`: the credentials it asks for, for the prompt's reason.
   */
  request(agentId: string, agent: CredentialsLockAgent, names: string[], signal?: AbortSignal): Promise<boolean> {
    const s = entry(agentId, agent)
    if (s.unlocked) { arm(agentId, s); changed(agentId); return Promise.resolve(true) }
    if (signal?.aborted) return Promise.resolve(false)
    return new Promise<boolean>(resolve => {
      let done = false
      const waiter: Waiter = {
        names,
        settle(unlocked, why) {
          if (done) return
          done = true
          clearTimeout(timer)
          signal?.removeEventListener('abort', abort)
          s.waiters.delete(waiter)
          if (!s.waiters.size) s.pendingSince = null
          // A scheduled run's refused read: its completion turns a failure into an Inbox item.
          if (!unlocked && why) scheduledLockMisses.record(agentId, s.name, names, why)
          resolve(unlocked)
        }
      }
      const timer = setTimeout(() => { waiter.settle(false, 'timeout'); changed(agentId) }, holdMs())
      timer.unref?.()
      const abort = (): void => { waiter.settle(false); changed(agentId) }
      signal?.addEventListener('abort', abort, { once: true })
      s.waiters.add(waiter)
      s.pendingSince ??= Date.now()
      changed(agentId)
      void raise(agentId, s, pendingNames(s))
    })
  },

  /** A turn or command of an unlocked agent started: its window counts from now. */
  touch(agentId: string, agent?: CredentialsLockAgent): void {
    const s = states.get(agentId)
    if (!s) { if (agent) entry(agentId, agent); return }
    if (agent) entry(agentId, agent)
    if (s.unlocked) { arm(agentId, s); changed(agentId) }
  },

  /**
   * Unlock now (the notice's and the Security tab's Unlock): raise the prompt for what is
   * held, or up front. A prompt already in flight is not raised twice.
   */
  async unlock(agentId: string, agent: CredentialsLockAgent): Promise<'unlocked' | 'denied' | 'prompt_open'> {
    const s = entry(agentId, agent)
    if (s.unlocked) { arm(agentId, s); changed(agentId); return 'unlocked' }
    if (s.prompt) return 'prompt_open'
    return (await raise(agentId, s, pendingNames(s))) ? 'unlocked' : 'denied'
  },

  /** Ask for presence outside a read (turning the lock off, a longer window), after any sheet up for the agent. */
  confirm(agentId: string, reason: string): Promise<boolean> { return sheet(entry(agentId), () => reason) },

  /** Called with the agent's id whenever it locks (a lock, lockAll, the window ending, the setting going off). */
  onLocked(listener: (agentId: string) => void): void { lockedListeners.push(listener) },

  /** Lock one agent now. */
  lock(agentId: string, why = 'lock now'): void {
    const s = states.get(agentId)
    if (s) lockState(agentId, s, why)
  },

  /** Lock every agent (quit, screen lock, sleep, user switch, logout). */
  lockAll(why: string): void {
    for (const [agentId, s] of states) if (s.unlocked || s.waiters.size) lockState(agentId, s, why)
  },

  /** The setting went off (or the agent left): lock it and forget its state. */
  forget(agentId: string): void {
    const s = states.get(agentId)
    if (!s) return
    lockState(agentId, s, 'lock turned off')
    states.delete(agentId)
  },

  /** Startup: every scratch directory a previous run left. */
  sweepScratch(): void { removeScratch(credentialsScratchRoot()) },

  /** The live part of the status DTO. */
  status(agentId: string): Pick<CredentialsLockStatusDto, 'state' | 'until' | 'method' | 'pending'> {
    const s = states.get(agentId)
    const names = s ? pendingNames(s) : []
    return {
      state: s?.unlocked ? 'unlocked' : 'locked',
      until: s?.unlocked ? s.until : null,
      method: this.method(),
      pending: s && s.waiters.size ? { credentialNames: names, since: s.pendingSince ?? Date.now() } : null
    }
  },

  /** Tests only: drop every state and timer. */
  reset(): void {
    for (const s of states.values()) { clearTimer(s); settleWaiters(s, false) }
    states.clear()
  }
}
