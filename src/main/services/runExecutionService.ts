import { createCredentialEventStream, redactCredentialValues } from '../security/serviceCredentialRedaction'
import { chatConductorService } from './chatConductorService'
import { runNestedAgentTurn } from './nestedAgentTurn'
import { nanoid } from 'nanoid'
import { taskRunnersByChat } from './taskRunnerState'
import { liveRunHub } from './liveRunHub'
import type { TurnCompletion, TurnOutcome } from './turnCompletion'
import { recordTurnResult, terminalEventOf } from './turnRecord'
import { taskRepo } from '../db/tasks'
import { taskInputRequestRepo } from '../db/taskInputRequests'
import { syncRepo } from '../db/sync'
import { messageRepo } from '../db/messages'
import { forgetSentCommand, rememberCommandOf } from '../db/sentCommands'
import { executorInputs } from './executorInputs'
import { createOpenQuestions } from './openQuestions'
import { chatRepo } from '../db/chats'
import { ownerOfVisible, visibleChat } from '../auth/chatScope'
import { chatAgentCursorRepo } from '../db/chatAgentCursors'
import { chatOnDemandAgentRepo } from '../db/chatOnDemandAgent'
import { agentService } from './agentService'
import { messageRoutingService } from './messageRoutingService'
import { a2aStreamingService } from './a2aStreamingService'
import { buildCatchUpPacket, buildTurnHeader, joinTurnContext } from './threadContextService'
import { driverFor } from '../agents/drivers'
import { agentTitlesChat } from '../agents/drivers/acp/acpSessionTitle'
import { commandService, resolveCommandRunner } from './localAgents/commandService'
import { dashboardContextPayload, dashboardContextSection, dashboardContextTracker, sanitizeDashboardContext, type DashboardContextTurn } from './dashboards/dashboardContext'
import { localAgentService } from './localAgents/localAgentService'
import { dashboardRepo, isCloudTileRow } from '../db/dashboards'
import { routingOf, type RoutableChat, type RunTarget } from '../../shared/chatRouting'
import { createLogger } from '../logger/logger'
import { vaultChatReadiness } from '../vault/isVaultAgent'
import type { StreamPort } from './a2aStreamingService'
import type { RunSendPayload } from '../../shared/ipcPayloads'
import { isDesktopAuthored, type TurnInputOrigin } from '../../shared/turnOrigin'
import type { MessagePart } from '../../shared/messageParts'

import type { RunEvent } from '../../shared/runEvents'
import type { RunEventContext } from './inboxService'
import { activeRunsByChat as activeChats, runClosed, runOpened } from './runExecutionState'
import { forgetAgentStatusReports } from '../tasks/agentStatusReports'
import { handingOffChats } from './taskOperationState'
import { taskHandoffRepo } from '../db/taskHandoffs'
import { delegationRepo } from '../db/delegations'
import { tasksSkillLabel } from './tasksSkillService'
import { DELEGATION_TERMINAL_STATES } from '../../shared/delegations'
import type { CoordinatorToolProvider } from './coordinatorToolProvider'
import type { AgentDriver, FollowUpScope, SteerFn } from '../agents/drivers/driver'
import type { AgentRow } from '../db/agents'
import type { TurnRun } from './a2aStreamingService'
import { discardVaultChatFiles } from '../vault/vaultChatFiles'

const logger = createLogger('run')
/**
 * Who a turn runs for. `profileUserId` is the **active profile**, always: the
 * agent and credential lookups, the task, delegation and handover rows, and the
 * in-flight marker are the profile's. The chat itself can be owned by the
 * default profile (a chat shared across profiles, `auth/chatScope.ts`), so
 * every read or write of the chat row, and the live-run key a viewer watches
 * by, resolves the chat's owner from this profile instead of using it as is.
 */
export interface RunScope { profileUserId: string; settingsUserId: string }
export type RunObserver = (ctx: RunEventContext, event: RunEvent) => void
export interface RunOutcome extends TurnOutcome {
  runId: string
  accepted: boolean
  /** Durable Inbox addresses belonging to this run after dead reply cleanup. */
  inputRequestIds: string[]
  /** When present, request IDs are unknown and a runner must not advance. */
  inputRequestReadError?: string
}
export interface RunHandle {
  id: string
  /** Resolves after the user message is persisted, before execution starts. */
  accepted: Promise<void>
  /** Resolves when the stream closes, including the model's asynchronous loop. */
  completed: Promise<RunOutcome>
  cancel(): void
  /**
   * Hand a user message to this turn while it runs. `injected` when the turn
   * took it and saves it with its own rows; `saved` when the engine took it
   * after those rows were built, so it was saved here as a row of its own —
   * possibly after a view already read the chat; `unavailable` unless the
   * turn's driver offered mid-turn delivery and still does. Never rejects.
   */
  steer(content: string): Promise<'injected' | 'saved' | 'unavailable'>
  /**
   * The driver offers mid-turn delivery right now. It can go false and true
   * again within one turn: an ACP driver withdraws it while a tool call runs.
   */
  readonly steerable: boolean
  /**
   * Told each time the driver offers mid-turn delivery again while the run is
   * neither closed nor cancelled. Listeners are dropped when the run closes.
   */
  onSteerable(listener: () => void): () => void
  /** The turn waits for the user to answer its agent's question; false once it is being stopped. */
  readonly askingQuestion: boolean
  /** The agent answering this turn, once resolved; null for the local model or before routing. */
  readonly agentId: string | null
}

/** What {@link runExecutionService.adopt} hands the code that drives an adopted turn. */
export interface AdoptedRunIO {
  /** Aborted when the user stops the run. */
  signal: AbortSignal
  /** A live event for the chat's watchers. Nothing is saved. */
  post(event: RunEvent): void
  /** Record an event the way a live turn's observer does (an ask opening). Also posts it. */
  observe(event: RunEvent): void
  /**
   * Run the agent's turn again for a user row that is already saved: sent
   * with the row's id as its `messageId`, no new user row, its output saved
   * and streamed as any turn's. Resolves with the turn's outcome; never rejects.
   */
  resend(userMessageId: string): Promise<TurnOutcome>
}

/**
 * Who answers `payload` in `chat`: the routing rule every send goes by, with
 * the addressing only a `human` chat reads (and only it pays the two reads for).
 */
export function answererOf(chat: RoutableChat, payload: Pick<RunSendPayload, 'chatId' | 'addressedAgentId'>): RunTarget {
  const routing = routingOf(chat)
  if (routing.router !== 'human') return routing.answerer()
  return routing.answerer({
    addressed: payload.addressedAgentId,
    lastAddressed: messageRepo.lastAddressedAgentId(payload.chatId),
    attached: chatOnDemandAgentRepo.listAgentIds(payload.chatId)
  })
}

/**
 * The asks a closed run leaves behind: the ids a runner or the next message
 * still answers, and whether any live reply address was left dead or the
 * rows could not be read. Every run close reads it the same way.
 */
