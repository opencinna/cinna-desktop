import { jobRunRefreshMode } from './jobRunRefresh'
import type { JobRunRefreshMode, JobRuntimeDefinition } from '../../shared/jobs'
import { nanoid } from 'nanoid'
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, sql } from 'drizzle-orm'
import { getDb } from './client'
import { syncRepo } from './sync'
import type { ChatRouter } from '../../shared/chatRouting'
import {
  jobs,
  jobFolders,
  jobMcpProviders,
  jobAgents,
  jobRuns,
  chats,
  chatOnDemandAgents,
  chatOnDemandMcps,
  agents,
  mcpProviders,
  tasks,
  taskHandoffs,
  chatRunResults
} from './schema'
import type { JobSyncManifest } from '../../shared/sync'
import type { ChatRunResult } from '../../shared/chatRunResult'

export type JobRow = typeof jobs.$inferSelect
export type JobFolderRow = typeof jobFolders.$inferSelect
export type JobMcpRow = typeof jobMcpProviders.$inferSelect
export type JobRunRow = typeof jobRuns.$inferSelect

/**
 * The chat a run's delete takes with it: a local run's own chat, and never a
 * cinna run's (it has none here). `deleteWithChat` removes exactly this one,
 * and the task delete preview names exactly this one, so the two cannot drift.
 */
export function jobRunChatId(run: Pick<JobRunRow, 'type' | 'localChatId'>): string | null {
  return run.type === 'local' ? run.localChatId : null
}

export type JobType = 'local' | 'cinna_task'
export type JobRunStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled'

export interface JobCreateInput extends JobRuntimeDefinition {
  type: JobType
  title: string
  description?: string | null
  prompt: string
  agentId?: string | null
  modeId?: string | null
  cinnaAgentId?: string | null
  cinnaPriority?: string | null
  colorPreset?: string | null
  iconName?: string | null
}

export interface JobPatch extends JobRuntimeDefinition {
  type?: JobType
  title?: string
  description?: string | null
  prompt?: string
  agentId?: string | null
  modeId?: string | null
  cinnaAgentId?: string | null
  cinnaPriority?: string | null
  colorPreset?: string | null
  iconName?: string | null
}

export interface JobRunCreateInput {
  jobId: string
  userId: string
  type: JobType
  localChatId?: string | null
  cinnaTaskId?: string | null
  cinnaShortCode?: string | null
  status?: JobRunStatus
  /**
   * The task this run produced (agent runtime plan, phase 5). Optional while
   * `jobService.execute` is still the one that creates it — step 3 makes every
   * run have one.
   */
  taskId?: string | null
}

