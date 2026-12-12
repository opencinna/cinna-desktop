import { and, asc, desc, eq, isNotNull, ne, sql } from 'drizzle-orm'
import { sep } from 'node:path'
import { nanoid } from 'nanoid'
import { getDb } from './client'
import {
  agents,
  a2aSessions,
  agentOverrides,
  agentShortcuts,
  agentColors,
  agentStatusMutes,
  agentPinnedFiles,
  agentTaskDispatch,
  agentTaskDispatchRuns,
  chatOnDemandAgents,
  chats,
  jobAgents,
  agentMcpProviders,
  agentAddonOff,
  jobs,
  messages
} from './schema'
import type { RemoteAgentMetadata } from '../../shared/agentMetadata'
import { FOLDER_AGENT_PROTOCOL, FOLDER_AGENT_SOURCE } from '../../shared/localAgents'
import {
  FOLDER_AGENT_DRIVER,
  launcherConfig,
  launcherOfConfig,
  type AcpLauncherId
} from '../../shared/agentDrivers'
import { DEFAULT_AGENT_ENGINE } from '../../shared/engine'

/**
 * `agents.source` of a local agent moved into an Agent Vault. Same id
 * (`folder:<manifestId>`), no `localPath`, `driverConfig.vault = {vaultId,
 * engine}`. Never written, re-pointed or pruned by the folder index.
 */
export const VAULT_AGENT_SOURCE = 'vault'

/** True when `child` is `parent` or sits beneath it, by path segment. */
function isUnder(parent: string, child: string): boolean {
  if (parent === '' || child === '') return false
  const base = parent.endsWith(sep) ? parent.slice(0, -1) : parent
  return child === base || child.startsWith(base + sep)
}

/** The transaction handle `db.transaction` hands a callback. */
type FolderIndexTx = Parameters<Parameters<ReturnType<typeof getDb>['transaction']>[0]>[0]

export type AgentRow = typeof agents.$inferSelect
export type A2ASessionRow = typeof a2aSessions.$inferSelect
export type AgentOverrideRow = typeof agentOverrides.$inferSelect
export type AgentShortcutRow = typeof agentShortcuts.$inferSelect
export type AgentColorRow = typeof agentColors.$inferSelect
export type AgentPinnedFileRow = typeof agentPinnedFiles.$inferSelect

export interface CreateAgentInput {
  id?: string
  name: string
  description?: string | null
  protocol: string
  cardUrl?: string | null
  endpointUrl?: string | null
  protocolInterfaceUrl?: string | null
  protocolInterfaceVersion?: string | null
  accessTokenEncrypted?: Buffer | null
  cardData?: Record<string, unknown> | null
  skills?: Array<{ id: string; name: string; description?: string }> | null
  enabled?: boolean
  /** Marks a local agent auto-created from a synced job dependency descriptor. */
  createdBySync?: boolean
}

export interface UpdateAgentInput {
  name?: string
  description?: string | null
  protocol?: string
  cardUrl?: string | null
  endpointUrl?: string | null
  protocolInterfaceUrl?: string | null
  protocolInterfaceVersion?: string | null
  accessTokenEncrypted?: Buffer | null
  cardData?: Record<string, unknown> | null
  skills?: Array<{ id: string; name: string; description?: string }> | null
  enabled?: boolean
}

export interface RemoteTarget {
  targetType: 'agent' | 'app_mcp_route' | 'identity'
  targetId: string
  name: string
  description: string | null
  cardUrl: string
  skills: Array<{ id: string; name: string; description?: string }> | null
  metadata: RemoteAgentMetadata
}

export interface SyncRemoteResult {
  synced: number
  removed: number
}

/**
 * One scanned folder agent, as the scanner derived it from the folder. The row
 * is a cache over the files (Invariant 1) — only what the agents list and the
 * chat surfaces need is stored; the manifest itself is re-read on demand.
 */
export interface FolderIndexEntry {
  /** `folder:<manifest id>`. */
  id: string
  name: string
  description: string | null
  /** Absolute path of the agent folder. */
  localPath: string
  /**
   * The folder's manifest, in the shape the chat surfaces already read —
   * `synthesizeFolderAgentMetadata`. Carried on the entry rather than written
   * by each writer separately, because there are three of them and one is easy
   * to miss: `replaceFolderIndex`'s insert branch, its *update* branch (which
   * is what a rescan takes, so an insert-only write would never reach an
   * existing row), and `updateFolderIndex` (which is the **watcher** path — the
   * one that fires when `cinna-agent.json` is edited, i.e. exactly when these
   * values change). A field on this type reaches all three; `rekeyFolderRow` is
   * a whole-row spread and carries it for free.
   *
   * Required, not optional: an omitted field would write `undefined` over a
   * good value at the one moment a rescan should be refreshing it.
   */
  remoteMetadata: RemoteAgentMetadata
  /**
   * The engine the folder's runtime names (`launcherOfFolder`), carried on the
   * entry for the same three-writers reason as `remoteMetadata`.
   *
   * **Null means "the runtime could not be read — keep the row's value"**, never
   * "the default engine". A scan changes readiness, never identity, and a Claude
   * folder whose manifest is unparseable for a moment must not come back as an
   * OpenCode row. An insert with null takes the default engine; there is no
   * earlier value to keep.
   *
   * Since phase 3 every folder agent runs on one driver (`acp`) and this is its
   * **launcher**, stored in `driver_config`. The column and the setting moved
   * together: `driver` said both things before, and only one of them was ever
   * about how the turn is carried.
   */
  launcher: AcpLauncherId | null
}

/** What {@link agentRepo.rekeyFolderRow} moved. */
export interface RekeyFolderRowResult {
  /** False when there was no such row, or the target id is already taken. */
  moved: boolean
  /** Rows repointed, per table — logged, and what the tests assert on. */
  repointed: Record<string, number>
}