export function remainingRunRequests(chatId: string, runId: string): { inputRequestIds: string[]; inputRequestReadError?: string } {
  try {
    const requests = taskInputRequestRepo.listOpenForRun(chatId, runId)
    const inputRequestIds = requests.filter((row) => row.resume === 'next_message' || row.deliveryOwner === 'runner').map((row) => row.id)
    if (requests.some((row) => row.resume === 'reply' && row.deliveryOwner !== 'runner')) {
      return { inputRequestIds, inputRequestReadError: 'The turn left input requests whose live reply addresses have closed.' }
    }
    return { inputRequestIds }
  } catch (error) {
    logger.warn('could not read remaining turn requests', { chatId, error: String(error) })
    return { inputRequestIds: [], inputRequestReadError: 'The turn could not read its remaining input requests.' }
  }
}

/** Main owns the turn. A renderer is an optional subscriber, never its lifetime. */
export const runExecutionService = {
  answererOf,

  isRunning(chatId: string): boolean { return activeChats.has(chatId) || !!taskRunnersByChat.get(chatId)?.working },

  cancelChat(userId: string, chatId: string): void {
    if (!visibleChat(userId, chatId)) throw new Error('Chat not found')
    const runner = taskRunnersByChat.get(chatId)
    if (runner?.userId === userId) runner.cancel()
    else activeChats.get(chatId)?.cancel()
  },

  /**
   * Show a turn that is not a send as the chat's running turn: a turn the app
   * was closed under, being collected from its agent. It holds the chat as
   * `start` does — the sidebar spinner, the live view, Stop (which aborts
   * `io.signal`, and a resent turn), and the queue for messages sent
   * meanwhile — but saves nothing and records no result of its own: `drive`
   * writes the rows and settles the bookkeeping before it resolves, and the
   * run closes after that. Throws, and opens nothing, when the chat is busy.
   * `hiddenMessageIds` are left out of the live view's baseline: rows `drive`
   * will replace, which the live replay stands in for until then.
   */
  adopt(scope: RunScope, input: { chatId: string; agentId: string; runId: string; observe: RunObserver; hiddenMessageIds?: string[] },
    drive: (io: AdoptedRunIO) => Promise<TurnOutcome>): RunHandle {
    const { chatId, agentId, runId } = input
    if (activeChats.has(chatId) || taskRunnersByChat.has(chatId) || handingOffChats.has(chatId) ||
      taskHandoffRepo.unresolvedForChat(scope.profileUserId, chatId)) {
      throw new Error('This conversation already has a turn running.')
    }
    const owned = visibleChat(scope.profileUserId, chatId)
    if (!owned) throw new Error('Chat not found')
    const chatOwner = ownerOfVisible(scope.profileUserId, owned)
    const hidden = new Set(input.hiddenMessageIds ?? [])
    const live = liveRunHub.begin(chatOwner, chatId, runId,
      chatRepo.listMessageIds(chatId).filter((id) => !hidden.has(id)))
    live.setAgentId(agentId)
    const controller = new AbortController()
    const questions = createOpenQuestions()
    let complete!: (outcome: RunOutcome) => void
    let closed = false
    let terminalPosted = false
    let requestId: string | null = null
    const ctx: RunEventContext = { userId: scope.profileUserId, chatId, agentId, turnId: runId, rootRunId: runId, completionOwner: 'turn' }
    const handle: RunHandle = {
      id: runId,
      accepted: Promise.resolve(),
      completed: new Promise<RunOutcome>((resolve) => { complete = resolve }),
      cancel() {
        controller.abort()
        if (requestId) a2aStreamingService.cancel(requestId)
      },
      agentId,
      steerable: false,
      get askingQuestion() { return !closed && !controller.signal.aborted && questions.any },
      onSteerable: () => () => {},
      steer: async () => 'unavailable'
    }
    activeChats.set(chatId, handle)
    runOpened(chatId)
    forgetAgentStatusReports(chatId)
    live.accepted()
    const post = (event: RunEvent): void => {
      if (closed) return
      if (event.type === 'request-id') {
        requestId = event.requestId
        if (controller.signal.aborted) a2aStreamingService.cancel(requestId)
      }
      if (event.type === 'done' || event.type === 'error') terminalPosted = true
      questions.track(event)
      live.push(event)
    }
    const observe = (event: RunEvent): void => {
      try { input.observe(ctx, event) } catch (error) {
        logger.warn('run observer failed', { chatId, error: String(error) })
      }
    }
    const io: AdoptedRunIO = {
      signal: controller.signal,
      post,
      observe(event) {
        if (closed) return
        observe(event)
        post(event)
      },
      resend: (userMessageId) => new Promise<TurnOutcome>((resolve) => {
        let settled = false
        const finish: TurnCompletion = (outcome) => {
          if (settled) return
          settled = true
          resolve(outcome)
        }
        const port: StreamPort = {
          // The driver's asks are recorded as a live turn's are. Its ending is
          // not: `drive` settles the turn once, with its own bookkeeping.
          postMessage(event) {
            if (event.type !== 'done' && event.type !== 'error') observe(event)
            post(event)
          },
          close() {}
        }
        resendAgentTurn(port, { chatId, profileUserId: scope.profileUserId, settingsUserId: scope.settingsUserId, agentId, userMessageId, finish })
          .catch((error) => logger.error('a resent turn failed', { chatId, error: String(error) }))
          .finally(() => finish({ state: 'failed', text: '', error: { message: 'The resent turn ended without an outcome.' } }))
      })
    }
    const close = (outcome: TurnOutcome): void => {
      if (closed) return
      if (!terminalPosted) post(terminalEventOf(outcome))
      closed = true
      if (activeChats.get(chatId) === handle) { activeChats.delete(chatId); runClosed(chatId, agentId) }
      let inputRequestIds: string[] = []
      try {
        inputRequestIds = taskInputRequestRepo.listOpenForRun(chatId, runId)
          .filter((row) => row.resume === 'next_message' || row.deliveryOwner === 'runner').map((row) => row.id)
      } catch (error) {
        logger.warn('could not read remaining turn requests', { chatId, error: String(error) })
      }
      live.close()
      complete({ ...outcome, state: outcome.state === 'completed' && inputRequestIds.length ? 'needs_input' : outcome.state,
        runId, accepted: true, inputRequestIds })
    }
    void Promise.resolve()
      .then(() => drive(io))
      .then(close, (error) => {
        logger.error('an adopted run failed', { chatId, error: error instanceof Error ? error.message : String(error) })
        close({ state: 'failed', text: '', error: { message: error instanceof Error ? error.message : String(error) } })
      })
    return handle
  },

  start(scope: RunScope, payload: RunSendPayload, options: {
    observe: RunObserver
    port?: StreamPort
    /** Runs inside the message transaction. Must contain only local bookkeeping. */
    onAccepted?: (ctx: RunEventContext) => void
    /** Inbox retry: a refused answer must leave the prior waiting request intact. */
    preserveOnRefusal?: boolean
    /** Internal continuation targets the agent that owns the waiting ask. */
    agentId?: string
    /** Internal runner admission. Never accepted from an IPC payload. */
    runnerTaskId?: string
    /** Internal eligibility for the current handed-off owner's completed answer. */
    handbackEligible?: boolean
    toolCallBudget?: import('../agents/drivers/driver').RunInput['toolCallBudget']
    nested?: { toolCallId: string }
    coordinator?: CoordinatorToolProvider
    inputOrigin?: TurnInputOrigin
    /** A desktop-authored origin's system row `parts` (a `[Cinna]` continuation's `cinna_notice`). */
    systemParts?: MessagePart[]
    /** Wait for the agent's turn lock instead of refusing while it is held. */
    queueWhenBusy?: boolean
    /**
     * Internal: the scheduled run (its job run id) this turn works for, recorded on the turn's
     * hold so a Credentials Lock refusal is attributed to that run (`scheduledLockMisses`).
     */
    scheduledRunId?: string
    /** Internal: no person is present in this turn (a schedule's launch); see {@link unattendedTurn}. */
    unattended?: boolean
  }): RunHandle {
    if (options.handbackEligible && (!options.runnerTaskId || !options.agentId || options.coordinator)) {
      throw new Error('Handback requires a handed-off agent owned by a task runner.')
    }
    // **`runner` only.** A `handover` turn is a report coming back from another
    // project: it writes into the chat the requester was talking in and owns no
    // task runner, so requiring one here would refuse every return packet.
    if ((options.coordinator || options.inputOrigin === 'runner') && !options.runnerTaskId) {
      throw new Error('Coordinator tools require an owning task runner.')
    }
    if (handingOffChats.has(payload.chatId) || taskHandoffRepo.unresolvedForChat(scope.profileUserId, payload.chatId)) {
      throw new Error('This conversation has a pending remote handoff. Resolve it on the task page first.')
    }
    const reservation = taskRunnersByChat.get(payload.chatId)
    if (reservation && (reservation.userId !== scope.profileUserId || reservation.taskId !== options.runnerTaskId)) {
      throw new Error('This conversation belongs to an autonomous task. Answer in the Inbox or use the task controls.')
    }
    if (activeChats.has(payload.chatId)) throw new Error('This conversation already has a turn running.')
    const chat = visibleChat(scope.profileUserId, payload.chatId)
    if (!chat) throw new Error('Chat not found')
    if (options.coordinator && (routingOf(chat).router !== 'coordinator' || options.agentId)) {
      throw new Error('Coordinator tools are only available to the coordinator model.')
    }
    if (options.runnerTaskId) {
      const task = taskRepo.getById(scope.profileUserId, options.runnerTaskId)
      if (!task || task.deletedAt || !['in_progress', 'blocked'].includes(task.status) ||
        task.chatId !== payload.chatId || task.executor !== 'desktop' ||
        task.executorDevice !== (syncRepo.getState(scope.profileUserId)?.deviceId ?? null)) {
        throw new Error('This runner does not own the task conversation on this device.')
      }
    }
    // Past every refusal above: what is remembered here becomes a user row or
    // is forgotten again by the turn's own refusals.
    payload = rememberCommandOf(payload)
    const runId = nanoid()
    const live = liveRunHub.begin(ownerOfVisible(scope.profileUserId, chat), payload.chatId, runId,
      chatRepo.listMessageIds(payload.chatId))
    let accept!: () => void
    let refuse!: (error: Error) => void
    let complete!: (outcome: RunOutcome) => void
    let outcome: TurnOutcome | null = null
    let accepted = false
    let closed = false
    let requestId: string | null = null
    let cancelRequested = false
    let failure: string | null = null
    let context: RunEventContext | null = null
    let terminalObserved = false
    let steerFn: SteerFn | null = null
    const steerableListeners = new Set<() => void>()
    const questions = createOpenQuestions()
    const handle: RunHandle = {
      id: runId,
      accepted: new Promise<void>((resolve, reject) => { accept = resolve; refuse = reject }),
      completed: new Promise<RunOutcome>((resolve) => { complete = resolve }),
      cancel() {
        cancelRequested = true
        steerFn = null
        if (requestId) {
          a2aStreamingService.cancel(requestId)
        }
      },
      get agentId() {
        return context?.agentId ?? null
      },
      get steerable() {
        return !!steerFn && !closed && !cancelRequested
      },
      get askingQuestion() {
        return !closed && !cancelRequested && questions.any
      },
      onSteerable(listener) {
        if (closed) return () => {}
        steerableListeners.add(listener)
        return () => { steerableListeners.delete(listener) }
      },
      async steer(content) {
        const steer = steerFn
        if (!steer || closed || cancelRequested) return 'unavailable'
        const agentId = context?.agentId ?? null
        let outcome: Awaited<ReturnType<SteerFn>>
        try { outcome = await steer(content) } catch (error) {
          logger.warn('a mid-turn message failed', { chatId: payload.chatId, error: String(error) })
          return 'unavailable'
        }
        // The message becomes a row only when the turn is saved; the delegation bus needs it now.
        if (outcome === 'injected') executorInputs.recordSteer(payload.chatId)
        if (outcome !== 'late') return outcome
        // The engine has the message, but the turn's rows were already built
        // without it. Keep the user's words in the transcript on their own.
        logger.warn('a mid-turn message landed after the turn was saved; saving it separately', { chatId: payload.chatId })
        try {
          messageRepo.saveUser({ chatId: payload.chatId, content, addressedAgentId: agentId })
          messageRepo.touchChat(payload.chatId)
        } catch (error) {
          logger.warn('a late mid-turn message could not be saved', { chatId: payload.chatId, error: String(error) })
          // No row to show, and the engine already has it: sending it again would say it twice.
          executorInputs.recordSteer(payload.chatId)
          return 'injected'
        }
        return 'saved'
      }
    }
    // The IPC caller need not await acceptance, but headless callers can.
    void handle.accepted.catch(() => {})
    activeChats.set(payload.chatId, handle)
    runOpened(payload.chatId)
    // A new turn: an earlier run's unread status report must not outlive it.
    forgetAgentStatusReports(payload.chatId)
    const finish: TurnCompletion = (result) => {
      if (outcome) return
      outcome = redactCredentialValues(result)
    }
    const subscriberRedactor = createCredentialEventStream()
    const port: StreamPort = {
      postMessage(event) {
        if (closed) return
        if (event.type === 'request-id') {
          requestId = event.requestId
          if (cancelRequested) handle.cancel()
        }
        if (event.type === 'error') failure = event.error
        questions.track(event)
        live.push(event)
        try { for (const safe of subscriberRedactor.push(event)) options.port?.postMessage(safe) } catch {
          // A closed view is only a lost subscriber. Persistence and asks live on.
        }
      },
      close() {
        if (closed) return
        if (!outcome) finish({ state: 'failed', text: '', error: { message: failure ?? 'The turn closed without a terminal outcome.' } })
        if (!terminalObserved && context) {
          const event: RunEvent = terminalEventOf(outcome!)
          observe(context, event)
          port.postMessage(event)
        }
        closed = true
        steerFn = null
        steerableListeners.clear()
        if (!accepted) refuse(new Error(failure ?? 'The turn could not be started.'))
        if (activeChats.get(payload.chatId) === handle) { activeChats.delete(payload.chatId); runClosed(payload.chatId, context?.agentId ?? null) }
        try { for (const safe of subscriberRedactor.finish()) options.port?.postMessage(safe); options.port?.close() } catch { /* subscriber already disconnected */ }
        const { inputRequestIds, inputRequestReadError } = remainingRunRequests(payload.chatId, handle.id)
        const result = outcome!
        const final: RunOutcome = { ...result, state: result.state === 'completed' && inputRequestIds.length ? 'needs_input' : result.state,
          runId: handle.id, accepted, inputRequestIds, ...(inputRequestReadError ? { inputRequestReadError } : {}) }
        // A runner owns the session outcome: a successful leaf may continue,
        // and its cancellation can be the controller enforcing a time limit.
        // The boot pass records a killed turn through the same function.
        if (!options.runnerTaskId && !options.nested && (accepted || !options.preserveOnRefusal)) {
          recordTurnResult(payload.chatId, handle.id, final, { canceled: cancelRequested, source: 'live' })
        }
        live.close()
        complete(final)
      }
    }
    const observe: RunObserver = (ctx, event) => {
      if (closed || (!accepted && options.preserveOnRefusal && event.type === 'error')) return
      if (event.type === 'done' || event.type === 'error') terminalObserved = true
      try { options.observe({ ...ctx, turnId: handle.id, rootRunId: handle.id, completionOwner: options.runnerTaskId ? 'runner' : 'turn' }, event) } catch (error) {
        logger.warn('run observer failed', { chatId: ctx.chatId, error: String(error) })
      }
    }
    const refusal = (_chatId: string, message: string): void => {
      finish({ state: 'failed', text: '', error: { message } })
    }
    void resolveAndRun(port, payload, scope, chat, {
      observe,
      finish,
      context: (ctx) => { context = ctx; live.setAgentId(ctx.agentId) },
      persisted: (ctx) => options.onAccepted?.({ ...ctx, turnId: handle.id, rootRunId: handle.id, completionOwner: options.runnerTaskId ? 'runner' : 'turn' }),
      accepted: () => { accepted = true; accept(); live.accepted() },
      registerSteer: (steer) => {
        steerFn = closed || cancelRequested ? null : steer
        if (!steerFn) return
        // The queue learns the turn can take a message again, at a tool boundary.
        for (const listener of [...steerableListeners]) {
          try { listener() } catch (error) {
            logger.warn('a steerable listener failed', { chatId: payload.chatId, error: String(error) })
          }
        }
      },
      refusal,
      agentId: options.agentId,
      coordinator: options.coordinator,
      nested: options.nested,
      toolCallBudget: options.toolCallBudget,
      inputOrigin: options.inputOrigin,
      ...(options.systemParts && isDesktopAuthored(options.inputOrigin) ? { systemParts: options.systemParts } : {}),
      runnerOwned: !!options.runnerTaskId,
      queueWhenBusy: options.queueWhenBusy,
      handbackEligible: options.handbackEligible,
      scheduledRunId: options.scheduledRunId,
      unattended: unattendedTurn(options)
    }).catch((error) => {
      const message = error instanceof Error ? error.message : String(error)
      if (context) observe(context, { type: 'error', error: message })
      port.postMessage({ type: 'error', error: message })
      finish({ state: 'failed', text: '', error: { message } })
      port.close()
      if (context) refusal(payload.chatId, message)
    })
    return handle
  }
}