export const jobsRepo = {
  list(userId: string): JobRow[] {
    // Order: position ASC within each folder; ties (and legacy rows with
    // identical 0 positions) fall back to updatedAt DESC so the list keeps a
    // sensible default before the user ever drags anything.
    return getDb()
      .select()
      .from(jobs)
      .where(and(eq(jobs.userId, userId), isNull(jobs.deletedAt)))
      .orderBy(asc(jobs.position), desc(jobs.updatedAt))
      .all()
  },

  /** Every non-deleted job of every profile that carries a synced manifest. */
  listAllWithManifest(): JobRow[] {
    return getDb()
      .select()
      .from(jobs)
      .where(and(isNull(jobs.deletedAt), isNotNull(jobs.syncDeps)))
      .all()
  },

  getById(userId: string, jobId: string): JobRow | undefined {
    return getDb()
      .select()
      .from(jobs)
      .where(and(eq(jobs.id, jobId), eq(jobs.userId, userId)))
      .get()
  },

  /**
   * Smallest existing `position` value across the user's jobs in the given
   * folder (null = root). Used so new jobs are inserted at the top of their
   * group with position = min - 1.
   */
  minPositionInFolder(userId: string, folderId: string | null): number | null {
    const cond = folderId === null
      ? and(eq(jobs.userId, userId), isNull(jobs.folderId), isNull(jobs.deletedAt))
      : and(eq(jobs.userId, userId), eq(jobs.folderId, folderId), isNull(jobs.deletedAt))
    const row = getDb()
      .select({ minPos: sql<number | null>`min(${jobs.position})` })
      .from(jobs)
      .where(cond)
      .get()
    return row?.minPos ?? null
  },

  create(userId: string, input: JobCreateInput): JobRow {
    const now = new Date()
    // Place the new job at the top of the root group — the only group jobs
    // are created into today; folder assignment happens later via drag-drop.
    const min = this.minPositionInFolder(userId, null)
    const position = min !== null ? min - 1 : 0
    const row = {
      id: nanoid(),
      userId,
      type: input.type,
      title: input.title,
      description: input.description ?? null,
      prompt: input.prompt,
      router: input.router ?? null,
      script: input.script ?? null,
      budget: input.budget ?? null,
      agentId: input.agentId ?? null,
      modeId: input.modeId ?? null,
      cinnaAgentId: input.cinnaAgentId ?? null,
      cinnaPriority: input.cinnaPriority ?? null,
      colorPreset: input.colorPreset ?? null,
      iconName: input.iconName ?? null,
      folderId: null,
      position,
      syncDeps: null,
      deletedAt: null,
      createdAt: now,
      updatedAt: now
    }
    getDb().insert(jobs).values(row).run()
    return row
  },

  update(userId: string, jobId: string, patch: JobPatch): boolean {
    const result = getDb()
      .update(jobs)
      .set({ ...patch, updatedAt: new Date() })
      .where(and(eq(jobs.id, jobId), eq(jobs.userId, userId)))
      .run()
    return result.changes > 0
  },

  touch(userId: string, jobId: string): void {
    getDb()
      .update(jobs)
      .set({ updatedAt: new Date() })
      .where(and(eq(jobs.id, jobId), eq(jobs.userId, userId)))
      .run()
  },

  softDelete(userId: string, jobId: string): boolean {
    // Bump `updatedAt` too: the sync engine selects the push batch via
    // `listChangedSince` (updatedAt > cursor) and uses it as the LWW timestamp,
    // so a trash that left it stale would never propagate to peers.
    const result = getDb()
      .update(jobs)
      .set({ deletedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(jobs.id, jobId), eq(jobs.userId, userId)))
      .run()
    return result.changes > 0
  },

  /** Clears a soft delete; bumps `updatedAt` so sync pushes it, as softDelete does. */
  restore(userId: string, jobId: string): boolean {
    const result = getDb()
      .update(jobs)
      .set({ deletedAt: null, updatedAt: new Date() })
      .where(and(eq(jobs.id, jobId), eq(jobs.userId, userId), isNotNull(jobs.deletedAt)))
      .run()
    return result.changes > 0
  },

  /**
   * Count how many of the given job ids belong to the user and are live
   * (not soft-deleted). Used as a single-query ownership check before a
   * reorder, replacing what would otherwise be an N+1 loop in the service.
   */
  countOwned(userId: string, ids: string[]): number {
    if (ids.length === 0) return 0
    const row = getDb()
      .select({ n: sql<number>`count(*)` })
      .from(jobs)
      .where(
        and(
          eq(jobs.userId, userId),
          isNull(jobs.deletedAt),
          inArray(jobs.id, ids)
        )
      )
      .get()
    return row?.n ?? 0
  },

  /**
   * Move + reorder jobs inside a single target group (folder or root). The
   * caller passes the full ordered list of job ids for that group — every id
   * in the list is written with `folderId = targetFolderId` and a fresh
   * `position` reflecting its index. Other groups are untouched.
   *
   * Drag-drop on the client constructs the new ordering of the destination
   * group and hands it in. Anything not in `orderedJobIds` keeps its prior
   * `folderId` / `position`.
   */
  reorderInGroup(
    userId: string,
    targetFolderId: string | null,
    orderedJobIds: string[]
  ): void {
    const db = getDb()
    const now = new Date()
    db.transaction((tx) => {
      orderedJobIds.forEach((id, idx) => {
        // `folderId`/`position` are synced fields — bump `updatedAt` so the
        // reorder/move is picked up by `listChangedSince` and reaches peers.
        tx.update(jobs)
          .set({ folderId: targetFolderId, position: idx, updatedAt: now })
          .where(and(eq(jobs.id, id), eq(jobs.userId, userId)))
          .run()
      })
    })
  },

  // ---- Data-sync engine helpers ------------------------------------------
  // Back `src/main/sync/collections.ts`. Include soft-deleted rows and scope
  // every write to the owning user (cross-profile defence in depth).

  /** Jobs changed since `sinceMs` (exclusive), INCLUDING soft-deleted ones. */
  listChangedSince(userId: string, sinceMs: number): JobRow[] {
    return getDb()
      .select()
      .from(jobs)
      .where(and(eq(jobs.userId, userId), gt(jobs.updatedAt, new Date(sinceMs))))
      .all()
  },

  maxUpdatedAt(userId: string): number {
    const rows = getDb()
      .select({ u: jobs.updatedAt })
      .from(jobs)
      .where(eq(jobs.userId, userId))
      .all()
    return rows.reduce((m, r) => Math.max(m, r.u ? r.u.getTime() : 0), 0)
  },

  /** Attached agent + MCP reference ids for a job (the sync payload's refs). */
  listRefs(jobId: string): { agentRefs: string[]; mcpRefs: string[] } {
    const db = getDb()
    const agentRefs = db
      .select({ id: jobAgents.agentId })
      .from(jobAgents)
      .where(eq(jobAgents.jobId, jobId))
      .orderBy(asc(jobAgents.position), asc(jobAgents.agentId))
      .all()
      .map((r) => r.id)
    const mcpRefs = db
      .select({ id: jobMcpProviders.mcpProviderId })
      .from(jobMcpProviders)
      .where(eq(jobMcpProviders.jobId, jobId))
      .all()
      .map((r) => r.id)
    return { agentRefs, mcpRefs }
  },

  upsertFromSync(userId: string, values: JobSyncValues): void {
    const db = getDb()
    const existing = db
      .select({ uid: jobs.userId })
      .from(jobs)
      .where(eq(jobs.id, values.id))
      .get()
    if (existing && existing.uid !== userId) return
    const row = {
      id: values.id,
      userId,
      type: values.type,
      title: values.title,
      description: values.description,
      prompt: values.prompt,
      router: values.router ?? null,
      script: values.script ?? null,
      budget: values.budget ?? null,
      modeId: values.modeId,
      cinnaAgentId: values.cinnaAgentId,
      cinnaPriority: values.cinnaPriority,
      colorPreset: values.colorPreset,
      iconName: values.iconName,
      folderId: values.folderId,
      position: values.position,
      syncDeps: values.syncDeps,
      deletedAt: values.deletedAt,
      // Carry the peer's client timestamp verbatim so an applied copy stays a
      // passive replica and never spuriously wins the next LWW round.
      updatedAt: values.updatedAt
    }
    db.insert(jobs)
      .values(row)
      .onConflictDoUpdate({
        target: jobs.id,
        set: {
          type: row.type,
          title: row.title,
          description: row.description,
          prompt: row.prompt,
          router: row.router,
          script: row.script,
          budget: row.budget,
          modeId: row.modeId,
          cinnaAgentId: row.cinnaAgentId,
          cinnaPriority: row.cinnaPriority,
          colorPreset: row.colorPreset,
          iconName: row.iconName,
          folderId: row.folderId,
          position: row.position,
          syncDeps: row.syncDeps,
          deletedAt: row.deletedAt,
          updatedAt: row.updatedAt
        }
      })
      .run()
  },

  /**
   * Persist a job's portable dependency manifest WITHOUT bumping `updatedAt`.
   * Called by the service layer after a local edit (set-agents / set-mcps /
   * mode change) — the edit already bumped `updatedAt`, so the manifest is just
   * captured alongside it; double-bumping would risk a re-sync loop.
   */
  setSyncDeps(userId: string, jobId: string, manifest: JobSyncManifest): void {
    getDb()
      .update(jobs)
      .set({ syncDeps: manifest })
      .where(and(eq(jobs.id, jobId), eq(jobs.userId, userId)))
      .run()
  },

  /** Hard-delete a job, scoped to the owning user. */
  deleteOwned(userId: string, jobId: string): void {
    getDb().delete(jobs).where(and(eq(jobs.id, jobId), eq(jobs.userId, userId))).run()
  },

  /**
   * Materialize a job's agent/MCP join rows from the *resolved* local ids the
   * sync apply path produced (see `src/main/sync/resolvers.ts`). Replaces the
   * legacy drop-on-miss `rebuildRefsFromSync`: ids here are already resolved or
   * auto-created, so the only filter is a defensive existence check. No-op
   * unless the job belongs to `userId`, so a refused cross-profile upsert can't
   * graft joins onto another user's job.
   */
  setRefsFromSync(
    userId: string,
    jobId: string,
    agentIds: string[],
    mcpIds: string[]
  ): void {
    const db = getDb()
    const owned = db
      .select({ id: jobs.id })
      .from(jobs)
      .where(and(eq(jobs.id, jobId), eq(jobs.userId, userId)))
      .get()
    if (!owned) return
    db.delete(jobAgents).where(eq(jobAgents.jobId, jobId)).run()
    db.delete(jobMcpProviders).where(eq(jobMcpProviders.jobId, jobId)).run()
    // The manifest's order is the job's agent order (its first conducting
    // agent coordinates), so the index in it is the row's position.
    agentIds.forEach((ref, position) => {
      const exists = db.select({ id: agents.id }).from(agents).where(eq(agents.id, ref)).get()
      if (exists) {
        db.insert(jobAgents).values({ jobId, agentId: ref, position }).onConflictDoNothing().run()
      }
    })
    for (const ref of mcpIds) {
      const exists = db
        .select({ id: mcpProviders.id })
        .from(mcpProviders)
        .where(eq(mcpProviders.id, ref))
        .get()
      if (exists) {
        db.insert(jobMcpProviders)
          .values({ jobId, mcpProviderId: ref })
          .onConflictDoNothing()
          .run()
      }
    }
  }
}

