/**
 * The production {@link createDraftFollowUp}: the agent's answer after a
 * message draft was decided, collected into the local chat bound to the
 * draft's core session. Subscribed to `messages:draft-changed` in
 * `hub/core.ts`. Core code: no Electron here; credentials come through the
 * a2a driver's own resolution (`a2aSessionReader`).
 */
import { userActivation } from '../../auth/activation'
import { visibleChat } from '../../auth/chatScope'
import { getProfileScopeUserId, getSettingsScopeUserId } from '../../auth/scope'
import { agentSessionRepo } from '../../db/agents'
import { chatAgentCursorRepo } from '../../db/chatAgentCursors'
import { chatRepo } from '../../db/chats'
import { a2aSessionReader } from '../../agents/drivers'
import { collectTask, findUserMessage, readTask } from '../../agents/a2aTaskCollect'
import { createLogger } from '../../logger/logger'
import { a2aInputRequestOf } from '../a2aStreamingService'
import { FOLLOW_UP_BUSY_POLL_MS, FOLLOW_UP_MAX_WAIT_MS } from '../followUpTurnService'
import { inboxService } from '../inboxService'
import { activeRunsByChat } from '../runExecutionState'
import { runExecutionService } from '../runExecutionService'
import { recordTurnResult } from '../turnRecord'
import { draftsSupported } from '../../../shared/messages'
import { messagesSupport } from './messageService'
import { writeFollowUpRows } from './draftFollowUpRows'
import { createDraftFollowUp, type DraftFollowUpTimings } from './draftFollowUp'

const logger = createLogger('message-draft-follow-up')

/** Waits as a follow-up turn does; a row without its reply is read again for two minutes. Tests may shorten them. */
export const draftFollowUpTimings: DraftFollowUpTimings = {
  pollMs: FOLLOW_UP_BUSY_POLL_MS,
  maxWaitMs: FOLLOW_UP_MAX_WAIT_MS,
  replyGraceMs: 120_000,
  replyPollMs: 2_000
}

/** The profile's chat bound to core session `sessionId` (its A2A row's task id, the chat's own agent), newest first. */
function boundChat(profileId: string, sessionId: string): { chatId: string; agentId: string } | null {
  for (const row of agentSessionRepo.listByTaskId(sessionId)) {
    const chat = visibleChat(profileId, row.chatId)
    if (chat && !chat.deletedAt && chat.agentId === row.agentId) return { chatId: chat.id, agentId: row.agentId }
  }
  return null
}

export const draftFollowUp = createDraftFollowUp({
  draftsSupported: (profileId) => draftsSupported(messagesSupport.supportedNow(profileId)),
  scopeFor: (profileId) =>
    userActivation.isActivated() && getProfileScopeUserId() === profileId
      ? { profileUserId: profileId, settingsUserId: getSettingsScopeUserId() }
      : null,
  boundChat,
  chatParts: (chatId) => chatRepo.listMessages(chatId).map((row) => row.parts ?? []),
  activeRun: (chatId) => activeRunsByChat.get(chatId) ?? null,
  adopt: (scope, input, drive) => runExecutionService.adopt(scope, {
    ...input,
    observe: (ctx, event) => inboxService.recordRunEvent(ctx, event)
  }, drive),
  sessionTask: (scope, chatId, agentId, signal) => a2aSessionReader(scope, chatId, agentId, signal),
  collectTask,
  readTask: (client, taskId) => readTask(client, taskId, { transientStatusUnreachable: true }),
  findUserMessage,
  inputRequestOf: a2aInputRequestOf,
  writeRows: writeFollowUpRows,
  settleSession: (chatId, agentId, lastRowId, taskState) => {
    // The agent wrote (or was told) everything up to these rows: none goes to it again as catch-up.
    if (lastRowId) chatAgentCursorRepo.advance(chatId, agentId, lastRowId)
    if (taskState) agentSessionRepo.upsert({ chatId, agentId, contextId: null, taskId: null, taskState })
  },
  recordResult: (chatId, runId, outcome, canceled) => recordTurnResult(chatId, runId, outcome, { canceled, source: 'follow-up' }),
  timings: draftFollowUpTimings,
  log: (level, message, data) => logger[level](message, data)
})
