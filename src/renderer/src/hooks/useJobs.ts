import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import type {
  JobCreateInputDto,
  JobPatchDto,
  JobFolderCreateInputDto,
  JobFolderPatchDto,
  LocalJobFormInput
} from '../../../shared/jobs'
import { useUIStore, navigateUnguarded } from '../stores/ui.store'
import { showUndoToast, useToastStore } from '../stores/toast.store'
import { useChatStore } from '../stores/chat.store'
import { useChatStream } from './useChatStream'
import { useChatModes } from './useChatModes'
import { useProviders } from './useProviders'
import { useModels } from './useModels'
import { useAppSettings } from './useAppSettings'
import { resolveDefaultModeId } from '../../../shared/chatModeDefaults'
import { resolveModel } from './useNewChatFlow'
import { createLogger } from '../stores/logger.store'
import { unwrapIpcError } from '../utils/ipcError'

const jobRunLog = createLogger('job-run')

export function useJobList({ enabled = true }: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: ['jobs'],
    queryFn: () => window.api.jobs.list(),
    enabled,
    refetchInterval: (query) => query.state.data?.some((job) => job.inProgressRunsCount > 0) ? 5000 : false
  })
}

export function useJob(jobId: string | null) {
  return useQuery({
    queryKey: ['jobs', jobId],
    queryFn: () => (jobId ? window.api.jobs.get(jobId) : null),
    enabled: !!jobId
  })
}

export function useJobRuns(jobId: string | null) {
  return useQuery({
    queryKey: ['jobs', jobId, 'runs'],
    queryFn: () => (jobId ? window.api.jobs.listRuns(jobId) : []),
    refetchInterval: (query) => query.state.data?.some((run) => run.status === 'pending' || run.status === 'running') ? 5000 : false,
    enabled: !!jobId
  })
}

/**
 * Per-dependency resolution status for a job, derived on the main side from the
 * synced manifest + this device's local resolution. Powers the "finish setup on
 * this device" surface (amber/grey chips, deep-links). The query key nests under
 * `['jobs', jobId]` so the existing `['jobs', jobId]` invalidations (edits, sync
 * apply) refresh it for free.
 */
export function useJobDependencyStatus(jobId: string | null) {
  return useQuery({
    queryKey: ['jobs', jobId, 'dep-status'],
    queryFn: () => (jobId ? window.api.jobs.depStatus(jobId) : []),
    enabled: !!jobId
  })
}

/**
 * Resolve a job run id back to its originating job (id + title). Powers the
 * chat-page banner that links a job-spawned chat back to its job. Returns null
 * when the run or its job no longer exists (or the job was deleted).
 */
export function useJobRunOrigin(runId: string | null) {
  return useQuery({
    queryKey: ['job-run-origin', runId],
    queryFn: () => (runId ? window.api.jobs.runOrigin(runId) : null),
    enabled: !!runId
  })
}

export function useCreateJob() {
  const queryClient = useQueryClient()
  const setActiveJobId = useUIStore((s) => s.setActiveJobId)
  const setActiveView = useUIStore((s) => s.setActiveView)
  return useMutation({
    mutationFn: (input?: Partial<JobCreateInputDto>) =>
      window.api.jobs.create({
        type: input?.type ?? 'local',
        title: input?.title ?? 'New Job',
        description: input?.description ?? null,
        prompt: input?.prompt ?? 'Describe the task here…',
        agentId: input?.agentId ?? null,
        modeId: input?.modeId ?? null,
        cinnaAgentId: input?.cinnaAgentId ?? null,
        cinnaPriority: input?.cinnaPriority ?? null,
        colorPreset: input?.colorPreset ?? null,
        iconName: input?.iconName ?? null
      }),
    onSuccess: (job) => {
      queryClient.invalidateQueries({ queryKey: ['jobs'] })
      setActiveJobId(job.id)
      // New jobs land on the edit form; the user fills it in and clicks
      // "Save" to land on the read-only job-detail view.
      setActiveView('job-edit')
    }
  })
}

/**
 * Create a local job from its form (`job:create-local`): the job, its ordered
 * agents, its connectors and its inline schedule in one write. No navigation
 * here — the page awaits `mutateAsync` and moves on itself, since a
 * mutate-level callback is dropped if the caller unmounted.
 */
export function useCreateLocalJob() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: LocalJobFormInput) => window.api.jobs.createLocal(input),
    onSuccess: (job) => {
      queryClient.invalidateQueries({ queryKey: ['jobs'] })
      queryClient.invalidateQueries({ queryKey: ['job-schedules'] })
      queryClient.setQueryData(['jobs', job.id], job)
    }
  })
}

