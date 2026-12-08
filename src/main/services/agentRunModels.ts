import { visibleChat } from '../auth/chatScope'
import { createLogger } from '../logger/logger'
import { agentSessionRepo, type AgentRow } from '../db/agents'
import { getCachedEngineModels } from '../engine/engineConfigSource'
import { vaultRequestedModel } from '../agents/drivers/acp/vaultLauncher'
import { vaultRefOf } from '../vault/vaultService'
import { agentService } from './agentService'
import { activeAgentSessions } from './activeAgentSessions'
import { agentTurnRegistry } from './agentTurnRegistry'
import { localAgentService } from './localAgents/localAgentService'
import { providerService } from './providerService'
import { runtimeService } from './localAgents/runtimeService'
import { activeRunsByChat } from './runExecutionState'
import { getRuntimeModelCatalog, getVaultRuntimeModelCatalog } from './runtimeModelCatalog'
import { RUNTIME_MODE_NAMES } from '../../shared/chatModeRuntime'
import { antigravityModelName, isAgentEngine, isEngineLoginId, type AgentEngine } from '../../shared/engine'
import { isWorkComplexity } from '../../shared/modelFamilies'
import { matchOfferedModel, type RuntimeModelCatalog } from '../../shared/runtimeModelCatalog'
import type { AgentActiveSession, AgentRunModel, ChatLastRun } from '../../shared/agentSessions'

/**
 * What a chat's last (or running) turn was started on beside what its agent's
 * next turn would be started on, for the Runs with panel and the composer.
 * Hub core: the renderer only words it.
 *
 * **Requested against requested.** The recorded side is the launch plan's
 * `requestedModel`; this side resolves the agent's settings with the same
 * functions the launchers do. What a session reports is never compared: it
 * mixes aliases and full ids.
 */

const logger = createLogger('agent-run-models')

interface Scope { profileUserId: string; settingsUserId: string }

/** An engine and the model asked of it; `model` undefined when it cannot be told yet (no model list read since the app started). */
interface Requested { engine: AgentEngine; model: string | null | undefined }

/** What the agent's next turn would ask for, or null for an agent with no settings of its own here. */
function currentRequest(row: AgentRow, scope: Scope): Requested | null {
  const vault = vaultRefOf(row)
  if (vault) {
    // The row's display copies: the vault itself may be locked.
    const copies = (row.driverConfig?.['vault'] ?? {}) as Record<string, unknown>
    const model = vaultRequestedModel(vault.engine, {
      model: typeof copies['model'] === 'string' ? copies['model'].trim() || null : null,
      complexity: isWorkComplexity(copies['complexity']) ? copies['complexity'] : null
    })
    return { engine: vault.engine, model }
  }
  try {
    const { runtime, kind } = localAgentService.get(scope.settingsUserId, row.id)
    const models = getCachedEngineModels()
    const resolved = runtimeService.resolve(runtime, providerService.listMerged(), models)
    // A bare folder naming no model runs on its user's own Claude settings,
    // never the desktop's floor (the Claude launcher's `usersOwnModel`).
    if (resolved.launcher === 'claude' && kind === 'bare' && resolved.modelSource === 'floor') return { engine: 'claude', model: null }
    // Only OpenCode (the one engine without a login of its own) resolves
    // through a credential's model list, and it never runs without a model: no
    // model, or a tier with no list to look it up in, is an answer still
    // missing rather than another model.
    const unread = !models.some((model) => model.providerId === resolved.credentialId)
    const unknown = !isEngineLoginId(resolved.launcher) &&
      (resolved.modelId === null || (unread && resolved.modelSource !== 'declared' && isWorkComplexity(runtime?.complexity)))
    return { engine: resolved.launcher, model: unknown ? undefined : resolved.modelId }
  } catch {
    return null
  }
}

/** The engine's own model list, for names and for aliases; OpenCode has none of this kind. */
type Catalogs = (engine: AgentEngine) => Promise<RuntimeModelCatalog>

function catalogsFor(row: AgentRow, scope: Scope): Catalogs {
  const vault = vaultRefOf(row)
  return (engine) => vault
    ? getVaultRuntimeModelCatalog(scope.profileUserId, engine, vault.vaultId)
    : getRuntimeModelCatalog(scope.profileUserId, engine)
}

/**
 * The engines whose turn sets the offered value a requested model resolves to
 * (`matchOfferedModel`), so `opus` and `claude-opus-5-5` can be one model.
 * Codex and OpenCode are handed the id as it is.
 */
const MATCHES_OFFERED: Readonly<Record<AgentEngine, boolean>> = { claude: true, antigravity: true, codex: false, opencode: false }

