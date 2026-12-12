/**
 * Whether a profile can send user messages (feature "Contract", Discovery):
 * a signed-in `cinna_user` profile whose instance advertises `messages >= 1`
 * in `/.well-known/cinna-desktop`. Absent — an older core — hides the tool,
 * its prompt line and every surface (V9).
 *
 * The same shape as the artifacts support in `publishService.ts`: an answer
 * per profile, the last supported one kept across launches (`message_support`)
 * so a relaunch offers the tool before core answers again, a growing retry
 * while discovery cannot be read, and a push on `messages:support-changed`
 * whenever the answer changes.
 *
 * Core service: no Electron, no window.
 */

import {
  MESSAGES_SUPPORT_CHANGED_CHANNEL,
  type MessagesSupport
} from '../../../shared/messages'

export interface MessagesSupportDeps {
  /** The active profile. */
  profileId: () => string
  /** The profile's Cinna account, or null when it is not one. */
  account: (profileId: string) => { serverUrl: string; signedIn: boolean } | null
  /** The discovery document (`cinna-oauth` caches it). */
  discover: (serverUrl: string) => Promise<{ messages?: number; instance_name?: string }>
  publishEvent: (channel: string, payload: unknown) => void
  /** The last supported answer per (profile, server), kept across launches. */
  memory?: {
    get(profileUserId: string, serverUrl: string): { instanceName?: string } | null
    set(profileUserId: string, serverUrl: string, support: { instanceName?: string }): void
    forget(profileUserId: string, serverUrl: string): void
  }
  /** Run `run` after `ms`; returns a cancel. Defaults to an unref'd `setTimeout`. */
  schedule?: (run: () => void, ms: number) => () => void
}

/** The retry delays while core cannot be reached: 1s, 2s, 4s … capped here. */
export const MESSAGES_SUPPORT_RETRY_MAX_MS = 30_000

const UNSUPPORTED: MessagesSupport = { supported: false }

function defaultSchedule(run: () => void, ms: number): () => void {
  const timer = setTimeout(run, ms)
  timer.unref?.()
  return () => clearTimeout(timer)
}

const same = (a: MessagesSupport, b: MessagesSupport): boolean =>
  a.supported === b.supported && (a.level ?? 0) === (b.level ?? 0) && (a.instanceName ?? '') === (b.instanceName ?? '')