/** Save a local job's form over it (`job:save-local`); the page navigates on resolve. */
export function useSaveLocalJob() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ jobId, input }: { jobId: string; input: LocalJobFormInput }) =>
      window.api.jobs.saveLocal(jobId, input),
    onSuccess: (_data, { jobId }) => {
      queryClient.invalidateQueries({ queryKey: ['jobs'] })
      queryClient.invalidateQueries({ queryKey: ['jobs', jobId] })
      queryClient.invalidateQueries({ queryKey: ['job-run-origin'] })
      // The Schedules tab's list: the inline schedule may have been turned on or off.
      queryClient.invalidateQueries({ queryKey: ['job-schedules'] })
    }
  })
}

export function useUpdateJob() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ jobId, patch }: { jobId: string; patch: JobPatchDto }) =>
      window.api.jobs.update(jobId, patch),
    onSuccess: (_data, { jobId }) => {
      queryClient.invalidateQueries({ queryKey: ['jobs'] })
      queryClient.invalidateQueries({ queryKey: ['jobs', jobId] })
      // The chat-page job-origin banner reads the job title off a separate
      // query key; refresh it so a rename shows up there too.
      queryClient.invalidateQueries({ queryKey: ['job-run-origin'] })
    }
  })
}

/**
 * Deletes a job at once, with Undo on the toast: the job is only marked
 * deleted (`job:restore` clears the mark), so there is no confirm first.
 * Hook-level, so the toast still comes when the page that asked has left.
 */
export function useDeleteJob() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id }: { id: string; title: string }) => window.api.jobs.delete(id),
    onSuccess: (_data, { id: jobId, title }) => {
      queryClient.invalidateQueries({ queryKey: ['jobs'] })
      // A deleted job's getRunOrigin now returns null — drop the banner for any
      // open job-spawned chat by refreshing the origin lookups.
      queryClient.invalidateQueries({ queryKey: ['job-run-origin'] })
      // Read fresh store state at completion — the activeJobId at hook-call
      // time can be stale if the user navigated between firing the mutation
      // and the server roundtrip resolving.
      const ui = useUIStore.getState()
      const wasOpen = ui.activeJobId === jobId
      if (wasOpen) {
        // The job is gone: an unsaved edit of it has nothing to be saved to.
        navigateUnguarded(() => {
          ui.setActiveJobId(null)
          if (ui.activeView === 'job-detail' || ui.activeView === 'job-edit') {
            ui.setActiveView('chat')
          }
        })
      }
      // Where deleting it left the user; Undo reopens the job only if they are still there.
      const left = { view: useUIStore.getState().activeView, chatId: useChatStore.getState().activeChatId }
      showUndoToast(`Deleted “${title}”.`, async () => {
        await window.api.jobs.restore(jobId)
        await queryClient.invalidateQueries({ queryKey: ['jobs'] })
        void queryClient.invalidateQueries({ queryKey: ['job-run-origin'] })
        const now = useUIStore.getState()
        if (wasOpen && now.activeView === left.view && now.activeJobId === null && useChatStore.getState().activeChatId === left.chatId) {
          now.setActiveJobId(jobId)
          now.setActiveView('job-detail')
        }
      }, 'It couldn’t be brought back; try again.')
    },
    // No dialog stays open to carry the reason, so the toast does (§6).
    onError: (err) => {
      useToastStore.getState().show(unwrapIpcError(err, 'The job could not be deleted.'), { link: null, kind: 'error' })
    }
  })
}

/**
 * Permanently delete a single job run. For local runs the originating chat
 * is hard-deleted alongside the run (cascade), so after success:
 *   - the job's run list is invalidated (the row disappears)
 *   - the chat list + trash list are invalidated (the chat is gone everywhere)
 *   - if the deleted chat was the active one, reset activeChatId so the main
 *     area doesn't try to render a detail view for a vanished id
 */
export function useDeleteJobRun() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ runId }: { jobId: string; runId: string }) =>
      window.api.jobs.deleteRun(runId),
    onSuccess: (result, { jobId }) => {
      queryClient.invalidateQueries({ queryKey: ['jobs', jobId, 'runs'] })
      if (result.chatDeleted) {
        queryClient.invalidateQueries({ queryKey: ['chats'] })
        queryClient.invalidateQueries({ queryKey: ['trash'] })
        if (result.chatId) {
          queryClient.removeQueries({ queryKey: ['chat', result.chatId] })
          const chatStore = useChatStore.getState()
          if (chatStore.activeChatId === result.chatId) {
            chatStore.setActiveChatId(null)
          }
        }
      }
    }
  })
}