/**
 * Whether a turn runs with no person present: a task runner's, a schedule's, a
 * nested specialist's or a handover's (delegated executor) turn, or one a caller
 * marked. The `user` and `cinna` origins (a continuation follows a person's own
 * action on a card) are attended.
 */
function unattendedTurn(options: { unattended?: boolean; runnerTaskId?: string; scheduledRunId?: string; nested?: unknown; inputOrigin?: TurnInputOrigin }): boolean {
  if (options.unattended || options.runnerTaskId || options.scheduledRunId || options.nested) return true
  return options.inputOrigin !== undefined && options.inputOrigin !== 'user' && options.inputOrigin !== 'cinna'
}

interface RunLifecycle {
  /** No person is present in this turn ({@link unattendedTurn}). */
  unattended?: boolean
  toolCallBudget?: import('../agents/drivers/driver').RunInput['toolCallBudget']
  nested?: { toolCallId: string }
  handbackEligible?: boolean
  runnerOwned: boolean
  queueWhenBusy?: boolean
  scheduledRunId?: string
  inputOrigin?: TurnInputOrigin
  systemParts?: MessagePart[]
  observe: RunObserver
  finish: TurnCompletion
  agentId?: string
  coordinator?: CoordinatorToolProvider
  context(ctx: RunEventContext): void
  persisted(ctx: RunEventContext): void
  accepted(): void
  /** The driver offering (a function) or withdrawing (`null`) mid-turn delivery. */
  registerSteer(steer: SteerFn | null): void
  refusal(chatId: string, message: string): void
}

