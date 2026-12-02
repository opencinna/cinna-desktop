import { useCallback, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowLeft,
  Bot,
  Check,
  ChevronDown,
  ExternalLink,
  FileText,
  Laptop,
  Link as LinkIcon,
  Loader2,
  MessageSquare,
  Plus,
  RotateCcw,
  Server,
  User
} from 'lucide-react'
import { useAgents } from '../../hooks/useAgents'
import { AgentActiveSessionNotice } from '../agents/AgentActiveSessionNotice'
import { useTaskDelegations } from '../../hooks/useDelegations'
import { delegationNoteText, delegationStateLabel } from '../../utils/delegationText'
import { useHandoverForTask } from '../../hooks/useHandovers'
import {
  handoverFolderPath,
  handoverFolderPathShort,
  handoverNoteText,
  handoverStateLabel,
  handoverStateTitle
} from '../../utils/handoverText'
import { useInboxList } from '../../hooks/useInbox'
import { useJob, useOpenChatFromRun } from '../../hooks/useJobs'
import { useRelativeNow } from '../../hooks/useRelativeNow'
import { useOpenExternal } from '../../hooks/useSystem'
import {
  useRemoteLiveSession,
  useCreateTask,
  useRerunTask,
  useTakeOverTask,
  useStartTask,
  useOpenTask,
  useTask,
  useTaskComments,
  useUpdateTask
} from '../../hooks/useTasks'
import { useFilePreviewStore } from '../../stores/filePreview.store'
import { useAgentColor } from '../../utils/agentColors'
import { AgentChip, AgentChipMenuHost } from '../chat/AgentChip'
import { middleEllipsisParts } from '../chat/PinnedFilesCard'
import { CONTEXT_MENU_ITEM, ContextMenu } from '../ui/ContextMenu'
import { useUIStore } from '../../stores/ui.store'
import { useDispatchControls, useTaskDispatchList } from '../../hooks/useTaskDispatch'
import { useChatStore } from '../../stores/chat.store'
import { readinessBlocksTurn } from '../../../../shared/agentDrivers'
import { formatRelativeFromDate } from '../../utils/cinnaTime'
import { unwrapIpcError } from '../../utils/ipcError'
import { TaskStatusIcon } from './TaskStatusIcon'
import { TaskStatusPill } from './TaskStatusPill'
import { PendingHandoffControl } from './PendingHandoffControl'
import { HandOffTaskControl } from './HandOffTaskControl'
import { TaskList } from './TaskList'
import { NewTaskDialog, type NewTaskParent } from './TaskFormDialog'
import { TaskRuntimeControl } from './TaskRuntimeControl'
import { TaskActionsMenu } from './TaskActionsMenu'
import { DETAIL_LINK, Detail, HEADER_BUTTON, Prose, Section } from './DetailParts'
import { customFieldText, isUnassigned, taskFileName, taskStatusText } from './tasksViewModel'
import { hasAgentPage, useOpenAgentPage } from '../../hooks/useOpenAgentPage'
import { TASK_PRIORITIES, type TaskArtifact, type TaskCommentDto, type TaskDto, type TaskFieldFile, type TaskPriority } from '../../../../shared/tasks'
import type { AgentFileRef } from '../../../../shared/agentFiles'
import type { TaskStatus } from '../../../../shared/taskStatus'
import { summarizeUserText } from '../../../../shared/pastedText'

/**
 * One task: what the work is, where it stands, and the way back into it.
 *
 * ## Why a task needs a page of its own
 *
 * A task outlives everything around it. Its chat can be closed, hidden from the
 * Chats list (every job-spawned one is), or deleted; the run row that produced
 * it is the record of the *job's attempt*, not of the work. The task is what is
 * left, and this is the only screen that can still say what it was.
 *
 * ## One component, a local task and a remote replica
 *
 * The page renders a {@link TaskDto} and nothing else, which is what lets the
 * same component show a task running here and a replica of one running in a
 * bound service. The `executor === 'remote'` arm is written and tested although
 * **nothing produces one yet** — the adapters land in steps 8–9 — for the same
 * reason `InboxSource` already has a `remote` arm: the shape a surface binds to
 * must not change when the thing that fills it arrives.
 *
 * The third arm arrived with the tasks the `task` app-sync collection brings in
 * (step 10). A task claimed by another of the user's devices is read-only here
 * too, and telling that apart from one this device owns needs this device's
 * sync id — which the renderer has no way to ask for, so main answers it as
 * `runsHere` on the DTO (`taskRunsHere` in `shared/tasks.ts` is the rule, and
 * it is shared so the two sides cannot drift about it).
 *
 * The banner for that arm does **not** name the device. Nothing on this machine
 * can: `executorDevice` is a sync device id, and the names behind those ids
 * live in the account's device list on the server, which this page has no read
 * of and which can fail. A sentence that said "MacBook Pro" only after a second
 * network round trip would also change width under the pointer (`ux_rules.md`
 * §1), so the honest generic sentence is the one that is always right.
 *
 * ## Blocked with nothing waiting is a real state, and it has one way out
 *
 * An ask whose driver process died — the app restarted, the ACP child was
 * reaped — is expired by the boot sweep, which settles the inbox row and
 * deliberately does not touch the task. So a task can sit `blocked` with an
 * empty inbox: nobody is waiting for an answer, nothing is running, and no
 * other surface in the app can move it. That is what "Re-run from the last
 * message" is for (§5.9 of the phase plan), and it is why this page reads the
 * inbox rather than only the task — `blocked` alone cannot tell the two apart.
 *
 * The inbox's own list is the source, filtered to this task, so the page and
 * the sidebar badge cannot disagree about what is waiting. Answering happens
 * *there*: an ask has one set of controls, and a second copy of them here would
 * be a second place for "Always allow" to mean something slightly different.
 */
export function TaskView(): React.JSX.Element {
  const activeTaskId = useUIStore((s) => s.activeTaskId)
  const task = useTask(activeTaskId)

  if (!activeTaskId) {
    return (
      <div className="flex-1 flex items-center justify-center text-sm text-[var(--color-text-muted)]">
        No task selected.
      </div>
    )
  }

  if (task.isLoading && !task.data) {
    return (
      <div className="flex-1 flex items-center justify-center pt-[var(--topbar-h)] text-xs text-[var(--color-text-muted)]">
        <Loader2 size={14} className="animate-spin mr-2" />
        Loading task…
      </div>
    )
  }

  if (!task.data) {
    /*
      A failed read and a deleted task are the same shape here — no data — and
      they are not the same thing, so the page says which it has (`ux_rules.md`
      §6: silent failure, or the wrong explanation, is the worst outcome).
    */
    return (
      <div className="flex-1 flex flex-col items-center justify-center gap-2 pt-[var(--topbar-h)] text-center">
        <AlertTriangle size={24} className="text-[var(--color-warning)] opacity-70" />
        <div className="text-sm text-[var(--color-text-secondary)]">
          This task could not be opened.
        </div>
        <div className="text-xs text-[var(--color-text-muted)] max-w-sm">
          {task.error
            ? unwrapIpcError(task.error, 'The task could not be read.')
            : 'It may have been deleted.'}
        </div>
        <PendingHandoffControl taskId={activeTaskId} />
        {task.error && (
          <button
            type="button"
            onClick={() => void task.refetch()}
            className="text-[11px] font-medium text-[var(--color-accent)] hover:text-[var(--color-accent-hover)] transition-colors"
          >
            Try again
          </button>
        )}
      </div>
    )
  }

  // Keyed: a link refusal, or one arriving late, belongs to the task it was for.
  return <TaskPage key={task.data.id} task={task.data} isStale={task.isError || !!task.data.remote?.refreshError} />
}