export function useSetJobMcps() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({
      jobId,
      mcpProviderIds
    }: {
      jobId: string
      mcpProviderIds: string[]
    }) => window.api.jobs.setMcpProviders(jobId, mcpProviderIds),
    onSuccess: (_data, { jobId }) => {
      queryClient.invalidateQueries({ queryKey: ['jobs', jobId] })
    }
  })
}

export function useSetJobAgents() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ jobId, agentIds }: { jobId: string; agentIds: string[] }) =>
      window.api.jobs.setAgents(jobId, agentIds),
    onSuccess: (_data, { jobId }) => {
      queryClient.invalidateQueries({ queryKey: ['jobs', jobId] })
    }
  })
}

export interface ExecuteJobInput {
  jobId: string
  /**
   * When true (default), opens the spawned chat in the main area after the
   * run starts. The sidebar still stays on the Jobs tab — `activeJobId` is
   * preserved so the user is "in the job's chat". Pass `false` from the
   * sidebar "run now" button to fire-and-forget without leaving the jobs
   * list, so the user can kick off multiple jobs in a row.
   */
  navigate?: boolean
}

/**
 * Run a job. For local jobs: creates a seeded chat on the main side, resolves
 * provider/model the same way the new-chat flow does, then optionally
 * navigates into the chat and always fires the existing send pipeline.
 * Returns a `useMutation` result so consumers get loading/error state for
 * free. Multiple concurrent invocations are supported — TanStack Query
 * tracks each mutation independently; the per-job spinner in the sidebar
 * reads `JobData.inProgressRunsCount` (server-side count of non-terminal
 * runs) instead of the mutation's transient `isPending`.
 */
export function useExecuteJob() {
  const queryClient = useQueryClient()
  const setActiveChatId = useChatStore((s) => s.setActiveChatId)
  const setActiveView = useUIStore((s) => s.setActiveView)
  const { startRun } = useChatStream()
  const { data: chatModes } = useChatModes()
  const { data: providers } = useProviders()
  const { data: allModels } = useModels()
  const { data: appSettings } = useAppSettings()

  return useMutation({
    mutationFn: (input: ExecuteJobInput) => window.api.jobs.execute(input.jobId),
    onSuccess: async (result, { jobId, navigate = true }) => {
      queryClient.invalidateQueries({ queryKey: ['jobs', jobId, 'runs'] })
      // Refresh the job list so `inProgressRunsCount` ticks up and the
      // sidebar spinner appears immediately on the row.
      queryClient.invalidateQueries({ queryKey: ['jobs'] })

      queryClient.invalidateQueries({ queryKey: ['tasks'] })
      if (result.disposition === 'accepted') {
        queryClient.invalidateQueries({ queryKey: ['chats'] })
        if (navigate && result.chatId) { setActiveChatId(result.chatId); setActiveView('chat') }
        return
      }
      if (result.disposition !== 'renderer_turn') throw new Error('The job returned an unsupported execution result.')

      const { chatId, prompt, agentId } = result

      // A job runs on its agents; the Default runtime conducts one with no
      // conducting agent (`agentId` null). Resolve its provider/model the way
      // the new-chat screen does — from the workspace's default chat mode —
      // since main couldn't fall back to provider.defaultModelId / first
      // provider model without duplicating that logic. Otherwise the spawned
      // chat starts with no provider/model and the stream layer rejects it
      // with "Chat has no model/provider configured". A job's own `modeId` is
      // no longer read (it is always null here).
      if (!agentId) {
        const defaultId = resolveDefaultModeId(
          chatModes ?? [],
          appSettings?.prioritizeAccountDefaults === true
        )
        const mode = defaultId
          ? (chatModes ?? []).find((m) => m.id === defaultId) ?? null
          : null
        const providerId = mode?.providerId ?? null
        const resolvedModelId = resolveModel(mode, providerId, providers, allModels)
        if (providerId && resolvedModelId) {
          await window.api.chat.update(chatId, {
            providerId,
            modelId: resolvedModelId,
            // Bind the chat to the default mode, so the chat UI reflects the
            // same mode the run is actually using.
            ...(mode ? { modeId: mode.id } : {})
          })
        }
      }

      queryClient.invalidateQueries({ queryKey: ['chats'] })

      // Open the spawned chat but stay in the jobs context — the sidebar
      // stays on the Jobs tab with the originating job still highlighted
      // (activeJobId is intentionally preserved). Skipped when `navigate`
      // is false (sidebar "run now" flow), so the user can kick off
      // multiple jobs without losing their place.
      if (navigate) {
        setActiveChatId(chatId)
        setActiveView('chat')
      }

      // Always fire the stream — the run is meaningless otherwise, even
      // when we're not navigating to the chat. The chat-stream `done` hook
      // invalidates `['jobs']` so the spinner clears when the run finishes.
      // `executeLocal` says who the seeded chat routes to; the target is passed
      // through so the run's own agent gets its post-turn status re-read, the
      // same as a message the user typed.
      startRun(chatId, prompt, {
        target: agentId ? { kind: 'agent', agentId } : { kind: 'model' }
      })
    },
    /*
      There was no `onError` here at all. `JobDetail` reads
      `executeJob.error.message` and so shows something, but `JobItem` fires
      `mutate()` from the sidebar and had nowhere to put a rejection — the run
      that main refuses is exactly the one the sidebar swallowed in silence.

      Two things, because neither alone is enough. The invalidate is the part
      the user sees: the most common way to land here is a job list that went
      stale (the agent's folder was removed after the list was fetched), so
      re-fetching makes the row acquire its "incomplete setup" marker and the
      failed click explains itself in place. The log is the part that carries
      the *reason* — no toast system yet, same as `useMcp.ts` — and the message
      is the whole explanation, since a DomainError's `code` does not survive
      the trip out of main.
    */
    onError: (error, { jobId }) => {
      queryClient.invalidateQueries({ queryKey: ['jobs'] })
      jobRunLog.error('run failed to start', {
        jobId,
        // The log overlay is the only surface a refused sidebar run reaches, so
        // this string is read by a person, not just by a crash report — it goes
        // in unwrapped for the same reason the job screen's does. The entry
        // already carries `renderer:job-run`, so the channel name the wrapper
        // prepends adds nothing here that the entry did not already say.
        error: unwrapIpcError(error, 'The run could not be started.')
      })
    }
  })
}

