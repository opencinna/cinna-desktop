import { and, eq } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import { getDb } from './client'
import { agentMcpProviders, mcpProviders } from './schema'

export type McpProviderRow = typeof mcpProviders.$inferSelect

export interface UpsertInput {
  id?: string
  name: string
  transportType: 'stdio' | 'sse' | 'streamable-http'
  command?: string | null
  args?: string[] | null
  url?: string | null
  env?: Record<string, string> | null
  enabled?: boolean
  /** Set on insert only — marks a provider auto-created from a synced job dep. */
  createdBySync?: boolean
  authType?: 'oauth' | 'bearer'
  /**
   * Encrypted bearer token. `undefined` preserves whatever is already stored
   * (the caller didn't touch it — mirrors how OAuth tokens are never passed
   * through the normal upsert path either); `null` clears it explicitly.
   */
  bearerTokenEncrypted?: Buffer | null
  /**
   * Set on insert only: the addon directory entry this provider is created
   * from. An update never moves it, so a provider stays the entry it came from.
   */
  registryRef?: { source: string; id: string } | null
  /** Set on insert only: the plugin snapshot that owns this provider (`plugin:<entry_uuid>@<sha256>`). */
  managedBy?: string | null
  /** A managed provider's encrypted placeholder values. `undefined` keeps what is stored; `null` clears it. */
  envSecretEncrypted?: Buffer | null
  /** A managed provider's spec (`mcp/managed.ts`). `undefined` keeps what is stored. */
  managedSpec?: import('../mcp/managed').ManagedSpec | null
}

export interface UpsertResult {
  id: string
  created: boolean
  row: McpProviderRow
}