function TaskPage({
  task,
  /**
   * The poll behind this page has started failing, and everything above is the
   * last read that worked. A task the page cannot re-read is not a task that
   * stopped — it may have been deleted, or the read may simply be broken — and
   * showing a stale status as if it were current is the silent failure
   * `ux_rules.md` §6 calls the worst outcome.
   */
  isStale
}: {
  task: TaskDto
  isStale: boolean
}): React.JSX.Element {
  const jobQuery = useJob(task.jobId)
  const job = jobQuery.data ?? null
  /*
    `tasks.job_id` outlives its job (no foreign key, on purpose), so a task can
    name a job that no longer exists. Once the read has settled without one,
    the job is treated as gone: no arrow into a page that would load for ever,
    no Job row stuck on its placeholder.
  */
  const jobGone = !!task.jobId && !jobQuery.isPending && !job
  const { data: agents, isPending: agentsPending } = useAgents()
  /** The queue that paused on this task, if one did: its line sits by the dispatch note. */
  const pausedQueue = useTaskDispatchList().data?.find((state) => state.paused?.taskId === task.id) ?? null
  /**
   * The file handover this task was born of, if it was. `null` for every
   * ordinary task, which is nearly all of them — the three rows below are the
   * only part of this page that changes, and they are rows in the panel that
   * already exists rather than a banner (`ux_rules.md` §2).
   */
  const handover = useHandoverForTask(task.id).data ?? null
  const commentsQuery = useTaskComments(task.id)
  const delegationQuery = useTaskDelegations(task.id)
  const delegatedFrom = delegationQuery.data?.from ?? null
  const delegatedTo = delegationQuery.data?.to ?? []
  const requester = delegatedFrom ?? handover
  const inbox = useInboxList()
  const openChat = useOpenChatFromRun()
  const openTask = useOpenTask()
  const openExternal = useOpenExternal()
  const setActiveView = useUIStore((s) => s.setActiveView)
  const openedFromTasks = useUIStore((s) => s.taskOpenedFromTasks)
  const setActiveJobId = useUIStore((s) => s.setActiveJobId)
  const now = useRelativeNow()
  /**
   * Why a link did not open — the one failure this page can produce that has
   * nowhere else to go. `system.openExternal` refuses anything that is not
   * `http:`/`https:`, and a task's artifacts are strings an agent wrote, so a
   * click here can land on a refusal that would otherwise be silent
   * (`ux_rules.md` §6). It is reported in the slot below the header, which is
   * always there whether or not there is anything in it (§1) — and which
   * reserves **one** line, so the sentence that goes in it has to be one line
   * at every supported width. `describeOpenExternalFailure` owns that
   * constraint; the slot clamps as a guarantee rather than as a fallback.
   */
  const [openError, setOpenError] = useState<string | null>(null)
  /**
   * Add subtask's dialog and its mutation, owned here so the hook-level
   * `onCreated` that closes the dialog and lands on the new subtask runs
   * though the dialog unmounts on the way (`ux_rules.md` §3, §5).
   */
  const [addingSubtask, setAddingSubtask] = useState(false)
  const createSubtask = useCreateTask({
    onCreated: (created) => {
      setAddingSubtask(false)
      openTask(created.id)
    }
  })
  const subtaskParent = subtaskParentOf(task)

  const openUrl = async (url: string): Promise<void> => {
    setOpenError(null)
    const result = await openExternal(url)
    if (!result.success) setOpenError(result.error)
  }

  /**
   * What is waiting on **this** task, and whether that is known at all.
   *
   * `known` is the load-bearing half, and it is `isSuccess` rather than
   * "`data` is there". A failed read is not an empty one — and here that is not
   * merely a wrong sentence but a wrong *offer*: the re-run below would send a
   * second message into a conversation whose turn is parked and waiting for an
   * answer. TanStack **keeps the last good `data` across a failed refetch**,
   * and `InboxButton` shares this key and keeps it primed, so on a warm app
   * `data` is almost never undefined and a test for it would have caught almost
   * nothing. The shape that actually happens is: a read that succeeded at
   * 10:00:00 with no row for this task, an ask that parks at 10:00:02, and a
   * poll that starts failing — stale data saying "empty" while an agent waits.
   */
  const asks = useMemo(
    () => ({
      count: (inbox.data?.entries ?? []).filter((entry) => entry.taskId === task.id).length,
      /**
       * A service the read could not reach makes the answer unknown only for a
       * task that could have an ask *there*. A task with no remote binding can
       * only have local asks, and those came out of this device's own database
       * — complete the moment the query resolved, whatever any network did.
       *
       * The test is `task.remote` rather than "this task's adapter is the one
       * that failed", for the reason the retention in `useInbox` carries the
       * same limit: one ask-capable adapter ships, so the two questions have
       * one answer. `TaskDto.remote.adapter` is right here when that stops
       * being true, and comparing it to `unreadable[].adapter` is a comparison
       * rather than a branch on a service name.
       */
      known: inbox.isSuccess && ((inbox.data?.unreadable.length ?? 0) === 0 || !task.remote),
      /**
       * **Both failures read the same to the user, so both say so.** A read
       * that rejected and a read that came back with a hole where this task's
       * own service should have been leave the page equally unable to say what
       * the task is waiting on. Testing only `isError` left the second one
       * rendering "This task is blocked." alone — the single state on this page
       * with no explanation of itself and no way to ask again (`ux_rules.md`
       * §6), reached by the commonest cause of the two.
       */
      failed: inbox.isError || ((inbox.data?.unreadable.length ?? 0) > 0 && !!task.remote),
      retry: () => void inbox.refetch()
    }),
    [inbox.data, inbox.isError, inbox.isSuccess, inbox.refetch, task.id, task.remote]
  )

  /**
   * Who the task is assigned to, or nothing at all.
   *
   * **"An agent" means the agent is gone, so it must not also mean "the list
   * has not loaded yet".** The same trap the inbox fell into: falling back to
   * that phrase while `useAgents()` is in flight puts the sentence reserved for
   * a deleted agent on every cold open. While the list is pending the row shows
   * the name the task recorded when it was assigned, which is a hint rather
   * than an identity and is exactly what it is worth here.
   */
  const assignee = ((): string | null => {
    if (task.assignee.kind === 'script') return 'Defined script steps'
    if (task.assignee.kind === 'human') return 'You (via the Inbox)'
    if (isUnassigned(task)) return 'Unassigned'
    if (task.assignee.kind === 'model') return 'The local model'
    if (task.assignee.agentId && !agentsPending) {
      const found = (agents ?? []).find((a) => a.id === task.assignee.agentId)
      if (found) return found.name
      return task.assignee.name ?? 'An agent that is no longer here'
    }
    return task.assignee.name
  })()

  /**
   * Who asked for this handover.
   *
   * The same trap as the assignee row above, and the same answer: "outside the
   * app" is what a brief written by a person or a script means, so it must not
   * also be what "the agent list has not arrived yet" looks like. While the
   * list is pending the row waits, the way the Job row does.
   *
   * The row is labelled **Requested by** and carries the name alone: it used to
   * say "Handover from Planner" directly above a row labelled Handover, so the
   * label and the value were the same word twice (`ux_rules.md` §7).
   */
  const originFound =
    requester?.originAgentId && !agentsPending
      ? (agents ?? []).find((a) => a.id === requester.originAgentId) ?? null
      : null
  /* Openable on the same terms as the assignee: a remote agent hidden from the
     desktop has a name and no page, so it stays plain text. */
  const originAgent =
    originFound && hasAgentPage(originFound) ? originFound : null
  const originName = ((): string | null => {
    if (!requester) return null
    if (!requester.originAgentId) return 'Outside the app'
    if (agentsPending) return null
    return originFound ? originFound.name : 'Outside the app'
  })()

  /*
    The assignee's chip, when it is an agent this app still lists — its menu's
    Go to Agent opens the local page for a folder agent and the external page
    for anything else, the same split the sidebar makes. A deleted agent, a
    remote one hidden from the desktop, a script, a model or the user stay
    plain text: there is no page to open.
  */
  const assigneeAgent = task.assignee.kind === 'agent' && task.assignee.agentId && !agentsPending
    ? (agents ?? []).find((a) => a.id === task.assignee.agentId && hasAgentPage(a)) ?? null
    : null
  const colorOf = useAgentColor()
  /*
    A field's file entry counts only while the field still holds the value main
    resolved (`fieldFiles` is the page read's, kept across writes). A field
    that is the task's own file is left out: the File row already shows it.
    Matched by value, never by the key's name.
  */
  const customFieldEntries = Object.entries(task.customFields ?? {})
    .map(([key, value]) => {
      const entry = task.fieldFiles?.[key]
      const file = entry && typeof value === 'string' && entry.value === value ? entry : null
      return { key, text: customFieldText(value), file }
    })
    .filter(({ text, file }) => text !== '' && !file?.taskFile)

  const handleBackToJob = (): void => {
    if (!task.jobId) return
    setActiveJobId(task.jobId)
    setActiveView('job-detail')
  }

  /**
   * **Step 11's answer to "a task with no job has no way out of its own page"
   * turned out to be that it already had one.**
   *
   * Step 6 recorded that gap against the step that could first produce such a
   * task, and step 11 is that step — a chat's first ask now mints one. The
   * obvious fix was a second back link pointing at the chat, and the UX review
   * measured what that actually produced: *Back to the conversation* and the
   * header's own **Open the chat** (rendered for any task with a
   * `chatId`, ~400 px away on the same header row) — two controls, one
   * destination, one noun (`ux_rules.md` §2, §7).
   *
   * So the labelled header control stays and the link is not added. The gap
   * step 6 described was real for a task with **neither** a job nor a chat, and
   * that is a peer copy whose chat did not travel — there is genuinely nowhere
   * on this machine to go back to, so nothing is the right answer.
   */

  /*
    The way back, as one arrow at the head of the title row: to the parent for
    a subtask, else to Tasks when the user came from there, else to the job,
    else to the Inbox — a task a conversation
    minted at its first ask, or one that arrived over sync, has no other named
    route to a list of tasks. One arrow, never two: a subtask that also has a
    job reaches the job from Details, where it is a fact about the task rather
    than a second "back" (§2, §7). The arrow is there before the job's name
    is — `useJob` starts only once the task read returns — and only its name
    arrives late.
  */
  const back = task.parentTaskId
    ? { label: 'Parent task', go: () => openTask(task.parentTaskId!) }
    : openedFromTasks
      // Where the user came from beats where the task came from: the job stays in Details.
      ? { label: 'Back to Tasks', go: () => setActiveView('tasks') }
      : task.jobId && !jobGone
        ? { label: job ? `Back to ${job.title}` : 'Back to the job', go: handleBackToJob }
        : { label: 'Back to the Inbox', go: () => setActiveView('inbox') }

  /*
    The page follows the local agent page: the title row with the actions level
    with it, then a body — the work (goal, description, handoff note,
    artifacts) with the facts about it in a panel beside it, below it when the
    page is narrower than `@2xl` — and the subtasks under both.

    The first row sits where the local agent page's does (`py-6` under the
    top bar), with the title and the actions sharing a top edge, so moving
    between the two pages moves nothing.
  */
  return (
    <div data-task-scroll className="@container flex-1 overflow-y-auto pt-[var(--topbar-h)] [scrollbar-gutter:stable]">
      <div data-sidebar-band-limit className="max-w-5xl mx-auto px-6 py-6 space-y-3">
        {/*
          **One line, always.** The title is a sentence an agent or a job
          wrote and can run to a paragraph; the goal below says everything, so
          the header names the task and the full title is in the tooltip. One
          line is also what lets the actions sit level with it at every width:
          a label that changes width on a poll (Hand off → Review pending
          handoff) only changes where the title is cut, never the height of
          anything (§1).
        */}
        <header className="flex items-start gap-3">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <button
              type="button"
              onClick={back.go}
              title={back.label}
              aria-label={back.label}
              className="shrink-0 rounded-md border border-[var(--color-border)] p-1 text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text)] transition-colors"
            >
              <ArrowLeft size={14} />
            </button>
            {/* The status as an icon, the way it leads a task row; the word is in Details. */}
            <span className="flex shrink-0 items-center" title={taskStatusText(task)}>
              <TaskStatusIcon status={task.status} size={18} />
            </span>
            <h1
              title={task.title}
              className="min-w-0 truncate text-xl font-semibold text-[var(--color-text)]"
            >
              {task.title}
            </h1>
          </div>
          {/*
            Least to most important, left to right. Hand off is first because
            it can change width on its own — a pending receipt turns it into
            Review pending handoff on a poll — and in a right-aligned group only
            what is to its left moves: here, where the title is cut.
          */}
          <div className="flex shrink-0 items-center gap-1.5">
            <HandOffTaskControl key={task.id} task={task} />
            {task.remote?.url && (
              <button
                type="button"
                onClick={() => void openUrl(task.remote?.url as string)}
                className={`${HEADER_BUTTON} px-2 border-[var(--color-border)] text-[var(--color-text-secondary)] hover:text-[var(--color-text)] hover:bg-[var(--color-bg-hover)] transition-colors`}
                // The tooltip and the announced name are one sentence (§10).
                title="Open this task in the service it is connected to"
                aria-label="Open this task in the service it is connected to"
              >
                <ExternalLink size={14} />
              </button>
            )}
            {task.chatId && (
              <button
                type="button"
                onClick={() => openChat(task.chatId as string)}
                // The same box as ⋯ beside it and the job page's header buttons.
                className={`${HEADER_BUTTON} whitespace-nowrap px-3 border-[var(--color-accent)]
                  bg-[var(--color-accent)] hover:bg-[var(--color-accent-hover)] hover:border-[var(--color-accent-hover)] text-white transition-colors`}
              >
                <MessageSquare size={12} />
                Open the chat
              </button>
            )}
            {/* Last: occasional actions, the destructive one inside it (§2). */}
            <TaskActionsMenu task={task} onDeleted={back.go} onError={setOpenError} />
          </div>
        </header>
        {/*
          Always rendered, exactly one line, so a refused link cannot move the
          page it was clicked on. `describeOpenExternalFailure` keeps the
          sentence to one line; the slot clamps as a guarantee.
        */}
        <div
          role="alert"
          title={openError ?? undefined}
          className="h-4 truncate text-right text-[11px] leading-4 text-[var(--color-danger)]"
        >
          {openError}
        </div>

        {/*
          Directly under the header and above everything else, which is where a
          status that changes on its own is allowed to appear: the controls are
          in the header above it, so a block arriving on a poll pushes prose
          down and never a button the user was reaching for (§1). The action the
          block is about lives *inside* it, for the same reason.
        */}
        <Attention task={task} asks={asks} />

        <div className="grid gap-6 @2xl:grid-cols-[minmax(0,1fr)_19rem]">
          <div className="min-w-0 space-y-6">
            <Section title="Goal">
              <Prose>{summarizeUserText(task.goal)}</Prose>
            </Section>

            {task.description && (
              <Section title="Description">
                <Prose>{task.description}</Prose>
              </Section>
            )}

            {task.handoffNote && (
              <Section title="Handoff note">
                <Prose>{task.handoffNote}</Prose>
              </Section>
            )}

            {task.artifacts.length > 0 && (
              <Section title="Artifacts">
                <ul className="space-y-1 list-none m-0 p-0">
                  {task.artifacts.map((artifact, i) => (
                    <ArtifactRow key={`${artifact.ref}-${i}`} artifact={artifact} onOpen={openUrl} />
                  ))}
                </ul>
              </Section>
            )}
          </div>

          {/* One menu for the panel's chips, held above them so a poll that
              re-renders a row cannot take an open menu with it. No DOM of its
              own (the menu is portaled), so the grid still sees the aside. */}
          <AgentChipMenuHost>
          <aside
            aria-label="Details"
            // Takes its turn in the secondary buttons' border glow (useAmbientButtons).
            data-ambient-card
            className="ambient-button self-start rounded-lg border border-[var(--color-border)] bg-[var(--color-bg-secondary)] px-3 py-3"
          >
            {/*
              Label left, value right, one fact per row. Two columns of rows
              when the panel sits below the work, one beside it.
            */}
            <dl className="m-0 grid grid-cols-1 gap-x-6 gap-y-2 @md:grid-cols-2 @2xl:grid-cols-1">
              {/*
                Why the dispatcher left it blocked ("Ended without reporting"),
                one line under the pill, only while it is blocked: a fact about
                the status, in the row of the status (§2).
              */}
              <Detail label="Status" wide={(task.status === 'blocked' && !!task.dispatchNote) || !!pausedQueue}>
                <TaskStatusPill status={task.status} label={task.statusLabel} />
                {task.status === 'blocked' && task.dispatchNote && (
                  <span data-task-dispatch-note title={task.dispatchNote}
                    className="mt-0.5 block truncate text-[10px] text-[var(--color-text-muted)]">
                    {task.dispatchNote}
                  </span>
                )}
                {pausedQueue && <DispatchPausedHere agentId={pausedQueue.agentId} />}
              </Detail>
              <Detail label="Assignee" wide={!!assigneeAgent}>
                {/* The agent's chip, as under the composer: a click opens its
                    menu (Go to Agent, its folder). Plain text for anything
                    with no page — a deleted agent, a script, the model, you. */}
                <span data-task-agent-value className={AGENT_VALUE_CLASS}>
                  {assigneeAgent ? (
                    <AgentChip name={assigneeAgent.name} colors={colorOf(assigneeAgent.id)} label={assigneeAgent.name}
                      menu={{ agent: assigneeAgent }} />
                  ) : assignee}
                </span>
              </Detail>
              {/*
                The session working on it: its chat, one click away as the
                header's Open the chat, and whether a turn is live there. The
                word has a slot of its own, so a poll that flips it moves
                nothing (§1); the name wraps to two lines beside it rather
                than cutting at ten characters. A blank title reads "New
                Chat", as in the sidebar, so the link is never empty.
              */}
              {task.chat && (
                <Detail label="Chat" wide>
                  <span className="flex min-w-0 items-start justify-end gap-1.5">
                    <button
                      type="button"
                      onClick={() => openChat(task.chat!.id)}
                      title={task.chat.title.trim() || 'New Chat'}
                      className="min-w-0 text-right font-medium text-[var(--color-accent)] hover:text-[var(--color-accent-hover)] transition-colors"
                    >
                      {/* Clamped on an inner span: Chromium does not reliably clamp a button's own box. */}
                      <span className="line-clamp-2 break-words">{task.chat.title.trim() || 'New Chat'}</span>
                    </button>
                    <span data-task-session-state className="w-[3.25rem] shrink-0 text-right text-[var(--color-text-muted)]">
                      {task.chat.running ? 'Running' : 'Idle'}
                    </span>
                  </span>
                </Detail>
              )}
              <Detail label="Priority">
                <PriorityValue task={task} agentName={assigneeAgent?.name ?? task.assignee.name} onError={setOpenError} />
              </Detail>
              {task.executor === 'remote' && (
                <Detail label="Running">In the connected service</Detail>
              )}
              {requester && (
                <Detail label="Requested by" wide={!!originAgent}>
                  {/*
                    A requester this app still lists is its chip, as the
                    Assignee row above it: an action that reads like the prose
                    around it is not an action (§11).
                  */}
                  <span data-task-agent-value className={AGENT_VALUE_CLASS}>
                    {originAgent ? (
                      <AgentChip name={originAgent.name} colors={colorOf(originAgent.id)} label={originAgent.name}
                        menu={{ agent: originAgent }} />
                    ) : (
                      originName ?? <span className="text-[var(--color-text-muted)]">…</span>
                    )}
                  </span>
                </Detail>
              )}
              {delegatedFrom?.originTaskId && (
                <Detail label="Delegated from"><DelegatedTaskLink taskId={delegatedFrom.originTaskId} /></Detail>
              )}
              {delegatedFrom && !handover && <>
                <Detail label="Handover">{delegationStateLabel(delegatedFrom)}</Detail>
                {delegatedFrom.targetKind === 'cloud' && <Detail label="Where">{delegatedFrom.remoteTaskKey ?? 'Cloud agent'}</Detail>}
              </>}
              {delegatedTo.length > 0 && <Detail label="Delegated to" wide>
                <ul className="m-0 w-full min-w-0 list-none space-y-2 p-0">
                  {delegatedTo.map((delegation) => <li key={delegation.id} className="min-w-0">
                    {delegation.taskId ? <button type="button" onClick={() => openTask(delegation.taskId!)}
                      className="block w-full truncate text-right font-medium text-[var(--color-accent)] hover:text-[var(--color-accent-hover)]" title={delegation.title}>
                      {delegation.title}
                    </button> : <span className="block truncate" title={delegation.title}>{delegation.title}</span>}
                    <div className="text-[10px] text-[var(--color-text-muted)]">
                      {(agents ?? []).find((agent) => agent.id === delegation.targetAgentId)?.name ?? (delegation.targetKind === 'cloud' ? 'Cloud agent' : 'Local agent')}
                      {/* The separator travels with the state, so a wrap never strands it. */}
                      {' '}<span className="whitespace-nowrap">· {delegationStateLabel(delegation)}</span>
                    </div>
                    {/*
                      Only where the label alone leaves the user with nothing to act on, and one
                      line whatever the message: the poll must not grow the row under the reader.
                    */}
                    {['uncertain', 'failed', 'refused'].includes(delegation.state) && delegationNoteText(delegation) && (
                      <div className="truncate text-[10px] text-[var(--color-text-muted)]" title={delegationNoteText(delegation) ?? undefined}>
                        {delegationNoteText(delegation)}
                      </div>
                    )}
                  </li>)}
                </ul>
              </Detail>}
              {handover && (
                <Detail label="Handover">
                  {/* One line in every state, so a five-second poll cannot
                      move the rows under it (§1); the long form is on hover. */}
                  <span title={handoverStateTitle(handover) ?? undefined}>
                    {handoverStateLabel(handover)}
                  </span>
                </Detail>
              )}
              {/*
                Only while the brief is there: this row names a directory, and
                naming one the requester has deleted is a claim about a file
                that is gone (§9). The Handover row above says "Withdrawn" and
                the Note row says who took it back.
              */}
              {handover && !handover.briefMissingAt && (
                <Detail label="Folder">
                  {/*
                    Text, not a button: Finder hides dotfiles, so revealing a
                    `.cinna/…` directory selects nothing the user can see — the
                    same reason the Folder tab opens `credentials/.env` rather
                    than revealing it. One line, middle-elided around the
                    handover id, with the whole path on hover — `break-all` put
                    it on five lines and made the row beside it as tall (§1).
                  */}
                  <span
                    className="block truncate font-mono text-[10px]"
                    title={handoverFolderPath(handover)}
                  >
                    {handoverFolderPathShort(handover)}
                  </span>
                </Detail>
              )}
              {/* A task file's key is its file id, which Blocked by and the file itself already say. */}
              {task.remote?.key && !task.file && (
                <Detail label="Key">
                  <span className="font-mono text-[11px]">{task.remote.key}</span>
                </Detail>
              )}
              {task.file && (
                <Detail label="File" wide>
                  <TaskFileValue task={task} file={task.file} />
                </Detail>
              )}
              {task.blockedBy.length > 0 && (
                <Detail label="Blocked by" wide>
                  <BlockedByValue blockers={task.blockedBy} />
                </Detail>
              )}
              {task.jobId && !jobGone && (
                <Detail label="Job">
                  {/* Here as well as in the back arrow: a subtask's arrow goes to its parent. */}
                  {job ? (
                    <button
                      type="button"
                      onClick={handleBackToJob}
                      title={job.title}
                      className="block max-w-full truncate text-right font-medium text-[var(--color-accent)] hover:text-[var(--color-accent-hover)] transition-colors"
                    >
                      {job.title}
                    </button>
                  ) : (
                    <span className="text-[var(--color-text-muted)]">…</span>
                  )}
                </Detail>
              )}
              <Detail label="Updated"><Timestamp at={task.updatedAt} now={now} /></Detail>
              <Detail label="Created"><Timestamp at={task.createdAt} now={now} /></Detail>
              {task.startedAt && (
                <Detail label="Started"><Timestamp at={task.startedAt} now={now} /></Detail>
              )}
              {task.finishedAt && (
                <Detail label="Finished"><Timestamp at={task.finishedAt} now={now} /></Detail>
              )}
              {task.subtaskCount > 0 && (
                <Detail label="Subtasks">
                  {`${task.subtaskCompletedCount} of ${task.subtaskCount} done`}
                </Detail>
              )}
              {/*
                Last, and only when there is one: a handover that carried on
                with something worth saying (the brief was edited, `auto` was
                not allowed, the requester could not be found). It lengthens
                the panel and moves nothing above it — a warning about work
                that already happened is not a banner (§1, §2).
              */}
              {delegatedFrom && !handover && (delegatedFrom.warning || delegatedFrom.refusalReason) && (
                <Detail label="Note">{delegationNoteText(delegatedFrom)}</Detail>
              )}
              {delegationQuery.isError && !delegationQuery.data && <Detail label="Delegations">
                <span role="alert">Could not read delegated work.</span>{' '}
                <button type="button" disabled={delegationQuery.isFetching} onClick={() => void delegationQuery.refetch()}
                  className="font-medium text-[var(--color-accent)] hover:text-[var(--color-accent-hover)] disabled:opacity-50">Try again</button>
              </Detail>}
              {handover && handoverNoteText(handover) && (
                <Detail label="Note">{handoverNoteText(handover)}</Detail>
              )}
            </dl>
            {/*
              The user's own fields, under their own heading and with their keys
              as written: a key called "Status" in the built-in rows' small
              capitals would read as the task's status. An empty value omits its
              row, as every Detail does; no non-empty field, no heading.
            */}
            {customFieldEntries.length > 0 && (
              <section aria-label="Fields" className="mt-3 border-t border-[var(--color-border)] pt-3">
                <h3 className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-[var(--color-text-muted)]">Fields</h3>
                <dl className="m-0 grid grid-cols-1 gap-x-6 gap-y-2 @md:grid-cols-2 @2xl:grid-cols-1">
                  {customFieldEntries.map(({ key, text, file }) => (
                    <FieldRow key={key} fieldKey={key} text={text} file={file} />
                  ))}
                </dl>
              </section>
            )}
          </aside>
          </AgentChipMenuHost>
        </div>

        {/*
          Renders nothing for a task with no subtasks that cannot take one —
          see `TaskList`. One that can shows the heading with Add subtask from
          the first render, so the control never arrives late (§1).
        */}
        {!task.parentTaskId && (
          <TaskList key={`subtasks-${task.id}`} parentTaskId={task.id} expected={task.subtaskCount > 0}
            action={subtaskParent && (
              <button type="button" onClick={() => { createSubtask.reset(); setAddingSubtask(true) }}
                className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--color-accent)] transition-colors hover:text-[var(--color-accent-hover)]">
                <Plus size={12} aria-hidden="true" />
                Add subtask
              </button>
            )} />
        )}
        {addingSubtask && subtaskParent && (
          <NewTaskDialog create={createSubtask} parent={subtaskParent} onClose={() => setAddingSubtask(false)} />
        )}

        {/*
          Last, under the subtasks: a comment arriving on the poll grows this
          section, and only what is below it may move (§1). Renders nothing
          while there are no comments.
        */}
        <TaskComments key={`comments-${task.id}`} query={commentsQuery} home={task.file ? 'file' : task.remote ? 'service' : null} now={now} />

        {/*
          Under everything, never over it: a poll can fail at any moment,
          including while the pointer is on the re-run button, and a line that
          appeared above it would move it (§1). What is above is the last good
          read — this line says only that it may have stopped being current.
        */}
        {isStale && (
          <div className="flex items-center gap-2 pt-1 text-[11px] text-[var(--color-text-muted)]">
            <AlertTriangle size={12} className="text-[var(--color-warning)] shrink-0" />
            <span>Showing the last read — this task could not be refreshed.</span>
          </div>
        )}
      </div>
    </div>
  )
}