export interface ReplaceFolderIndexResult {
  indexed: number
  pruned: number
}

export const agentRepo = {
  /**
   * How many folder agents exist on this machine, across every profile.
   *
   * Deliberately unscoped: a folder agent is a directory on this computer, and
   * the question it answers is about the *install* — "has this desktop been
   * running folder agents already?" — which is what decides whether the Default
   * runtime may be locked to a newly detected local runner or has to keep the
   * behaviour those agents have had (`defaultEngineService.lockIfUnset`).
   * Scoping it to one profile would let a second profile's first launch move
   * the first profile's agents onto another engine.
   */
  countFolderAgents(): number {
    const row = getDb()
      .select({ total: sql<number>`count(*)` })
      .from(agents)
      .where(eq(agents.source, FOLDER_AGENT_SOURCE))
      .get()
    return row?.total ?? 0
  },

  list(userId: string): AgentRow[] {
    return getDb().select().from(agents).where(eq(agents.userId, userId)).all()
  },

  /** Remote-synced agents that carry a backend UUID (`remoteTargetId`). */
  listRemote(userId: string): AgentRow[] {
    return getDb()
      .select()
      .from(agents)
      .where(
        and(
          eq(agents.userId, userId),
          eq(agents.source, 'remote'),
          isNotNull(agents.remoteTargetId)
        )
      )
      .all()
  },

  getOwned(userId: string, agentId: string): AgentRow | undefined {
    return getDb()
      .select()
      .from(agents)
      .where(and(eq(agents.id, agentId), eq(agents.userId, userId)))
      .get()
  },

  create(userId: string, input: CreateAgentInput): AgentRow {
    const db = getDb()
    const id = input.id ?? nanoid()
    db.insert(agents)
      .values({
        id,
        userId,
        name: input.name,
        description: input.description ?? null,
        protocol: input.protocol,
        cardUrl: input.cardUrl ?? null,
        endpointUrl: input.endpointUrl ?? null,
        protocolInterfaceUrl: input.protocolInterfaceUrl ?? null,
        protocolInterfaceVersion: input.protocolInterfaceVersion ?? null,
        accessTokenEncrypted: input.accessTokenEncrypted ?? null,
        cardData: input.cardData ?? null,
        skills: input.skills ?? null,
        enabled: input.enabled ?? true,
        source: 'local',
        // Every row this creates is reached over a card URL.
        driver: 'a2a',
        createdBySync: input.createdBySync ?? false,
        createdAt: new Date()
      })
      .run()
    const row = db
      .select()
      .from(agents)
      .where(and(eq(agents.id, id), eq(agents.userId, userId)))
      .get()
    if (!row) throw new Error('Failed to load agent after insert')
    return row
  },

  update(userId: string, agentId: string, input: UpdateAgentInput): AgentRow | undefined {
    const db = getDb()
    const existing = this.getOwned(userId, agentId)
    if (!existing) return undefined
    db.update(agents)
      .set({
        name: input.name ?? existing.name,
        description: input.description !== undefined ? input.description : existing.description,
        protocol: input.protocol ?? existing.protocol,
        cardUrl: input.cardUrl !== undefined ? input.cardUrl : existing.cardUrl,
        endpointUrl: input.endpointUrl !== undefined ? input.endpointUrl : existing.endpointUrl,
        protocolInterfaceUrl:
          input.protocolInterfaceUrl !== undefined
            ? input.protocolInterfaceUrl
            : existing.protocolInterfaceUrl,
        protocolInterfaceVersion:
          input.protocolInterfaceVersion !== undefined
            ? input.protocolInterfaceVersion
            : existing.protocolInterfaceVersion,
        accessTokenEncrypted:
          input.accessTokenEncrypted !== undefined
            ? input.accessTokenEncrypted
            : existing.accessTokenEncrypted,
        cardData: input.cardData !== undefined ? input.cardData : existing.cardData,
        skills: input.skills !== undefined ? input.skills : existing.skills,
        enabled: input.enabled ?? existing.enabled,
        ...(typeof existing.driverConfig?.revision === 'string' && input.enabled !== undefined && input.enabled !== existing.enabled
          ? { driverConfig: { ...existing.driverConfig, revision: nanoid() } } : {})
      })
      .where(and(eq(agents.id, agentId), eq(agents.userId, userId)))
      .run()
    return this.getOwned(userId, agentId)
  },

  /** Main-owned external runtime configuration; the ordinary A2A form cannot set it. */
  createRuntime(userId: string, input: { name: string; description?: string | null; driver: 'managed' | 'acp'; config: Record<string, unknown>; accessTokenEncrypted?: Buffer | null }): AgentRow {
    const id = nanoid()
    getDb().insert(agents).values({ id, userId, name: input.name, description: input.description ?? null,
      source: 'local', protocol: input.driver, driver: input.driver, accessTokenEncrypted: input.accessTokenEncrypted ?? null,
      driverConfig: { ...input.config, revision: nanoid() }, enabled: true, createdAt: new Date() }).run()
    return this.getOwned(userId, id)!
  },

  updateRuntime(userId: string, id: string, driver: 'managed' | 'acp', input: { name: string; config: Record<string, unknown>; accessTokenEncrypted?: Buffer | null }): AgentRow {
    const existing = this.getOwned(userId, id)
    if (!existing || existing.source !== 'local' || existing.driver !== driver) throw new Error('This external agent is no longer available.')
    getDb().update(agents).set({ name: input.name, driverConfig: { ...input.config, revision: nanoid() }, ...(input.accessTokenEncrypted !== undefined ? { accessTokenEncrypted: input.accessTokenEncrypted } : {}) })
      .where(and(eq(agents.id, id), eq(agents.userId, userId))).run()
    return this.getOwned(userId, id)!
  },

  delete(userId: string, agentId: string): boolean {
    const result = getDb()
      .delete(agents)
      .where(and(eq(agents.id, agentId), eq(agents.userId, userId)))
      .run()
    if (result.changes > 0) announceRemoved([agentId])
    return result.changes > 0
  },

  updateResolvedEndpoint(
    userId: string,
    agentId: string,
    patch: {
      endpointUrl: string
      protocolInterfaceUrl: string
      protocolInterfaceVersion: string
    }
  ): void {
    getDb()
      .update(agents)
      .set({
        endpointUrl: patch.endpointUrl,
        protocolInterfaceUrl: patch.protocolInterfaceUrl,
        protocolInterfaceVersion: patch.protocolInterfaceVersion
      })
      .where(and(eq(agents.id, agentId), eq(agents.userId, userId)))
      .run()
  },

  updateCardCache(
    userId: string,
    agentId: string,
    patch: {
      cardData: Record<string, unknown>
      skills: Array<{ id: string; name: string; description?: string }> | null
      endpointUrl: string
      protocolInterfaceUrl: string
      protocolInterfaceVersion: string
    }
  ): void {
    getDb()
      .update(agents)
      .set({
        cardData: patch.cardData,
        skills: patch.skills,
        endpointUrl: patch.endpointUrl,
        protocolInterfaceUrl: patch.protocolInterfaceUrl,
        protocolInterfaceVersion: patch.protocolInterfaceVersion
      })
      .where(and(eq(agents.id, agentId), eq(agents.userId, userId)))
      .run()
  },

  /**
   * Sync remote agents from a backend listing. Upserts each target and prunes
   * local remote agents no longer in the listing — all inside a single
   * transaction so a mid-sync failure rolls the whole change back.
   */
  syncRemote(userId: string, targets: RemoteTarget[]): SyncRemoteResult {
    const db = getDb()
    return db.transaction((tx) => {
      const remoteIds = new Set<string>()
      let synced = 0

      for (const target of targets) {
        const localId = `remote:${target.targetType}:${target.targetId}`
        remoteIds.add(localId)

        const existing = tx
          .select()
          .from(agents)
          .where(and(eq(agents.id, localId), eq(agents.userId, userId)))
          .get()

        if (existing) {
          tx.update(agents)
            .set({
              name: target.name,
              description: target.description,
              cardUrl: target.cardUrl,
              skills: target.skills,
              remoteTargetType: target.targetType,
              remoteTargetId: target.targetId,
              remoteMetadata: target.metadata
            })
            .where(and(eq(agents.id, localId), eq(agents.userId, userId)))
            .run()
        } else {
          tx.insert(agents)
            .values({
              id: localId,
              userId,
              name: target.name,
              description: target.description,
              protocol: 'a2a',
              cardUrl: target.cardUrl,
              endpointUrl: null,
              protocolInterfaceUrl: null,
              protocolInterfaceVersion: null,
              accessTokenEncrypted: null,
              cardData: null,
              skills: target.skills,
              enabled: true,
              source: 'remote',
              driver: 'a2a',
              remoteTargetType: target.targetType,
              remoteTargetId: target.targetId,
              remoteMetadata: target.metadata,
              createdAt: new Date()
            })
            .run()
        }
        synced++
      }

      const localRemote = tx
        .select()
        .from(agents)
        .where(and(eq(agents.userId, userId), eq(agents.source, 'remote')))
        .all()

      let removed = 0
      for (const agent of localRemote) {
        if (!remoteIds.has(agent.id)) {
          tx.delete(agents)
            .where(and(eq(agents.id, agent.id), eq(agents.userId, userId)))
            .run()
          removed++
        }
      }

      return { synced, removed }
    })
  },

  /** Ids of every vault agent, across profiles (ids are global): what `isVaultAgent` reads. */
  listVaultAgentIds(): string[] {
    return getDb().select({ id: agents.id }).from(agents).where(eq(agents.source, VAULT_AGENT_SOURCE)).all().map((row) => row.id)
  },

  /** Vault agents (`source = 'vault'`) of a user. */
  listVault(userId: string): AgentRow[] {
    return getDb()
      .select()
      .from(agents)
      .where(and(eq(agents.userId, userId), eq(agents.source, VAULT_AGENT_SOURCE)))
      .all()
  },

  /**
   * Turn a folder agent's row into a vault agent's: same id, so its chats,
   * shortcuts and colour stay; no folder path; the vault named in
   * `driverConfig.vault`. `localRootId` is kept (the vault lives in that
   * root's `SecureAgents/`). Returns whether a folder row changed.
   */
  markVault(userId: string, agentId: string, vault: { vaultId: string; engine: string } & Record<string, unknown>): boolean {
    const db = getDb()
    return db.transaction((tx) => {
      const row = tx.select().from(agents).where(and(eq(agents.id, agentId), eq(agents.userId, userId))).get()
      if (!row || row.source !== FOLDER_AGENT_SOURCE) return false
      tx.update(agents)
        .set({ source: VAULT_AGENT_SOURCE, localPath: null, driverConfig: { ...(row.driverConfig ?? {}), vault: { ...vault } } })
        .where(and(eq(agents.id, agentId), eq(agents.userId, userId)))
        .run()
      return true
    })
  },

  /** An agent's row by id, whoever owns it (ids are global). Machine-wide main views only. */
  getAnyOwner(agentId: string): AgentRow | undefined {
    return getDb().select().from(agents).where(eq(agents.id, agentId)).get()
  },

  /** A vault agent's row by id, whoever owns it (ids are global). */
  findVault(agentId: string): AgentRow | undefined {
    return getDb().select().from(agents).where(and(eq(agents.id, agentId), eq(agents.source, VAULT_AGENT_SOURCE))).get()
  },

  /**
   * Merge `patch` into a vault agent's `driverConfig.vault` (a `null` value
   * removes the key). Returns false for a row that is not a vault agent's.
   */
  patchVaultConfig(userId: string, agentId: string, patch: Record<string, unknown>): boolean {
    const db = getDb()
    return db.transaction((tx) => {
      const row = tx.select().from(agents).where(and(eq(agents.id, agentId), eq(agents.userId, userId))).get()
      if (!row || row.source !== VAULT_AGENT_SOURCE) return false
      const current = (row.driverConfig?.['vault'] ?? {}) as Record<string, unknown>
      const next: Record<string, unknown> = { ...current }
      for (const [key, value] of Object.entries(patch)) {
        if (value === null) delete next[key]
        else next[key] = value
      }
      tx.update(agents).set({ driverConfig: { ...(row.driverConfig ?? {}), vault: next } })
        .where(and(eq(agents.id, agentId), eq(agents.userId, userId))).run()
      return true
    })
  },

  /**
   * Move out of a vault: the row becomes a folder agent's again, at
   * `localPath` in root `localRootId`, with `driverConfig.vault` dropped.
   * Returns whether a vault row changed.
   */
  unmarkVault(userId: string, agentId: string, folder: { localPath: string; localRootId: string }): boolean {
    const db = getDb()
    return db.transaction((tx) => {
      const row = tx.select().from(agents).where(and(eq(agents.id, agentId), eq(agents.userId, userId))).get()
      if (!row || row.source !== VAULT_AGENT_SOURCE) return false
      const { vault: _vault, ...driverConfig } = (row.driverConfig ?? {}) as Record<string, unknown>
      void _vault
      tx.update(agents)
        .set({ source: FOLDER_AGENT_SOURCE, localPath: folder.localPath, localRootId: folder.localRootId, driverConfig })
        .where(and(eq(agents.id, agentId), eq(agents.userId, userId)))
        .run()
      return true
    })
  },

  /** Folder agents (`source = 'folder'`) for a user, across every root. */
  listFolder(userId: string): AgentRow[] {
    return getDb()
      .select()
      .from(agents)
      .where(and(eq(agents.userId, userId), eq(agents.source, 'folder')))
      .all()
  },

  /**
   * Rebuild the folder-agent index for one root: upsert every scanned folder
   * and drop the rows for that root that are no longer on disk — in a single
   * transaction, so a rescan is atomic and a mid-scan failure leaves the old
   * index intact. Same shape as {@link syncRemote}, with two differences that
   * matter:
   *
   * * **`enabled` is never overwritten.** It is the user's toggle, not
   *   something the folder states, so it survives every rescan.
   * * **Pruning is scoped to `rootId`.** An agent folder moved between roots
   *   keeps its row (its `localRootId` is repointed by the upsert), so its
   *   chats and A2A sessions stay attached.
   *
   * `unresolvedPaths` lists folders that are **on disk but whose identity could
   * not be read** — an unparseable manifest, or one with no `id` yet. They
   * cannot appear in `entries` (there is no id to key them by), and pruning
   * their rows would be destructive rather than merely wrong: `a2a_sessions`
   * and `job_agents` both cascade from `agents.id`, so dropping the row takes
   * the engine session with it and no later fix brings it back. A manifest is
   * briefly unparseable every time an assistant edits the folder — the designed
   * workflow — so this is the common case, not the exotic one. Their rows are
   * held back from the prune; readiness is what changes, never identity.
   *
   * The caller must not hand in an empty `entries` list for a root it could not
   * read — that would prune every agent of a temporarily-unavailable root and
   * cascade-delete their sessions. `scannerService` refuses that case.
   */
  replaceFolderIndex(
    userId: string,
    rootId: string,
    entries: FolderIndexEntry[],
    unresolvedPaths: readonly string[] = [],
    rootPath?: string
  ): ReplaceFolderIndexResult {
    const db = getDb()
    const removedIds: string[] = []
    const result = db.transaction((tx) => {
      const protectedPaths = new Set(unresolvedPaths)
      const seen = new Set<string>()
      let indexed = 0

      for (const entry of entries) {
        seen.add(entry.id)
        const existing = tx
          .select()
          .from(agents)
          .where(and(eq(agents.id, entry.id), eq(agents.userId, userId)))
          .get()

        // A vault agent's host copy (still there while it moves in) never
        // takes the row back: the vault owns it now.
        if (existing?.source === VAULT_AGENT_SOURCE) continue
        if (existing) {
          tx.update(agents)
            .set({
              name: entry.name,
              description: entry.description,
              source: 'folder',
              localPath: entry.localPath,
              localRootId: rootId,
              remoteMetadata: entry.remoteMetadata,
              driver: FOLDER_AGENT_DRIVER,
              // Null keeps what the row had; a row that had none takes the
              // default rather than staying unset.
              driverConfig: launcherConfig(
                entry.launcher ?? launcherOfConfig(existing.driverConfig) ?? DEFAULT_AGENT_ENGINE
              )
            })
            .where(and(eq(agents.id, entry.id), eq(agents.userId, userId)))
            .run()
        } else {
          tx.insert(agents)
            .values({
              id: entry.id,
              userId,
              name: entry.name,
              description: entry.description,
              protocol: FOLDER_AGENT_PROTOCOL,
              cardUrl: null,
              endpointUrl: null,
              protocolInterfaceUrl: null,
              protocolInterfaceVersion: null,
              accessTokenEncrypted: null,
              cardData: null,
              skills: null,
              // `enabled` means one thing only: the user's toggle. It is never
              // overwritten by a rescan, and it was never borrowed to express
              // "no runner exists yet" — the two would have been
              // indistinguishable the moment one existed, so nothing could
              // safely have turned them back on. That restriction lived in the
              // two pickers instead, and was deleted there when the local
              // runner landed, exactly as intended.
              enabled: true,
              source: 'folder',
              localPath: entry.localPath,
              localRootId: rootId,
              // Named for the column it shares with backend-synced agents, but
              // synthesized here from the folder's own manifest — see
              // `synthesizeFolderAgentMetadata`. It is a cache over the files
              // in exactly the sense `name` and `description` above are.
              remoteMetadata: entry.remoteMetadata,
              driver: FOLDER_AGENT_DRIVER,
              driverConfig: launcherConfig(entry.launcher ?? DEFAULT_AGENT_ENGINE),
              createdAt: new Date()
            })
            .run()
        }
        indexed++
      }

      const pruned = pruneFolderRows(tx, userId, rootId, seen, protectedPaths, rootPath, removedIds)
      return { indexed, pruned }
    })
    announceRemoved(removedIds)
    return result
  },

  /**
   * Update one folder row's index fields. The single-folder counterpart of
   * {@link replaceFolderIndex}, for a rescan that knows exactly which agent
   * changed. `enabled` is untouched, as everywhere else.
   *
   * Takes the whole {@link FolderIndexEntry} rather than a hand-listed patch so
   * the two writers cannot drift: a field added to the entry reaches this path
   * as a compile error rather than as a row that quietly stops being refreshed.
   * The caller already builds an entry — it used to re-list its fields here.
   */
  updateFolderIndex(userId: string, entry: FolderIndexEntry, localRootId: string): void {
    getDb()
      .update(agents)
      .set({
        name: entry.name,
        description: entry.description,
        localPath: entry.localPath,
        localRootId,
        remoteMetadata: entry.remoteMetadata,
        driver: FOLDER_AGENT_DRIVER,
        // Null keeps the row's value — see `FolderIndexEntry.launcher`.
        ...(entry.launcher !== null ? { driverConfig: launcherConfig(entry.launcher) } : {})
      })
      .where(and(eq(agents.id, entry.id), eq(agents.userId, userId), ne(agents.source, VAULT_AGENT_SOURCE)))
      .run()
  },

  /**
   * Point a folder row at an engine the user just chose in the app — the write
   * a watcher never sees (a bare folder's runtime lives outside it). Folder
   * rows only: an A2A row runs on no launcher at all. Returns whether a row
   * changed.
   */
  setFolderLauncher(userId: string, agentId: string, launcher: AcpLauncherId): boolean {
    return (
      getDb()
        .update(agents)
        .set({ driver: FOLDER_AGENT_DRIVER, driverConfig: launcherConfig(launcher) })
        .where(
          and(eq(agents.id, agentId), eq(agents.userId, userId), eq(agents.source, 'folder'))
        )
        .run().changes > 0
    )
  },

  /**
   * Move a folder agent's row — and everything that points at it — to a new id.
   *
   * The one caller is "Stamp identity": a legacy folder gains a durable
   * `id`, so `folder:legacy:<rootId>:<name>` becomes `folder:<uuid>`. Letting
   * the ordinary scan do that is an insert plus a prune, and the prune cascades
   * `a2a_sessions`, `chat_on_demand_agents` and `job_agents` away while leaving
   * `chats.agent_id` and `jobs.agent_id` dangling, because neither declares a
   * foreign key. That is precisely backwards: the action is *offered* as the
   * cure for "this folder loses its chats if you rename it", so performing it
   * must not lose them.
   *
   * **This is not the same event as a manifest id changing on disk.** An
   * assistant editing `id` is a new identity claim about the folder, and the
   * scanner is right to treat it as a different agent. Stamping is the desktop
   * completing an identity the folder always had; the rows follow it.
   *
   * Written as insert-copy → repoint → delete rather than `UPDATE agents SET
   * id`, so it needs no `defer_foreign_keys`: while both rows exist the children
   * are moved onto the new one, and by the time the old row is deleted nothing
   * references it, so its `ON DELETE CASCADE` removes nothing.
   */
  rekeyFolderRow(userId: string, oldId: string, newId: string): RekeyFolderRowResult {
    if (oldId === newId) return { moved: false, repointed: {} }
    const db = getDb()
    return db.transaction((tx) => {
      const row = tx
        .select()
        .from(agents)
        .where(and(eq(agents.id, oldId), eq(agents.userId, userId)))
        .get()
      if (!row || row.source === VAULT_AGENT_SOURCE) return { moved: false, repointed: {} }
      // Astronomically unlikely (the id is a fresh UUID), but a collision here
      // would merge two agents' histories. Refuse and let the caller fall back
      // to the ordinary rescan, which is lossy but never wrong.
      const clash = tx.select().from(agents).where(eq(agents.id, newId)).get()
      if (clash) return { moved: false, repointed: {} }

      tx.insert(agents).values({ ...row, id: newId }).run()

      const repointed: Record<string, number> = {}
      const count = (table: string, changes: number): void => {
        if (changes > 0) repointed[table] = changes
      }
      // Foreign-key children first, while both parent rows exist.
      count(
        'a2a_sessions',
        tx.update(a2aSessions).set({ agentId: newId }).where(eq(a2aSessions.agentId, oldId)).run()
          .changes
      )
      count(
        'chat_on_demand_agents',
        tx
          .update(chatOnDemandAgents)
          .set({ agentId: newId })
          .where(eq(chatOnDemandAgents.agentId, oldId))
          .run().changes
      )
      count(
        'job_agents',
        tx.update(jobAgents).set({ agentId: newId }).where(eq(jobAgents.agentId, oldId)).run()
          .changes
      )
      // MCP addons: the stamped agent keeps the connectors it was given.
      count(
        'agent_mcp_providers',
        tx
          .update(agentMcpProviders)
          .set({ agentId: newId })
          .where(eq(agentMcpProviders.agentId, oldId))
          .run().changes
      )
      // Addons turned off on this computer: the stamped agent keeps them off.
      count(
        'agent_addon_off',
        tx
          .update(agentAddonOff)
          .set({ agentId: newId })
          .where(eq(agentAddonOff.agentId, oldId))
          .run().changes
      )
      // Columns that name an agent with no foreign key behind them. These are
      // the ones a cascade would have missed entirely: they do not disappear
      // when the row does, they just stop resolving.
      count(
        'chats',
        tx
          .update(chats)
          .set({ agentId: newId })
          .where(and(eq(chats.agentId, oldId), eq(chats.userId, userId)))
          .run().changes
      )
      count(
        'jobs',
        tx
          .update(jobs)
          .set({ agentId: newId })
          .where(and(eq(jobs.agentId, oldId), eq(jobs.userId, userId)))
          .run().changes
      )
      count(
        'agent_overrides',
        tx
          .update(agentOverrides)
          .set({ agentId: newId })
          .where(and(eq(agentOverrides.agentId, oldId), eq(agentOverrides.userId, userId)))
          .run().changes
      )
      // Keyed by the *profile* that bound the digit, not by the row's owner (a
      // folder agent lives in the default scope while any profile may bind
      // it), so every profile's binding follows the agent.
      count(
        'agent_shortcuts',
        tx
          .update(agentShortcuts)
          .set({ agentId: newId })
          .where(eq(agentShortcuts.agentId, oldId))
          .run().changes
      )
      // Same for the color: keyed by the profile that chose it.
      count(
        'agent_colors',
        tx
          .update(agentColors)
          .set({ agentId: newId })
          .where(eq(agentColors.agentId, oldId))
          .run().changes
      )
      // And the status mute, keyed by the profile that muted it.
      count(
        'agent_status_mutes',
        tx
          .update(agentStatusMutes)
          .set({ agentId: newId })
          .where(eq(agentStatusMutes.agentId, oldId))
          .run().changes
      )
      // And the pinned files, keyed by the profile that pinned them.
      count(
        'agent_pinned_files',
        tx
          .update(agentPinnedFiles)
          .set({ agentId: newId })
          .where(eq(agentPinnedFiles.agentId, oldId))
          .run().changes
      )
      // And the task dispatcher's run mode and pause, keyed the same way.
      count(
        'agent_task_dispatch',
        tx
          .update(agentTaskDispatch)
          .set({ agentId: newId })
          .where(eq(agentTaskDispatch.agentId, oldId))
          .run().changes
      )
      count(
        'agent_task_dispatch_runs',
        tx
          .update(agentTaskDispatchRuns)
          .set({ agentId: newId })
          .where(eq(agentTaskDispatchRuns.agentId, oldId))
          .run().changes
      )
      // Message-level attributions: which agent a turn was addressed to, which
      // produced it, which backs an orchestrated tool call. They drive the
      // per-agent colour and the sub-thread grouping, so a stale id here is a
      // visibly broken transcript rather than a lost row.
      count(
        'messages.addressed_agent_id',
        tx
          .update(messages)
          .set({ addressedAgentId: newId })
          .where(eq(messages.addressedAgentId, oldId))
          .run().changes
      )
      count(
        'messages.source_agent_id',
        tx
          .update(messages)
          .set({ sourceAgentId: newId })
          .where(eq(messages.sourceAgentId, oldId))
          .run().changes
      )
      count(
        'messages.tool_agent_id',
        tx.update(messages).set({ toolAgentId: newId }).where(eq(messages.toolAgentId, oldId)).run()
          .changes
      )

      tx.delete(agents)
        .where(and(eq(agents.id, oldId), eq(agents.userId, userId)))
        .run()
      return { moved: true, repointed }
    })
  },

  /**
   * Drop every folder-agent row belonging to a root — what removing a root
   * does. The folder itself is never touched; only the index is.
   */
  pruneFolderIndexForRoot(userId: string, rootId: string): number {
    const db = getDb()
    const removedIds: string[] = []
    const pruned = db.transaction((tx) => pruneFolderRows(tx, userId, rootId, new Set(), new Set(), undefined, removedIds))
    announceRemoved(removedIds)
    return pruned
  }
}

