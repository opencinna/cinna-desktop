import { jobsRepo, type JobRow } from '../db/jobs'
import type { TaskRow } from '../db/tasks'
import { agentRepo } from '../db/agents'
import { mcpProviderRepo } from '../db/mcpProviders'
import { chatModeRepo } from '../db/chatModes'
import { getSettingsScopeUserId, getProfileScopeUserId } from '../auth/scope'
import {
  agentIdentityKey,
  agentRowToDescriptor,
  mcpIdentityKey,
  mcpRowToDescriptor,
  modeKey
} from './identity'
import { profileServerUrl } from './resolvers'
import type { JobDepDescriptor, JobSyncManifest } from '../../shared/sync'
import { FOLDER_AGENT_SOURCE } from '../../shared/localAgents'
import { isAssistantJobMode } from '../../shared/jobMode'
import { createLogger } from '../logger/logger'

/**
 * Build a job's portable dependency manifest from its *current local state*
 * (plan: data-sync-portable-deps §2 "local edit" direction). Every locally
 * attached dependency is resolvable by construction, so it serializes to a
 * descriptor with full identity. Genuinely-unresolvable descriptors already in
 * the job's `sync_deps` (a remote agent from a server this device isn't on) are
 * carried forward so a local edit on this device doesn't drop them — they have
 * no join row to rebuild from and aren't user-selectable, so without this they
 * would be lost on the round trip.
 *
 * This is the ONE place descriptors are derived from join rows; the sync apply
 * path instead stores the wire manifest verbatim (see `collections.ts`).
 */
const logger = createLogger('sync-manifest')

export interface BuildJobManifestOptions {
  /**
   * The user just chose this job's mode on this device, so `modeName` comes
   * from local state even when the prior manifest holds a name this device
   * cannot resolve (see {@link preservedModeName}).
   */
  explicitMode?: boolean
}

/**
 * The prior manifest's `modeName`, when this device could not resolve it and
 * nothing local has replaced it since; otherwise null.
 *
 * A pull maps a mode name this device does not have to the default chat mode
 * (or none), and mobile's Assistant marker to none. Rebuilding `modeName` from
 * that local `modeId` on the next unrelated edit — a title, an agent, a
 * rekeyed folder agent — would overwrite the sender's mode with the default
 * mode's name, or drop it, and hand every peer a different job. So a name is
 * kept while:
 *   - no local chat mode has it (the marker always counts as unresolved: it
 *     wins over a chat mode of the same name, as on mobile), and
 *   - the job's `modeId` is still what a pull gave it for that name. A mode the
 *     user picked or renamed locally fails this, so a stale name cannot shadow
 *     it.
 */
function preservedModeName(job: JobRow, settingsScope: string): string | null {
  const name = job.syncDeps?.modeName
  if (!name || !name.trim()) return null
  const modes = chatModeRepo.list(settingsScope)
  let pulledModeId: string | null
  if (isAssistantJobMode(name)) {
    pulledModeId = null
  } else {
    const want = modeKey(name)
    if (modes.some((m) => modeKey(m.name) === want)) return null
    pulledModeId = modes.find((m) => m.isDefault)?.id ?? null
  }
  return (job.modeId ?? null) === pulledModeId ? name : null
}