export interface JobFolderCreateInput {
  name: string
}

export interface JobFolderPatch {
  name?: string
  collapsed?: boolean
}

/** Decoded job row delivered by the sync engine (see `src/main/sync/collections.ts`). */
export interface JobSyncValues extends JobRuntimeDefinition {
  id: string
  type: string
  title: string
  description: string | null
  prompt: string
  modeId: string | null
  cinnaAgentId: string | null
  cinnaPriority: string | null
  colorPreset: string | null
  iconName: string | null
  folderId: string | null
  position: number
  /** Portable dependency manifest, stored verbatim from the wire payload. */
  syncDeps: JobSyncManifest | null
  /** The peer's client timestamp — applied verbatim (no `new Date()` bump). */
  updatedAt: Date
  deletedAt: Date | null
}

export interface JobFolderSyncValues {
  id: string
  name: string
  collapsed: boolean
  position: number
  /** Peer's client timestamp — applied verbatim so a replica never re-wins LWW. */
  updatedAt: Date
}

export const jobFoldersRepo = {
  list(userId: string): JobFolderRow[] {
    return getDb()
      .select()
      .from(jobFolders)
      .where(eq(jobFolders.userId, userId))
      .orderBy(asc(jobFolders.position), asc(jobFolders.createdAt))
      .all()
  },

  getById(userId: string, folderId: string): JobFolderRow | undefined {
    return getDb()
      .select()
      .from(jobFolders)
      .where(and(eq(jobFolders.id, folderId), eq(jobFolders.userId, userId)))
      .get()
  },

  maxPosition(userId: string): number | null {
    const row = getDb()
      .select({ maxPos: sql<number | null>`max(${jobFolders.position})` })
      .from(jobFolders)
      .where(eq(jobFolders.userId, userId))
      .get()
    return row?.maxPos ?? null
  },

  create(userId: string, input: JobFolderCreateInput): JobFolderRow {
    // New folders go to the bottom of the folder list. They sit above the
    // root jobs visually but, since folders and root-level jobs are rendered
    // in two separate sections, "bottom of folder list" is what feels right
    // for a brand-new container.
    const max = this.maxPosition(userId)
    const position = max !== null ? max + 1 : 0
    const now = new Date()
    const row = {
      id: nanoid(),
      userId,
      name: input.name,
      position,
      collapsed: false,
      createdAt: now,
      updatedAt: now
    }
    getDb().insert(jobFolders).values(row).run()
    return row
  },

  update(userId: string, folderId: string, patch: JobFolderPatch): boolean {
    const result = getDb()
      .update(jobFolders)
      .set({ ...patch, updatedAt: new Date() })
      .where(and(eq(jobFolders.id, folderId), eq(jobFolders.userId, userId)))
      .run()
    return result.changes > 0
  },

  /**
   * Delete a folder. Any jobs inside are detached back to the root group
   * (folderId set to null) in the same transaction so deleting a folder never
   * loses jobs. We don't reorder positions on the orphaned jobs — they keep
   * their previous order; the user can re-tidy if they want.
   */
  delete(userId: string, folderId: string): boolean {
    const ok = getDb().transaction((tx) => {
      tx.update(jobs)
        .set({ folderId: null })
        .where(and(eq(jobs.userId, userId), eq(jobs.folderId, folderId)))
        .run()
      const result = tx
        .delete(jobFolders)
        .where(and(eq(jobFolders.id, folderId), eq(jobFolders.userId, userId)))
        .run()
      return result.changes > 0
    })
    // Tombstone the hard-deleted folder so peers purge it (children are
    // detached to root on both sides).
    if (ok) syncRepo.addTombstone(userId, 'job_folder', folderId, Date.now())
    return ok
  },

  /**
   * Single-query ownership check for a batch of folder ids. Mirrors
   * `jobsRepo.countOwned`.
   */
  countOwned(userId: string, ids: string[]): number {
    if (ids.length === 0) return 0
    const row = getDb()
      .select({ n: sql<number>`count(*)` })
      .from(jobFolders)
      .where(and(eq(jobFolders.userId, userId), inArray(jobFolders.id, ids)))
      .get()
    return row?.n ?? 0
  },

  /**
   * Reorder folders. `orderedIds` is the full new order top-to-bottom; rows
   * not in the list are left alone (they keep their old position).
   */
  reorder(userId: string, orderedIds: string[]): void {
    const db = getDb()
    db.transaction((tx) => {
      orderedIds.forEach((id, idx) => {
        tx.update(jobFolders)
          .set({ position: idx, updatedAt: new Date() })
          .where(and(eq(jobFolders.id, id), eq(jobFolders.userId, userId)))
          .run()
      })
    })
  },

  // ---- Data-sync engine helpers ------------------------------------------

  listChangedSince(userId: string, sinceMs: number): JobFolderRow[] {
    return getDb()
      .select()
      .from(jobFolders)
      .where(and(eq(jobFolders.userId, userId), gt(jobFolders.updatedAt, new Date(sinceMs))))
      .all()
  },

  maxUpdatedAt(userId: string): number {
    const rows = getDb()
      .select({ u: jobFolders.updatedAt })
      .from(jobFolders)
      .where(eq(jobFolders.userId, userId))
      .all()
    return rows.reduce((m, r) => Math.max(m, r.u ? r.u.getTime() : 0), 0)
  },

  upsertFromSync(userId: string, values: JobFolderSyncValues): void {
    const db = getDb()
    const existing = db
      .select({ uid: jobFolders.userId })
      .from(jobFolders)
      .where(eq(jobFolders.id, values.id))
      .get()
    if (existing && existing.uid !== userId) return
    const row = {
      id: values.id,
      userId,
      name: values.name,
      collapsed: values.collapsed,
      position: values.position,
      updatedAt: values.updatedAt
    }
    db.insert(jobFolders)
      .values(row)
      .onConflictDoUpdate({
        target: jobFolders.id,
        set: {
          name: row.name,
          collapsed: row.collapsed,
          position: row.position,
          updatedAt: row.updatedAt
        }
      })
      .run()
  },

  /** Hard-delete a folder from sync: detach this user's child jobs, then remove. */
  deleteOwnedWithDetach(userId: string, folderId: string): void {
    getDb().transaction((tx) => {
      tx.update(jobs)
        .set({ folderId: null })
        .where(and(eq(jobs.userId, userId), eq(jobs.folderId, folderId)))
        .run()
      tx.delete(jobFolders)
        .where(and(eq(jobFolders.id, folderId), eq(jobFolders.userId, userId)))
        .run()
    })
  }
}