async function resolveAndRun(
  port: StreamPort,
  payload: RunSendPayload,
  scope: RunScope,
  chat: NonNullable<ReturnType<typeof chatRepo.getOwned>>,
  lifecycle: RunLifecycle
): Promise<void> {
  const { chatId, content: userContent, attachments } = payload
  const { profileUserId, settingsUserId } = scope
  lifecycle.context({ userId: profileUserId, chatId, agentId: null })
  // The conductor row lives under the chat's owner, like the chat.
  if (!chat.agentId && chat.router !== 'human' && !lifecycle.agentId) chat = chatConductorService.bind(ownerOfVisible(profileUserId, chat), chat)
  // A mode whose Tools changed since this chat's runtime was set up applies from this turn.
  else if (chat.agentId && (!lifecycle.agentId || lifecycle.agentId === chat.agentId)) chatConductorService.syncToolPolicy(ownerOfVisible(profileUserId, chat), chat)
  const routing = routingOf(chat)
  const target: RunTarget = lifecycle.agentId
    ? { kind: 'agent' as const, agentId: lifecycle.agentId }
    : answererOf(chat, payload)
  if (target.kind !== 'agent') throw new Error('This conversation has no configured runtime.')

  // Every event is observed once whether or not a renderer is attached, which makes this the one place
  // that sees a `needs_input` from any driver, in any router — including one a
  // nested agent raised, which arrives wrapped in a `child`. The alternative
  // was a hook in each streaming service, which is two places that would have
  // to agree about a third (the orchestrated path) forever.
  const context: RunEventContext = {
    userId: profileUserId, chatId, agentId: target.agentId
  }
  lifecycle.context(context)
  const observed = observeAsks(port, context, lifecycle.observe)

  await runAgentTurn(observed, {
    chatId,
    profileUserId,
    settingsUserId,
    persisted: () => lifecycle.persisted(context),
    accepted: () => lifecycle.accepted(),
    registerSteer: lifecycle.registerSteer,
    refusal: lifecycle.refusal,
    finish: lifecycle.finish,
    inputOrigin: lifecycle.inputOrigin,
    ...(lifecycle.systemParts ? { systemParts: lifecycle.systemParts } : {}),
    includeToolResults: lifecycle.runnerOwned,
    runnerOwned: lifecycle.runnerOwned,
    queueWhenBusy: lifecycle.runnerOwned || !!lifecycle.queueWhenBusy,
    scheduledRunId: lifecycle.scheduledRunId,
    ...(lifecycle.unattended ? { unattended: true } : {}),
    handbackEligible: lifecycle.handbackEligible,
    nested: lifecycle.nested,
    toolCallBudget: lifecycle.toolCallBudget,
    coordinator: lifecycle.coordinator,
    agentId: target.agentId,
    userContent,
    attachments,
    dashboardContext: payload.dashboardContext,
    // Coordinators retain their ACP session while specialists own the chat.
    // On return, their cursor must catch up with those specialists' messages.
    catchUp: routing.router !== 'direct' || (!!lifecycle.agentId && chat.agentId !== lifecycle.agentId)
  })
}