/**
 * The parent a new subtask of this task would have, or null when it can take
 * none: a subtask (one level only), an archived task, or one assigned to a
 * remote agent, which the New task dialog cannot name. Main checks again.
 */
function subtaskParentOf(task: TaskDto): NewTaskParent | null {
  if (task.parentTaskId || task.status === 'archived' || task.assignee.kind === 'remote_agent') return null
  const agent = task.assignee.kind === 'agent' && task.assignee.agentId
    ? { id: task.assignee.agentId, name: task.assignee.name ?? 'Agent' }
    : null
  return { id: task.id, title: task.title, agent }
}

/**
 * The one block that is allowed to be a banner, because it only appears when
 * something needs attention (`ux_rules.md` §2/§4 — a healthy task shows nothing
 * here at all).
 *
 * Four states, and the difference between the first two is the whole reason
 * this page reads the inbox:
 *
 *  - **blocked, something waiting** — the answer is in the inbox, and the block
 *    points there rather than growing a second copy of the controls.
 *  - **blocked in a connected service** — the ask is over there, and so is the
 *    answer. This device has nothing to re-run and says so rather than offering
 *    a button that would send a message into a conversation it does not hold.
 *  - **blocked, nothing waiting, running here** — the ask died with the process
 *    that raised it. Nothing in the app will move this task; the re-run is the
 *    way out. This arm needs the inbox to have actually *answered*: an unread
 *    inbox and an empty one look the same, and offering a re-run on the first
 *    would send a second message into a turn that is parked and waiting.
 *  - **error** — what went wrong, in the words the run reported, over the same
 *    re-run the blocked arm offers: `error → in_progress` is the retry the
 *    transition table exists for, and a refused re-run now lands here.
 */