export const jobMcpRepo = {
  listProviderIds(jobId: string): string[] {
    return getDb()
      .select({ id: jobMcpProviders.mcpProviderId })
      .from(jobMcpProviders)
      .where(eq(jobMcpProviders.jobId, jobId))
      .all()
      .map((r) => r.id)
  },

  setProviderIds(jobId: string, ids: string[]): void {
    const db = getDb()
    // Dedup so a repeated id can't hit the (jobId, mcpProviderId) PK mid-txn.
    const unique = [...new Set(ids)]
    db.transaction((tx) => {
      tx.delete(jobMcpProviders).where(eq(jobMcpProviders.jobId, jobId)).run()
      for (const mcpProviderId of unique) {
        tx.insert(jobMcpProviders).values({ jobId, mcpProviderId }).run()
      }
    })
  }
}

export const jobAgentRepo = {
  /**
   * The job's agents, in the order the user picked them.
   *
   * The order matters: a coordinated run is conducted by the first of these
   * that can conduct (`jobRouting`). Rows written before `position` existed
   * all read 0 and tie-break on the agent id — the order they ran in then.
   */
  listAgentIds(jobId: string): string[] {
    return getDb()
      .select({ id: jobAgents.agentId })
      .from(jobAgents)
      .where(eq(jobAgents.jobId, jobId))
      .orderBy(asc(jobAgents.position), asc(jobAgents.agentId))
      .all()
      .map((r) => r.id)
  },

  /**
   * Every job attached to this agent, with the id of the user that owns it.
   *
   * The owner comes back with the job rather than being supplied by the caller
   * on purpose. A folder agent lives in the **settings** scope and is a property
   * of the machine, while jobs live in the **profile** scope — so a caller
   * holding a folder agent has the wrong scope in hand by construction, and a
   * second profile on the same machine can attach the same agent to jobs of its
   * own. Reading `jobs.user_id` here means no caller has to guess, and none can
   * quietly rebuild only the active profile's half.
   */
  listJobRefsForAgent(agentId: string): Array<{ jobId: string; userId: string }> {
    return getDb()
      .select({ jobId: jobAgents.jobId, userId: jobs.userId })
      .from(jobAgents)
      .innerJoin(jobs, eq(jobAgents.jobId, jobs.id))
      .where(eq(jobAgents.agentId, agentId))
      .all()
  },

  /** The ids of this user's jobs that have at least one agent row — one query for the job list. */
  jobIdsWithAgents(userId: string): Set<string> {
    const rows = getDb()
      .selectDistinct({ jobId: jobAgents.jobId })
      .from(jobAgents)
      .innerJoin(jobs, eq(jobAgents.jobId, jobs.id))
      .where(eq(jobs.userId, userId))
      .all()
    return new Set(rows.map((r) => r.jobId))
  },

  /** Replace the job's agents; the index in `ids` is each row's `position`. */
  setAgentIds(jobId: string, ids: string[]): void {
    const db = getDb()
    // Dedup so a repeated id can't hit the (jobId, agentId) PK mid-txn.
    const unique = [...new Set(ids)]
    db.transaction((tx) => {
      tx.delete(jobAgents).where(eq(jobAgents.jobId, jobId)).run()
      unique.forEach((agentId, position) => {
        tx.insert(jobAgents).values({ jobId, agentId, position }).run()
      })
    })
  }
}