/**
 * The same port, with every event mirrored into the inbox on the way past.
 *
 * Recording happens **before** the event is forwarded, so an ask the renderer
 * answers the instant it renders finds its row already there. It cannot fail
 * the turn: `recordRunEvent` swallows its own errors, by contract.
 */
function observeAsks(port: StreamPort, ctx: RunEventContext, observe: RunObserver): StreamPort {
  return {
    postMessage(msg) {
      observe(ctx, msg)
      port.postMessage(msg)
    },
    close() { port.close() }
  }
}

interface AgentTurnInput {
  toolCallBudget?: import('../agents/drivers/driver').RunInput['toolCallBudget']
  nested?: { toolCallId: string }
  coordinator?: CoordinatorToolProvider
  handbackEligible?: boolean
  /** A task runner owns this turn's outcome, and its checkpoint is the in-flight record. */
  runnerOwned?: boolean
  queueWhenBusy?: boolean
  /** The scheduled run this turn works for (`RunInput.scheduledRunId`). */
  scheduledRunId?: string
  unattended?: boolean
  includeToolResults?: boolean
  inputOrigin?: TurnInputOrigin
  systemParts?: MessagePart[]
  chatId: string
  profileUserId: string
  settingsUserId: string
  persisted: () => void
  accepted: () => void
  registerSteer?: (steer: SteerFn | null) => void
  refusal: (chatId: string, message: string) => void
  finish: TurnCompletion
  agentId: string
  userContent: string
  attachments: RunSendPayload['attachments']
  /** `RunSendPayload.dashboardContext`, unchecked: {@link dashboardContextFor} decides. */
  dashboardContext?: unknown
  catchUp: boolean
}

function runAgentTurn(port: StreamPort, input: AgentTurnInput): Promise<void> {
  const turn = runAgentTurnBody(port, input)
  // Nothing attached: the very same promise, settling no later than before.
  if (!input.attachments?.length) return turn
  // A vault chat's attachments went inline into the vault, or nowhere (a
  // refusal, an early return, a throw before the driver): their copies here
  // go either way (D23).
  return turn.finally(() => discardVaultChatFiles(input.profileUserId, input.chatId, input.attachments))
}