export function buildJobManifest(
  userId: string,
  job: JobRow,
  options: BuildJobManifestOptions = {}
): JobSyncManifest {
  const { agentRefs, mcpRefs } = jobsRepo.listRefs(job.id)
  const settingsScope = getSettingsScopeUserId()
  const serverUrl = profileServerUrl(userId)
  const agentDeps: JobDepDescriptor[] = []
  const mcpDeps: JobDepDescriptor[] = []
  const seen = new Set<string>()

  const remember = (desc: JobDepDescriptor): void => {
    const key =
      desc.kind === 'mcp' ? `m:${mcpIdentityKey(desc)}` : `a:${agentIdentityKey(desc)}`
    if (seen.has(key)) return
    seen.add(key)
    ;(desc.kind === 'mcp' ? mcpDeps : agentDeps).push(desc)
  }

  // Agents: a job attachment is a Default-Scope local *or folder* agent, or a
  // profile-scoped remote agent — try both lookups.
  for (const agentId of agentRefs) {
    const row =
      agentRepo.getOwned(settingsScope, agentId) ?? agentRepo.getOwned(userId, agentId)
    if (!row) continue
    const desc = agentRowToDescriptor(row, row.source === 'remote' ? serverUrl : null)
    if (desc) {
      remember(desc)
    } else if (row.source === FOLDER_AGENT_SOURCE) {
      // A folder row yields no descriptor only when its id carries no manifest
      // id — which nothing produces today, since every writer of a folder row
      // builds the id from the prefix. That makes it a latent trap rather than
      // a defect, and it is logged here rather than at the `return null` inside
      // `identity.ts` for two reasons: this is where the *consequence* happens
      // (the dependency leaves the job's manifest, which is the failure the
      // descriptor exists to prevent), and `identity.ts` is the one module in
      // this directory with no runtime imports at all — the logger reaches
      // `src/main/index.ts`, so importing it there would pull Electron into two
      // pure test files and cost more than the log is worth.
      logger.warn('folder agent dropped from a job manifest: its id carries no manifest id', {
        jobId: job.id,
        agentId: row.id
      })
    }
  }

  // MCP providers live in Default Scope.
  for (const mcpId of mcpRefs) {
    const row = mcpProviderRepo.getOwned(settingsScope, mcpId)
    if (!row) continue
    remember(mcpRowToDescriptor(row))
  }

  // Carry forward descriptors the prior manifest holds that this device cannot
  // rebuild from a join row. Local agents and MCPs auto-create on apply, so
  // they always have one; the two that can sit in a manifest with no row behind
  // them are a remote agent on a foreign server and a **folder agent whose
  // workshop is not on this machine** — the latter deliberately does not
  // auto-create a shell, so without this a local edit here would drop it and
  // hand the next device a job with one fewer dependency than it was given.
  //
  // Agent order is the job's order (the first one that can conduct conducts), so
  // a carried-forward descriptor keeps its prior index among the agents while
  // the rest follow this device's order. Appending them would let an edit on a
  // device that lacks the coordinator's folder change who conducts elsewhere.
  const prior = job.syncDeps ?? null
  if (prior?.deps) {
    const resolved = agentDeps.splice(0)
    const priorAgents = prior.deps.filter((d) => d.kind === 'agent')
    const carried: { desc: JobDepDescriptor; index: number }[] = []
    priorAgents.forEach((desc, index) => {
      if (desc.source !== 'remote' && desc.source !== 'folder') return
      const before = agentDeps.length
      remember(desc)
      if (agentDeps.length > before) carried.push({ desc: agentDeps.pop()!, index })
    })
    const total = resolved.length + carried.length
    let r = 0
    let c = 0
    for (let slot = 0; slot < total; slot++) {
      if (c < carried.length && (carried[c].index <= slot || r >= resolved.length)) agentDeps.push(carried[c++].desc)
      else agentDeps.push(resolved[r++])
    }
  }
  const deps = [...agentDeps, ...mcpDeps]

  const preserved = options.explicitMode ? null : preservedModeName(job, settingsScope)
  const modeName =
    preserved ??
    (job.modeId ? chatModeRepo.getOwned(settingsScope, job.modeId)?.name ?? null : null)

  return { modeName, deps }
}

/**
 * Rebuild and persist a job's `sync_deps` manifest from local state. Called
 * from the service layer after any local edit that changes a job's
 * agents/MCPs/mode. Does not bump `updatedAt` (the edit already did).
 */
export function rebuildJobManifest(
  userId: string,
  jobId: string,
  options: BuildJobManifestOptions = {}
): void {
  const job = jobsRepo.getById(userId, jobId)
  if (!job) return
  jobsRepo.setSyncDeps(userId, jobId, buildJobManifest(userId, job, options))
}

/** Convenience for IPC handlers that already know the active profile. */
export function rebuildActiveJobManifest(jobId: string): void {
  rebuildJobManifest(getProfileScopeUserId(), jobId)
}

/**
 * Build a task's portable **assignee** descriptor from its current local state.
 *
 * The task twin of {@link buildJobManifest}, and much smaller for one reason: a
 * task has exactly one assignee, and the row that names it is right there in
 * `assignee_agent_id`. A job carries N dependencies, several of which this
 * device may be unable to rebuild, which is why `jobs.sync_deps` stores the
 * wire manifest verbatim and this is derived at encode time instead.
 *
 * The `?? task.assigneeRef` fall-through is the part that matters, and it is
 * the same carry-forward `buildJobManifest` ends with: a replica whose device
 * does not have the assignee resolved `assignee_agent_id` to null on the way
 * in, so deriving alone would **drop the assignee from the payload** and hand
 * the next device a task assigned to nobody. The stored descriptor is what it
 * re-emits, byte for byte.
 *
 * Only `kind: 'agent'` is derived. The other two name nothing in this device's
 * `agents` table: a `model` assignee has no row at all, and a `remote_agent`'s
 * `assigneeAgentId` is *the bound service's* id for it (see `TaskAssignee`), so
 * looking it up here would either miss or, worse, hit an unrelated row.
 */
export function buildTaskAssigneeRef(
  userId: string,
  task: TaskRow
): JobDepDescriptor | null {
  if (task.assigneeKind === 'agent' && task.assigneeAgentId) {
    const settingsScope = getSettingsScopeUserId()
    // A task's assignee is a Default-Scope local *or folder* agent, or a
    // profile-scoped remote one — the same two lookups a job attachment needs.
    const row =
      agentRepo.getOwned(settingsScope, task.assigneeAgentId) ??
      agentRepo.getOwned(userId, task.assigneeAgentId)
    if (row) {
      const desc = agentRowToDescriptor(
        row,
        row.source === 'remote' ? profileServerUrl(userId) : null
      )
      if (desc) return desc
    }
  }
  return task.assigneeRef ?? null
}
