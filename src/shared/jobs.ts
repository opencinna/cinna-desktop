import type { TaskScript } from './taskScript'
import type { TaskBudget } from './tasks'
import type { ChatRunResult } from './chatRunResult'
import type { ScheduleEditorMetadata } from './scheduleTemplates'

/** Null/omitted preserves the ordinary job's derived single-turn routing. */
export interface JobRuntimeDefinition {
  router?: 'coordinator' | 'script' | null
  script?: TaskScript | null
  budget?: TaskBudget | null
}

/**
 * Shared DTOs for the Jobs feature. Lives in `src/shared` so both main and
 * renderer can import them without crossing the preload typing boundary.
 */

export type JobType = 'local' | 'cinna_task'
export type JobRunStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled'

/** Main-owned work must never be dispatched a second time by the renderer. */
export type JobExecuteResult =
  | { type: 'local'; disposition: 'accepted'; execution: 'main'; chatId: string; runId: string; taskId: string }
  | { type: 'local'; disposition: 'renderer_turn'; execution?: 'renderer'; chatId: string; runId: string; taskId: string;
      prompt: string; agentId: string | null; modeId: string | null }
  | { type: 'cinna_task'; disposition: 'accepted'; chatId?: never; runId: string; taskId: string; cinnaTaskId: string; cinnaShortCode: string | null }

export interface JobData extends JobRuntimeDefinition {
  id: string
  userId: string
  type: JobType
  title: string
  description: string | null
  prompt: string
  agentId: string | null
  modeId: string | null
  cinnaAgentId: string | null
  cinnaPriority: string | null
  colorPreset: string | null
  iconName: string | null
  /** Optional sidebar folder this job belongs to; null = root. */
  folderId: string | null
  /** Sort key within its folder (or root). Lower = top. */
  position: number
  deletedAt: Date | null
  createdAt: Date
  updatedAt: Date
  /**
   * Count of this job's runs currently in a non-terminal state (`pending` or
   * `running`). Returned by the `job:list` IPC so the sidebar can render a
   * spinner on rows whose runs are still working. Defaults to 0.
   */
  inProgressRunsCount: number
  /**
   * True when this job synced in with a dependency (MCP/agent/mode) that isn't
   * fully set up on this device. Drives the sidebar "finish setup" badge.
   * Populated by both `job:list` and `job:get`. This comment used to say
   * `job:get` left it false; it never did — `getDetail` has always computed
   * `manifestNeedsSetup` — and the sentence was believed and repeated by the
   * next person to read it. The detail view *additionally* derives richer
   * per-dependency status from `job:dep-status`, which is what the sentence was
   * reaching for.
   */
  needsSetup: boolean
  /**
   * True when the job's synced manifest names an **agent** that resolves to
   * nothing on this device — a folder agent whose workshop directory isn't
   * here, or a remote agent from a server this profile isn't on. Such a job
   * cannot run here at all: with no agent to attach, `derivePattern` answers
   * `'AI'` and the run would go ahead as a plain-LLM chat and report success.
   *
   * Deliberately NOT `needsSetup`, which is also true for a disabled MCP or
   * local-agent shell — those are finish-configuring cases with an in-app
   * repair, not blocked ones. A surface that gated "can't run here" on
   * `needsSetup` would refuse jobs that run fine.
   *
   * This flag is advisory: it exists so the UI can say so *before* the click.
   * The actual refusal lives in `jobService.executeLocal` (main process), which
   * recomputes the same condition — a renderer that missed a list invalidation
   * still cannot start the run. Populated by both `job:list` and `job:get`.
   */
  incompleteSetup: boolean
  /**
   * The `chat_run_results` row of the chat of the job's latest local run (by
   * creation); null with none, or when that chat is gone. The sidebar row shows
   * the chat rows' unread-result icon from it. Populated by `job:list` and
   * `job:get`.
   */
  lastRunResult: ChatRunResult | null
  /**
   * The job synced from mobile as an Assistant job (manifest `modeName`
   * `@assistant`, `shared/jobMode.ts`). It never runs on this device: every
   * Run control is disabled for it, and main refuses it at each run entry
   * point. Its `modeId` is null, which here means "no desktop mode", not the
   * default one. Populated by `job:list` and `job:get`.
   */
  runsOnMobile: boolean
  /**
   * A local ordinary job with no agent attached here (a legacy mode-only or
   * connectors-only job). It cannot run (`JOB_NO_AGENT_MESSAGE`) and its
   * schedules cannot be turned on. False for a `runsOnMobile` or
   * `incompleteSetup` job, which carry their own reason. Main refuses on the
   * same predicate (`jobHasNoAgent`). Populated by `job:list` and `job:get`.
   */
  noAgent: boolean
}