interface AskState {
  count: number
  /**
   * The inbox read **succeeded**. False while it has never been read, and false
   * for as long as the current read is failing — even when a previous one left
   * rows behind, which is the usual shape of a failure here.
   */
  known: boolean
  failed: boolean
  retry: () => void
}

/**
 * The only three statuses on which another device's claim is worth saying
 * anything about.
 *
 * Written as the set that *does* speak rather than the set that stays quiet,
 * because the rule is about what the page would otherwise do: on `blocked` and
 * `error` it would offer a control this device cannot use, and on `in_progress`
 * work is genuinely happening somewhere else. Everywhere else a peer's claim
 * changes nothing the user can see or act on — `new` and `open` offer nothing
 * to begin with, and the three terminal statuses are over — so a banner would
 * be noise (`ux_rules.md` §2).
 *
 * `new` and `open` are the ones worth naming: **every** task a peer created
 * carries that peer's `executor_device` from the moment it was created, so a
 * set defined by exclusion put a banner on every task the user had ever made on
 * their other machine.
 */
const CLAIM_MATTERS: readonly TaskStatus[] = ['in_progress', 'blocked', 'error']

/**
 * The Continue-with picker. `lead` replaces its opening sentence when the
 * task came here from its agent's queue for a reason worth saying (the
 * blockers it waits on, why the queue would not start it).
 */
