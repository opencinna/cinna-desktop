import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { AlertTriangle, ChevronDown, Loader2, MessagesSquare, Play, UserRoundPen } from 'lucide-react'
import { ChatInput, type ChatInputHandle } from '../chat/ChatInput'
import { NoticeButton, StableLabel, type ComposerNotice } from '../chat/ComposerNoticePanel'
import { ChatModeGlyph } from '../chat/ChatModeGlyph'
import { usePopover } from '../ui/usePopover'
import { MENU_ITEM } from '../agents/local/OpenInMenu'
import { useAgents } from '../../hooks/useAgents'
import { useChatModes, useDefaultChatMode } from '../../hooks/useChatModes'
import { useComposerDraftField } from '../../hooks/useComposerDraft'
import { useOpenChatFromRun } from '../../hooks/useJobs'
import { useOpenTask, useStartTask, useTaskSessions } from '../../hooks/useTasks'
import { useDispatchControls, useOpenInboxGate, useTaskDispatchList } from '../../hooks/useTaskDispatch'
import { useInboxList } from '../../hooks/useInbox'
import { useLiveDictationStore } from '../chat/voice/liveDictation.store'
import { useAuthStore } from '../../stores/auth.store'
import { composerDraftKey, useComposerDraftStore } from '../../stores/composerDraft.store'
import { useUIStore } from '../../stores/ui.store'
import { getPreset, type ChatModeData } from '../../constants/chatModeColors'
import { composerModes } from '../../utils/composerModes'
import { readinessBlocksTurn } from '../../../../shared/agentDrivers'
import { isPendingAttachment, type ComposerAttachment } from '../../../../shared/attachments'
import type { DesktopTaskTarget, TaskDto, TaskSessionDto, TaskStartInput } from '../../../../shared/tasks'
import { ROLE_WORDS, sessionText } from './TaskSessionRows'
import type { TaskStatus } from '../../../../shared/taskStatus'
import { TASK_START_STATUSES, isUnassigned } from './tasksViewModel'

type AgentData = Awaited<ReturnType<typeof window.api.agents.list>>[number]

/**
 * The task page's composer (task page §3.4): the app's one `ChatInput`, pinned
 * under the page, addressed to the task. What a send does depends on the task
 * ({@link useTaskComposerMode}):
 *
 * - **start** — no chat yet, it runs here, and it is in a status a start takes:
 *   `task:start` with the chosen agent (the assignee by default; another one is
 *   a reassignment, D2) and the user's text, files and notes after the goal and
 *   handoff note.
 * - **queue** — a Ready agent task whose queue Cinna works: the same box with
 *   the agent fixed, started through `taskDispatch.runNext` so the
 *   outside-content approval applies.
 * - **chat** — a chat is bound: the composer sends into it (queued while a turn
 *   runs), then opens it (D1).
 * - **none** — held elsewhere, run by a service, a vault assignee, a runtime or
 *   script task, or a finished (done, cancelled, archived) one: no composer at all. The page's
 *   Details reach its chats.
 *
 * The notice panel always holds the strip (Sessions, the last session, the
 * lead sentence, Start), so its arrival never moves the box; the reassignment
 * row and an error row are added under it only while they have something to
 * say. The panel lays out in flow and the composer is pinned to the bottom of
 * the page, so a row coming or going grows the composer upward and never moves
 * the box being typed in (ux_rules rule 1).
 */

export type TaskComposerMode =
  | { kind: 'none' }
  /** `lead`: why the queue does not start it (the blockers it waits on, its refusal), or null. */
  | { kind: 'start'; lead: React.ReactNode | null }
  /** `ready`: the queue read is in, so Start may go through it. */
  | { kind: 'queue'; agentId: string; ready: boolean }
  | { kind: 'chat'; chatId: string }

/** Statuses with no composer, even with a chat bound. Error and blocked keep the chat's. */
const FINISHED_STATUSES: readonly TaskStatus[] = ['completed', 'cancelled', 'archived']

/** An agent a task can be started with: enabled, not in an Agent Vault (main refuses it too), not refused by its readiness. */
export function canTakeTask(agent: AgentData): boolean {
  return agent.enabled && agent.source !== 'vault' && !readinessBlocksTurn(agent.readiness, agent.capabilities)
}

