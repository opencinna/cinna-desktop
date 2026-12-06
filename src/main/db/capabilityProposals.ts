import { randomUUID } from 'node:crypto'
import { and, asc, desc, eq, inArray, isNull } from 'drizzle-orm'
import { getDb } from './client'
import { capabilityProposals, capabilitySourceTrust } from './schema'
import type { CapabilityProposalState } from '../../shared/capabilityDiscovery'

export type CapabilityProposalRow = typeof capabilityProposals.$inferSelect
export type CapabilityProposalInsert = Omit<CapabilityProposalRow, 'id' | 'createdAt' | 'updatedAt' | 'continuationPosted' | 'canRemember' | 'action' | 'brief' | 'article'> & {
  continuationPosted?: boolean
  canRemember?: boolean
  action?: CapabilityProposalRow['action']
  brief?: string | null
  article?: CapabilityProposalRow['article']
}
export type CapabilityProposalPatch = Partial<Omit<CapabilityProposalRow, 'id' | 'profileUserId' | 'chatId' | 'agentId' | 'createdAt'>>
export type CapabilitySourceTrustRow = typeof capabilitySourceTrust.$inferSelect

/** The open states: what counts against the per-chat limit (DD7). */
export const OPEN_PROPOSAL_STATES: CapabilityProposalState[] = ['proposed', 'installing', 'needs_signin']

/**
 * Capability proposals (DD8). Rows are keyed by id; every read is scoped to
 * the profile that owns the proposal. `update` stamps `updatedAt` itself;
 * `transition` changes a row only from the state the caller read, so two
 * actions racing on one proposal cannot both move it.
 */
export const capabilityProposalRepo = {
  insert(values: CapabilityProposalInsert, now = Date.now()): CapabilityProposalRow {
    const row: CapabilityProposalRow = {
      ...values,
      id: randomUUID(),
      continuationPosted: values.continuationPosted ?? false,
      canRemember: values.canRemember ?? false,
      action: values.action ?? null,
      brief: values.brief ?? null,
      article: values.article ?? null,
      createdAt: now,
      updatedAt: now
    }
    getDb().insert(capabilityProposals).values(row).run()
    return row
  },

  get(profileUserId: string, id: string): CapabilityProposalRow | null {
    return (
      getDb()
        .select()
        .from(capabilityProposals)
        .where(and(eq(capabilityProposals.id, id), eq(capabilityProposals.profileUserId, profileUserId)))
        .get() ?? null
    )
  },

  /** A chat's proposals, oldest first. */
  listForChat(profileUserId: string, chatId: string): CapabilityProposalRow[] {
    return getDb()
      .select()
      .from(capabilityProposals)
      .where(and(eq(capabilityProposals.chatId, chatId), eq(capabilityProposals.profileUserId, profileUserId)))
      .orderBy(asc(capabilityProposals.createdAt))
      .all()
  },

  /** Every profile's proposals in these states (the app-start sweep). */
  listInStates(states: CapabilityProposalState[]): CapabilityProposalRow[] {
    return getDb().select().from(capabilityProposals).where(inArray(capabilityProposals.state, states)).all()
  },

  /** Change a row, only while it is still in `from` when given. Answers the row after, or null when nothing changed. */
  update(profileUserId: string, id: string, patch: CapabilityProposalPatch, from?: CapabilityProposalState, now = Date.now()): CapabilityProposalRow | null {
    const where = and(
      eq(capabilityProposals.id, id),
      eq(capabilityProposals.profileUserId, profileUserId),
      ...(from ? [eq(capabilityProposals.state, from)] : [])
    )
    const result = getDb().update(capabilityProposals).set({ ...patch, updatedAt: now }).where(where).run()
    return result.changes > 0 ? this.get(profileUserId, id) : null
  }
}

/**
 * Sources trusted for automatic installs (DD13). Legacy: trust now lives in core
 * (`/api/v1/capabilities/trusted-sources`) and nothing reads this table; it is
 * left in place on purpose, with its migration, so existing profiles keep their data.
 */
export const capabilitySourceTrustRepo = {
  /** Newest first. */
  list(profileUserId: string): CapabilitySourceTrustRow[] {
    return getDb()
      .select()
      .from(capabilitySourceTrust)
      .where(eq(capabilitySourceTrust.profileUserId, profileUserId))
      .orderBy(desc(capabilitySourceTrust.createdAt))
      .all()
  },

  /** A row for this agent, or for all agents, that trusts `sourceId`. */
  find(profileUserId: string, agentId: string, sourceId: string): CapabilitySourceTrustRow | null {
    return (
      this.list(profileUserId).find((row) => row.sourceId === sourceId && (row.agentId === null || row.agentId === agentId)) ?? null
    )
  },

  /** Trust `sourceId` for one agent, or (`agentId` null) all agents. A second call keeps the first row and its label. */
  upsert(profileUserId: string, agentId: string | null, sourceId: string, sourceName: string, now = Date.now()): CapabilitySourceTrustRow {
    const existing = getDb()
      .select()
      .from(capabilitySourceTrust)
      .where(
        and(
          eq(capabilitySourceTrust.profileUserId, profileUserId),
          eq(capabilitySourceTrust.sourceId, sourceId),
          agentId === null ? isNull(capabilitySourceTrust.agentId) : eq(capabilitySourceTrust.agentId, agentId)
        )
      )
      .get()
    if (existing) return existing
    const row: CapabilitySourceTrustRow = { id: randomUUID(), profileUserId, agentId, sourceId, sourceName, createdAt: now }
    getDb().insert(capabilitySourceTrust).values(row).run()
    return row
  },

  /** Answers whether a row of this profile went. */
  remove(profileUserId: string, id: string): boolean {
    const result = getDb()
      .delete(capabilitySourceTrust)
      .where(and(eq(capabilitySourceTrust.id, id), eq(capabilitySourceTrust.profileUserId, profileUserId)))
      .run()
    return result.changes > 0
  }
}