function StartTaskControls({ task, lead }: { task: TaskDto; lead?: React.ReactNode }): React.JSX.Element {
  const { data: agents, isPending: agentsPending } = useAgents()
  const { start, isPending } = useStartTask()
  const [selected, setSelected] = useState('')
  const [error, setError] = useState<string | null>(null)
  // An agent in an Agent Vault takes no tasks (main refuses it too).
  const available = (agents ?? []).filter((agent) => agent.enabled && agent.source !== 'vault' &&
    !readinessBlocksTurn(agent.readiness, agent.capabilities))
  const onStart = async (): Promise<void> => {
    setError(null)
    if (!selected) { setError('Choose who will continue this task.'); return }
    try {
      await start(task.id, selected === 'model' ? { kind: 'model' } : { kind: 'agent', agentId: selected })
    } catch (err) {
      setError(err instanceof Error ? err.message : 'This task could not be started.')
    }
  }
  return (
    <section aria-label="Continue this task" className="rounded-md border border-[var(--color-border)] px-3 py-2">
      <div className="text-xs text-[var(--color-text-secondary)] mb-2">
        {lead ?? 'Start a conversation with the task’s goal and handoff note.'}
      </div>
      <div className="flex items-center gap-2">
        <select aria-label="Continue with" value={selected} disabled={isPending}
          onChange={(event) => { setSelected(event.target.value); setError(null) }}
          className="min-w-0 flex-1 rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-2 py-1.5 text-xs text-[var(--color-text)]">
          <option value="">Choose who continues</option>
          <option value="model">Default chat model</option>
          {available.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
        </select>
        <button type="button" disabled={isPending || (agentsPending && selected !== 'model')}
          onClick={() => void onStart()}
          className="inline-flex w-24 shrink-0 items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium bg-[var(--color-accent)] hover:bg-[var(--color-accent-hover)] text-white disabled:opacity-50">
          {isPending && <Loader2 size={11} className="animate-spin" />}
          Continue
        </button>
      </div>
      {/* Only when there is one, last but for the notice: it moves nothing above it (§1). */}
      {error && <div role="alert" className="pt-1 text-[11px] leading-4 text-[var(--color-danger)]">{error}</div>}
      {/* The agent chosen here, not the task's assignee: Continue starts that one. */}
      <TaskSessionNotice
        task={task}
        agent={selected && selected !== 'model'
          ? { id: selected, name: available.find((agent) => agent.id === selected)?.name ?? 'This agent' }
          : null}
        className="pt-1"
      />
    </section>
  )
}

/**
 * The warning, last under a task's Start, when the agent that Start would
 * run already works in a session: starting this one goes beside it. Nothing
 * for no agent (none chosen yet, the default chat model) or an idle one.
 *
 * A snapshot, not live (`live={false}`): Goal, Details and Add subtask sit
 * below this section, so a notice popping in or out as runs start and end
 * elsewhere would move them with no gesture (§1). It is taken when the page
 * opens on this task and when the agent changes (the picker), and Open still
 * goes to the chat it named.
 */
function TaskSessionNotice({ task, agent, className }: {
  task: TaskDto
  agent: { id: string; name: string } | null
  className?: string
}): React.JSX.Element | null {
  if (!agent) return null
  return <AgentActiveSessionNotice agents={[agent]} live={false} snapshotKey={task.id} className={className} />
}

/** The task's assigned agent, for a Start through its queue. */
function assignedAgent(task: TaskDto): { id: string; name: string } | null {
  return task.assignee.kind === 'agent' && task.assignee.agentId
    ? { id: task.assignee.agentId, name: task.assignee.name ?? 'This agent' }
    : null
}

/**
 * Which Start a task gets. A **Ready task assigned to an agent whose queue
 * Cinna works** (main's list: enabled folder agents, bare and kit) starts
 * through that queue (`taskDispatch.runNext` with this task), so the
 * outside-content approval applies to a start from this page exactly as to
 * one the queue makes. Like any Run next it starts beside whatever the agent
 * already runs; the notice under Start says when that is.
 *
 * The Continue-with picker stays for every other task, and as the fallback
 * for one the queue cannot take: blockers still open or missing ("Waits on
 * …" says which), a `script` router, a queue that refused it as not
 * eligible (its sentence replaces the picker's), or a failed queue read. The
 * user may still start it by hand.
 *
 * While the queue read is in flight a Ready agent task shows the queue's
 * shape with its button disabled, rather than the picker it would then
 * replace (§1). The read is shared with the Tasks view and usually cached.
 */
function StartControls({ task }: { task: TaskDto }): React.JSX.Element {
  const agentId = task.assignee.kind === 'agent' && task.status === 'open' ? task.assignee.agentId : null
  if (!agentId) return <StartTaskControls task={task} />
  return <QueueStartGate task={task} agentId={agentId} />
}

function QueueStartGate({ task, agentId }: { task: TaskDto; agentId: string }): React.JSX.Element {
  const list = useTaskDispatchList()
  const setActiveChatId = useChatStore((state) => state.setActiveChatId)
  const setActiveView = useUIStore((s) => s.setActiveView)
  // Owned here, above both shapes, so a not-eligible refusal survives the
  // switch to the picker it causes (§5).
  const controls = useDispatchControls(agentId, {
    onStarted: ({ chatId }) => {
      setActiveChatId(chatId)
      setActiveView('chat')
    }
  })
  const openBlockers = task.blockedBy.filter((blocker) => !blocker.done)
  const refusal = controls.error?.action === 'run' && controls.error.code === 'not_eligible' ? controls.error.message : null
  const noQueue = list.isError || (!!list.data && !list.data.some((state) => state.agentId === agentId))
  if (openBlockers.length > 0) return <StartTaskControls task={task} lead={<WaitsOn blockers={openBlockers} />} />
  if (refusal) return <StartTaskControls task={task} lead={<span role="status">{refusal}</span>} />
  if (noQueue || task.router === 'script') return <StartTaskControls task={task} />
  return <DispatchStartControls task={task} controls={controls} ready={!!list.data} />
}

/**
 * "Waits on <task>, <task>": each open blocker a link to its task, a missing
 * one its id. One line, cut at the end, the whole sentence in the tooltip.
 */
function WaitsOn({ blockers }: { blockers: TaskDto['blockedBy'] }): React.JSX.Element {
  const openTask = useOpenTask()
  return (
    <span data-task-waits-on className="flex min-w-0 items-baseline whitespace-pre"
      title={`Waits on ${blockers.map((blocker) => blocker.taskId ? blocker.title ?? blocker.id : `${blocker.id} (not found)`).join(', ')}`}>
      <span className="shrink-0">Waits on </span>
      {blockers.map((blocker, index) => (
        <span key={blocker.id} className="flex min-w-0 items-baseline">
          {blocker.taskId ? (
            <button type="button" onClick={() => openTask(blocker.taskId!)}
              className="min-w-0 truncate font-medium text-[var(--color-accent)] hover:text-[var(--color-accent-hover)] transition-colors">
              {blocker.title ?? blocker.id}
            </button>
          ) : (
            <span className="min-w-0 truncate font-mono text-[11px]">{blocker.id} (not found)</span>
          )}
          {index < blockers.length - 1 && <span className="shrink-0">, </span>}
        </span>
      ))}
    </span>
  )
}

/**
 * Start through the agent's queue. A started task opens its chat, as the
 * picker's Continue does; a task whose file needs approval opens the Inbox on
 * that card; a refusal (the task's chat is still running a turn, every
 * runner slot is taken) is shown beside the button, and nothing closes (§6).
 */
function DispatchStartControls({ task, controls, ready }: {
  task: TaskDto
  controls: ReturnType<typeof useDispatchControls>
  ready: boolean
}): React.JSX.Element {
  const pending = controls.pending === 'run'
  const error = controls.error?.action === 'run' ? controls.error.message : null
  return (
    <section aria-label="Start this task" className="rounded-md border border-[var(--color-border)] px-3 py-2">
      <button type="button" disabled={!ready} aria-disabled={pending} aria-busy={pending}
        onClick={() => { if (!pending) void controls.runNext(task.id) }}
        className="inline-flex w-24 shrink-0 items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium bg-[var(--color-accent)] hover:bg-[var(--color-accent-hover)] text-white disabled:opacity-50 aria-disabled:opacity-50">
        {pending && <Loader2 size={11} className="animate-spin" />}
        Start
      </button>
      {/* Only when there is one, last in the section: it moves nothing above it (§1). */}
      {error && <div role="alert" className="pt-1 text-[11px] leading-4 text-[var(--color-danger)]">{error}</div>}
      <TaskSessionNotice task={task} agent={assignedAgent(task)} className="pt-1" />
    </section>
  )
}

/**
 * "Paused <agent>'s queue" with **Resume**, on the page of the task the queue
 * paused on, beside the dispatch note that says why. Resume restarts the
 * queue; this task stays where it is. A refusal shows under it, last (§1, §6).
 */
function DispatchPausedHere({ agentId }: { agentId: string }): React.JSX.Element {
  const { data: agents } = useAgents()
  const controls = useDispatchControls(agentId)
  const resuming = controls.pending === 'resume'
  const error = controls.error?.action === 'resume' ? controls.error.message : null
  const name = (agents ?? []).find((agent) => agent.id === agentId)?.name ?? 'This agent'
  return (
    <span data-task-dispatch-paused className="mt-0.5 block text-[10px]">
      <span className="flex min-w-0 items-center justify-end gap-1.5">
        <AlertTriangle size={10} className="shrink-0 text-[var(--color-warning)]" aria-hidden="true" />
        <span className="min-w-0 truncate text-[var(--color-text-secondary)]" title={`Paused ${name}’s queue`}>
          Paused {name}’s queue
        </span>
        <button type="button" aria-disabled={resuming} aria-busy={resuming}
          title="Let the queue start tasks on its own again. This task stays where it is."
          onClick={() => { if (!resuming) void controls.resume() }}
          className="inline-flex shrink-0 items-center gap-1 font-medium text-[var(--color-accent)] hover:text-[var(--color-accent-hover)] transition-colors aria-disabled:opacity-60">
          {resuming && <Loader2 size={10} className="animate-spin" aria-hidden="true" />}
          Resume
        </button>
      </span>
      {error && <span role="alert" className="mt-0.5 block text-[var(--color-danger)]">{error}</span>}
    </span>
  )
}

function Attention({ task, asks }: { task: TaskDto; asks: AskState }): React.JSX.Element | null {
  const setActiveView = useUIStore((s) => s.setActiveView)

  /*
    First, before every arm below, and that order is the whole point: each of
    them offers something this device cannot do to a task another one holds.
    The re-run would be refused by `requireRunsHere` in main, and "Open the
    Inbox" would point at a list that cannot contain the ask — a `reply`
    address dies with the driver process holding it, so `task_input_requests`
    never syncs and the ask is only ever in the inbox of the device that raised
    it. Offering either would be a control that cannot work.
  */
  if (task.executor === 'desktop' && !task.runsHere && CLAIM_MATTERS.includes(task.status)) {
    return <ElsewhereBanner task={task} />
  }

  /*
    And a task a *service* is running, for the same reason in the same place:
    every arm below offers something this device cannot do to work it does not
    hold. The re-run has no chat to send into — a remote task never had one —
    but the Inbox can now contain its asks, read through the adapter. The
    remote banner keeps that action separate from taking over execution.
  */
  if (task.executor === 'remote' && CLAIM_MATTERS.includes(task.status)) {
    return <RemoteBanner task={task} asks={asks} />
  }

  if (task.runtime && task.executor === 'desktop' && task.runsHere) return <TaskRuntimeControl key={task.id} task={task} />

  if (!task.chatId && task.executor === 'desktop' && task.runsHere &&
    ['new', 'refining', 'open', 'in_progress', 'blocked', 'error'].includes(task.status)) {
    return <StartControls task={task} />
  }

  if (task.status === 'blocked' && asks.count > 0) {
    return (
      <Banner tone="warning" icon={<AlertTriangle size={13} className="shrink-0" />}>
        {/*
          **The action is on the right, and the re-run's is on the left, and
          that is the whole reason they are laid out differently.**

          These two arms swap on a five-second poll — an ask expiring turns the
          first into the second with nobody touching anything — and they were
          laid out the same way, so *Open the Inbox* and *Re-run from the last
          message* shared 102 px at an identical y. A user reaching for the
          first at the moment it expired pressed the second, which sends a
          message (`ux_rules.md` §1). Two actions that can replace each other
          without a gesture must not occupy each other's pixels.
        */}
        <span className="flex-1">
          {asks.count === 1
            ? 'This task is waiting on an answer from you.'
            : `This task is waiting on ${asks.count} answers from you.`}
        </span>
        <button
          type="button"
          onClick={() => setActiveView('inbox')}
          className="shrink-0 px-2.5 py-1 rounded-md text-[11px] font-medium
            bg-[var(--color-accent)] hover:bg-[var(--color-accent-hover)] text-white transition-colors"
        >
          Open the Inbox
        </button>
      </Banner>
    )
  }

  // **`error` offers the re-run too**, and that is not a convenience. A turn
  // refused before any streaming service owned it now reports itself as an
  // ending (`run.ipc.ts`'s `reportRefusal`), so a re-run whose agent has gone
  // missing lands the task here rather than leaving it claimed for ever — and
  // `error → in_progress` is exactly the retry the transition table allows.
  // Without it, the one press that can fail would have no second press.
  if (task.status === 'error') {
    return (
      <RerunBanner
        task={task}
        tone="danger"
        reason={task.errorMessage ?? 'This task ended with an error.'}
      />
    )
  }

  if (task.status === 'blocked' && !asks.known) {
    return (
      <Banner tone="warning" icon={<AlertTriangle size={13} className="shrink-0" />}>
        <span className="flex-1">
          This task is blocked.
          {asks.failed ? ' What it is waiting on could not be read.' : ''}
        </span>
        {asks.failed && (
          <button
            type="button"
            onClick={asks.retry}
            className="shrink-0 text-[11px] font-medium text-[var(--color-accent)] hover:text-[var(--color-accent-hover)] transition-colors"
          >
            Try again
          </button>
        )}
      </Banner>
    )
  }

  // A blocked task with no ask says why it stopped when it recorded a reason —
  // an interrupted scheduled launch, say — rather than blaming an expired request.
  if (task.status === 'blocked') return <RerunBanner task={task} reason={task.errorMessage ?? undefined} />

  return null
}

/**
 * The task is claimed by another of the user's devices.
 *
 * **Two shapes, and which one you get turns on whether a run is live over
 * there** — because that is what decides whether claiming it is safe.
 *
 * `in_progress` gets a sentence and **no control**, and that is the finding the
 * UX review turned up by pressing the button: taking over a live run does not
 * stop it. The other device keeps streaming, and when its turn ends
 * `reportRunCompletion` → `applyRunState` → `setStatus` hits `requireRunsHere`,
 * throws, and is swallowed by the best-effort catch step 3 put there — so the
 * task sits `in_progress` for ever. The other order is no better: app-sync is
 * whole-record last-writer-wins, so a run that finishes before the claim is
 * pulled writes its own row back and silently undoes the claim. A button whose
 * two possible outcomes are "stuck for ever" and "nothing happened" is not a
 * button. (§5.10 already refuses a mid-run take-over on the *remote* side for
 * the same reason; this is the device-to-device twin of that refusal.)
 *
 * `blocked` and `error` get the control, because nothing is streaming there —
 * the run that raised the ask, or failed, is over.
 *
 * **The button is on the right of its own row**, which is neither edge the two
 * arms it can be replaced by use. Measured by the UX review: left-aligned, it
 * overlapped *Re-run from the last message* by 5.66 px at an identical x, and
 * that button **sends a message**. The waiting arm's *Open the Inbox* already
 * owns the right of the **first** row. Different row from one, different edge
 * from the other, so a swap can only ever land on empty space — the rule
 * `RerunBanner`'s own comment states.
 */
function ElsewhereBanner({ task }: { task: TaskDto }): React.JSX.Element {
  const { takeOver, isPending } = useTakeOverTask()
  const [error, setError] = useState<string | null>(null)

  const live = task.status === 'in_progress'

  const onTakeOver = async (): Promise<void> => {
    setError(null)
    try {
      // Never forced. There is nothing to confirm: a device claim asks nothing
      // of a network, so "could not tell" is not one of its answers.
      await takeOver(task.id, false)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'This task could not be taken over.')
    }
  }

  return (
    <Banner
      tone={live ? 'neutral' : task.status === 'error' ? 'danger' : 'warning'}
      icon={<Laptop size={13} className="shrink-0 mt-0.5" />}
    >
      <div className="flex-1 min-w-0 space-y-1.5">
        <div className="break-words">
          {live
            ? 'This task is running on another of your devices.'
            : 'This task stopped on another of your devices. Take it over to pick it up here.'}
        </div>
        {/*
          "Pick it up", not "carry on with it": the claim is one gesture and
          working on it is the next. Taking over a blocked task reveals the
          re-run; it does not press it (`ux_rules.md` §7 — say what the control
          does, not what the user wants).
        */}
        {!live && (
          <div className="flex justify-end">
            <button
              type="button"
              onClick={() => void onTakeOver()}
              disabled={isPending}
              title="Continue this task on this device"
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[11px] font-medium
                bg-[var(--color-accent)] hover:bg-[var(--color-accent-hover)] text-white transition-colors
                disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {/* The spinner replaces the icon rather than the label: "Taking
                  over…" grew the button by 19 px under the pointer, measured. */}
              {isPending ? (
                <Loader2 size={11} className="animate-spin" />
              ) : (
                <Laptop size={11} />
              )}
              Take over
            </button>
          </div>
        )}
        {/*
          **Both of these are below the button, and the error message is the
          one that matters.** It arrives on a *poll* — the peer reports a
          failure and this arm changes shape under a pointer that is already
          over the control — so above the button it moved it by 7.83 px with no
          gesture at all (`ux_rules.md` §1, measured). The refusal below it is
          the ordinary §6 shape: beside the control that produced it, and the
          control stays.
        */}
        {!live && task.status === 'error' && task.errorMessage && (
          <div className="break-words text-[11px] text-[var(--color-text-secondary)]">
            {task.errorMessage}
          </div>
        )}
        {error && <div className="text-[11px] text-[var(--color-danger)]">{error}</div>}
      </div>
    </Banner>
  )
}