let onAgentsRemoved: (agentIds: readonly string[]) => void = () => {}

/**
 * Told after an agent row is deleted (agent delete, root removal, or a folder the scan no longer
 * finds), once the transaction has committed. Installed by the hub, so this layer imports no
 * service: it drops what lives outside the database for the agent (its plugin repositories file).
 */
export function installAgentsRemovedListener(fn: (agentIds: readonly string[]) => void): void {
  onAgentsRemoved = fn
}

function announceRemoved(agentIds: readonly string[]): void {
  if (agentIds.length === 0) return
  try { onAgentsRemoved(agentIds) } catch { /* best effort: never fails a delete */ }
}

/**
 * Delete the folder rows of `rootId` whose ids are not in `keep` and whose
 * folder is not in `protectedPaths`. Written as a select-then-delete (rather
 * than one `NOT IN` statement) so the count is exact and the deletes stay
 * row-at-a-time — the same shape `syncRemote` uses.
 *
 * A row survives on either ground: its id was scanned (the folder is there and
 * readable), or its folder is there but unreadable. Only a folder that is
 * genuinely gone from disk satisfies neither.
 *
 * The rule underneath all three conditions: **a scan can only speak for the
 * folder it walked.** It has evidence about the agents under `rootPath` at this
 * moment and about nothing else — not a folder it could not parse, and not a
 * location the root used to have.
 */