export const mcpProviderRepo = {
  list(userId: string): McpProviderRow[] {
    return getDb()
      .select()
      .from(mcpProviders)
      .where(eq(mcpProviders.userId, userId))
      .all()
  },

  /** The oldest of this scope's providers created from the directory entry `ref`. */
  findByRegistryRef(userId: string, ref: { source: string; id: string }): McpProviderRow | undefined {
    return mcpProviderRepo
      .list(userId)
      .filter((row) => row.registryRef?.source === ref.source && row.registryRef?.id === ref.id)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())[0]
  },

  /** Every scope's providers a plugin owns (`managed_by` set): what garbage collection weighs against the pins. */
  listAllManaged(): McpProviderRow[] {
    return getDb()
      .select()
      .from(mcpProviders)
      .all()
      .filter((row) => typeof row.managedBy === 'string' && row.managedBy !== '')
  },

  getOwned(userId: string, id: string): McpProviderRow | undefined {
    return getDb()
      .select()
      .from(mcpProviders)
      .where(and(eq(mcpProviders.id, id), eq(mcpProviders.userId, userId)))
      .get()
  },

  upsert(userId: string, input: UpsertInput): UpsertResult {
    const db = getDb()
    const id = input.id ?? nanoid()

    return db.transaction((tx) => {
      const existing = input.id
        ? tx
            .select()
            .from(mcpProviders)
            .where(and(eq(mcpProviders.id, input.id), eq(mcpProviders.userId, userId)))
            .get()
        : undefined

      if (input.id && !existing) {
        throw new Error('MCP provider not found')
      }

      if (existing) {
        const endpointChanged = existing.transportType !== input.transportType || existing.url !== (input.url ?? null) ||
          existing.authType !== (input.authType ?? existing.authType)
        const changed = endpointChanged || existing.command !== (input.command ?? null) ||
          JSON.stringify(existing.args) !== JSON.stringify(input.args ?? null) ||
          JSON.stringify(existing.env) !== JSON.stringify(input.env ?? null) ||
          existing.enabled !== (input.enabled ?? existing.enabled) || input.bearerTokenEncrypted !== undefined ||
          input.envSecretEncrypted !== undefined ||
          (input.managedSpec !== undefined && JSON.stringify(existing.managedSpec) !== JSON.stringify(input.managedSpec))
        tx.update(mcpProviders)
          .set({
            configRevision: existing.configRevision + (changed ? 1 : 0),
            ...(endpointChanged ? { authTokensEncrypted: null, clientInfo: null, oauthDiscoveryState: null } : {}),
            name: input.name,
            transportType: input.transportType,
            command: input.command ?? null,
            args: input.args ?? null,
            url: input.url ?? null,
            env: input.env ?? null,
            enabled: input.enabled ?? existing.enabled,
            authType: input.authType ?? existing.authType,
            bearerTokenEncrypted:
              input.bearerTokenEncrypted !== undefined
                ? input.bearerTokenEncrypted
                : existing.bearerTokenEncrypted,
            envSecretEncrypted: input.envSecretEncrypted !== undefined ? input.envSecretEncrypted : existing.envSecretEncrypted,
            managedSpec: input.managedSpec !== undefined ? input.managedSpec : existing.managedSpec
          })
          .where(and(eq(mcpProviders.id, id), eq(mcpProviders.userId, userId)))
          .run()
      } else {
        tx.insert(mcpProviders)
          .values({
            id,
            userId,
            name: input.name,
            transportType: input.transportType,
            command: input.command ?? null,
            args: input.args ?? null,
            url: input.url ?? null,
            env: input.env ?? null,
            enabled: input.enabled ?? true,
            createdBySync: input.createdBySync ?? false,
            authType: input.authType ?? 'oauth',
            bearerTokenEncrypted: input.bearerTokenEncrypted ?? null,
            registryRef: input.registryRef ?? null,
            managedBy: input.managedBy ?? null,
            envSecretEncrypted: input.envSecretEncrypted ?? null,
            managedSpec: input.managedSpec ?? null,
            createdAt: new Date()
          })
          .run()
      }

      const row = tx
        .select()
        .from(mcpProviders)
        .where(and(eq(mcpProviders.id, id), eq(mcpProviders.userId, userId)))
        .get()

      if (!row) throw new Error('Failed to load MCP provider after upsert')

      return { id, created: !existing, row }
    })
  },

  delete(userId: string, id: string): boolean {
    const result = getDb()
      .delete(mcpProviders)
      .where(and(eq(mcpProviders.id, id), eq(mcpProviders.userId, userId)))
      .run()
    return result.changes > 0
  },

  /**
   * Make `id` the connector `managedBy` owns, with `managedSpec` (a plugin's
   * legacy per-snapshot connector becoming the plugins' shared remote one).
   * The connection settings, credentials and revision stay as they are.
   */
  setManaged(userId: string, id: string, managedBy: string, managedSpec: import('../mcp/managed').ManagedSpec | null): boolean {
    return getDb().update(mcpProviders).set({ managedBy, managedSpec })
      .where(and(eq(mcpProviders.id, id), eq(mcpProviders.userId, userId))).run().changes > 0
  },

  /**
   * Fold connector `fromId` into `toId`, in one transaction: every agent link
   * of `fromId` moves to `toId` as a plugin's (`attached_by 'plugin'`; a link
   * `toId` already has stays as it is), its OAuth sign-in (tokens, client,
   * discovery) moves when `toId` holds no tokens and `fromId` does, and
   * `fromId` is deleted. Answers false (nothing changed) when either row is
   * not this scope's.
   */
  absorb(userId: string, fromId: string, toId: string): boolean {
    if (fromId === toId) return false
    return getDb().transaction((tx) => {
      const owned = (id: string) => tx.select().from(mcpProviders).where(and(eq(mcpProviders.id, id), eq(mcpProviders.userId, userId))).get()
      const from = owned(fromId)
      const to = owned(toId)
      if (!from || !to) return false
      const links = tx.select().from(agentMcpProviders).where(eq(agentMcpProviders.mcpProviderId, fromId)).all()
      for (const link of links) {
        tx.insert(agentMcpProviders)
          .values({ agentId: link.agentId, mcpProviderId: toId, createdAt: link.createdAt, attachedBy: 'plugin' })
          .onConflictDoNothing()
          .run()
      }
      if (!to.authTokensEncrypted && from.authTokensEncrypted) {
        tx.update(mcpProviders)
          .set({ authTokensEncrypted: from.authTokensEncrypted, clientInfo: from.clientInfo, oauthDiscoveryState: from.oauthDiscoveryState })
          .where(eq(mcpProviders.id, toId))
          .run()
      }
      tx.delete(agentMcpProviders).where(eq(agentMcpProviders.mcpProviderId, fromId)).run()
      tx.delete(mcpProviders).where(eq(mcpProviders.id, fromId)).run()
      return true
    })
  },

  /** Captured configuration ownership is checked atomically with every OAuth write. */
  saveOAuthState(userId: string, id: string, configRevision: number, patch: {
    authTokensEncrypted?: Buffer | null
    clientInfo?: Record<string, unknown> | null
    oauthDiscoveryState?: import('@modelcontextprotocol/client').OAuthDiscoveryState | null
  }): void {
    const result = getDb().update(mcpProviders).set(patch)
      .where(and(eq(mcpProviders.id, id), eq(mcpProviders.userId, userId), eq(mcpProviders.configRevision, configRevision))).run()
    if (result.changes !== 1) throw new Error('The MCP configuration changed. Connect again.')
  }
}