/** Why a picked agent cannot take the task, for the composer's error row. */
function cannotTakeReason(agent: AgentData | undefined): string {
  const name = agent?.name ?? 'This agent'
  if (agent?.source === 'vault') return `${name} is in an Agent Vault and cannot take tasks.`
  if (agent && !agent.enabled) return `${name} is turned off and cannot take this task.`
  return `${name} is not ready to take this task.`
}

/**
 * Which composer a task gets, and the queue controls behind a queue start.
 *
 * The queue's decision is `QueueStartGate`'s, kept: a **Ready task assigned to
 * an agent whose queue Cinna works** starts through that queue; open or
 * missing blockers ("Waits on …"), a not-eligible refusal (its sentence), no
 * queue for the agent or a failed queue read fall back to a start by hand.
 * The controls are owned here, above both modes, so a not-eligible refusal
 * survives the switch to the start it causes (ux_rules rule 5).
 *
 * `onStarted` runs when the queue started the task (not for an approval gate).
 */
export function useTaskComposerMode(task: TaskDto, onStarted: (chatId: string) => void, onGate?: (gateId: string) => void): {
  mode: TaskComposerMode
  controls: ReturnType<typeof useDispatchControls>
} {
  const { data: agents, isPending: agentsPending } = useAgents()
  const list = useTaskDispatchList()
  const queueAgentId = task.assignee.kind === 'agent' && task.status === 'open' && !task.chatId ? task.assignee.agentId : null
  const controls = useDispatchControls(queueAgentId, {
    onStarted: useCallback(({ chatId }: { chatId: string }) => onStarted(chatId), [onStarted]),
    // The page stays put on an approval: the draft is still in the box, and a row says where the start went.
    navigateOnGate: false,
    onGate
  })
  const mode = ((): TaskComposerMode => {
    if (task.script || task.router === 'script' || task.runtime) return { kind: 'none' }
    if (task.executor !== 'desktop' || !task.runsHere) return { kind: 'none' }
    if (task.assignee.kind === 'agent' && task.assignee.agentId) {
      // Decided once the list is in, so a vault assignee never shows a composer for a moment.
      if (agentsPending) return { kind: 'none' }
      if ((agents ?? []).find((agent) => agent.id === task.assignee.agentId)?.source === 'vault') return { kind: 'none' }
    }
    // A finished task has nothing to continue: its chats are reached from Details (§3.4).
    if (FINISHED_STATUSES.includes(task.status)) return { kind: 'none' }
    if (task.chatId) return task.chat ? { kind: 'chat', chatId: task.chatId } : { kind: 'none' }
    if (!TASK_START_STATUSES.includes(task.status)) return { kind: 'none' }
    if (!queueAgentId) return { kind: 'start', lead: null }
    const openBlockers = task.blockedBy.filter((blocker) => !blocker.done)
    if (openBlockers.length > 0) return { kind: 'start', lead: <WaitsOn blockers={openBlockers} /> }
    const refusal = controls.error?.action === 'run' && controls.error.code === 'not_eligible' ? controls.error.message : null
    if (refusal) return { kind: 'start', lead: <span role="status">{refusal}</span> }
    const noQueue = list.isError || (!!list.data && !list.data.some((state) => state.agentId === queueAgentId))
    if (noQueue) return { kind: 'start', lead: null }
    return { kind: 'queue', agentId: queueAgentId, ready: !!list.data }
  })()
  return { mode, controls }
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

/** The sentence an approval gate leaves in its row: the start went to the Inbox, the draft stays. */
export const QUEUE_GATE_WAIT_TEXT = 'This task waits for your approval in the Inbox.'
/** With a message or files in the gated start: the draft stays, and the row says so. */
export const QUEUE_GATE_TEXT = `${QUEUE_GATE_WAIT_TEXT} Your message was not sent.`

export function TaskComposer({ task }: { task: TaskDto }): React.JSX.Element | null {
  const profileId = useAuthStore((s) => s.currentUser?.id)
  const draftKey = composerDraftKey(profileId, `task:${task.id}`)
  const openChat = useOpenChatFromRun()
  /** Set by the queue's onStarted: a Run next that resolved true without it went to an approval. */
  const startedRef = useRef(false)
  const queueGate = useUIStore((s) => s.taskQueueGates[task.id])
  const gateId = queueGate?.gateId
  /** Whether the Run next now in flight carries a message or files, for the row its approval leaves. */
  const gatedWithMessageRef = useRef(true)
  const setQueueGate = useUIStore((s) => s.setTaskQueueGate)
  const openInboxGate = useOpenInboxGate()
  const chatInputRef = useRef<ChatInputHandle>(null)
  const onQueueStarted = useCallback((chatId: string) => {
    startedRef.current = true
    openChat(chatId)
  }, [openChat])
  const onGate = useCallback((id: string) => setQueueGate(task.id, id, gatedWithMessageRef.current), [setQueueGate, task.id])
  const { mode, controls } = useTaskComposerMode(task, onQueueStarted, onGate)
  // The approval row goes when the task got a chat (approved and started, or moved).
  // Not for `none`: that is also what a page still loading its agents reads as.
  const leftQueue = mode.kind === 'chat'
  useEffect(() => { if (leftQueue && gateId) setQueueGate(task.id, null) }, [leftQueue, gateId, setQueueGate, task.id])
  // And when the gate is no longer open in the Inbox (skipped, approved and deferred,
  // superseded): the row would point at a card that is gone. Only on a read that has
  // dispatch items at all, so a failed or older snapshot never clears it.
  const inboxDispatch = useInboxList().data?.dispatch
  const gateOpen = !gateId || !inboxDispatch || inboxDispatch.some((item) => item.kind === 'dispatch_gate' && item.gateId === gateId)
  useEffect(() => { if (!gateOpen) setQueueGate(task.id, null) }, [gateOpen, setQueueGate, task.id])
  const { start, isPending: startPending } = useStartTask()
  const { data: agents, isPending: agentsPending } = useAgents()
  const { data: chatModes } = useChatModes()
  const { data: defaultMode } = useDefaultChatMode()
  const sessions = useTaskSessions(task.id).data

  /** The composer's own error, shown as its last row; cleared on the next send or edit (ux_rules rule 6). */
  const [error, setError] = useState<string | null>(null)
  const queueError = controls.error?.action === 'run' && controls.error.code !== 'not_eligible' ? controls.error.message : null
  const shownError = error ?? queueError

  // The agent a start runs with: one at most. Unset, the assignee while it can take the task.
  const [storedAgentIds, setStoredAgentIds] = useComposerDraftField(draftKey, 'pendingAgentIds')
  const [modeSelection, setModeSelection] = useComposerDraftField(draftKey, 'modeSelection')
  const assigneeId = task.assignee.kind === 'agent' ? task.assignee.agentId : null
  const assigneeAgent = assigneeId ? (agents ?? []).find((agent) => agent.id === assigneeId) : undefined
  const defaultAgentIds = useMemo(
    // While the list loads the assignee is assumed: a chip that left again would move the row.
    () => assigneeId && (agentsPending || (assigneeAgent && canTakeTask(assigneeAgent))) ? [assigneeId] : [],
    [assigneeId, assigneeAgent, agentsPending]
  )
  const pickedIds = storedAgentIds ?? defaultAgentIds
  const agentIds = mode.kind === 'queue' ? [mode.agentId] : pickedIds
  const chosenAgent = agentIds[0] ? (agents ?? []).find((agent) => agent.id === agentIds[0]) ?? null : null

  const activeMode = useMemo<ChatModeData | null>(() => {
    if (modeSelection === 'none') return null
    if (modeSelection === 'auto') return defaultMode ?? null
    return (chatModes ?? []).find((m) => m.id === modeSelection.id) ?? null
  }, [modeSelection, defaultMode, chatModes])
  const availableModes = composerModes(chatModes ?? [])
  const target: DesktopTaskTarget = pickedIds[0]
    ? { kind: 'agent', agentId: pickedIds[0] }
    : activeMode ? { kind: 'model', modeId: activeMode.id } : { kind: 'model' }

  const togglePendingAgent = useCallback((agentId: string) => {
    setError(null)
    if (pickedIds.includes(agentId)) { setStoredAgentIds([]); return }
    const agent = (agents ?? []).find((a) => a.id === agentId)
    if (!agent || !canTakeTask(agent)) { setError(cannotTakeReason(agent)); return }
    setStoredAgentIds([agentId])
  }, [agents, pickedIds, setStoredAgentIds])
  const removePendingAgent = useCallback((agentId: string) => {
    setError(null)
    setStoredAgentIds(pickedIds.filter((id) => id !== agentId))
  }, [pickedIds, setStoredAgentIds])

  // An edit clears the error the last send left (not on mount: a restored draft is not an edit).
  const [text] = useComposerDraftField(draftKey, 'text')
  const lastText = useRef(text)
  const clearControlsError = controls.clearError
  useEffect(() => {
    if (lastText.current === text) return
    lastText.current = text
    setError(null)
    if (queueError) clearControlsError()
  }, [text, queueError, clearControlsError])

  const hasStartContent = (input: TaskStartInput): boolean => !!(input.message || input.files || input.noteIds)

  /** Files and notes for a start; main decides the scope they are stored under from the target. */
  const startInput = (message: string, attachments: ComposerAttachment[] | undefined, noteIds: string[] | undefined): TaskStartInput => {
    const input: TaskStartInput = {}
    if (message.trim()) input.message = message
    const paths = (attachments ?? []).filter(isPendingAttachment).map((file) => file.id)
    if (paths.length > 0) input.files = { paths }
    if (noteIds && noteIds.length > 0) input.noteIds = noteIds
    return input
  }

  /** A queue start: true only when it started (the chat opens); an approval or a refusal keeps the draft. */
  const runThroughQueue = async (input?: TaskStartInput): Promise<boolean> => {
    startedRef.current = false
    gatedWithMessageRef.current = input !== undefined && hasStartContent(input)
    setQueueGate(task.id, null)
    // This page shows the task's file, so starting it here approves that content.
    const ok = await controls.runNext(task.id, input, { approveContent: true })
    // An approval is not a start: the draft stays and the gate row says why (set by `onGate`).
    return ok && startedRef.current
  }

  const onNewChat = async (message: string, attachments?: ComposerAttachment[], noteIds?: string[]): Promise<boolean> => {
    setError(null)
    const input = startInput(message, attachments, noteIds)
    if (mode.kind === 'queue') return runThroughQueue(input)
    // A failure throws: the composer keeps the draft and sends the reason to onSendError.
    const gate = await start(task.id, target, input)
    // Outside content: the approval is in the Inbox, nothing started, the draft stays.
    if (gate) { setQueueGate(task.id, gate, hasStartContent(input)); return false }
    return true
  }

  const busy = startPending || controls.pending === 'run'
  const startDisabled = busy || (mode.kind === 'queue' && !mode.ready)
  const onStart = async (): Promise<void> => {
    if (startDisabled) return
    setError(null)
    // What is typed (or attached) goes with the start, through the composer's own send
    // so its refusals and holds apply; an empty draft starts with the goal alone.
    // Live dictation counts as content: its words are not in the draft until it sends.
    if (draftHasContent(draftKey) || useLiveDictationStore.getState().live[draftKey]) { chatInputRef.current?.send(); return }
    if (mode.kind === 'queue') { await runThroughQueue(); return }
    try {
      const gate = await start(task.id, target)
      if (gate) setQueueGate(task.id, gate, false)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'This task could not be started.')
    }
  }

  if (mode.kind === 'none') return null
  const starting = mode.kind === 'start' || mode.kind === 'queue'

  const notices: ComposerNotice[] = [{
    key: 'task-strip',
    tone: 'neutral',
    icon: MessagesSquare,
    panelLabel: 'Task',
    singleLine: true,
    text: <TaskStrip sessions={sessions?.sessions} lead={mode.kind === 'start' ? mode.lead : null}
      starts={mode.kind === 'chat' ? null : startsText(mode.kind === 'queue', chosenAgent?.name ?? (mode.kind === 'queue' || pickedIds.length > 0 ? task.assignee.name : null))}
      onOpen={openChat} />,
    action: starting ? (
      <NoticeButton className="composer-notice-button-primary" data-task-start aria-label="Start"
        title="Start the task with its goal and handoff note"
        aria-disabled={startDisabled || undefined} aria-busy={busy || undefined}
        onClick={() => void onStart()}>
        <StableLabel pending={busy}
          label={<><Play size={12} aria-hidden="true" />Start</>}
          pendingLabel={<><Loader2 size={12} aria-hidden="true" className="animate-spin" />Starting…</>} />
      </NoticeButton>
    ) : undefined
  }]
  const reassignment = mode.kind === 'start' && !agentsPending ? reassignmentText(task, target, chosenAgent) : null
  if (reassignment) {
    notices.push({ key: 'task-reassign', tone: 'accent', icon: UserRoundPen, panelLabel: 'Task', text: <span data-task-reassign>{reassignment}</span>, title: reassignment })
  }
  if (gateId && (mode.kind === 'queue' || mode.kind === 'start')) {
    const gateText = queueGate?.withMessage === false ? QUEUE_GATE_WAIT_TEXT : QUEUE_GATE_TEXT
    notices.push({
      key: 'task-gate', tone: 'warning', icon: AlertTriangle, panelLabel: 'Task',
      text: <span role="status" data-task-gate>{gateText}</span>, title: gateText, singleLine: true,
      action: (
        <NoticeButton data-task-open-inbox onClick={() => openInboxGate(gateId)}>Open the Inbox</NoticeButton>
      )
    })
  }
  if (shownError) {
    notices.push({ key: 'task-error', tone: 'danger', icon: AlertTriangle, text: <span role="alert">{shownError}</span>, title: shownError })
  }

  const modelTarget = mode.kind === 'start' && pickedIds.length === 0
  const renderModeIcon = (m: ChatModeData): React.ReactNode => <ChatModeGlyph mode={m} dot={10} />
  return (
    <div data-task-composer={mode.kind}>
      <ChatInput
        ref={chatInputRef}
        chatId={mode.kind === 'chat' ? mode.chatId : null}
        draftKey={draftKey}
        extraNotices={notices}
        sendError={shownError}
        onSendError={setError}
        placeholder={starting ? 'Add a message to send with the task…' : undefined}
        {...(starting ? { sendLabel: 'Start the task', newChatAcceptsFilesOnly: true } : {})}
        {...(mode.kind === 'chat'
          ? { onSent: (chatId: string) => openChat(chatId) }
          : {
              onNewChat,
              selectedAgent: chosenAgent,
              pendingAgentIds: agentIds,
              ...(mode.kind === 'start' ? { onTogglePendingAgent: togglePendingAgent, onRemovePendingAgent: removePendingAgent } : {}),
              ...(modelTarget && availableModes.length > 0 ? {
                modeColor: activeMode ? getPreset(activeMode.colorPreset) : null,
                chatModeMenu: {
                  modes: availableModes,
                  activeId: activeMode?.id ?? null,
                  onSelectMode: (m: ChatModeData | null) => setModeSelection(m ? { id: m.id } : 'none'),
                  renderIcon: renderModeIcon
                }
              } : {})
            })}
      />
    </div>
  )
}