function pruneFolderRows(
  tx: FolderIndexTx,
  userId: string,
  rootId: string,
  keep: ReadonlySet<string>,
  protectedPaths: ReadonlySet<string>,
  rootPath?: string,
  removedIds?: string[]
): number {
  const rows = tx
    .select()
    .from(agents)
    .where(
      and(
        eq(agents.userId, userId),
        eq(agents.source, 'folder'),
        eq(agents.localRootId, rootId)
      )
    )
    .all()

  let pruned = 0
  for (const row of rows) {
    if (keep.has(row.id)) continue
    if (row.localPath !== null && protectedPaths.has(row.localPath)) continue
    // A scan can only speak for the folder it walked. When the root's path has
    // moved, rows still pointing under the old location were not examined by
    // this scan, so it has no evidence they are gone — and deleting them would
    // cascade their sessions away for a condition that is merely "the setting
    // changed". They are re-adopted by the upsert if the home moves back, and
    // removed outright by `pruneFolderIndexForRoot` when the root is.
    if (rootPath !== undefined && row.localPath !== null && !isUnder(rootPath, row.localPath)) {
      continue
    }
    tx.delete(agents)
      .where(and(eq(agents.id, row.id), eq(agents.userId, userId)))
      .run()
    removedIds?.push(row.id)
    pruned++
  }
  return pruned
}