export function createMessagesSupport(deps: MessagesSupportDeps) {
  const answers = new Map<string, { serverUrl: string | null; support: MessagesSupport }>()
  const inflight = new Map<string, Promise<{ support: MessagesSupport; serverUrl: string | null }>>()
  const schedule = deps.schedule ?? defaultSchedule
  let retry: { profile: string; attempt: number; cancel: (() => void) | null } | null = null

  function remembered(profile: string, serverUrl: string): { instanceName?: string } | null {
    try {
      return deps.memory?.get(profile, serverUrl) ?? null
    } catch {
      return null
    }
  }

  /** A supported answer known for the profile's current server: this session's, else the last launch's. */
  function knownSupported(profile: string): { support: MessagesSupport; serverUrl: string } | null {
    const account = deps.account(profile)
    if (!account || !account.signedIn) return null
    const held = answers.get(profile)
    if (held && held.serverUrl === account.serverUrl && held.support.supported) return { support: held.support, serverUrl: account.serverUrl }
    const base = remembered(profile, account.serverUrl)
    if (!base) return null
    // Only remembered: read as step 1 until core answers again (no level is kept across launches).
    const support: MessagesSupport = { supported: true, level: 1, ...(base.instanceName ? { instanceName: base.instanceName } : {}) }
    answers.set(profile, { serverUrl: account.serverUrl, support })
    return { support, serverUrl: account.serverUrl }
  }

  function settle(profile: string, serverUrl: string | null, support: MessagesSupport): void {
    const before = answers.get(profile)?.support ?? UNSUPPORTED
    answers.set(profile, { serverUrl, support })
    if (!same(before, support)) deps.publishEvent(MESSAGES_SUPPORT_CHANGED_CHANNEL, { profileId: profile, support })
  }

  function stopRetry(profile?: string): void {
    if (!retry || (profile !== undefined && retry.profile !== profile)) return
    retry.cancel?.()
    retry = null
  }

  function scheduleRetry(profile: string): void {
    if (retry && retry.profile !== profile) stopRetry()
    if (retry?.cancel) return
    const state = retry ?? { profile, attempt: 0, cancel: null }
    retry = state
    const delay = Math.min(1000 * 2 ** state.attempt, MESSAGES_SUPPORT_RETRY_MAX_MS)
    state.attempt += 1
    state.cancel = schedule(() => {
      state.cancel = null
      if (retry !== state) return
      if (deps.profileId() !== profile) {
        retry = null
        return
      }
      void supportFor(profile).catch(() => {})
    }, delay)
  }

  async function compute(profile: string): Promise<{ support: MessagesSupport; serverUrl: string | null; transient?: boolean; absentOn?: string }> {
    const account = deps.account(profile)
    if (!account || !account.signedIn) return { support: UNSUPPORTED, serverUrl: null }
    let discovery: { messages?: number; instance_name?: string }
    try {
      discovery = await deps.discover(account.serverUrl)
    } catch {
      return { support: UNSUPPORTED, serverUrl: null, transient: true }
    }
    if (typeof discovery.messages !== 'number' || discovery.messages < 1) return { support: UNSUPPORTED, serverUrl: null, absentOn: account.serverUrl }
    const instanceName = typeof discovery.instance_name === 'string' ? discovery.instance_name.trim() : ''
    return { support: { supported: true, level: Math.floor(discovery.messages), ...(instanceName ? { instanceName } : {}) }, serverUrl: account.serverUrl }
  }

  function supportFor(profile: string): Promise<{ support: MessagesSupport; serverUrl: string | null }> {
    const running = inflight.get(profile)
    if (running) return running
    const run = (async () => {
      if (retry && retry.profile !== deps.profileId()) stopRetry()
      const computed = await compute(profile)
      if (computed.transient) {
        if (profile === deps.profileId()) scheduleRetry(profile)
        const known = knownSupported(profile)
        if (known) return known
        settle(profile, null, UNSUPPORTED)
        return { support: UNSUPPORTED, serverUrl: null }
      }
      stopRetry(profile)
      try {
        if (computed.support.supported && computed.serverUrl) {
          const kept = remembered(profile, computed.serverUrl)
          const next = computed.support.instanceName ? { instanceName: computed.support.instanceName } : {}
          if (!kept || (kept.instanceName ?? '') !== (next.instanceName ?? '')) deps.memory?.set(profile, computed.serverUrl, next)
        } else if (computed.absentOn) {
          deps.memory?.forget(profile, computed.absentOn)
        }
      } catch {
        // The memory is a head start; the live answer stands without it.
      }
      settle(profile, computed.serverUrl, computed.support)
      return { support: computed.support, serverUrl: computed.serverUrl }
    })().finally(() => inflight.delete(profile))
    inflight.set(profile, run)
    return run
  }

  return {
    /**
     * The active profile's answer. Never throws. A supported answer already
     * known comes back at once and is revalidated in the background (a change
     * is pushed); otherwise core is asked and awaited.
     */
    async support(): Promise<MessagesSupport> {
      const profile = deps.profileId()
      try {
        const known = knownSupported(profile)
        if (known) {
          void supportFor(profile).catch(() => {})
          return known.support
        }
        return (await supportFor(profile)).support
      } catch {
        return UNSUPPORTED
      }
    },

    /** The last answer for `profile` (or the active one), without asking again. False until one exists. */
    supportedNow(profile: string = deps.profileId()): MessagesSupport {
      try {
        return knownSupported(profile)?.support ?? UNSUPPORTED
      } catch {
        return UNSUPPORTED
      }
    }
  }
}

export type MessagesSupportService = ReturnType<typeof createMessagesSupport>