async function runAgentTurnBody(port: StreamPort, input: AgentTurnInput): Promise<void> {
  const { chatId, profileUserId, settingsUserId, agentId, userContent, attachments, catchUp } = input
  const fileIds = attachments?.map((a) => a.id)

  const located = agentService.findAgent(settingsUserId, profileUserId, agentId)
  if (!located) {
    const err = 'Agent not found or not configured'
    logger.error(err, { agentId, chatId })
    port.postMessage({ type: 'error', error: err })
    messageRepo.saveError({ chatId, short: err })
    input.finish({ state: 'failed', text: '', error: { message: err } })
    port.close()
    forgetSentCommand(chatId, userContent)
    input.refusal(chatId, err)
    return
  }
  const { row: agent, userId: agentOwnerId } = located

  // A vault agent answers only in a chat of its own vault. In any other chat
  // (one from before it moved in) the user's words would be saved here and
  // titled from: refused before anything is saved, with no error row either.
  const vaultRefusal = vaultChatReadiness(agent, chatId)
  if (vaultRefusal) {
    const err = vaultRefusal.reason ?? 'This agent is in a vault.'
    port.postMessage({ type: 'error', error: err })
    input.finish({ state: 'failed', text: '', error: { message: err } })
    port.close()
    forgetSentCommand(chatId, userContent)
    input.refusal(chatId, err)
    return
  }

  // **No kind-specific pre-flight here.** The card check, endpoint and token
  // resolution and the Cinna re-auth mapping all run inside the driver's `run`,
  // which reports each as `result.error` — so a failure there arrives after the
  // user's message is persisted and is finalized like any failed turn.
  const driver = driverFor(agent)

  // The catch-up packet is built **before** the user row is persisted, so the
  // message being sent right now cannot appear in the transcript of what the
  // agent missed. (`renderRow` drops it too, by its `addressedAgentId` — belt
  // and braces, because the two guards fail in opposite directions and this one
  // is the cheap one.)
  const packet = catchUp
    ? buildCatchUpPacket({
        messages: chatRepo.listMessages(chatId),
        agentId,
        cursorMessageId: chatAgentCursorRepo.get(chatId, agentId)?.lastMessageId ?? null,
        names: agentNames(settingsUserId, profileUserId),
        includeToolResults: input.includeToolResults
      })
    : null

  // Persist the user message + fire title generation in one place. The message
  // is stored as the user typed it; the packet travels on the wire only.
  // A chat whose root runs on Codex is named by Codex's own thread title.
  const engineTitles = !input.nested && agentTitlesChat(agent)
    && routingOf(visibleChat(profileUserId, chatId) ?? {}).rootAgentId === agentId
  const { wireContent, userMessageId } = messageRoutingService.prepareAgentSend({
    userId: profileUserId,
    chatId,
    agentId,
    userContent,
    attachments,
    engineTitles,
    origin: input.inputOrigin,
    ...(input.systemParts ? { systemParts: input.systemParts } : {}),
    onPersisted: input.persisted
  })
  input.accepted()

  // `/run:<name>` is intercepted before the driver: see `bindTurn`.
  const guidedBuild = guidedBuildOf({ driver, agent, agentOwnerId, profileUserId, chatId })
  const dashboardTurn = input.nested ? null : dashboardContextFor({ driver, agent, profileUserId, chatId, wireContent, raw: input.dashboardContext })
  const run = bindTurn({
    driver,
    agent,
    agentOwnerId,
    chatId,
    wireContent,
    packet,
    turnHeader: turnHeaderFor({ driver, agent, agentOwnerId, profileUserId, chatId, guidedBuild: guidedBuild === 'closed' ? null : guidedBuild }),
    guidedBuild: guidedBuild === null ? undefined : guidedBuild !== 'closed',
    dashboardContext: dashboardTurn?.text ?? null,
    ...(dashboardTurn?.payload ? { dashboardContextPayload: dashboardTurn.payload } : {}),
    fileIds,
    attachments,
    // The user row's id is the A2A `messageId`: the Cinna backend echoes
    // it back in `tasks/get` history and deduplicates a resend by it. A
    // desktop-authored send (a runner's prompt, a handover's return packet)
    // stores a system row instead, so it sends none.
    messageId: isDesktopAuthored(input.inputOrigin) ? undefined : userMessageId,
    queueWhenBusy: input.queueWhenBusy,
    ...(input.scheduledRunId ? { scheduledRunId: input.scheduledRunId } : {}),
    ...(input.unattended ? { unattended: true } : {}),
    handbackEligible: input.handbackEligible,
    nested: input.nested,
        toolCallBudget: input.toolCallBudget,
    coordinator: input.coordinator,
    registerSteer: input.registerSteer,
    runScope: { profileUserId, settingsUserId }
  })

  await handOff(port, () =>
    a2aStreamingService.streamToAgent({
      run,
      chatId,
      agentId,
      port: dashboardTurn ? deliveryTap(port, dashboardTurn) : port,
      onFinished: input.finish,
      ...(input.runnerOwned ? {} : {
        // **Null for anything the desktop authored.** The marker's id is what
        // recovery offers to send again, and `interruptedTurnService` matches
        // it against a **user** row: a handover's return packet stored a system
        // row, so naming it here would greet the user on relaunch with "the app
        // closed while your message was being answered" about a message nobody
        // typed, and a remote resend would carry an id `resendAgentTurn`
        // refuses. Not `runnerOwned`, which also decides `includeToolResults`
        // and (with a scheduled launch's own flag) `queueWhenBusy`.
        marker: {
          profileId: profileUserId,
          userMessageId: isDesktopAuthored(input.inputOrigin) ? null : userMessageId ?? null,
          driver: driver.id
        }
      }),
      // Only a turn that finished moves the cursor. A failed or stopped one
      // leaves the gap for the retry to carry.
      onCompleted: () => {
        dashboardTurn?.delivered()
        const last = messageRepo.lastId(chatId)
        if (last) chatAgentCursorRepo.advance(chatId, agentId, last)
        if (!isDesktopAuthored(input.inputOrigin)) messageRoutingService.retryTitleAfterTurn(profileUserId, chatId, engineTitles)
      }
    }),
    (message) => input.refusal(chatId, message)
  )
}

/**
 * The turn a driver runs for one message, or the `/run:` command it names.
 *
 * `/run:<name>` for an agent whose commands come from a folder catalog is
 * intercepted **here**, before the driver is ever reached — OpenCode has no
 * such convention, so the desktop itself has to recognise the message.
 * Deliberately not inside the driver: a command is not a model turn. See
 * `resolveCommandRunner`'s own docstring for why the decision lives there.
 *
 * It matches on the *typed* text, not on the packet in front of it: a
 * `/run:` prefixed by a catch-up transcript is still the command the user
 * typed, and a packet is never built for one anyway (a command runs a script
 * on this machine, so there is nothing to catch it up on).
 */
/**
 * The wire-only turn header for this turn, or null.
 *
 * `capabilities.cwd` is the question being asked: only an agent running in a
 * folder on this machine can act on a chat id or a handover depth, because
 * acting on them means writing `.cinna/handovers/<id>/brief.md` somewhere. A
 * remote A2A or Managed agent has no path on this disk, so it is told nothing
 * — the header is free of tokens, but it is still noise in a prompt that
 * cannot use it.
 *
 * Depth comes from the chain this chat is already in: the chat's task, and the
 * handover row that task belongs to. No task, or a task nobody handed over, is
 * depth 0 — which is what makes a brief written from this turn depth 1.
 * `report required` is yes for a task someone waits on: dispatched by the
 * agent's queue, the target of a delegation, or a job run's task.
 */
function turnHeaderFor(input: {
  driver: AgentDriver
  agent: AgentRow
  /** The agent row's owner: whose folder index locates a folder agent. */
  agentOwnerId: string
  profileUserId: string
  chatId: string
  /** {@link guidedBuildOf}, read once for the turn. */
  guidedBuild: { name: string; description: string | null } | null
}): string | null {
  if (!input.driver.capabilities(input.agent).cwd) return null
  let task: { ref: string; title: string; reportRequired: boolean } | null = null
  let depth = 0
  let openDelegations: { total: number; waitingOnUser: number } | undefined
  let readyTasks = 0
  let tasksSkill: string | null = null
  try {
    const row = taskRepo.getByChatId(input.profileUserId, input.chatId)
    const taskId = row?.id ?? null
    if (row) {
      const delegation = delegationRepo.byTaskId(input.profileUserId, row.id)
      depth = delegation?.depth ?? 0
      // Someone is waiting on an outcome: the queue that dispatched it, the
      // agent that delegated it, or the job run it records.
      const reportRequired = Boolean(row.dispatchAgentId) || Boolean(delegation) || Boolean(row.jobRunId)
      task = { ref: row.id, title: row.title, reportRequired }
    }
    const open = delegationRepo.listForOrigin(input.profileUserId, input.chatId, taskId).filter((row) => !DELEGATION_TERMINAL_STATES.has(row.state))
    if (open.length) openDelegations = { total: open.length, waitingOnUser: open.filter((row) => delegationRepo.toDto(row).waitingOnUser).length }
    readyTasks = taskRepo.countReadyFor(input.profileUserId, input.agent.id)
  } catch (error) {
    // A header is context, never a precondition: a turn still runs without it.
    logger.warn('the turn header could not be built', {
      chatId: input.chatId,
      error: error instanceof Error ? error.message : String(error)
    })
  }
  try {
    tasksSkill = tasksSkillLabel()
  } catch {
    /* no skill line rather than no header */
  }
  return buildTurnHeader({ agentId: input.agent.id, chatId: input.chatId, task, depth, openDelegations, readyTasks, tasksSkill, guidedBuild: input.guidedBuild })
}