/**
 * Per-profile enable/disable overrides for sync-managed agents. Sync owns the
 * `agents` row, so we keep the user's manual toggle here — survives sync
 * rewrites and only impacts whether the agent appears in selectors.
 */
export const agentOverrideRepo = {
  listForUser(userId: string): AgentOverrideRow[] {
    return getDb()
      .select()
      .from(agentOverrides)
      .where(eq(agentOverrides.userId, userId))
      .all()
  },

  get(userId: string, agentId: string): AgentOverrideRow | undefined {
    return getDb()
      .select()
      .from(agentOverrides)
      .where(and(eq(agentOverrides.userId, userId), eq(agentOverrides.agentId, agentId)))
      .get()
  },

  set(userId: string, agentId: string, enabled: boolean): void {
    const db = getDb()
    const existing = this.get(userId, agentId)
    const now = new Date()
    if (existing) {
      db.update(agentOverrides)
        .set({ enabled, updatedAt: now })
        .where(and(eq(agentOverrides.userId, userId), eq(agentOverrides.agentId, agentId)))
        .run()
    } else {
      db.insert(agentOverrides)
        .values({ userId, agentId, enabled, updatedAt: now })
        .run()
    }
  }
}

/**
 * Per-profile ⌘1–⌘9 bindings. One digit per agent and one agent per digit
 * (both enforced by the table's keys); {@link agentShortcutRepo.set} keeps
 * that true by moving rather than refusing.
 */