/**
 * The task is running in a service this desktop is bound to — §5.10's remote →
 * desktop direction, and the twin of {@link ElsewhereBanner} on the other side
 * of the seam.
 *
 * **The same three shapes, decided by the same question**, and it is asked
 * rather than inferred. Whether work is live over there is `liveSession` on the
 * adapter, one request, because the task's own status cannot answer it: cinna
 * recomputes status *from* its sessions, so a task can sit `in_progress` with
 * nothing live and can be live before the recompute lands. Inferring from
 * `status === 'in_progress'` is wrong in both directions — it hides a
 * take-over that was safe and offers one into a working agent.
 *
 *  - **live** — the sentence, and **no control**. Claiming does not stop the
 *    agent, so the two outcomes of the press are two runners on one task, or a
 *    claim the service's next status recompute silently undoes. Exactly
 *    decision 8's reasoning for another *device*, which is where that refusal
 *    was shaped first; §5.10 specified this one and step 10 built its twin.
 *  - **not live** — Take over.
 *  - **nobody can tell** — an unreachable service, or one this build has no
 *    adapter for. §5.10 asks for a confirmation here rather than a refusal,
 *    because refusing would strand the task on a service that cannot answer for
 *    it. **The confirmation is the sentence and the label, not a second
 *    press** — a deviation, and the reason is what the gesture actually does:
 *    taking over *claims* and does not run. Nothing starts here and nothing
 *    stops there, the flip is visible on this page the moment it lands, and the
 *    worst outcome of a mistaken press is a claim that can be given back. A
 *    modal in front of a reversible claim is a dialog about a risk the line
 *    above the button has already stated.
 *
 * **The sentence never changes after it appears.** It is chosen from `status`,
 * which the page already has, so the probe arriving late fills the control's
 * reserved box and rewrites nothing the user may already be reading
 * (`ux_rules.md` §1). The box is reserved for every shape including the live
 * one, because `liveSession` is the thing that arrives late and it is the thing
 * that decides whether there is a control at all.
 *
 * **The button is on the right of its own row**, the rule `ElsewhereBanner` and
 * `RerunBanner` both follow: these arms replace each other on a poll, and two
 * controls that can swap without a gesture must not share pixels.
 */
function RemoteBanner({ task, asks }: { task: TaskDto; asks: AskState }): React.JSX.Element {
  const setActiveView = useUIStore((s) => s.setActiveView)
  const { takeOver, isPending } = useTakeOverTask()
  const { data: live, isPending: livePending, refetch } = useRemoteLiveSession(task)
  const [error, setError] = useState<string | null>(null)

  /*
    **`live !== false` — every answer that is not a definite "no agent is
    working on it" is the cautious one.** Three values reach here as "cannot
    tell": the adapter's own `null`, the deadline's `null`, and `undefined` from
    a query that rejected. The last was read as *not live* — the least cautious
    of the three — which put the plain **Take over** label on it, sent
    `force: false`, and made main refuse with `remote_unknown`. The label never
    changed, so the next press produced the identical refusal for ever. Both
    reviews found this line from opposite ends; the UX one drove it and captured
    two byte-identical frames.

    **Written as two exclusions rather than as `!== false`**, which is how the
    first version of this fix was written and what it broke: `live !== false` is
    also true for `true`, so the *live* arm rendered the "could not say" line
    under a sentence saying an agent was working on it — two statements that
    contradict each other one line apart, and the second is the one that decides
    whether the control appears. Caught on a re-measure, not by the fix's own
    test, because the test asked what the button said and this changed a
    sentence beside it.
  */
  const unknown = !livePending && live !== false && live !== true
  const offered = !livePending && live !== true

  const onTakeOver = async (): Promise<void> => {
    setError(null)
    try {
      await takeOver(task.id, unknown)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'This task could not be taken over.')
      // **Ask again, because a refusal means this answer is out of date.** The
      // probe is cached for a minute, so a `false` that has gone stale gets the
      // same dead end with no error anywhere: main says "cannot tell", the
      // label stays *Take over*, and pressing it again refuses identically. A
      // re-read turns the next press into the one that works — or, if an agent
      // really did start, takes the control away, which is the honest outcome.
      void refetch()
    }
  }

  return (
    <Banner
      tone={task.status === 'error' ? 'danger' : task.status === 'blocked' ? 'warning' : 'neutral'}
      icon={<Server size={13} className="shrink-0 mt-0.5" />}
    >
      {/*
        **The whole block is reserved, not just the control's box.**

        Reserving the button's row was not enough, and the UX review measured
        exactly how much: the "could not say" line was inserted *above* it when
        the probe resolved, moving the control, the error line and the `Goal`
        heading below — 25.125 px, with no gesture, a second after the page
        opened (`ux_rules.md` §1). Anything that can arrive late has to land
        inside a box that was already the height of the tallest arm, which is
        what `InboxRow` does for the same reason: the held space reads as bottom
        padding rather than as a hole.

        **Reserved by line count, not by a pixel total**, and the difference is
        what the first version got wrong. A block-level `min-h` sized for
        "sentence + sub-line + control" is only enough for the arms whose own
        content does not already fill it — an `error` task always carries its
        `errorMessage` in the same block, so the late sub-line was pure growth
        and moved the Goal heading 24.25 px with no gesture. And a pixel total
        cannot hold at every width: one wrap and it is wrong again.

        So every arm renders the same three rows — sentence, liveness sub-line,
        control row — and the sub-line's slot is there whether or not it has
        anything in it. In flight and resolved then have identical line counts
        in every arm and at every width, which is the property that actually
        stops the page moving.

        The control row is sized from the **button** (26.375 px measured, so
        1.75 rem) rather than from a round 1.5 rem, which was 2.4 px short and
        moved the heading by 0.875 px when the control arrived.
      */}
      <div className="flex-1 min-w-0 space-y-1.5">
        <div className="break-words">
          {task.status === 'blocked'
            ? 'This task is waiting on something in the service that is running it.'
            : task.status === 'error'
              ? 'This task ended with an error in the service running it.'
              : live === false
                ? // **Not "Nothing is working on this task…", and not the
                  // longer sentence either.** The header's status pill still
                  // says IN PROGRESS, and a banner that only says nothing is
                  // working leaves the two unreconciled; "listed as running"
                  // is what ties them together. The first attempt at that was
                  // 89 characters, which at 800 px — the app's `minWidth` — is
                  // 535 px against a 410 px text column, so it wrapped to two
                  // lines and moved the page by a line height at exactly the
                  // width nobody looks at. This one is 54.
                  'Listed as running, but nothing is working on it there.'
                : 'This task is running in the service that holds it.'}
        </div>
        {/*
          **One line, always present, three possible contents.** It carries
          whatever the probe turned out to say — and carrying nothing is one of
          the three, which is why the slot is here rather than the line.

          It also stops the reserved space reading as a control that failed to
          render: the live arm is the one that will never grow a button, and
          before this it was a sentence over a dead strip. The peer twin has no
          such strip because its liveness is known synchronously and this one
          arrives over a network, so collapsing when the probe resolves would be
          the jump the reservation exists to prevent. Saying the thing the strip
          was failing to say costs nothing and answers the question the missing
          button raises.

          **The fourth content is the wait**, and it exists because reserving
          did not shrink the in-flight frame the way this comment first claimed
          it would: two rows are held, not one, so the wait was still a sentence
          over ~62 px of blank — measured at 2.65 px *taller* than the hole it
          replaced, and holdable for the full five seconds of the deadline. A
          line saying what is being waited for costs no layout, because the slot
          is already there, and turns a box that looks broken into one that is
          working.
        */}
        <div className="min-h-[1.0625rem] break-words text-[11px] text-[var(--color-text-secondary)]">
          {livePending
            ? 'Checking whether an agent is working on it…'
            : live === true
              ? 'An agent is working on it there now, so it cannot be taken over yet.'
              : unknown
                ? 'That service could not say whether anything is working on it right now.'
                : ''}
        </div>
        {/*
          The control's own row, inside the reserved block. `min-h` rather than
          a rendered placeholder: an empty row is what a live task keeps for
          good, and it should read as spacing rather than as something missing.
        */}
        <div className="flex justify-between gap-2 min-h-[1.75rem] items-center">
          <div>
            {task.status === 'blocked' && asks.count > 0 && (
              <button type="button" onClick={() => setActiveView('inbox')}
                className="px-2.5 py-1 rounded-md text-[11px] font-medium text-[var(--color-accent)] hover:bg-[var(--color-bg-hover)]">
                Open the Inbox
              </button>
            )}
          </div>
          {offered && (
            <button
              type="button"
              onClick={() => void onTakeOver()}
              disabled={isPending}
              title="Continue this task on this device"
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[11px] font-medium
                bg-[var(--color-accent)] hover:bg-[var(--color-accent-hover)] text-white transition-colors
                disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {/* The spinner replaces the icon, never the label: a label that
                  changes width moves the button under the pointer. */}
              {isPending ? (
                <Loader2 size={11} className="animate-spin" />
              ) : (
                <Laptop size={11} />
              )}
              {unknown ? 'Take over anyway' : 'Take over'}
            </button>
          )}
        </div>
        {/*
          An `errorMessage` arrives on a poll, so it sits **below** the control,
          which is `ElsewhereBanner`'s rule: above the button it would move the
          button with no gesture at all. The liveness sub-line is above the
          control instead, because unlike this one it has a slot held for it.
        */}
        {task.status === 'error' && task.errorMessage && (
          <div className="break-words text-[11px] text-[var(--color-text-secondary)]">
            {task.errorMessage}
          </div>
        )}
        {error && <div className="text-[11px] text-[var(--color-danger)]">{error}</div>}
      </div>
    </Banner>
  )
}

/**
 * Blocked, and nothing is waiting — the ask expired with the process holding
 * it.
 *
 * The refusal lands **beside the button and keeps it** (`ux_rules.md` §6).
 * Every way this can be refused — the chat is gone, there is no message in it,
 * the task will not re-open — is a sentence the user reads and then does
 * something else about; none of them are improved by a control that disappears
 * under the click that produced them.
 */