/**
 * Sidebar folder grouping for jobs. Lives in the active profile's scope.
 * `position` is a per-user sort key; `collapsed` persists the user's
 * expand/collapse choice across launches.
 */
export interface JobFolderData {
  id: string
  userId: string
  name: string
  position: number
  collapsed: boolean
  createdAt: Date
  updatedAt: Date
}

export interface JobFolderCreateInputDto {
  name: string
}

export interface JobFolderPatchDto {
  name?: string
  collapsed?: boolean
}

export type JobRunRefreshMode = 'none' | 'bound_task' | 'legacy_adoption' | 'handoff_review'

export interface JobRunData {
  /** Main derives refresh from current task ownership, independently of origin. */
  refreshMode: JobRunRefreshMode
  id: string
  jobId: string
  userId: string
  type: JobType
  localChatId: string | null
  cinnaTaskId: string | null
  cinnaShortCode: string | null
  status: JobRunStatus
  errorMessage: string | null
  startedAt: Date | null
  finishedAt: Date | null
  createdAt: Date
  /**
   * The task this run produced — the record of the *work*, where the run row is
   * the record of the job's attempt at it (agent runtime plan, phase 5). It is
   * what a run row links to.
   *
   * Null for two kinds of run, and they are different: one that predates the
   * tasks table (history), and a `cinna_task` run, which does not create one
   * until step 11 folds that path onto the task adapter. Both fall back to what
   * the row did before — the chat, or the cinna task screen.
   *
   * The column has been on the wire since step 3 (`enrichRun` spreads the row);
   * this is the declaration catching up with it.
   */
  taskId: string | null
  /**
   * True when this is a local run whose chat exists but is hidden from the
   * main Chats list (i.e. user hasn't clicked "Move to Chats" yet). False
   * for promoted chats, deleted chats (`localChatId` is null), and
   * cinna_task runs.
   */
  chatHidden: boolean
  /**
   * The task in `taskId` exists on this device and is not deleted. Decided in
   * main, so a row never learns it from a failed `task:get`. A run whose task
   * is gone opens its chat (or the service's run view) instead, and its row
   * offers Delete run.
   */
  taskLive: boolean
}

/**
 * Minimal job pointer resolved from a job run id. Powers the chat-page banner
 * that links a job-spawned chat back to its originating job. Null when the run
 * (or its job) no longer exists, or the job was deleted.
 */
export interface JobRunOrigin {
  jobId: string
  jobTitle: string
}

export interface JobDetailData extends JobData {
  /**
   * Agents attached to the job, in the user's order. At run time `jobRouting`
   * (`shared/jobRouting.ts`) decides direct (one agent, no MCPs) vs. a
   * coordinated chat conducted by the first agent here that can conduct.
   */
  agentIds: string[]
  mcpProviderIds: string[]
  recentRuns: JobRunData[]
}

export interface JobCreateInputDto extends JobRuntimeDefinition {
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

export interface JobPatchDto extends JobRuntimeDefinition {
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

/** The one schedule a local job's form can set (`job:create-local` / `job:save-local`). */
export interface InlineJobScheduleInput {
  cron: string
  timezone: string
  editorMetadata: ScheduleEditorMetadata | null
}

/** What the local job form saves, in one transaction. */
export interface LocalJobFormInput {
  title: string
  description: string | null
  prompt: string
  /** Ordered; the coordinator is the first of these that can conduct. */
  agentIds: string[]
  mcpProviderIds: string[]
  /** null = "Only when I run it"; undefined = leave schedules untouched */
  schedule?: InlineJobScheduleInput | null
}