/**
 * This turn's dashboard context section (README D7), or null: the panel's
 * `dashboardContext`, accepted only for a chat opened from that very dashboard
 * (`chats.origin_dashboard_id`), only for an agent that gets the turn header
 * (one running in a folder here), and never for a `/run:` command, which no
 * engine reads. Anything else is dropped silently. The section is left out
 * when the engine session already has it ({@link dashboardContextTracker}).
 *
 * A Cinna-synced agent reached over A2A (a cloud tile's agent, D6.6) gets the
 * context as a JSON object instead (`payload`, sent as
 * `message.metadata.cinna_dashboard_context`) and never in the text (`text`
 * stays null), deduped by the same tracker: on the chat's first message, then
 * only when it changed.
 */
function dashboardContextFor(input: {
  driver: AgentDriver
  agent: AgentRow
  profileUserId: string
  chatId: string
  wireContent: string
  raw: unknown
}): (DashboardContextTurn & { payload?: Record<string, unknown> | null }) | null {
  if (input.raw === undefined || input.raw === null) return null
  try {
    const capabilities = input.driver.capabilities(input.agent)
    const overA2a = input.driver.id === 'a2a' && capabilities.auth === 'cinna'
    if (!capabilities.cwd && !overA2a) return null
    if (capabilities.commands === 'catalog' && commandService.matchRunCommand(input.wireContent)) return null
    const context = sanitizeDashboardContext(input.raw)
    const origin = visibleChat(input.profileUserId, input.chatId)?.originDashboardId ?? null
    if (!context || !origin || origin !== context.dashboardId) {
      logger.debug('a dashboard context was dropped', { chatId: input.chatId, valid: !!context, fromThisDashboard: !!context && !!origin && origin === context.dashboardId })
      return null
    }
    if (overA2a) {
      const payload = dashboardContextPayload(context, focusedCoreBlockId(input.profileUserId, context.dashboardId, context.focused.tileId))
      const turn = dashboardContextTracker.forTurn(input.chatId, JSON.stringify(payload), context)
      return { text: null, delivered: turn.delivered, payload: turn.text === null ? null : payload }
    }
    return dashboardContextTracker.forTurn(input.chatId, dashboardContextSection(context), context)
  } catch (error) {
    // Context, never a precondition: the turn runs without it.
    logger.warn('the dashboard context could not be built', { chatId: input.chatId, error: error instanceof Error ? error.message : String(error) })
    return null
  }
}

/** The focused tile's core block id when it is a cloud tile on this dashboard, else null (core then matches by component). */
function focusedCoreBlockId(profileUserId: string, dashboardId: string, tileId: string): string | null {
  if (!tileId) return null
  try {
    const tile = dashboardRepo.tile(profileUserId, tileId)
    if (!tile || tile.dashboardId !== dashboardId || !isCloudTileRow(tile)) return null
    return tile.coreBlockId ?? null
  } catch (error) {
    // The context still goes, without the block id (core then matches by component).
    logger.warn('the focused cloud tile could not be read', { tileId, error: error instanceof Error ? error.message : String(error) })
    return null
  }
}

/**
 * The port, telling the dashboard context the turn was delivered at the
 * engine's first answer — a word, a tool call, an ask: the engine has the
 * prompt in its session by then, even if the turn later fails or is stopped.
 */
function deliveryTap(port: StreamPort, turn: DashboardContextTurn): StreamPort {
  let delivered = false
  return {
    postMessage(event) {
      if (!delivered && (event.type === 'delta' || event.type === 'tool_use' || event.type === 'needs_input' || event.type === 'child')) {
        delivered = true
        turn.delivered()
      }
      port.postMessage(event)
    },
    close() { port.close() }
  }
}

/**
 * Whether this turn is a guided first build's, or null. Read once per turn and
 * handed to both the turn header (its guidance section) and the driver
 * (`RunInput.guidedBuild`: Codex's Plan collaboration mode), so the two never
 * disagree about one turn.
 *
 * A chat main marked guided, this turn is its root agent's, and that agent is
 * still unbuilt right now (read fresh, so Start building, Skip guidance or a
 * build the chat already did ends the guidance). Only an agent running in a
 * folder on this machine can be unbuilt.
 */
function guidedBuildOf(input: {
  driver: AgentDriver
  agent: AgentRow
  agentOwnerId: string
  profileUserId: string
  chatId: string
}): { name: string; description: string | null } | 'closed' | null {
  try {
    if (!input.driver.capabilities(input.agent).cwd) return null
    const chat = visibleChat(input.profileUserId, input.chatId)
    if (chat?.guidedBuild && chat.agentId === input.agent.id) {
      // A guided chat whose agent has since been built: `closed`, so the
      // driver can take the session out of the guided setup it was left in.
      return localAgentService.guidedBuildOpen(input.agentOwnerId, input.agent.id)
        ? { name: input.agent.name, description: input.agent.description ?? null }
        : 'closed'
    }
  } catch {
    /* no guidance rather than no header */
  }
  return null
}

function bindTurn(input: {
  toolCallBudget?: import('../agents/drivers/driver').RunInput['toolCallBudget']
  attachments?: RunSendPayload['attachments']
  nested?: { toolCallId: string }
  coordinator?: CoordinatorToolProvider
  driver: AgentDriver
  agent: AgentRow
  agentOwnerId: string
  chatId: string
  wireContent: string
  packet: string | null
  fileIds?: string[]
  messageId?: string
  queueWhenBusy?: boolean
  scheduledRunId?: string
  unattended?: boolean
  handbackEligible?: boolean
  registerSteer?: (steer: SteerFn | null) => void
  /** Wire-only turn context, in front of the catch-up packet (`RunInput.turnContext`). */
  turnHeader?: string | null
  /** A guided first build's turn (`RunInput.guidedBuild`): true while guided, false once its chat's guidance has ended. */
  guidedBuild?: boolean
  /** The dashboard context section, beside the header (`RunInput.turnContext`); wire-only. */
  dashboardContext?: string | null
  /** A cloud agent's dashboard context as A2A metadata (`RunInput.dashboardContext`), never in the text. */
  dashboardContextPayload?: Record<string, unknown>
  /** The chat's scope, for a follow-up turn the agent starts after this one. */
  runScope?: FollowUpScope
}): TurnRun {
  const { driver, agent, agentOwnerId, wireContent } = input
  return resolveCommandRunner(
    driver.capabilities(agent).commands,
    wireContent,
    agentOwnerId,
    agent.id,
    (io) =>
      (input.nested ? (owner: string, row: AgentRow, runInput: import('../agents/drivers/driver').RunInput) => runNestedAgentTurn(driver, owner, row, { ...runInput, nested: input.nested! }) : driver.run.bind(driver))(agentOwnerId, agent, {
        chatId: input.chatId,
        nested: input.nested,
        toolCallBudget: input.toolCallBudget,
        coordinator: input.coordinator,
        // What the user sent, and beside it the header and the catch-up
        // packet, which the driver places (`RunInput.turnContext`). Both are
        // wire-only by construction: the row was persisted from `wireContent`
        // alone, before this call.
        wireContent,
        turnContext: joinTurnContext(input.turnHeader ?? null, input.packet, input.dashboardContext ?? null),
        ...(input.guidedBuild !== undefined ? { guidedBuild: input.guidedBuild } : {}),
        fileIds: input.fileIds,
        ...(input.dashboardContextPayload ? { dashboardContext: input.dashboardContextPayload } : {}),
        attachments: input.attachments,
        ...(input.messageId ? { messageId: input.messageId } : {}),
        signal: io.signal,
        flush: io.flush,
        ...(input.queueWhenBusy ? { queueWhenBusy: true } : {}),
        ...(input.scheduledRunId ? { scheduledRunId: input.scheduledRunId } : {}),
        ...(input.unattended ? { unattended: true } : {}),
        ...(input.handbackEligible ? { handbackEligible: true } : {}),
        ...(input.registerSteer ? { registerSteer: input.registerSteer } : {}),
        ...(io.registerSnapshot ? { registerSnapshot: io.registerSnapshot } : {}),
        ...(input.runScope ? { runScope: input.runScope } : {}),
        onEvent: io.onEvent
      }),
    !!input.queueWhenBusy,
    input.runScope?.profileUserId
  )
}