/**
 * Helper for the "open chat from job run" link — exported here so the run
 * row component doesn't reach into the chat store directly.
 *
 * Stays inside the jobs context: the chat view renders in the main area but
 * the sidebar remains on the Jobs tab with the originating job still
 * highlighted, so the user can step back to the job detail with one click.
 * `activeJobId` is intentionally preserved.
 */
// ---- Folders --------------------------------------------------------------

export function useJobFolders() {
  return useQuery({
    queryKey: ['job-folders'],
    queryFn: () => window.api.jobFolders.list()
  })
}

export function useCreateJobFolder() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: JobFolderCreateInputDto) =>
      window.api.jobFolders.create(input),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['job-folders'] })
    }
  })
}

export function useUpdateJobFolder() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({
      folderId,
      patch
    }: {
      folderId: string
      patch: JobFolderPatchDto
    }) => window.api.jobFolders.update(folderId, patch),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['job-folders'] })
    }
  })
}

export function useDeleteJobFolder() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (folderId: string) => window.api.jobFolders.delete(folderId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['job-folders'] })
      // Jobs that lived in the folder were detached to the root; refresh the
      // job list so the rows show up at the bottom of the root group.
      queryClient.invalidateQueries({ queryKey: ['jobs'] })
    }
  })
}

/**
 * Reorder jobs inside one target group (folder or root). The caller hands
 * over the new full ordering of jobs that should end up in that group; the
 * server rewrites their `folderId` to the target and their `position` to
 * their array index. Jobs not in the list keep their previous state.
 */
export function useReorderJobs() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({
      targetFolderId,
      orderedJobIds
    }: {
      targetFolderId: string | null
      orderedJobIds: string[]
    }) => window.api.jobs.reorder(targetFolderId, orderedJobIds),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['jobs'] })
    }
  })
}

export function useReorderJobFolders() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (orderedIds: string[]) =>
      window.api.jobFolders.reorder(orderedIds),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['job-folders'] })
    }
  })
}

export function useOpenChatFromRun() {
  const setActiveChatId = useChatStore((s) => s.setActiveChatId)
  const setActiveView = useUIStore((s) => s.setActiveView)
  return (chatId: string): void => {
    setActiveChatId(chatId)
    setActiveView('chat')
  }
}