export const agentShortcutRepo = {
  listForUser(userId: string): AgentShortcutRow[] {
    return getDb()
      .select()
      .from(agentShortcuts)
      .where(eq(agentShortcuts.userId, userId))
      .orderBy(agentShortcuts.slot)
      .all()
  },

  /**
   * Bind `agentId` to `slot`, or unbind it with `null`. One transaction: the
   * agent's previous digit is released, whoever held `slot` loses it, and the
   * new row goes in — so choosing a taken digit moves it to this agent.
   */
  set(userId: string, agentId: string, slot: number | null): void {
    getDb().transaction((tx) => {
      tx.delete(agentShortcuts)
        .where(and(eq(agentShortcuts.userId, userId), eq(agentShortcuts.agentId, agentId)))
        .run()
      if (slot === null) return
      tx.delete(agentShortcuts)
        .where(and(eq(agentShortcuts.userId, userId), eq(agentShortcuts.slot, slot)))
        .run()
      tx.insert(agentShortcuts).values({ userId, slot, agentId, updatedAt: new Date() }).run()
    })
  },

  /**
   * Release a deleted agent's digit in every profile. Only for agents that are
   * really gone: a remote row sync drops may come back with the same id.
   */
  deleteForAgent(agentId: string): void {
    getDb().delete(agentShortcuts).where(eq(agentShortcuts.agentId, agentId)).run()
  }
}

