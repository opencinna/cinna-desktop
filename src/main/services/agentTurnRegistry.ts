import { agentSessionRepo } from '../db/agents'
import type { AgentRow } from '../db/agents'
import { publishEvent } from '../host/events'
import { createLogger } from '../logger/logger'
import { AGENT_SESSIONS_CHANGED_CHANNEL, type AgentSessionWait } from '../../shared/agentSessions'
import type { AgentEngine } from '../../shared/engine'

/**
 * What each running root turn of a folder or vault agent was started on, and
 * whether it is still waiting for the agent's one process. Hub core, process
 * memory; the one durable thing is the record written as a prompt goes out
 * (`agentSessionRepo.recordRun`), which is what a chat's last run is compared by.
 *
 * Fed by the ACP driver (`AcpDriverDeps.turnModels`), read by
 * `activeAgentSessions` and `agentRunModels`.
 */

const logger = createLogger('agent-turns')

export interface TurnModelStart {
  agent: AgentRow
  chatId: string
  engine: AgentEngine
  /** The model the turn's plan asks for; null: the engine's default. */
  model: string | null
  /** A turn the agent started on its own, on the live session: it sends no prompt, so nothing is recorded. */
  followUp: boolean
}

/** The driver's end of one turn. No method throws. */
export interface TurnModelHandle {
  /** Why the turn waits for the process, null once it does not. */
  waiting(reason: AgentSessionWait['reason'] | null): void
  /** The prompt is on the wire. */
  sent(): void
  end(): void
}

/** A wait shorter than this is a process swap nobody needs to read about. */
export const WAIT_SHOWN_AFTER_MS = 500

interface LiveTurn {
  agentId: string
  engine: AgentEngine
  model: string | null
  plannedAt: number
  sent: boolean
  wait: AgentSessionWait['reason'] | null
  /** `wait` has lasted {@link WAIT_SHOWN_AFTER_MS}. */
  waitShown: boolean
  timer: ReturnType<typeof setTimeout> | null
}

/** One root turn per chat. */
const live = new Map<string, LiveTurn>()
/** When the settings of the chat's last prompted turn were read: what a follow-up on its session runs on. */
const lastPlannedAt = new Map<string, number>()

function changed(chatId: string): void {
  publishEvent(AGENT_SESSIONS_CHANGED_CHANNEL, { chatId })
}

export const agentTurnRegistry = {
  begin({ agent, chatId, engine, model, followUp }: TurnModelStart): TurnModelHandle {
    const key = `${chatId}\n${agent.id}`
    const turn: LiveTurn = {
      agentId: agent.id, engine, model, sent: followUp, wait: null, waitShown: false, timer: null,
      plannedAt: followUp ? lastPlannedAt.get(key) ?? Date.now() : Date.now()
    }
    live.set(chatId, turn)
    if (followUp) changed(chatId)
    const clearWait = (): void => {
      if (turn.timer) clearTimeout(turn.timer)
      turn.timer = null
      turn.wait = null
      if (!turn.waitShown) return
      turn.waitShown = false
      changed(chatId)
    }
    return {
      waiting(reason) {
        if (reason === null) { clearWait(); return }
        if (live.get(chatId) !== turn || turn.sent) return
        const before = turn.wait
        turn.wait = reason
        if (turn.waitShown && before !== reason) changed(chatId)
        if (turn.timer || turn.waitShown) return
        turn.timer = setTimeout(() => {
          turn.timer = null
          turn.waitShown = true
          changed(chatId)
        }, WAIT_SHOWN_AFTER_MS)
        turn.timer.unref?.()
      },
      sent() {
        if (turn.sent) return
        clearWait()
        turn.sent = true
        lastPlannedAt.set(key, turn.plannedAt)
        try {
          agentSessionRepo.recordRun({ chatId, agentId: agent.id, engine, model })
        } catch (error) {
          // Only what the composer says about the chat's last run is lost.
          logger.warn('could not record what a turn was started on', { chatId, agentId: agent.id, error: error instanceof Error ? error.message : String(error) })
        }
        changed(chatId)
      },
      end() {
        clearWait()
        // The run closing is what the windows hear (`activeAgentSessions`).
        if (live.get(chatId) === turn) live.delete(chatId)
      }
    }
  },

  /** What the chat's running turn of `agentId` was started on, once its prompt went out. */
  runningOn(chatId: string, agentId: string): { engine: AgentEngine; model: string | null; plannedAt: number } | null {
    const turn = live.get(chatId)
    return turn?.sent && turn.agentId === agentId ? { engine: turn.engine, model: turn.model, plannedAt: turn.plannedAt } : null
  },

  /** Why the chat's turn waits for the agent's process, once that has lasted long enough to show. */
  waitOf(chatId: string): AgentSessionWait['reason'] | null {
    const turn = live.get(chatId)
    return turn?.waitShown ? turn.wait : null
  },

  /** The chat has a turn of `agentId` that is not itself waiting for the process. */
  holdsProcess(chatId: string, agentId: string): boolean {
    const turn = live.get(chatId)
    return !!turn && turn.agentId === agentId && turn.wait === null
  }
}