function sameModel(engine: AgentEngine, a: string | null, b: string | null, catalog: RuntimeModelCatalog): boolean {
  if (a === b) return true
  if (a === null || b === null || !MATCHES_OFFERED[engine] || catalog.source === 'unavailable' || catalog.standIn) return false
  const offered = catalog.models.map((model) => ({ value: model.id, name: model.name, description: model.description ?? '' }))
  const matched = matchOfferedModel(offered, a)
  return matched !== null && matched === matchOfferedModel(offered, b)
}

function nameOf({ engine, model }: Requested, catalog: RuntimeModelCatalog): string {
  if (model === undefined) return RUNTIME_MODE_NAMES[engine]
  // Claude lists its default as a model of its own.
  if (model === null || model === 'default') return `${RUNTIME_MODE_NAMES[engine]}’s default model`
  return catalog.models.find((known) => known.id === model)?.name
    ?? getCachedEngineModels().find((known) => known.id === model)?.name
    ?? antigravityModelName(model)
}

async function compare(last: { engine: AgentEngine; model: string | null }, current: Requested, catalogs: Catalogs): Promise<ChatLastRun> {
  const [lastCatalog, currentCatalog] = await Promise.all([catalogs(last.engine), catalogs(current.engine)])
  const sameEngine = last.engine === current.engine
  const differs = !sameEngine || (current.model !== undefined && !sameModel(last.engine, last.model, current.model, lastCatalog))
  let lastName = nameOf(last, lastCatalog)
  let currentName = nameOf(current, currentCatalog)
  if (differs && lastName === currentName) {
    // One name for two things: the engines tell them apart, or the ids do.
    lastName = sameEngine ? last.model ?? lastName : `${lastName} on ${RUNTIME_MODE_NAMES[last.engine]}`
    currentName = sameEngine ? current.model ?? currentName : `${currentName} on ${RUNTIME_MODE_NAMES[current.engine]}`
  }
  return {
    last: { ...last, name: lastName },
    current: { engine: current.engine, model: current.model ?? null, name: currentName } satisfies AgentRunModel,
    differs
  }
}

/** The chat's last run beside the agent's settings now, for the agent that answers in the chat. */
export async function chatLastRun(scope: Scope, chatId: string, agentId: string): Promise<{ running: boolean; lastRun: ChatLastRun | null }> {
  const chat = visibleChat(scope.profileUserId, chatId)
  const running = activeRunsByChat.has(chatId)
  const none = { running, lastRun: null }
  // A participant the user addresses is sent the catch-up, not the whole chat: nothing here is about it.
  if (!chat || chat.agentId !== agentId) return none
  const record = agentSessionRepo.getByChatAndAgent(chatId, agentId)
  if (!isAgentEngine(record?.runEngine)) return none
  const row = agentService.findAgent(scope.settingsUserId, scope.profileUserId, agentId)?.row
  const current = row ? currentRequest(row, scope) : null
  if (!row || !current) return none
  return { running, lastRun: await compare({ engine: record.runEngine, model: record.runModel }, current, catalogsFor(row, scope)) }
}

/** {@link activeAgentSessions}, each running turn with what it was started on. */
export async function describeActiveSessions(scope: Scope): Promise<AgentActiveSession[]> {
  // One folder read per agent, however many of its chats run.
  const agents = new Map<string, { row: AgentRow; current: Requested } | null>()
  const agentOf = (agentId: string): { row: AgentRow; current: Requested } | null => {
    const known = agents.get(agentId)
    if (known !== undefined) return known
    const row = agentService.findAgent(scope.settingsUserId, scope.profileUserId, agentId)?.row
    const current = row ? currentRequest(row, scope) : null
    const agent = row && current ? { row, current } : null
    agents.set(agentId, agent)
    return agent
  }
  return Promise.all(activeAgentSessions(scope.profileUserId).map(async (session) => {
    try {
      const on = agentTurnRegistry.runningOn(session.chatId, session.agentId)
      const agent = on ? agentOf(session.agentId) : null
      if (!on || !agent) return session
      const { last, differs } = await compare({ engine: on.engine, model: on.model }, agent.current, catalogsFor(agent.row, scope))
      return { ...session, runsOn: { ...last, differs, plannedAt: on.plannedAt } }
    } catch (error) {
      // Which agents run is what the warnings need; what one runs on is extra.
      logger.warn('could not tell what a running chat was started on', { chatId: session.chatId, agentId: session.agentId, error: error instanceof Error ? error.message : String(error) })
      return session
    }
  }))
}