/**
 * Per-profile color preset of an agent. One row per agent and profile; no row
 * means None. Callers validate the preset id.
 */
export const agentColorRepo = {
  listForUser(userId: string): AgentColorRow[] {
    return getDb().select().from(agentColors).where(eq(agentColors.userId, userId)).all()
  },

  /** Choose `preset` for `agentId`, or clear it back to None with `null`. */
  set(userId: string, agentId: string, preset: string | null): void {
    if (preset === null) {
      getDb()
        .delete(agentColors)
        .where(and(eq(agentColors.userId, userId), eq(agentColors.agentId, agentId)))
        .run()
      return
    }
    const updatedAt = new Date()
    getDb()
      .insert(agentColors)
      .values({ userId, agentId, preset, updatedAt })
      .onConflictDoUpdate({
        target: [agentColors.userId, agentColors.agentId],
        set: { preset, updatedAt }
      })
      .run()
  },

  /**
   * Drop a deleted agent's color in every profile. Only for agents that are
   * really gone: a remote row sync drops may come back with the same id.
   */
  deleteForAgent(agentId: string): void {
    getDb().delete(agentColors).where(eq(agentColors.agentId, agentId)).run()
  }
}

/** Agents a profile muted in the status overlay. A row means muted. */
export const agentStatusMuteRepo = {
  listForUser(userId: string): string[] {
    return getDb()
      .select({ agentId: agentStatusMutes.agentId })
      .from(agentStatusMutes)
      .where(eq(agentStatusMutes.userId, userId))
      .all()
      .map((row) => row.agentId)
  },

  set(userId: string, agentId: string, muted: boolean): void {
    if (muted) {
      getDb().insert(agentStatusMutes).values({ userId, agentId }).onConflictDoNothing().run()
      return
    }
    getDb()
      .delete(agentStatusMutes)
      .where(and(eq(agentStatusMutes.userId, userId), eq(agentStatusMutes.agentId, agentId)))
      .run()
  },

  /** Drop a deleted agent's mute in every profile; only for agents really gone (see {@link agentColorRepo}). */
  deleteForAgent(agentId: string): void {
    getDb().delete(agentStatusMutes).where(eq(agentStatusMutes.agentId, agentId)).run()
  }
}

/**
 * Files a profile pinned for an agent, in `rank` order. `path` is the stored
 * form — relative to the agent folder when `inside`, absolute otherwise; the
 * service decides it and resolves it back.
 */
