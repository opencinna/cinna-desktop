import { nanoid } from 'nanoid'
import { runExecutionService, type RunHandle, type RunOutcome, type RunScope } from './runExecutionService'
import { activeRunsByChat } from './runExecutionState'
import { taskRunnersByChat } from './taskRunnerState'
import { handingOffChats } from './taskOperationState'
import { installTaskRunnerHooks } from './taskRunnerBridge'
import { forgetSentCommand, rememberCommandOf } from '../db/sentCommands'
import { taskHandoffRepo } from '../db/taskHandoffs'
import { stopSettlesOwnedWork } from './chatOwnedWork'
import { settleRefusedStart } from './interruptedTurnService'
import { chatOwnerFor, ownerOfVisible, visibleChat } from '../auth/chatScope'
import { createLogger } from '../logger/logger'
import type { RunQueueItem, RunQueueTakenItem, RunQueueView, RunSendPayload, RunStartResult } from '../../shared/ipcPayloads'
import type { MessageAttachment } from '../../shared/attachments'

const logger = createLogger('run-queue')

type StartOptions = Parameters<typeof runExecutionService.start>[2]
/**
 * The options a start from this queue runs with, built for the payload that is
 * actually sent. A drain sends several messages as one, and the Inbox resume
 * must see that text rather than the first message's. Throwing refuses the
 * start: a drain then holds its items instead of losing them.
 */
export type QueueStartOptions = (payload: RunSendPayload) => StartOptions

/** Told the chat and its queue as it now stands, after every change. */
export type QueueListener = (chatId: string, view: RunQueueView) => void

/** A queued message, with the agent resolved to answer it when it was queued (main-only). */
interface QueuedEntry extends RunQueueItem {
  addressedAgentId: string | null
  /** What the dashboard panel showed when it was queued; wire-only, never in the queue's view. */
  dashboardContext?: RunSendPayload['dashboardContext']
}

interface ChatQueue {
  chatId: string
  items: QueuedEntry[]
  /** A turn ended without finishing; nothing is sent until the user takes the items back. */
  held: boolean
  scope: RunScope
  options: QueueStartOptions
  /**
   * Messages were handed to the running turn and its answer has not come back.
   * They are in neither `items` nor the view, and nothing is sent past them.
   */
  flushing: boolean
  /** A turn that ended while a flush waited for its answer, applied once it has one. */
  endedDuringFlush: RunOutcome | null
  /** Starts the bound on the waiting flush once its turn has ended; set only while a flush waits. */
  startFlushGrace: (() => void) | null
  /**
   * The user asked to send now, or typed a reply to the question the turn
   * waited on: the running turn was stopped for the queue,
   * so its `canceled` ending drains instead of holding. Consumed by the next
   * ending (whatever its state) or by the drain that starts.
   */
  sendNowRequested: boolean
}

/** Stops that must not carry the next message along with them. */
const HOLDING_STATES: ReadonlySet<RunOutcome['state']> = new Set(['canceled', 'failed', 'budget'])

/**
 * How long a flush still waits for the turn's answer once that turn has ended.
 *
 * Nothing is bounded while the turn runs: its driver settles every steer before
 * the turn finishes, or gives up on it. But a hand-over nobody ever answers
 * would leave the chat flushing for good — every later message only
 * queued — until a restart. So once the turn has ended the wait is bounded, and
 * a flush that runs out counts as refused: the messages go back to the head of
 * the queue and drain, or hold, as the turn's ending says.
 */
export const RUN_QUEUE_FLUSH_GRACE_MS = 3_000

export interface RunQueueServiceOptions {
  /** Override {@link RUN_QUEUE_FLUSH_GRACE_MS}. Tests only. */
  flushGraceMs?: number
}

function viewOf(queue: ChatQueue | undefined): RunQueueView {
  return {
    items: (queue?.items ?? []).map(({ id, content, createdAt, attachments }) => (
      attachments?.length ? { id, content, createdAt, attachments } : { id, content, createdAt })),
    held: !!queue?.held
  }
}

