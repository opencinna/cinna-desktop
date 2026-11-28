/**
 * Credentials Lock and scheduled runs (L4): a scheduled command, or the agent turn a
 * scheduled prompt starts, reads a locked agent's credentials with nobody watching. When
 * the broker answers such a read `locked` (423: the prompt was refused, nobody answered
 * within the hold, or the agent locked while it waited), the lock service records it here
 * — only while that scheduled run alone holds the agent (`turnLock` origin with its
 * `runId`: a command's occurrence id, a prompt run's job run id). The run's completion
 * takes its own record. A command that failed with one becomes an Inbox item saying the
 * credentials stayed locked during it (one that succeeded drops it); a prompt run raises
 * the item however its turn ended (`scriptRuntimeService`), once per run.
 *
 * A main-side signal rather than the script's own `CredentialLocked` text, which is the
 * kit's to word and is never parsed here. In memory, like the GitHub needs: a restart
 * forgets the items (the occurrence's own reason stays in the schedule's history).
 *
 * Core module: no Electron.
 */
import { nanoid } from 'nanoid'
import { CREDENTIALS_PROTECT_OWNER, turnLock } from '../localAgents/turnLock'
import type { CredentialsLockMissReason, CredentialsLockedInboxItem } from '../../../shared/inbox'

/** What the broker refused while a scheduled run held the agent. */
export interface ScheduledLockMiss {
  agentName: string
  credentialNames: string[]
  reason: CredentialsLockMissReason
  at: number
}

/** Refusals by the scheduled run (occurrence id) that alone held the agent, until its completion takes them. */
const misses = new Map<string, ScheduledLockMiss>()
/** Inbox items, per profile. */
const items = new Map<string, CredentialsLockedInboxItem[]>()
/** At most this many per profile: the oldest go first. */
const MAX_ITEMS = 50

export const scheduledLockMisses = {
  /**
   * A locked agent's read was answered `locked`. Recorded only when exactly one shared hold
   * is on the agent and it is a scheduled run's with its id (only those carry `runId`): with a
   * chat turn, a command or a second schedule holding it too, the read cannot be told apart,
   * so nobody is blamed.
   */
  record(agentId: string, agentName: string, credentialNames: string[], reason: CredentialsLockMissReason, now = Date.now()): void {
    // Cinna's own protection hold is no company: it reads no credential.
    const origins = turnLock.sharedOrigins(agentId, CREDENTIALS_PROTECT_OWNER)
    const only = origins.length === 1 ? origins[0] : null
    if (!only?.runId) return
    const before = misses.get(only.runId)
    misses.set(only.runId, {
      agentName,
      credentialNames: [...new Set([...(before?.credentialNames ?? []), ...credentialNames.filter((name) => name)])],
      reason,
      at: now
    })
  },

  /** The refusal recorded for this scheduled run, forgetting it. */
  take(runId: string): ScheduledLockMiss | null {
    const miss = misses.get(runId) ?? null
    misses.delete(runId)
    return miss
  },

  /** A scheduled command failed with a refusal, or a prompt run had one: the Inbox says so. One item per agent and schedule, the newest. */
  raise(userId: string, input: { agentId: string; scheduleName: string; miss: ScheduledLockMiss; runKind?: 'command' | 'prompt' }): CredentialsLockedInboxItem {
    const item: CredentialsLockedInboxItem = {
      kind: 'credentials_locked',
      id: nanoid(),
      agentId: input.agentId,
      agentName: input.miss.agentName,
      scheduleName: input.scheduleName,
      ...(input.runKind === 'prompt' ? { runKind: 'prompt' as const } : {}),
      credentialNames: input.miss.credentialNames,
      reason: input.miss.reason,
      at: new Date(input.miss.at)
    }
    const kept = (items.get(userId) ?? []).filter((other) => other.agentId !== item.agentId || other.scheduleName !== item.scheduleName)
    items.set(userId, [...kept, item].slice(-MAX_ITEMS))
    return item
  },

  /** This profile's items, oldest first. */
  list(userId: string): CredentialsLockedInboxItem[] {
    return [...(items.get(userId) ?? [])]
  },

  /** Dismiss one item. False when it was already gone. */
  dismiss(userId: string, id: unknown): boolean {
    if (typeof id !== 'string') return false
    const list = items.get(userId) ?? []
    const kept = list.filter((item) => item.id !== id)
    items.set(userId, kept)
    return kept.length !== list.length
  },

  /** Tests only. */
  reset(): void {
    misses.clear()
    items.clear()
  }
}