/** The reassignment row's sentence (D2), or null when the start keeps the assignee. */
function reassignmentText(task: TaskDto, target: DesktopTaskTarget, agent: AgentData | null): string | null {
  const verb = isUnassigned(task) ? 'assigns' : 'reassigns'
  if (target.kind === 'model') {
    return task.assignee.kind === 'model' ? null : `Starting ${verb} this task to the default chat model.`
  }
  if (task.assignee.kind === 'agent' && task.assignee.agentId === target.agentId) return null
  return `Starting ${verb} this task to ${agent?.name ?? 'another agent'}.`
}

/** Whether the composer's draft holds anything a send would carry (text, pastes, path chips, files, notes). */
function draftHasContent(draftKey: string): boolean {
  const draft = useComposerDraftStore.getState().drafts[draftKey]
  return !!draft && (!!draft.text.trim() || draft.pastes.length > 0 || draft.pathRefs.length > 0 ||
    draft.files.attachments.length > 0 || draft.notes.length > 0)
}

/** What Start does, for a task with no session yet. `name` null: the default chat model. */
function startsText(queue: boolean, name: string | null | undefined): string {
  if (queue) return `Starts through ${name ?? 'the agent'}’s queue`
  return name ? `Starts with ${name}` : 'Starts with the default chat model'
}