/**
 * Messages a user sent while a turn was running, per chat.
 *
 * Main owns them for the same reason it owns the turn: the view that sent one
 * may be gone by the time the turn ends. Process-local by design — a queued
 * message is a moment's intent, and a restart that replayed it into a chat the
 * user has since moved on from would be worse than losing it.
 */
export function createRunQueueService(serviceOptions: RunQueueServiceOptions = {}) {
  const flushGraceMs = serviceOptions.flushGraceMs ?? RUN_QUEUE_FLUSH_GRACE_MS
  const queues = new Map<string, ChatQueue>()
  const watched = new WeakSet<RunHandle>()
  const listeners = new Set<QueueListener>()
  const keyOf = (userId: string, chatId: string): string => JSON.stringify([userId, chatId])
  // A queue is the chat's, so it is keyed by the chat's owner — the default
  // profile for a chat shared across profiles — while `scope` keeps the
  // profile that sends, for the agent lookup and the task rows of the turn.
  const chatKey = (scope: RunScope, chatId: string): string => keyOf(chatOwnerFor(scope.profileUserId, chatId), chatId)

  const announce = (key: string): void => {
    const [, chatId] = JSON.parse(key) as [string, string]
    const view = viewOf(queues.get(key))
    for (const listener of listeners) {
      try { listener(chatId, view) } catch (error) {
        logger.warn('a queue listener failed', { chatId, error: String(error) })
      }
    }
  }

  /** A message with files waits for the turn to end: a steer carries text only. */
  const hasFiles = (item: RunQueueItem): boolean => !!item.attachments?.length
  /**
   * A message the drain must deliver: files, or a dashboard panel's context —
   * a steer carries text only, and would drop either.
   */
  const waitsForDrain = (item: QueuedEntry): boolean => hasFiles(item) || !!item.dashboardContext

  /**
   * A slash command goes as a message of its own, never joined to the ones
   * beside it: joined after one it would not lead the text and reach no engine
   * as a command, and joined before one the next message would become its
   * arguments (a plugin command's `$ARGUMENTS`) or slip past a launcher's
   * refusal of the bare command (Antigravity's `/logout`).
   */
  const standsAlone = (item: QueuedEntry): boolean => item.content.trimStart().startsWith('/')

  /** How many items from the head go as one message: the run for `address`, cut at a slash command. */
  const batchLength = (items: QueuedEntry[], address: string | null | undefined, joins: (item: QueuedEntry) => boolean): number => {
    if (standsAlone(items[0])) return 1
    let count = 1
    while (count < items.length && items[count].addressedAgentId === address && !standsAlone(items[count]) && joins(items[count])) count++
    return count
  }

  const forget = (key: string, queue: ChatQueue): void => {
    if (!queue.items.length && !queue.flushing && queues.get(key) === queue) queues.delete(key)
  }

  /**
   * Send what is queued once nothing is running in the chat: the leading run
   * of messages for the same agent, as one message. Messages for someone else
   * wait for that turn to end, so each goes to the agent it was addressed to.
   */
  const settle = (key: string): void => {
    const queue = queues.get(key)
    // A flush in flight settles the queue itself once the turn has answered.
    if (!queue || !queue.items.length || queue.held || queue.flushing) return
    const active = activeRunsByChat.get(queue.chatId)
    if (active) {
      watch(key, active)
      return
    }
    const address = queue.items[0].addressedAgentId
    const count = batchLength(queue.items, address, () => true)
    const items = queue.items.splice(0, count)
    queue.sendNowRequested = false
    // Joined over the non-empty texts only, so a files-only message adds no
    // stray separator; its files ride along in order.
    const attachments: MessageAttachment[] = items.flatMap((item) => item.attachments ?? [])
    // The latest dashboard context among them: what the user saw last.
    const dashboardContext = [...items].reverse().find((item) => item.dashboardContext)?.dashboardContext
    // A batch joins texts, so none of them is the row's text any more.
    if (items.length > 1) for (const item of items) forgetSentCommand(queue.chatId, item.content)
    const payload: RunSendPayload = {
      chatId: queue.chatId,
      content: items.map((item) => item.content).filter((content) => content.trim()).join('\n\n'),
      ...(attachments.length ? { attachments } : {}),
      ...(dashboardContext ? { dashboardContext } : {}),
      addressedAgentId: address
    }
    // Announced **before** the start, whose user row reaches the renderer on
    // its own channel: a view that learns the row landed before it learns the
    // message left the queue shows the message twice.
    forget(key, queue)
    announce(key)
    try {
      const handle = runExecutionService.start(queue.scope, payload, queue.options(payload))
      if (queue.items.length) watch(key, handle)
    } catch (error) {
      // Back where they were, and held: the user sees them in the composer
      // rather than a queue that silently never sends.
      queue.items.unshift(...items)
      queue.held = true
      queues.set(key, queue)
      logger.warn('queued messages could not be sent', { chatId: queue.chatId, count: items.length, error: String(error) })
      announce(key)
    }
  }

  const ended = (key: string, outcome: RunOutcome): void => {
    const queue = queues.get(key)
    if (queue?.flushing) {
      // Whether the flushed messages are back in the queue is not known yet,
      // and from here on the wait for that answer is bounded.
      queue.endedDuringFlush = outcome
      queue.startFlushGrace?.()
      return
    }
    // A send now is for the turn it stopped: never for a later one's ending.
    const sendNow = !!queue?.sendNowRequested
    if (queue) queue.sendNowRequested = false
    if (!queue || !queue.items.length) return
    if (HOLDING_STATES.has(outcome.state) && !(sendNow && outcome.state === 'canceled')) {
      if (!queue.held) {
        queue.held = true
        announce(key)
      }
      return
    }
    settle(key)
  }

  /**
   * Hand what is queued to the running turn once it can take a message again —
   * for an ACP turn, when its last tool call has ended. The leading run of
   * messages for that turn's agent goes as one message, as a drain would send
   * it; messages for someone else wait for the turn to end. A steer carries
   * text only, so the run stops before the first message with files or a
   * dashboard context, and one at the head is not handed over at all: it
   * leaves when the turn ends.
   */
  const flush = (key: string): void => {
    const queue = queues.get(key)
    if (!queue || !queue.items.length || queue.held || queue.flushing) return
    const active = activeRunsByChat.get(queue.chatId)
    const address = active?.agentId
    if (!active || !address || !active.steerable || queue.items[0].addressedAgentId !== address) return
    if (waitsForDrain(queue.items[0])) {
      if (queue.items[0].dashboardContext) logger.debug('a queued message with dashboard context waits for the turn to end', { chatId: queue.chatId })
      return
    }
    const count = batchLength(queue.items, address, (item) => !waitsForDrain(item))
    const items = queue.items.splice(0, count)
    queue.flushing = true
    // Announced **before** the steer, as a drain announces before its start:
    // the live user message reaches the renderer on its own channel, and a
    // view that sees it before the message leaves the queue shows it twice.
    announce(key)
    void deliverFlush(key, queue, active, items)
  }

  const deliverFlush = async (key: string, queue: ChatQueue, active: RunHandle, items: QueuedEntry[]): Promise<void> => {
    const handedOver = (async (): Promise<Awaited<ReturnType<RunHandle['steer']>>> => {
      try { return await active.steer(items.map((item) => item.content).join('\n\n')) } catch (error) {
        logger.warn('queued messages could not be handed to the running turn', { chatId: queue.chatId, error: String(error) })
        return 'unavailable'
      }
    })()
    let timer: ReturnType<typeof setTimeout> | undefined
    const givenUp = new Promise<'givenUp'>((resolve) => {
      queue.startFlushGrace = () => {
        timer = setTimeout(() => resolve('givenUp'), flushGraceMs)
        timer.unref?.()
      }
    })
    const answer = await Promise.race([handedOver, givenUp])
    clearTimeout(timer)
    queue.startFlushGrace = null
    const delivered = answer === 'givenUp' ? 'unavailable' : answer
    if (answer === 'givenUp') {
      logger.warn('the turn ended without answering a hand-over of queued messages; they are back in the queue', { chatId: queue.chatId, count: items.length })
      void handedOver.then((late) => {
        if (late === 'unavailable') return
        // Nothing to undo: the agent has the text, and the queue may send it again.
        logger.warn('a hand-over given up on was taken after all; the message may reach the agent twice', { chatId: queue.chatId, count: items.length })
      })
    }
    queue.flushing = false
    const outcome = queue.endedDuringFlush
    queue.endedDuringFlush = null
    if (queues.get(key) !== queue) {
      // Cleared while the turn was asked: the chat or the profile is gone.
      if (delivered === 'unavailable') logger.warn('queued messages were dropped with their cleared queue', { chatId: queue.chatId, count: items.length })
      return
    }
    if (delivered === 'unavailable') {
      // Back at the head, in order, ahead of anything queued meanwhile. Not
      // flushed again from here: a turn that said no while still offering
      // would be asked in a loop. They go again when the turn offers delivery
      // anew, or on the next send, which ends by trying a flush.
      queue.items.unshift(...items)
      announce(key)
    } else {
      if (delivered === 'saved') {
        // No reply carries `saved` to a view here, and no signal makes one
        // read the chat again: the row shows on the chat's next read.
        logger.warn('queued messages were saved as a row of their own after the turn’s rows', { chatId: queue.chatId, count: items.length })
      }
      forget(key, queue)
    }
    if (outcome) ended(key, outcome)
    else if (delivered !== 'unavailable') flush(key)
  }

  const watch = (key: string, handle: RunHandle): void => {
    if (watched.has(handle)) return
    watched.add(handle)
    handle.onSteerable(() => flush(key))
    // `completed` never rejects, and resolves after the run has left `activeRunsByChat`.
    void handle.completed.then((outcome) => ended(key, outcome))
  }

  /** Stop the running turn so that its `canceled` ending drains the queue instead of holding it. */
  const stopForQueue = (key: string, queue: ChatQueue, active: RunHandle): void => {
    queue.sendNowRequested = true
    // Its ending must reach `ended`, which settles the queue.
    watch(key, active)
    active.cancel()
  }

  return {
    /**
     * Start a turn, or hand the message to the one already running.
     *
     * A chat a task runner owns, or one with a handoff pending, is never queued
     * into: `start` refuses it in its own words. A message goes into the
     * running turn only when that turn's agent is the one it would go to, and
     * only when nothing is already queued ahead of it — nor being handed to
     * the turn from the queue, which counts as queued until the turn answers.
     *
     * A turn waiting on a question is stopped for a message to its own
     * answerer: the user replied in words instead of picking an answer.
     * Queued, that reply would wait for the very question it replies to. Not
     * where a stop would settle work that is waited on elsewhere
     * (`stopSettlesOwnedWork`), nor for a prompt pressed on a dashboard tile.
     */
    async submit(scope: RunScope, payload: RunSendPayload, options: QueueStartOptions): Promise<RunStartResult> {
      const { chatId } = payload
      // One read: the chat decides the queue's key (its owner) and, below,
      // whether it may be queued into at all.
      const visible = visibleChat(scope.profileUserId, chatId)
      const key = keyOf(visible ? ownerOfVisible(scope.profileUserId, visible) : scope.profileUserId, chatId)
      const active = activeRunsByChat.get(chatId)
      if ((!active && !queues.get(key)?.flushing) || taskRunnersByChat.has(chatId) || handingOffChats.has(chatId) ||
        taskHandoffRepo.unresolvedForChat(scope.profileUserId, chatId)) {
        try {
          return { kind: 'started', runId: runExecutionService.start(scope, payload, options(payload)).id }
        } catch (error) {
          // Refused before any turn began, so no turn result will end the
          // chat's job run — one a re-run reopened, say. Settled here unless
          // something else owns the chat.
          settleRefusedStart(scope.profileUserId, chatId, error instanceof Error ? error.message : String(error))
          throw error
        }
      }
      const chat = visible
      if (!chat) throw new Error('Chat not found')
      const attachments = payload.attachments?.length ? payload.attachments : undefined
      if (!payload.content.trim() && !attachments) throw new Error('Type a message to send while the turn runs.')

      // Remembered once, here: a steer saves the row with the turn, a queued
      // message's row is saved by the drain (which carries no command).
      payload = rememberCommandOf(payload)
      const target = runExecutionService.answererOf(chat, payload)
      const forRunningTurn = target.kind === 'agent' && !!active?.agentId && target.agentId === active.agentId
      // Read before any steer is asked: a question that opens later is one the
      // user had not seen when they sent this.
      const repliesToQuestion = forRunningTurn && !!active?.askingQuestion && !payload.keepQuestion &&
        !stopSettlesOwnedWork(scope.profileUserId, chatId)
      const aheadOfIt = !!queues.get(key)?.items.length || !!queues.get(key)?.flushing
      // A steer takes text only: a message with files or a dashboard panel's
      // context is queued for the drain, which delivers them.
      const steered = !!active && !repliesToQuestion && forRunningTurn && !aheadOfIt && !attachments && !payload.dashboardContext
      if (active && forRunningTurn && !aheadOfIt && !attachments && payload.dashboardContext) {
        logger.debug('a message with dashboard context is queued for the drain instead of steered', { chatId })
      }
      if (active && steered) {
        let delivered: Awaited<ReturnType<RunHandle['steer']>> = 'unavailable'
        try { delivered = await active.steer(payload.content) } catch (error) {
          logger.warn('a steer failed; queueing instead', { chatId, error: String(error) })
        }
        if (delivered === 'injected') return { kind: 'injected' }
        // Saved as a row of its own once the turn had ended: a view that has
        // already read the chat must read it again to show the message.
        if (delivered === 'saved') return { kind: 'injected', saved: true }
      }

      const queue = queues.get(key) ?? { chatId, items: [], held: false, scope, options, flushing: false, endedDuringFlush: null, startFlushGrace: null, sendNowRequested: false }
      queues.set(key, queue)
      queue.scope = scope
      queue.options = options
      const item: QueuedEntry = {
        id: nanoid(),
        content: payload.content,
        createdAt: Date.now(),
        ...(attachments ? { attachments } : {}),
        ...(payload.dashboardContext ? { dashboardContext: payload.dashboardContext } : {}),
        // Who answers is settled now, not at the drain: an unaddressed message
        // follows the last addressed one, and by the time it drains that can be
        // a message queued after it.
        addressedAgentId: target.kind === 'agent' ? target.agentId : payload.addressedAgentId ?? null
      }
      queue.items.push(item)
      announce(key)
      if (active && repliesToQuestion && !queue.held) {
        stopForQueue(key, queue, active)
        return { kind: 'queued', queuedId: item.id }
      }
      // The turn may have ended while the steer was being asked.
      settle(key)
      // Or it can take messages again already — including when this message
      // was just refused because a tool call was running and that call ended
      // while the steer was asked: the re-offer then found the queue empty.
      // A turn still refusing is not steerable, so this asks nothing of it.
      flush(key)
      return { kind: 'queued', queuedId: item.id }
    },

    list(scope: RunScope, chatId: string): RunQueueView {
      return viewOf(queues.get(chatKey(scope, chatId)))
    },

    /** Every queued message's text and files, in order; the queue is empty afterwards. */
    take(scope: RunScope, chatId: string): RunQueueTakenItem[] {
      const key = chatKey(scope, chatId)
      const queue = queues.get(key)
      if (!queue) return []
      queues.delete(key)
      for (const item of queue.items) forgetSentCommand(chatId, item.content)
      if (queue.items.length) announce(key)
      return queue.items.map((item) => (item.attachments?.length ? { content: item.content, attachments: item.attachments } : { content: item.content }))
    },

    remove(scope: RunScope, chatId: string, id: string): boolean {
      const key = chatKey(scope, chatId)
      const queue = queues.get(key)
      const index = queue?.items.findIndex((item) => item.id === id) ?? -1
      if (!queue || index < 0) return false
      const [removed] = queue.items.splice(index, 1)
      forgetSentCommand(chatId, removed.content)
      if (!queue.items.length) queue.sendNowRequested = false
      forget(key, queue)
      announce(key)
      return true
    },

    /**
     * Stop the chat's running turn and drain the queue from its head — the
     * message asked for, and any queued ahead of it — instead of holding it.
     * False when the message is no longer queued, or the queue is held.
     *
     * Never a steer: whenever the turn can take a message, `flush` has
     * already handed it every one it could, so what is still queued waits
     * for the turn to end. A turn that fails or runs out of budget on its way
     * out still holds the queue.
     */
    sendNow(scope: RunScope, chatId: string, id: string): boolean {
      const key = chatKey(scope, chatId)
      const queue = queues.get(key)
      if (!queue || queue.held || !queue.items.some((item) => item.id === id)) return false
      const active = activeRunsByChat.get(chatId)
      if (active) {
        stopForQueue(key, queue, active)
      } else {
        queue.sendNowRequested = true
        // Nothing to stop; a flush in flight settles the queue once answered.
        if (!queue.flushing) settle(key)
      }
      return true
    },

    /**
     * Replace a queued message's text. False when it is no longer queued (sent,
     * removed or taken back); empty text is refused unless the message carries files.
     */
    edit(scope: RunScope, chatId: string, id: string, content: string): boolean {
      if (typeof content !== 'string') throw new Error('A queued message cannot be empty.')
      const key = chatKey(scope, chatId)
      const item = queues.get(key)?.items.find((entry) => entry.id === id)
      if (!content.trim() && !(item && hasFiles(item))) throw new Error('A queued message cannot be empty.')
      if (!item) return false
      forgetSentCommand(chatId, item.content)
      item.content = content
      announce(key)
      return true
    },

    /**
     * Drop a chat's queue — the chat is gone. By chat id alone: the queue is
     * keyed by the chat's owner, which for a shared chat is not the profile
     * deleting it, and a hard-deleted chat no longer says who owned it.
     */
    clear(_profileUserId: string, chatId: string): void {
      for (const key of [...queues.keys()]) {
        if ((JSON.parse(key) as [string, string])[1] !== chatId) continue
        queues.delete(key)
        announce(key)
      }
    },

    /**
     * Drop every queue a profile holds — the profile is gone. That is its own
     * chats' queues and what it queued into a shared chat, which is keyed by
     * the default profile but would still send as this one.
     */
    clearProfile(profileUserId: string): void {
      const prefix = JSON.stringify([profileUserId]).slice(0, -1) + ','
      for (const [key, queue] of [...queues.entries()]) {
        if (!key.startsWith(prefix) && queue.scope.profileUserId !== profileUserId) continue
        queues.delete(key)
        announce(key)
      }
    },

    onChange(listener: QueueListener): () => void {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    }
  }
}

export const runQueueService = createRunQueueService()

// A deleted chat (moved to the trash or removed for good) or profile takes its
// queue with it. Delete refuses a chat with a turn running, so what is left
// then is a held queue nobody can reach any more.
installTaskRunnerHooks({
  answer: () => null,
  taskChanged: () => {},
  chatRemoved: (userId, chatId) => runQueueService.clear(userId, chatId),
  profileRemoved: (userId) => runQueueService.clearProfile(userId)
}, 'run-queue')