export const agentPinnedFileRepo = {
  list(userId: string, agentId: string): AgentPinnedFileRow[] {
    return getDb()
      .select()
      .from(agentPinnedFiles)
      .where(and(eq(agentPinnedFiles.userId, userId), eq(agentPinnedFiles.agentId, agentId)))
      .orderBy(asc(agentPinnedFiles.rank), asc(agentPinnedFiles.createdAt))
      .all()
  },

  /**
   * Pin `path` at the bottom of the list unless it is pinned already, where
   * it keeps its place. Returns whether a row was added.
   */
  add(userId: string, agentId: string, path: string, inside: boolean): boolean {
    return getDb().transaction((tx) => {
      const mine = and(eq(agentPinnedFiles.userId, userId), eq(agentPinnedFiles.agentId, agentId))
      if (tx.select({ path: agentPinnedFiles.path }).from(agentPinnedFiles).where(and(mine, eq(agentPinnedFiles.path, path))).get()) {
        return false
      }
      const last = tx
        .select({ rank: sql<number | null>`max(${agentPinnedFiles.rank})` })
        .from(agentPinnedFiles)
        .where(mine)
        .get()
      const rank = (last?.rank ?? 0) + 1
      tx.insert(agentPinnedFiles).values({ userId, agentId, path, inside, rank, createdAt: new Date() }).run()
      return true
    })
  },

  /** Unpin `path`. Returns whether it was pinned. */
  remove(userId: string, agentId: string, path: string): boolean {
    return (
      getDb()
        .delete(agentPinnedFiles)
        .where(
          and(
            eq(agentPinnedFiles.userId, userId),
            eq(agentPinnedFiles.agentId, agentId),
            eq(agentPinnedFiles.path, path)
          )
        )
        .run().changes > 0
    )
  },

  /** Drag reorder: `rank` is a value between the new neighbours. False when `path` is not pinned. */
  move(userId: string, agentId: string, path: string, rank: number): boolean {
    return (
      getDb()
        .update(agentPinnedFiles)
        .set({ rank })
        .where(
          and(
            eq(agentPinnedFiles.userId, userId),
            eq(agentPinnedFiles.agentId, agentId),
            eq(agentPinnedFiles.path, path)
          )
        )
        .run().changes > 0
    )
  },

  /**
   * Drop a deleted agent's pins in every profile. Only for agents that are
   * really gone: a remote row sync drops may come back with the same id.
   */
  deleteForAgent(agentId: string): void {
    getDb().delete(agentPinnedFiles).where(eq(agentPinnedFiles.agentId, agentId)).run()
  }
}

/**
 * Driver session state is tied to a chat — callers must pre-verify chat
 * ownership (via {@link chatRepo.getOwned}) before using these methods.
 * The existing a2a_sessions table stores contextId as the driver's session ID;
 * taskId and taskState retain their A2A meaning.
 */
export const agentSessionRepo = {
  getByChat(chatId: string): A2ASessionRow | undefined {
    return getDb()
      .select()
      .from(a2aSessions)
      .where(eq(a2aSessions.chatId, chatId))
      .get()
  },

  /** Every agent's session row in this chat — one per agent that has answered here. */
  listByChat(chatId: string): A2ASessionRow[] {
    return getDb()
      .select()
      .from(a2aSessions)
      .where(eq(a2aSessions.chatId, chatId))
      .all()
  },

  /**
   * Every chat's row continuing this A2A task id — for a cloud agent, the core
   * session the chat was seeded with — newest first. The caller decides which
   * of those chats the profile sees.
   */
  listByTaskId(taskId: string): A2ASessionRow[] {
    return getDb()
      .select()
      .from(a2aSessions)
      .where(eq(a2aSessions.taskId, taskId))
      .orderBy(desc(a2aSessions.updatedAt))
      .all()
  },

  getByChatAndAgent(chatId: string, agentId: string): A2ASessionRow | undefined {
    return getDb()
      .select()
      .from(a2aSessions)
      .where(and(eq(a2aSessions.chatId, chatId), eq(a2aSessions.agentId, agentId)))
      .get()
  },

  /**
   * What a prompted turn of this (chat, agent) was started on: its engine and
   * the model it asked for (null: the engine's default). Written as the prompt
   * goes out, which can be before the session itself is saved, so the row may
   * be created here with no `contextId`; {@link upsert} leaves both columns alone.
   */
  recordRun(patch: { chatId: string; agentId: string; engine: string; model: string | null }): void {
    const db = getDb()
    const run = { runEngine: patch.engine, runModel: patch.model }
    const updated = db
      .update(a2aSessions)
      .set(run)
      .where(and(eq(a2aSessions.chatId, patch.chatId), eq(a2aSessions.agentId, patch.agentId)))
      .run()
    if (updated.changes > 0) return
    const now = new Date()
    db.insert(a2aSessions)
      .values({ id: nanoid(), chatId: patch.chatId, agentId: patch.agentId, ...run, createdAt: now, updatedAt: now })
      .run()
  },

  upsert(patch: {
    chatId: string
    agentId: string
    contextId: string | null
    taskId: string | null
    taskState: string | null
  }): void {
    const db = getDb()
    const existing = db
      .select()
      .from(a2aSessions)
      .where(
        and(eq(a2aSessions.chatId, patch.chatId), eq(a2aSessions.agentId, patch.agentId))
      )
      .get()
    const now = new Date()
    if (existing) {
      db.update(a2aSessions)
        .set({
          contextId: patch.contextId ?? existing.contextId,
          taskId: patch.taskId ?? existing.taskId,
          taskState: patch.taskState ?? existing.taskState,
          updatedAt: now
        })
        .where(eq(a2aSessions.id, existing.id))
        .run()
    } else {
      db.insert(a2aSessions)
        .values({
          id: nanoid(),
          chatId: patch.chatId,
          agentId: patch.agentId,
          contextId: patch.contextId,
          taskId: patch.taskId,
          taskState: patch.taskState,
          createdAt: now,
          updatedAt: now
        })
        .run()
    }
  }
}