/**
 * The strip's line: n chats ▾, whether the last one runs, and the lead sentence
 * (or, with no session, what Start does). One line in every state, so a poll that brings the
 * sessions changes text and never the row (ux_rules rule 1).
 */
function TaskStrip({ sessions, lead, starts, onOpen }: {
  sessions: TaskSessionDto[] | undefined
  lead: React.ReactNode | null
  /** What Start does, said while there is no session; null where Start is not offered. */
  starts: string | null
  onOpen: (chatId: string) => void
}): React.JSX.Element {
  const last = sessions?.[0]
  return (
    <span data-task-composer-strip className="flex min-w-0 items-center gap-2">
      {sessions && sessions.length > 0 && <SessionsMenu sessions={sessions} onOpen={onOpen} />}
      {last?.state === 'open' && (
        <span data-task-strip-state className="shrink-0 text-[var(--color-text-muted)]">{last.running ? 'Running' : 'Idle'}</span>
      )}
      {lead ? (
        <span className="flex min-w-0 items-center gap-2">
          {last && <span aria-hidden="true" className="shrink-0 text-[var(--color-text-muted)]">·</span>}
          {lead}
        </span>
      ) : sessions && sessions.length === 0 && starts ? (
        <span data-task-starts className="min-w-0 truncate text-[var(--color-text-muted)]">{starts}</span>
      ) : null}
    </span>
  )
}