export type JobRunRowWithMeta = JobRunRow & {
  refreshMode: JobRunRefreshMode
  /**
   * True when this is a local run whose chat is still around but currently
   * hidden from the main Chats list (i.e. not yet promoted via "Move to
   * Chats"). False for visible chats, deleted chats (`localChatId` is null),
   * and cinna_task runs.
   */
  chatHidden: boolean
  /**
   * The run's task exists here and is not deleted. False for a legacy run with
   * no task, and for one whose task was deleted — possibly on another device,
   * since job runs do not sync. Such a run has no page to be deleted from, so
   * its row offers Delete run itself.
   */
  taskLive: boolean
}

export const jobRunsRepo = {
  /**
   * Count non-terminal runs (`pending` + `running`) per job for the active
   * profile. Powers the sidebar's "is this job currently running?" indicator
   * — one grouped SQL call instead of N per-job queries.
   */
  countInProgressByJob(userId: string): Map<string, number> {
    const rows = getDb()
      .select({
        jobId: jobRuns.jobId,
        count: sql<number>`count(*)`.as('count')
      })
      .from(jobRuns)
      .where(
        and(
          eq(jobRuns.userId, userId),
          inArray(jobRuns.status, ['pending', 'running'])
        )
      )
      .groupBy(jobRuns.jobId)
      .all()
    return new Map(rows.map((r) => [r.jobId, Number(r.count)]))
  },

  /**
   * Each job's latest local run (by `created_at`, then insertion order), with
   * its chat's `chat_run_results` row — one query for all jobs, served by
   * `idx_job_runs_job_created`. `result` is null when the chat has no recorded
   * result yet or was deleted: an older run's result must not resurface. A job
   * with only remote `cinna_task` runs, or none, is absent.
   */
  latestRunResults(userId: string, jobId?: string): Map<string, { chatId: string | null; result: ChatRunResult | null }> {
    const latest = sql`${jobRuns.id} = (select j2.id from job_runs j2
      where j2.job_id = ${jobRuns.jobId} and j2.user_id = ${jobRuns.userId}
        and j2.type = 'local'
      order by j2.created_at desc, j2.rowid desc limit 1)`
    const rows = getDb()
      .select({ jobId: jobRuns.jobId, chatId: jobRuns.localChatId, runId: chatRunResults.runId,
        status: chatRunResults.status, unread: chatRunResults.unread })
      .from(jobRuns)
      .leftJoin(chatRunResults, eq(chatRunResults.chatId, jobRuns.localChatId))
      .where(and(eq(jobRuns.userId, userId), jobId ? eq(jobRuns.jobId, jobId) : undefined, latest))
      .all()
    return new Map(rows.map((r) => [r.jobId, {
      chatId: r.chatId,
      result: r.runId && r.status ? { runId: r.runId, status: r.status, unread: !!r.unread } : null
    }]))
  },

  listByJob(userId: string, jobId: string): JobRunRowWithMeta[] {
    const rows = getDb()
      .select({ run: jobRuns, chatHidden: chats.hiddenFromList, task: { executor: tasks.executor, deletedAt: tasks.deletedAt, remoteAdapter: tasks.remoteAdapter, remoteId: tasks.remoteId }, receipt: taskHandoffs.receipt })
      .from(jobRuns)
      .leftJoin(chats, and(eq(chats.id, jobRuns.localChatId), eq(chats.userId, userId)))
      .leftJoin(tasks, and(eq(tasks.id, jobRuns.taskId), eq(tasks.userId, userId)))
      .leftJoin(taskHandoffs, and(eq(taskHandoffs.taskId, jobRuns.taskId), eq(taskHandoffs.userId, userId)))
      .where(and(eq(jobRuns.jobId, jobId), eq(jobRuns.userId, userId)))
      .orderBy(desc(jobRuns.createdAt))
      .all()
    return rows.map((r) => ({
      ...r.run,
      chatHidden: !!r.chatHidden,
      refreshMode: jobRunRefreshMode(r.run, r.task, r.receipt),
      // A left join with no task row yields nulls, and `executor` is never null on a real one.
      taskLive: !!r.run.taskId && !!r.task?.executor && !r.task.deletedAt
    }))
  },

  getById(userId: string, runId: string): JobRunRow | undefined {
    return getDb()
      .select()
      .from(jobRuns)
      .where(and(eq(jobRuns.id, runId), eq(jobRuns.userId, userId)))
      .get()
  },

  /**
   * Runs of every profile still `pending`/`running` that a legacy
   * renderer-started chat turn owns: a local run with a chat, of a local job
   * with no router, script or budget (the gate `prepareRendererTurn` applies).
   * Coordinator and script runs are owned by their runtimes, `cinna_task` runs
   * by the remote task. For the boot pass that finalizes runs a kill left open.
   */
  listUnfinishedChatTurnRuns(): JobRunRow[] {
    return getDb()
      .select({ run: jobRuns })
      .from(jobRuns)
      .innerJoin(jobs, eq(jobs.id, jobRuns.jobId))
      .where(and(
        eq(jobRuns.type, 'local'),
        inArray(jobRuns.status, ['pending', 'running']),
        isNotNull(jobRuns.localChatId),
        eq(jobs.type, 'local'),
        isNull(jobs.router),
        isNull(jobs.script),
        isNull(jobs.budget)
      ))
      .all()
      .map((row) => row.run)
  },

  /** Lookup by originating chat id — used by stream-completion hook. */
  getByLocalChatId(chatId: string): JobRunRow | undefined {
    return getDb()
      .select()
      .from(jobRuns)
      .where(eq(jobRuns.localChatId, chatId))
      .get()
  },

  create(input: JobRunCreateInput): JobRunRow {
    const now = new Date()
    const row = {
      id: nanoid(),
      jobId: input.jobId,
      userId: input.userId,
      type: input.type,
      localChatId: input.localChatId ?? null,
      cinnaTaskId: input.cinnaTaskId ?? null,
      cinnaShortCode: input.cinnaShortCode ?? null,
      taskId: input.taskId ?? null,
      status: input.status ?? 'pending',
      errorMessage: null,
      startedAt: input.status === 'running' ? now : null,
      finishedAt: null,
      createdAt: now
    }
    getDb().insert(jobRuns).values(row).run()
    return row
  },

  /**
   * Atomically create the chat row, MCP attachments, and job_runs row for a
   * local job execution — and back-fill the chat's `originatingJobRunId`
   * pointer in the same transaction. A crash mid-way leaves the database
   * unchanged so the streaming-completion hook never sees a half-set state.
   */
  createLocalChatAndRun(input: {
    userId: string
    jobId: string
    title: string
    prompt: string
    /**
     * Bound root agent for a `direct` run (one agent, no MCPs). Null for every
     * other router, where the agents are attached rather than bound.
     */
    rootAgentId: string | null
    /** Who answers in the spawned chat — see `src/shared/chatRouting.ts`. */
    router: ChatRouter
    modeId: string | null
    providerId: string | null
    modelId: string | null
    /**
     * Agents attached to the chat — written to `chat_on_demand_agents`. The
     * coordinator calls them as tools; a `human` chat addresses one per
     * message. Empty when the run's single agent is the chat's root.
     */
    onDemandAgentIds: string[]
    /**
     * MCPs the chat should engage — written to `chat_on_demand_mcps` so they
     * count toward the orchestration decision and get the one-shot announce,
     * matching the new-chat flow (not the chat-mode baseline set).
     */
    onDemandMcpIds: string[]
    /** The task this run is executing. Null only for a caller that predates tasks. */
    taskId?: string | null
  }): { chatId: string; runId: string } {
    return getDb().transaction((tx) => {
      const now = new Date()
      const chatId = nanoid()
      tx.insert(chats)
        .values({
          id: chatId,
          userId: input.userId,
          title: input.title,
          modelId: input.modelId,
          providerId: input.providerId,
          modeId: input.modeId,
          agentId: input.rootAgentId,
          router: input.router,
          originatingJobRunId: null,
          // Job-spawned chats are hidden from the chat list by default; the
          // user can promote them via the "Move to Chats" button on the run.
          hiddenFromList: true,
          origin: 'job',
          deletedAt: null,
          createdAt: now,
          updatedAt: now
        })
        .run()

      for (const agentId of input.onDemandAgentIds) {
        tx.insert(chatOnDemandAgents)
          .values({ chatId, agentId, pendingAnnounce: true })
          .run()
      }
      for (const mcpProviderId of input.onDemandMcpIds) {
        tx.insert(chatOnDemandMcps)
          .values({ chatId, mcpProviderId, pendingAnnounce: true })
          .run()
      }

      const runId = nanoid()
      tx.insert(jobRuns)
        .values({
          id: runId,
          jobId: input.jobId,
          userId: input.userId,
          type: 'local',
          localChatId: chatId,
          cinnaTaskId: null,
          cinnaShortCode: null,
          taskId: input.taskId ?? null,
          status: 'running',
          errorMessage: null,
          startedAt: now,
          finishedAt: null,
          createdAt: now
        })
        .run()

      tx.update(chats)
        .set({ originatingJobRunId: runId })
        .where(and(eq(chats.id, chatId), eq(chats.userId, input.userId)))
        .run()

      return { chatId, runId }
    })
  },

  /**
   * Point a run at the task it is executing.
   *
   * A separate write rather than a `create` argument because the task is made
   * *after* the chat and the run: creating it first would leave an orphan task
   * behind every refusal on the way to `createLocalChatAndRun`, and those
   * refusals are the ones that stop a job running with no agent.
   */
  setTaskId(runId: string, taskId: string): boolean {
    const result = getDb().update(jobRuns).set({ taskId }).where(eq(jobRuns.id, runId)).run()
    return result.changes > 0
  },

  updateStatus(
    runId: string,
    status: JobRunStatus,
    opts?: { errorMessage?: string | null }
  ): boolean {
    const terminal = status === 'succeeded' || status === 'failed' || status === 'cancelled'
    const result = getDb()
      .update(jobRuns)
      .set({
        status,
        errorMessage: opts?.errorMessage ?? null,
        finishedAt: terminal ? new Date() : null
      })
      .where(eq(jobRuns.id, runId))
      .run()
    return result.changes > 0
  },

  /**
   * Hard-delete a run and (for local runs) the chat it spawned. Wrapped in a
   * transaction so a partial outcome is impossible — either both rows go or
   * neither does.
   *
   * Returns the captured `chatId` so the IPC layer can broadcast the right
   * invalidations (chat list, trash, active-chat reset).
   *
   * The `chats.originating_job_run_id` column has no FK, so deleting the run
   * first leaves the now-orphan pointer behind for one step inside the txn —
   * the subsequent chat delete cleans it up. `jobRuns.local_chat_id` has
   * `ON DELETE SET NULL`, so deleting the chat first would null that field
   * mid-txn but we've already captured the id above.
   */
  deleteWithChat(
    userId: string,
    runId: string
  ): { runDeleted: boolean; chatId: string | null; chatDeleted: boolean } {
    const db = getDb()
    return db.transaction((tx) => {
      const run = tx
        .select()
        .from(jobRuns)
        .where(and(eq(jobRuns.id, runId), eq(jobRuns.userId, userId)))
        .get()
      if (!run) {
        return { runDeleted: false, chatId: null, chatDeleted: false }
      }
      const chatId = jobRunChatId(run)
      const runResult = tx.delete(jobRuns).where(eq(jobRuns.id, runId)).run()
      let chatDeleted = false
      if (chatId) {
        const chatResult = tx
          .delete(chats)
          .where(and(eq(chats.id, chatId), eq(chats.userId, userId)))
          .run()
        chatDeleted = chatResult.changes > 0
      }
      return { runDeleted: runResult.changes > 0, chatId, chatDeleted }
    })
  }
}
