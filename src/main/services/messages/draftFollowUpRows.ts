/**
 * Writes a draft follow-up's rows (notice, transition, reply) in one
 * transaction, so a failure leaves no notice row behind. Core code, no Electron.
 */
import { getDb } from '../../db/client'
import { messageRepo } from '../../db/messages'
import type { DraftFollowUpRow } from './draftFollowUp'

export function writeFollowUpRows(chatId: string, agentId: string, rows: DraftFollowUpRow[]): string[] {
  // better-sqlite3 transactions are synchronous: the callback must not await.
  return getDb().transaction(() =>
    rows.map((row) => {
      if (row.role === 'system') return messageRepo.saveSystem({ chatId, content: row.content, parts: row.parts })
      if (row.role === 'agent_transition') return messageRepo.saveTransition({ chatId, content: row.content, sourceAgentId: agentId })
      return messageRepo.saveAssistant({ chatId, content: row.content, parts: row.parts, sourceAgentId: agentId })
    })
  )
}