/**
 * The agent's turn for a user row that is already saved — a send the agent
 * never received. Built as {@link runAgentTurn} builds a send, from the row
 * (its text, its files, the catch-up of what came before it), with the row's
 * id as the `messageId`, and saved and streamed by the same wrapper. No marker:
 * the turn being recovered keeps its own until it is settled.
 */
async function resendAgentTurn(port: StreamPort, input: {
  chatId: string
  profileUserId: string
  settingsUserId: string
  agentId: string
  userMessageId: string
  finish: TurnCompletion
}): Promise<void> {
  const { chatId, profileUserId, settingsUserId, agentId, userMessageId } = input
  const fail = (message: string): void => {
    logger.error(message, { chatId, agentId })
    input.finish({ state: 'failed', text: '', error: { message } })
  }
  /** The error row a resend that never streamed leaves: all the transcript keeps of the turn. */
  const saveErrorRow = (message: string): void => {
    try {
      messageRepo.saveError({ chatId, short: message })
    } catch (error) {
      logger.error('a refused resend could not save its error', { chatId, error: String(error) })
    }
  }
  /**
   * A resend that fails before it streams: the turn's rows were removed for
   * it, so the error row is what the transcript keeps of it, and the error
   * event ends the live view.
   */
  const refuse = (message: string): void => {
    saveErrorRow(message)
    port.postMessage({ type: 'error', error: message })
    fail(message)
  }
  const located = agentService.findAgent(settingsUserId, profileUserId, agentId)
  if (!located) return refuse('Agent not found or not configured')
  const vaultRefusal = vaultChatReadiness(located.row, chatId)
  if (vaultRefusal) {
    port.postMessage({ type: 'error', error: vaultRefusal.reason ?? '' })
    return fail(vaultRefusal.reason ?? 'This agent is in a vault.')
  }
  const chat = visibleChat(profileUserId, chatId)
  const messages = chatRepo.listMessages(chatId)
  const row = messages.find((message) => message.id === userMessageId)
  if (!chat || !row || row.role !== 'user') return refuse('The message to send again is no longer in the chat.')
  const { row: agent, userId: agentOwnerId } = located
  let run: ReturnType<typeof bindTurn>
  try {
    const catchUp = routingOf(chat).router !== 'direct' || chat.agentId !== agentId
    const packet = catchUp
      ? buildCatchUpPacket({
          messages: messages.filter((message) => message.sortOrder < row.sortOrder),
          agentId,
          cursorMessageId: chatAgentCursorRepo.get(chatId, agentId)?.lastMessageId ?? null,
          names: agentNames(settingsUserId, profileUserId)
        })
      : null
    const driver = driverFor(agent)
    const guidedBuild = guidedBuildOf({ driver, agent, agentOwnerId, profileUserId, chatId })
    run = bindTurn({
      driver,
      agent,
      agentOwnerId,
      chatId,
      wireContent: row.content,
      packet,
      turnHeader: turnHeaderFor({ driver, agent, agentOwnerId, profileUserId, chatId, guidedBuild: guidedBuild === 'closed' ? null : guidedBuild }),
      guidedBuild: guidedBuild === null ? undefined : guidedBuild !== 'closed',
      fileIds: row.attachments?.map((attachment) => attachment.id),
      messageId: userMessageId,
      runScope: { profileUserId, settingsUserId }
    })
  } catch (error) {
    return refuse(error instanceof Error ? error.message : String(error))
  }
  await handOff(port, () =>
    a2aStreamingService.streamToAgent({
      run,
      chatId,
      agentId,
      port,
      // A recovery's turn: its rows land without moving the chat up the list.
      touchChat: false,
      onFinished: input.finish,
      onCompleted: () => {
        const last = messageRepo.lastId(chatId)
        if (last) chatAgentCursorRepo.advance(chatId, agentId, last)
      }
    }),
    // `handOff` has posted the error event already; only the row is missing.
    (message) => {
      saveErrorRow(message)
      fail(message)
    }
  )
}

/**
 * Streaming wrappers normally own their terminal event, persistence and close.
 * An unexpected throw still gets an observed ending and job cleanup. The main
 * port suppresses events after close, so an already-ended stream is untouched.
 */
async function handOff(
  port: StreamPort,
  run: () => Promise<unknown>,
  refusal: (message: string) => void
): Promise<void> {
  try {
    await run()
  } catch (err) {
    port.postMessage({ type: 'error', error: err instanceof Error ? err.message : String(err) })
    port.close()
    refusal(err instanceof Error ? err.message : String(err))
    logger.error('a stream failed after it owned the port', {
      error: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error ? err.stack : undefined
    })
  }
}

/**
 * Display names for the transcript labels in a catch-up packet.
 *
 * Built from the merged agent list rather than looked up per row: a packet
 * names every agent that spoke in the gap, and one query is cheaper than one
 * per line. An agent whose row is gone keeps its turn in the packet under a
 * generic label — the words it said are the point, not who it was.
 */
function agentNames(settingsUserId: string, profileUserId: string): Map<string, string> {
  const names = new Map<string, string>()
  try {
    for (const agent of agentService.listMerged(settingsUserId, profileUserId)) {
      names.set(agent.id, agent.name)
    }
  } catch (err) {
    logger.warn('could not read agent names for a catch-up packet', {
      error: err instanceof Error ? err.message : String(err)
    })
  }
  return names
}