/** "n chats ▾", as Details' Sessions row says it: every chat that worked on the task; an entry opens its chat. */
function SessionsMenu({ sessions, onOpen }: { sessions: TaskSessionDto[]; onOpen: (chatId: string) => void }): React.JSX.Element {
  const menu = usePopover<HTMLButtonElement>('below-left', { flipWhenNoRoom: true })
  const label = `${sessions.length} ${sessions.length === 1 ? 'chat' : 'chats'}`
  return (
    <>
      <button ref={menu.triggerRef} type="button" data-task-sessions-menu aria-haspopup="menu" aria-expanded={menu.open}
        aria-label={`Sessions: ${label}`} onClick={() => menu.setOpen(!menu.open)}
        onKeyDown={(e) => {
          if (e.key !== 'Escape' || !menu.open) return
          e.preventDefault()
          e.stopPropagation()
          menu.setOpen(false)
        }}
        className="inline-flex shrink-0 items-center gap-0.5 font-medium text-[var(--color-accent)] hover:text-[var(--color-accent-hover)] transition-colors">
        {label}
        <ChevronDown size={12} aria-hidden="true" className={`transition-transform ${menu.open ? 'rotate-180' : ''}`} />
      </button>
      {menu.open && menu.style && createPortal(
        <div ref={menu.popoverRef} role="menu" aria-label="Sessions" style={menu.style}
          className="z-50 w-72 rounded-lg border border-[var(--color-border)] bg-[var(--color-bg-secondary)] p-1 shadow-xl"
          onKeyDown={(e) => {
            if (e.key !== 'Escape') return
            e.stopPropagation()
            menu.setOpen(false)
            menu.triggerRef.current?.focus()
          }}>
          {sessions.map((session, index) => {
            const chatId = session.state === 'open' ? session.chatId : null
            const text = sessionText(session)
            return (
              <button key={session.chatId ?? `${session.state}-${index}`} type="button" role="menuitem" data-task-session
                title={text} disabled={!chatId} className={MENU_ITEM}
                onClick={() => { if (!chatId) return; menu.setOpen(false); onOpen(chatId) }}>
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{text}</span>
                  <span className="block text-[10px] text-[var(--color-text-muted)]">{ROLE_WORDS[session.role]}</span>
                </span>
                <span className="w-[3.25rem] shrink-0 text-right text-[10px] text-[var(--color-text-muted)]">
                  {session.state === 'open' ? (session.running ? 'Running' : 'Idle') : ''}
                </span>
              </button>
            )
          })}
        </div>,
        document.body
      )}
    </>
  )
}