function RerunBanner({
  task,
  /**
   * What to say above the button. A failed task says what went wrong in the
   * words the run reported — a run that failed without recording why still has
   * to say that it failed, because the pill alone is a colour.
   */
  reason,
  tone = 'warning'
}: {
  task: TaskDto
  reason?: string
  tone?: 'warning' | 'danger'
}): React.JSX.Element {
  const { rerun, isPending } = useRerunTask()
  const [error, setError] = useState<string | null>(null)

  const onRerun = async (): Promise<void> => {
    setError(null)
    try {
      await rerun(task)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'This task could not be re-run.')
    }
  }

  return (
    <Banner tone={tone} icon={<AlertTriangle size={13} className="shrink-0 mt-0.5" />}>
      <div className="flex-1 min-w-0 space-y-1.5">
        <div className="break-words">
          {reason ??
            'This task is blocked, but nothing is waiting for an answer — the request it stopped on expired when the process holding it ended.'}
        </div>
        {/*
          Below the sentence and below the button, never between them: this line
          arrives after a click, and anywhere above the control would move the
          control the user has just pressed (`ux_rules.md` §1).
        */}
        {/*
          **Below the sentence and left-aligned, not beside it on the right.**
          The waiting arm above puts its action on the right of its own
          sentence, and the two arms replace each other on a poll — so sharing
          that footprint would drop this button, which *sends a message*, under
          a pointer that was reaching for *Open the Inbox* (`ux_rules.md` §1).
          Different row, different edge: a swap can now only ever land on empty
          space.
        */}
        {/*
          **No conversation, no button** — a sentence instead. A disabled
          control whose only account of itself is a `title` tooltip tells a
          keyboard or touch user nothing at all, and a task whose chat was
          deleted with its run is not a task that is temporarily unable to
          re-run: it is one that never can.
        */}
        {task.chatId ? (
          <button
            type="button"
            onClick={() => void onRerun()}
            disabled={isPending}
            title="Send the last message in this conversation again"
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[11px] font-medium
              bg-[var(--color-accent)] hover:bg-[var(--color-accent-hover)] text-white transition-colors
              disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {/* The spinner replaces the icon inside the button rather than
                adding a row — `ux_rules.md` §1's "async state is inline". */}
            {isPending ? <Loader2 size={11} className="animate-spin" /> : <RotateCcw size={11} />}
            Re-run from the last message
          </button>
        ) : (
          <div className="text-[11px] text-[var(--color-text-muted)]">
            The conversation it ran in is gone, so there is nothing left to send again.
          </div>
        )}
        {/*
          Under the control that produced it, never above (`ux_rules.md` §1/§6).
          A refusal grows the card downwards, which pushes the sections below —
          not the button the user just pressed.
        */}
        {error && <div className="text-[11px] text-[var(--color-danger)]">{error}</div>}
      </div>
    </Banner>
  )
}

function Banner({
  tone,
  icon,
  children
}: {
  /**
   * `neutral` is not a third colour for the sake of it. `ux_rules.md` §2 is
   * that a banner appears when something needs attention, and amber says
   * something is wrong — a task another of the user's devices is working on
   * perfectly well is neither. It is reporting, not warning.
   */
  tone: 'neutral' | 'warning' | 'danger'
  icon: React.ReactNode
  children: React.ReactNode
}): React.JSX.Element {
  const skin =
    tone === 'danger'
      ? 'text-[var(--color-danger)] bg-[var(--color-danger)]/10 border-[var(--color-danger)]/30'
      : tone === 'neutral'
        ? 'text-[var(--color-text-secondary)] bg-[var(--color-bg-secondary)] border-[var(--color-border)]'
        : 'text-[var(--color-text-secondary)] bg-[var(--color-warning)]/10 border-[var(--color-warning)]/30'
  return (
    <div
      role="status"
      className={`flex items-start gap-2 rounded-md border px-3 py-2 text-xs leading-relaxed ${skin}`}
    >
      {icon}
      {children}
    </div>
  )
}

/** `normal` is a column value; Normal is what the user reads. */
function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1)
}

function DelegatedTaskLink({ taskId }: { taskId: string }): React.JSX.Element {
  const query = useTask(taskId)
  const openTask = useOpenTask()
  if (query.isPending) return <span className="text-[var(--color-text-muted)]">Loading requester…</span>
  if (query.isError) return <>
    <span role="alert">Could not read the requester task.</span>{' '}
    <button type="button" disabled={query.isFetching}
      onClick={() => void query.refetch()}
      className="font-medium text-[var(--color-accent)] hover:text-[var(--color-accent-hover)] disabled:opacity-50">
      {query.isFetching ? 'Retrying…' : 'Try again'}
    </button>
  </>
  if (!query.data) return <span>Requester task unavailable</span>
  return <button type="button" onClick={() => openTask(taskId)} title={query.data.title}
    className="block max-w-full truncate font-medium text-[var(--color-accent)] hover:text-[var(--color-accent-hover)]">
    {query.data.title}
  </button>
}

/**
 * A time, relative until clicked, then the full local date and time; a second
 * click goes back. A tooltip alone would hide the exact time from anyone not
 * hovering, and a keyboard user never hovers. Dotted underline, because a
 * value that is also a control has to look like one before it is pointed at
 * (§11).
 */
function Timestamp({ at, now }: { at: Date; now: Date }): React.JSX.Element {
  const [exact, setExact] = useState(false)
  return (
    <button
      type="button"
      onClick={() => setExact((value) => !value)}
      aria-pressed={exact}
      className="text-right tabular-nums underline decoration-dotted decoration-[var(--color-text-muted)] underline-offset-2 hover:text-[var(--color-text)] transition-colors"
    >
      {exact ? at.toLocaleString() : formatRelativeFromDate(at, now)}
    </button>
  )
}

/** How many of the latest comments the page shows behind "Show earlier comments". */
export const COMMENTS_SHOWN = 5
/**
 * A body longer than this (characters or lines) is clamped behind "Show more",
 * to whole lines with a fade (`.comment-clamp` in main.css).
 */
const COMMENT_CLAMP_CHARS = 600
const COMMENT_CLAMP_LINES = 8

/**
 * The task's comments, oldest first: who, when, what. Read-only — agents write
 * them (`tasks_comment`). Last on the page, under the subtasks, so a comment
 * arriving on the poll lands under everything the user is reading.
 *
 * The latest {@link COMMENTS_SHOWN} are shown, the rest behind an in-place
 * "Show earlier comments", which then becomes "Show fewer comments" in the same
 * slot — a control that vanished on click would put whatever is below it under
 * the pointer (`ux_rules.md` §1). The window is anchored at the first comment
 * shown, so one arriving on the poll is added at the bottom and pushes no
 * visible comment out of the top; "Show fewer" re-anchors it at the latest
 * {@link COMMENTS_SHOWN}. Nothing at all while there are
 * none or the first read has not answered; a failed first read says so, with
 * a way to try again, rather than looking like a task without comments.
 */
function TaskComments({
  query,
  home,
  now
}: {
  query: ReturnType<typeof useTaskComments>
  /** Where a comment is copied to: the task's file, a connected service, or nowhere. */
  home: 'file' | 'service' | null
  now: Date
}): React.JSX.Element | null {
  const { data: agents, isPending: agentsPending } = useAgents()
  const openAgentPage = useOpenAgentPage()
  const [showAll, setShowAll] = useState(false)
  const [firstShown, setFirstShown] = useState<string | null>(null)
  const comments = query.data ?? []
  // Anchored once, at the first answer: later arrivals extend the window.
  if (firstShown === null && comments.length > 0) {
    setFirstShown(comments[Math.max(0, comments.length - COMMENTS_SHOWN)].id)
  }

  if (query.errorUpdateCount > 0 && !query.data) {
    return (
      <Section title="Comments">
        <p className="m-0 text-xs text-[var(--color-text-muted)]">
          <span role="alert">Could not read the comments.</span>{' '}
          <button
            type="button"
            disabled={query.isFetching}
            onClick={() => void query.refetch()}
            className="font-medium text-[var(--color-accent)] hover:text-[var(--color-accent-hover)] disabled:opacity-50"
          >
            {query.isFetching ? 'Retrying…' : 'Try again'}
          </button>
        </p>
      </Section>
    )
  }
  if (comments.length === 0) return null

  const anchor = firstShown === null ? -1 : comments.findIndex((comment) => comment.id === firstShown)
  const windowStart = anchor >= 0 ? anchor : Math.max(0, comments.length - COMMENTS_SHOWN)
  const start = showAll ? 0 : windowStart
  const showFewer = (): void => {
    setShowAll(false)
    setFirstShown(comments[Math.max(0, comments.length - COMMENTS_SHOWN)].id)
  }
  const agentFor = (agentId: string | null): { id: string; name: string } | null =>
    agentId && !agentsPending ? (agents ?? []).find((agent) => agent.id === agentId && hasAgentPage(agent)) ?? null : null
  return (
    <Section title="Comments">
      {(showAll ? comments.length > COMMENTS_SHOWN : start > 0) && (
        <button
          type="button"
          onClick={showAll ? showFewer : () => setShowAll(true)}
          aria-expanded={showAll}
          className="mb-3 text-[11px] font-medium text-[var(--color-accent)] hover:text-[var(--color-accent-hover)] transition-colors"
        >
          {showAll ? 'Show fewer comments' : `Show earlier comments (${start})`}
        </button>
      )}
      <ul className="m-0 list-none space-y-3 p-0">
        {comments.slice(start).map((comment) => (
          <CommentItem
            key={comment.id}
            comment={comment}
            agent={comment.authorKind === 'agent' ? agentFor(comment.authorAgentId) : null}
            onOpenAgent={openAgentPage}
            home={home}
            now={now}
          />
        ))}
      </ul>
    </Section>
  )
}

function CommentItem({
  comment,
  agent,
  onOpenAgent,
  home,
  now
}: {
  comment: TaskCommentDto
  /** The author's page, when the author is an agent this app still lists. */
  agent: { id: string; name: string } | null
  onOpenAgent: (agent: { id: string }) => void
  home: 'file' | 'service' | null
  now: Date
}): React.JSX.Element {
  const [expanded, setExpanded] = useState(false)
  const long = comment.body.length > COMMENT_CLAMP_CHARS || comment.body.split('\n').length > COMMENT_CLAMP_LINES
  const name = comment.authorKind === 'user' ? 'You' : comment.authorName ?? 'Agent'
  const notCopied = comment.remoteStatus === 'failed'
    ? home === 'service' ? 'Not copied to the connected service' : home === 'file' ? 'Not copied to the task’s file' : 'Not copied'
    : null
  return (
    <li className="min-w-0">
      <div className="flex min-w-0 items-center gap-1.5 text-[11px] text-[var(--color-text-muted)]">
        {comment.authorKind === 'agent' ? (
          <Bot size={12} aria-hidden className="shrink-0 text-[var(--color-accent)]" />
        ) : (
          <User size={12} aria-hidden className="shrink-0 text-[var(--color-text-muted)]" />
        )}
        {agent ? (
          <button
            type="button"
            onClick={() => onOpenAgent(agent)}
            title={agent.name}
            className="min-w-0 truncate font-medium text-[var(--color-accent)] hover:text-[var(--color-accent-hover)] transition-colors"
          >
            {name}
          </button>
        ) : (
          <span className="min-w-0 truncate font-medium text-[var(--color-text-secondary)]">{name}</span>
        )}
        <Timestamp at={new Date(comment.createdAt)} now={now} />
        {notCopied && (
          <span role="img" aria-label={notCopied} title={notCopied} className="inline-flex shrink-0 text-[var(--color-warning)]">
            <AlertTriangle size={11} aria-hidden />
          </span>
        )}
      </div>
      {/* text-xs as Prose's own, so the clamp's em lines are the body's lines. */}
      <div className={`mt-0.5 break-words text-xs ${long && !expanded ? 'comment-clamp' : ''}`}>
        <Prose compact>{comment.body}</Prose>
      </div>
      {long && (
        <button
          type="button"
          onClick={() => setExpanded((value) => !value)}
          aria-expanded={expanded}
          className="mt-1 text-[11px] font-medium text-[var(--color-accent)] hover:text-[var(--color-accent-hover)] transition-colors"
        >
          {expanded ? 'Show less' : 'Show more'}
        </button>
      )}
    </li>
  )
}

/**
 * An artifact is a claim that something exists outside the transcript
 * (`ux_rules.md` §9), so the row says which kind of thing it is and shows the
 * reference it would open rather than implying a click this phase does not
 * wire up.
 */
function ArtifactRow({
  artifact,
  onOpen
}: {
  artifact: TaskArtifact
  onOpen: (url: string) => Promise<void>
}): React.JSX.Element {
  const Icon = artifact.kind === 'link' ? LinkIcon : FileText
  const open = artifact.kind === 'link'
  return (
    <li className="flex items-center gap-2 text-xs text-[var(--color-text-secondary)] py-0.5 min-w-0">
      <Icon size={11} className="shrink-0 text-[var(--color-text-muted)]" />
      {open ? (
        <button
          type="button"
          onClick={() => void onOpen(artifact.ref)}
          className="min-w-0 truncate text-left font-medium text-[var(--color-accent)] hover:text-[var(--color-accent-hover)] transition-colors"
          title={artifact.ref}
        >
          {artifact.name}
        </button>
      ) : (
        <span className="min-w-0 truncate" title={artifact.ref}>
          {artifact.name}
        </span>
      )}
    </li>
  )
}

/**
 * How a file a task page links to is named in the preview: from its
 * `.cinna/…` folder down when it has one (a task file, a handover brief),
 * else the path as it came.
 */
function previewDisplayPath(path: string): string {
  const normalized = path.replace(/\\/g, '/')
  const at = normalized.lastIndexOf('/.cinna/')
  return at >= 0 ? normalized.slice(at + 1) : path
}

/**
 * The value box of an agent row (Assignee, Requested by). Its minimum height
 * is the AgentChip's rendered one (two 4px paddings, two 1px borders and an
 * 11px line at 1.333, 24.67px), so the row keeps its height while the agents
 * query is pending, as text and as the chip (§1).
 */
const AGENT_VALUE_CLASS = 'flex min-h-[1.45rem] min-w-0 items-center justify-end'

/** The preview reference for a field link: main's folder-relative path, so the credential rule sees `credentials/x`. */
function fieldFileRef(entry: TaskFieldFile, text: string): AgentFileRef {
  return { text, path: entry.path, displayPath: entry.displayPath, kind: 'file', inside: entry.agentId !== '' }
}

/** A preview reference for a file main already resolved inside `agentId`'s folder. */
function agentFileRef(path: string, text: string): AgentFileRef {
  return { text, path, displayPath: previewDisplayPath(path), kind: 'file', inside: true }
}

/**
 * The file a folder task lives in: its name, a link that opens it in the file
 * preview through the assignee (main re-checks the path is inside that
 * agent's folder; a refusal is the preview's own failure state), with the
 * whole path on hover. Plain text when the task names no agent.
 */
function TaskFileValue({ task, file }: {
  task: TaskDto
  file: NonNullable<TaskDto['file']>
}): React.JSX.Element {
  const agentId = task.assignee.agentId
  const name = taskFileName(file.path)
  return agentId ? (
    <button
      type="button"
      data-task-file
      onClick={() => void useFilePreviewStore.getState().openAgentFile(agentId, agentFileRef(file.path, file.path))}
      title={file.path}
      className={`${DETAIL_LINK} ml-auto font-mono text-[10px]`}
    >
      {name}
    </button>
  ) : (
    <span data-task-file className="block truncate font-mono text-[10px]" title={file.path}>
      {name}
    </span>
  )
}

/**
 * The priority, and the way to change it.
 *
 * A folder task's priority is the file's own word, set by the agent that
 * keeps the file: plain text with that in its tooltip (and in its accessible
 * name), no chevron. Any other task's is a menu button — the word and a
 * chevron in a box of one width, so a different choice moves nothing (§1).
 * A refused write goes to the page's one-line error slot under the header.
 * Main refuses a priority write for nothing but a task that is gone, so the
 * button is never disabled for a reason.
 */
function PriorityValue({ task, agentName, onError }: {
  task: TaskDto
  agentName: string | null
  onError: (message: string | null) => void
}): React.JSX.Element {
  const update = useUpdateTask()
  const buttonRef = useRef<HTMLButtonElement>(null)
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
  const close = useCallback(() => {
    setMenu(null)
    buttonRef.current?.focus({ preventScroll: true })
  }, [])
  const word = capitalize(task.priority)

  if (task.file) {
    const why = agentName
      ? `Kept in the task file. Change it with Edit task… or ask ${agentName}.`
      : 'Kept in the task file. Change it with Edit task….'
    return (
      <span data-task-priority title={why}>
        {word}
        <span className="sr-only">. {why}</span>
      </span>
    )
  }

  const pick = async (priority: TaskPriority): Promise<void> => {
    setMenu(null)
    if (priority === task.priority) return
    onError(null)
    try {
      await update.mutateAsync({ taskId: task.id, patch: { priority } })
    } catch (error) {
      onError(unwrapIpcError(error, 'The priority could not be changed.'))
    }
  }

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        data-task-priority
        aria-haspopup="menu"
        aria-expanded={!!menu}
        aria-label={`Priority: ${word}`}
        disabled={update.isPending}
        onClick={() => {
          const rect = buttonRef.current?.getBoundingClientRect()
          setMenu(rect ? { x: rect.right, y: rect.bottom + 4 } : { x: 0, y: 0 })
        }}
        className="ml-auto inline-flex w-[4.75rem] items-center justify-end gap-1 rounded font-medium text-[var(--color-text)]
          hover:text-[var(--color-text)] disabled:opacity-60 transition-colors"
      >
        {word}
        <ChevronDown size={12} className="shrink-0" aria-hidden="true" />
      </button>
      {menu && (
        <ContextMenu x={menu.x} y={menu.y} align="right" anchor={buttonRef.current} label="Priority" onClose={close}>
          {TASK_PRIORITIES.map((priority) => (
            <button key={priority} type="button" role="menuitemradio" aria-checked={priority === task.priority}
              className={CONTEXT_MENU_ITEM} onClick={() => void pick(priority)}>
              <span className="min-w-0 flex-1">{capitalize(priority)}</span>
              {priority === task.priority && <Check size={12} className="shrink-0 text-[var(--color-accent)]" aria-hidden="true" />}
            </button>
          ))}
        </ContextMenu>
      )}
    </>
  )
}

/** A custom field longer than this many characters, key and value together, stacks. */
const FIELD_ONE_LINE_MAX = 32
/** A path value (one with a `/`) longer than this stacks whatever its key. */
const FIELD_PATH_ONE_LINE_MAX = 24

/**
 * Whether a field row stacks: key on its own line, value under it. Decided
 * from the strings alone, never by measuring, so a poll that re-renders the
 * panel cannot flip a row between the two shapes (§1).
 */
function fieldRowStacks(key: string, text: string): boolean {
  return key.length + text.length > FIELD_ONE_LINE_MAX || (text.includes('/') && text.length > FIELD_PATH_ONE_LINE_MAX)
}

/**
 * One of the user's own fields, key as written. A short pair is one row with
 * the key whole; a long one stacks, the key never truncated and the value
 * right-aligned under it — a path cut in the middle to one line, the whole
 * value on hover. A value main resolved to a file inside an agent's folder
 * (`fieldFiles`) opens it in the preview through that agent.
 */
function FieldRow({ fieldKey, text, file }: {
  fieldKey: string
  text: string
  file: TaskFieldFile | null
}): React.JSX.Element {
  const stacked = fieldRowStacks(fieldKey, text)
  const elided = stacked && text.includes('/')
  const { head, tail } = elided ? middleEllipsisParts(text) : { head: text, tail: '' }
  const shown = elided ? (
    <span className="flex min-w-0 max-w-full">
      <span className="min-w-0 truncate">{head}</span>
      {tail && <span className="shrink-0 whitespace-pre">{tail}</span>}
    </span>
  ) : text
  const agentId = file?.agentId
  const value = file && agentId ? (
    <button
      type="button"
      data-task-field-link
      onClick={() => void useFilePreviewStore.getState().openAgentFile(agentId, fieldFileRef(file, file.value))}
      title={text}
      className={`ml-auto max-w-full text-right font-medium text-[var(--color-accent)] hover:text-[var(--color-accent-hover)] transition-colors ${
        elided ? 'flex min-w-0' : 'break-words'}`}
    >
      {shown}
    </button>
  ) : elided ? (
    <span className="ml-auto flex min-w-0 max-w-full" title={text}>{shown}</span>
  ) : text

  if (stacked) {
    return (
      <div data-task-field={fieldKey} data-stacked="" className="min-w-0">
        <dt className="break-words text-[11px] text-[var(--color-text-muted)]">{fieldKey}</dt>
        <dd className="m-0 mt-0.5 flex min-w-0 justify-end break-words text-right text-xs text-[var(--color-text-secondary)]">
          {value}
        </dd>
      </div>
    )
  }
  return (
    <div data-task-field={fieldKey} className="flex min-w-0 items-baseline justify-between gap-3">
      <dt className="shrink-0 text-[11px] text-[var(--color-text-muted)]">{fieldKey}</dt>
      <dd className="m-0 min-w-0 break-words text-right text-xs text-[var(--color-text-secondary)]">{value}</dd>
    </div>
  )
}

/**
 * What a task file says blocks it, as main resolved each id against the tasks
 * in the same folder: one blocker per line, each with its task's status icon
 * (as a list row has it) and its title, a link that truncates. An id that
 * names nothing is said as such, with the warning glyph, and "— not found"
 * stays whole outside the truncating id, because it blocks the task for ever
 * until the file changes (`ux_rules.md` §13: glyph plus accessible name).
 */
function BlockedByValue({ blockers }: { blockers: TaskDto['blockedBy'] }): React.JSX.Element {
  return (
    <span data-task-blocked-by className="flex flex-col items-end gap-y-0.5">
      {blockers.map((blocker) => blocker.taskId
        ? <BlockerRow key={blocker.id} blocker={blocker as TaskDto['blockedBy'][number] & { taskId: string }} />
        : (
          <span key={blocker.id} className="flex min-w-0 max-w-full items-center gap-1 whitespace-nowrap" title={`${blocker.id} — not found`}>
            <span role="img" aria-label="Not found" className="flex shrink-0 text-[var(--color-warning)]">
              <AlertTriangle size={12} aria-hidden="true" />
            </span>
            <span className="min-w-0 truncate font-mono text-[11px]">{blocker.id}</span>
            <span className="shrink-0">— not found</span>
          </span>
        ))}
    </span>
  )
}

/**
 * One blocker that names a task, with the status main resolved for it
 * (`TaskBlocker.status`) when it read this task, so a page lists its blockers
 * without a fetch each. It is as fresh as this task's own read: a blocker's
 * status change shows once this page reads its task again.
 */
function BlockerRow({ blocker }: { blocker: TaskDto['blockedBy'][number] & { taskId: string } }): React.JSX.Element {
  const openTask = useOpenTask()
  const status = blocker.status ?? (blocker.done ? 'completed' : 'open')
  const title = blocker.title ?? blocker.id
  return (
    <span className="flex min-w-0 max-w-full items-center gap-1.5 whitespace-nowrap" data-blocker-status={status}>
      <TaskStatusIcon status={status} size={12} />
      <button type="button" onClick={() => openTask(blocker.taskId)} title={title} className={`${DETAIL_LINK} min-w-0`}>
        {title}
      </button>
    </span>
  )
}
