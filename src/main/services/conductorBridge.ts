import { ConductorToolCorrelation } from './conductorToolCorrelation'
import { createHash } from 'node:crypto'
import { conductorSessionRepo } from '../db/conductorSessions'
import { applyConductorToolPolicy } from '../agents/drivers/acp/conductorToolPolicy'
import type { AgentRow } from '../db/agents'
import { visibleChat } from '../auth/chatScope'
import { chatMcpRepo } from '../db/chatMcp'
import { chatOnDemandMcpRepo } from '../db/chatOnDemandMcp'
import { agentMcpService } from './agentMcpService'
import { messageRepo } from '../db/messages'
import { mcpManager } from '../mcp/manager'
import { onMcpToolsChanged } from '../mcp/toolChanges'
import { createLogger } from '../logger/logger'
import { McpToolProvider, type ToolProvider, type ToolExecutionResult, type ToolSource } from '../llm/toolProvider'
import { buildAgentToolProviders } from './a2aAsMcpProvider'
import { taskToolCallBudgetForChat } from '../tasks/toolCallBudget'
import { ConductorMcpServer, type ConductorMcpSession, type OfferedTool } from './conductorMcpServer'
import { canConduct, conductorContext, isChatConductor } from './chatConductorService'
import { installChatSessionForgetter } from './chatSessionRelease'
import type { RunInput } from '../agents/drivers/driver'
import type { AcpLaunchPlan } from '../agents/drivers/acp/acpLaunchers'
import type { RunEvent } from '../../shared/runEvents'
import { isVaultAgent } from '../vault/isVaultAgent'

interface Binding {
  input: RunInput; pending: number; calls: number; needsInput?: boolean; handovers?: ToolProvider
  /** A folder agent's own session: `artifacts_publish` is offered while its profile's instance keeps artifacts. */
  artifacts?: { scope: NonNullable<RunInput['runScope']>; chatId: string; agentId: string }
}
interface Entry {
  chatId: string
  agent: AgentRow
  ownerId: string
  scope: NonNullable<RunInput['runScope']>
  session: ConductorMcpSession
  correlation: ConductorToolCorrelation
  binding: Binding | null
  wake(): boolean
  waiters: Set<{resolve(): void; reject(error: Error): void}>
  /**
   * Released while a turn was bound to it: out of `entries`, so the next
   * prepare builds a fresh endpoint, but still serving the running turn until
   * its lease closes, which disposes it.
   */
  retiring?: boolean
  /**
   * Serves an agent invoked as a tool inside another agent's turn (it runs on
   * the parent's chat id): only that agent's own MCP addons — no chat MCPs, no
   * coordinator controls, no handovers, no agent tools.
   */
  nested?: boolean
}
const logger = createLogger('conductor-bridge')
const server = new ConductorMcpServer((error) => logger.warn('Conductor MCP listener error', { error: String(error) }))
const entries = new Map<string, Entry>()
/**
 * Entries released mid-turn, still answering that turn. Kept reachable by
 * `refresh` and the other chat-wide fan-outs: a chat change during the turn
 * (an agent attached) must still reach the engine's live connection.
 */
const retiring = new Set<Entry>()
/**
 * How many times an entry under this key retired. The MCP server reuses a
 * session by key, so a fresh entry must ask under a key the retiring one does
 * not hold, or it would be handed the endpoint about to be disposed.
 */
const generations = new Map<string, number>()
const serverKey = (key: string): string => { const generation = generations.get(key); return generation ? `${key}#${generation}` : key }
const live = (chatId?: string): Entry[] => [...entries.values(), ...retiring].filter((entry) => chatId === undefined || entry.chatId === chatId)
const MAX_CALLS = 100
/**
 * Descriptor digests of nested sessions, by entry key. In memory: the durable
 * `conductor_sessions` row for (chat, agent) belongs to the agent's own session
 * in that chat, and a nested digest saved there would force it fresh.
 */
const nestedDigests = new Map<string, string>()
/**
 * Engine session ids of nested sessions whose engine fixes its tools at
 * creation, by entry key, beside `nestedDigests` and dropped with it. Such a
 * session holds the addons-only tool list: saved in the runtime's (chat, agent)
 * slot it would replace the agent's own session in that chat, which the next
 * direct turn would then load under a matching digest, without its transcript.
 */
const nestedSessions = new Map<string, string>()
const forgetNested = (key: string): void => { nestedDigests.delete(key); nestedSessions.delete(key) }

/**
 * The agent's own MCP addons, owned by the run's settings scope. Only a folder
 * agent can hold any: attaching checks it (`agentMcpService.attach`).
 */
function addonIds(agent: AgentRow, scope: NonNullable<RunInput['runScope']>): string[] {
  return agentMcpService.providerIds(scope.settingsUserId, agent.id)
}

function connectedMcp(ids: Iterable<string>): ToolProvider[] {
  const result: ToolProvider[] = []
  for (const id of ids) {
    const connection = mcpManager.getConnection(id)
    if (connection?.status === 'connected') result.push(new McpToolProvider(id, connection.config.name))
  }
  return result
}

export interface ConductorLease {
  freshSession?: boolean
  /**
   * The session slot this lease owns: the driver reads and saves the engine
   * session id here instead of the runtime's (chat, agent) slot. Set for a
   * nested run on an engine that fixes its tools at creation.
   */
  session?: { read(): string | null; save(sessionId: string): void }
  sessionReady?(): void
  /** The driver had to create a session: whatever digest was saved describes one that is gone. */
  sessionLost?(): void
  observe?(notification: import('@agentclientprotocol/sdk').SessionNotification): boolean
  owns?(id: string): boolean
  /**
   * Whether Cinna's MCP server offered this session the tool `toolName` (bare,
   * as served): the last `tools/list` it answered named it. A tool another
   * server happens to spell with a `cinna` prefix was never offered.
   */
  offers?(toolName: string): boolean
  /** {@link ConductorMcpSession.offered} of this lease's session. */
  offered?(toolName: string): OfferedTool | null
  /** {@link ConductorMcpSession.allow} of this lease's session. */
  allow?(tool: string, source: ToolSource | null): void
  /**
   * A finished OpenCode 2 Code Mode call that ran Cinna's tools alone is this
   * lease's, hidden behind its blocks — a chat runtime's only. The driver then
   * defers drawing any such call until it ends (`AcpMessageStream.deferCodeModeCalls`).
   */
  ownsCodeModeCalls?: boolean
  /** {@link ConductorMcpSession.toolsListings} of this lease's session. */
  toolsListings?(): number
  /** {@link ConductorMcpSession.toolsListed} of this lease's session. */
  toolsListed?(after: number, timeoutMs: number, signal?: AbortSignal): Promise<number | null>
  /**
   * A fresh session on an engine that fixes its tools for the session
   * ({@link AcpLaunchPlan.sessionToolsFixed}): the listing count taken when the
   * bridge announced this turn's tools with `tools/list_changed`, after the
   * turn's binding was set. On a process that listed this endpoint before, the
   * driver holds the first prompt until a listing after this mark, and the
   * plan's settle from it (`awaitCinnaTools`): only such a listing carries the
   * binding's tools and nothing detached since.
   */
  toolsRefreshMark?: number
  close(): void
  hasCalls(): boolean
}

async function providers(entry: Entry): Promise<ToolProvider[]> {
  // A vault agent is offered nothing from the host: no `cinna` tools, no MCP, no agents (D6).
  if (isVaultAgent(entry.agent.id)) return []
  const chat = visibleChat(entry.scope.profileUserId, entry.chatId)
  if (!chat || chat.deletedAt) return []
  if (isChatConductor(entry.agent) && conductorContext(entry.agent).toolPolicy === 'none') return []
  // The agent's own addons follow it into every session, whoever's chat it is.
  const addons = addonIds(entry.agent, entry.scope)
  if (entry.nested || (chat.agentId !== entry.agent.id && chat.router !== 'human')) return connectedMcp(addons)
  const controls = entry.binding?.input.coordinator
  const result: ToolProvider[] = controls ? [controls] : []
  if (entry.binding?.handovers) result.push(entry.binding.handovers)
  if (entry.binding?.artifacts) {
    const { artifactToolProviderFor } = await import('./artifacts/artifactAgentTools')
    const artifacts = artifactToolProviderFor(entry.binding.artifacts)
    if (artifacts) result.push(artifacts)
  }
  // User messages (D11): the folder agent's own session, while its profile's core carries messages.
  if (entry.binding?.artifacts && chat.agentId === entry.agent.id) {
    const { messageToolProviderFor } = await import('./messages/messageAgentTools')
    const messages = messageToolProviderFor(entry.binding.artifacts)
    if (messages) result.push(messages)
  }
  // Capability discovery (DD2): the folder agent's own session, always offered;
  // each call reads the chat again and refuses until the person switches it to building.
  if (entry.binding?.artifacts && chat.agentId === entry.agent.id) {
    const { capabilitiesToolProviderFor } = await import('./capabilityDiscovery')
    result.push(capabilitiesToolProviderFor({ scope: entry.scope, chatId: entry.chatId, agentId: entry.agent.id, unattended: !!entry.binding.input.unattended }))
  }
  // A chat opened from a dashboard: the folder agent's own session acts on its
  // own tiles there. Each call reads the chat and the dashboard again.
  if (entry.binding?.artifacts && chat.originDashboardId && chat.agentId === entry.agent.id) {
    const { dashboardTileToolProviderFor } = await import('./dashboards/dashboardTileAgentTools')
    result.push(dashboardTileToolProviderFor({ profileUserId: entry.scope.profileUserId, chatId: entry.chatId, agentId: entry.agent.id }))
  }
  // A guided first build's brief: the folder agent's own session, in a chat main
  // marked guided, while that agent is still unbuilt right now (read fresh).
  if (entry.binding?.artifacts && chat.guidedBuild && chat.agentId === entry.agent.id) {
    const { localAgentService } = await import('./localAgents/localAgentService')
    if (localAgentService.guidedBuildOpen(entry.ownerId, entry.agent.id)) {
      const { BuildBriefToolProvider } = await import('./localAgents/buildBriefToolProvider')
      result.push(new BuildBriefToolProvider())
    }
  }
  result.push(...connectedMcp(new Set([...chatMcpRepo.listProviderIds(entry.chatId), ...chatOnDemandMcpRepo.listProviderIds(entry.chatId), ...addons])))
  const names = new Set(result.flatMap((provider) => provider.getTools().map((tool) => tool.name)))
  if (!controls && chat.router === 'coordinator') result.push(...buildAgentToolProviders(entry.chatId, entry.scope.settingsUserId,
    entry.scope.profileUserId, names, entry.agent.id))
  return result
}

async function openBetweenTurns(entry: Entry, signal: AbortSignal): Promise<void> {
  if (entry.binding) return
  if (signal.aborted) throw new Error('The tool call was canceled.')
  await new Promise<void>((resolve, reject) => {
    const waiter = { resolve: () => { cleanup(); resolve() }, reject: (error: Error) => { cleanup(); reject(error) } }
    const abort = (): void => waiter.reject(new Error('The tool call was canceled.'))
    const cleanup = (): void => { entry.waiters.delete(waiter); signal.removeEventListener('abort', abort) }
    entry.waiters.add(waiter)
    signal.addEventListener('abort', abort, {once:true})
    if (!entry.wake()) waiter.reject(new Error('The conductor session is no longer listening.'))
  })
}

export const conductorBridge = {
  async prepare(ownerId: string, agent: AgentRow, input: RunInput, plan: AcpLaunchPlan, stop: (outcome: import('../agents/drivers/acp/acpDriver').ConductorOutcome) => void, wake: () => boolean): Promise<ConductorLease | undefined> {
    // A vault agent gets no conductor server at all, so no loopback URL reaches the vault (D6).
    if (!input.runScope || !canConduct(agent) || plan.spec.remote || isVaultAgent(agent.id)) return undefined
    const addons = addonIds(agent, input.runScope)
    // A nested run with no addons keeps running with no Cinna server at all.
    const nested = !!input.nested
    if (nested && addons.length === 0) return undefined
    if (addons.length > 0) await agentMcpService.ensureConnected(input.runScope.settingsUserId, agent.id, { signal: input.signal })
    if (!nested && isChatConductor(agent)) {
      const context = conductorContext(agent)
      Object.assign(plan, applyConductorToolPolicy(plan, context.engine, context.toolPolicy))
    }
    // Nested turns of one agent in one chat are serialized (`nestedAgentTurn`),
    // so one nested endpoint per (chat, agent) is never bound twice at once.
    const key = JSON.stringify(nested ? ['nested', input.chatId, agent.id] : [input.chatId, agent.id])
    // A nested session cannot open a turn of its own between turns: it has no
    // listener, and the parent chat's observer for this agent is not its turn.
    if (nested) wake = () => false
    let entry = entries.get(key)
    const binding: Binding = { input, pending: 0, calls: 0 }
    if (!nested && agent.source === 'folder' && agent.localPath) {
      // Every such session gets all eight `tasks_*`; `tasks_report` decides per call whether it is an executor's.
      const { DelegationToolProvider } = await import('./delegationToolProvider')
      binding.handovers = new DelegationToolProvider({ scope: input.runScope, chatId: input.chatId, agentId: agent.id })
      binding.artifacts = { scope: input.runScope, chatId: input.chatId, agentId: agent.id }
    }
    // A follow-up the engine opened between turns carries no budget of its own; the task's checkpoint still caps it.
    const budget = input.toolCallBudget ?? taskToolCallBudgetForChat(input.chatId, input.runScope.profileUserId, agent.id)
    const options = {
      conductorAgentId: agent.id,
      getProviders: () => providers(entry!),
      beforeCall: async (context: import('./conductorMcpServer').ConductorMcpCallContext) => {
        await openBetweenTurns(entry!, context.signal)
        context.toolCallId = entry!.correlation.claim(context.name, context.toolCallId, typeof context.meta?.['claudecode/toolUseId'] === 'string')
        // The call can outrun the text the engine streamed before it (a separate channel):
        // publishing its block now would put it above that text and run the text on past it.
        await entry!.correlation.sighted(context.toolCallId, undefined, context.signal)
      },
      executeTool: async (provider: ToolProvider, name: string, args: Record<string, unknown>, opts: import('../llm/toolProvider').ToolCallOptions): Promise<ToolExecutionResult> => {
        const turn = entry!.binding
        if (!turn) throw new Error('This chat has no active turn.')
        // Runner controls (progress, finish) stay callable at the task's cap; the per-turn ceiling still bounds them.
        const counted = budget && !provider.budgetExempt?.(name) ? budget : null
        if (counted ? counted.remaining <= 0 : ++turn.calls > MAX_CALLS) { stop({ budget: true }); return { content: 'The chat reached its tool-call budget. Stop and ask the user to continue.', isError: true } }
        try { counted?.consume() } catch (error) {
          stop({ budget: true })
          return { content: error instanceof Error ? error.message : 'The task reached its tool-call budget.', isError: true, budget: true }
        }
        turn.pending++
        turn.input.flush?.()
        const id = opts.toolCallId!
        const publish = (event: RunEvent): void => turn.input.onEvent?.(event)
        const presentation = provider.describeCall?.(name, args)
        const agentId = presentation?.agentId ?? provider.agentId
        publish({ type: 'tool_use', id, name, input: args, provider: presentation?.displayName ?? provider.displayName,
          providerType: agentId ? 'agent' : provider.providerType, providerAgentId: agentId })
        let result: ToolExecutionResult
        try {
          result = await provider.callTool(name, args, { ...opts, queueWhenBusy: true,
            signal: AbortSignal.any([opts.signal!, turn.input.signal]), onEvent: provider.eventSink?.(id, publish) })
        } catch (error) { result = { content: error instanceof Error ? error.message : String(error), isError: true } }
        try {
          const content = typeof result.content === 'string' ? result.content : JSON.stringify(result.content) ?? ''
          // A nested call reaches the parent's transcript inside the child's
          // block (through `publish`); a row of its own would sit top-level.
          if (!nested) messageRepo.saveToolCall({ chatId: input.chatId, content, toolCallId: id, toolName: name, toolInput: args,
            toolError: !!result.isError, toolProvider: provider.displayName, toolAgentId: agentId, parts: result.parts })
          publish(result.isError ? { type: 'tool_error', id, error: content } : { type: 'tool_result', id, result: result.content })
          if (result.budget) stop({ budget: true })
          else if (provider.providerType === 'coordinator' && result.control) stop({ control: result.control })
          // Stopping cancels the session, and with it every parallel sibling:
          // a durable question waits for them to finish before the turn ends.
          else if (result.needsInput) turn.needsInput = true
          return result
        } finally {
          turn.pending--
          if (turn.needsInput && turn.pending === 0) stop({ needsInput: true })
        }
      }
    }
    let asked = serverKey(key)
    let session = await server.ensureSession(asked, options)
    // Retired while the server started: that endpoint is the old turn's.
    while (serverKey(key) !== asked) session = await server.ensureSession(asked = serverKey(key), options)
    // Re-read: the entry seen before the awaits may have been released since.
    entry = entries.get(key)
    if (!entry) {
      entry = { chatId: input.chatId, agent, ownerId, scope: input.runScope, session, binding, wake, waiters: new Set(), correlation: new ConductorToolCorrelation((name) => entries.get(key)?.session.offers(name) === true, { ownsCodeMode: !nested && isChatConductor(agent) }), nested }
      entries.set(key, entry)
    } else { entry.binding = binding; entry.wake = wake }
    entry.agent = agent
    entry.scope = input.runScope
    for (const waiter of entry.waiters) waiter.resolve()
    plan.session = { ...plan.session, mcpServers: [...plan.session.mcpServers.filter((mcp) => mcp.name !== 'cinna'), session.descriptor] }
    const abort = (): void => session.abortCalls('The conductor stopped')
    input.signal.addEventListener('abort', abort, { once: true })
    // An engine that never re-reads its tools can only meet a new one in a new session.
    const fixedTools = plan.sessionToolsFixed ? (await providers(entry)).flatMap((provider) => provider.getTools().map((tool) => tool.name)).sort() : null
    const hash = createHash('sha256').update(JSON.stringify([session.descriptor, !nested && isChatConductor(agent) ? conductorContext(agent) : null, ...(fixedTools ? [fixedTools] : [])])).digest('hex')
    // Nested: the session is reused as before unless the engine fixes its tools
    // at creation and they (or the endpoint) changed since this agent's last
    // nested session in this chat. Nothing durable — see `nestedDigests`.
    const durable = nested ? null : { fresh: conductorSessionRepo.get(input.chatId, agent.id) !== hash }
    const freshSession = durable ? durable.fresh : !!plan.sessionToolsFixed && nestedDigests.get(key) !== hash
    // The attach-time re-list ran before this binding existed, so it lacked the
    // binding's own tools (controls, `tasks_*`, artifacts). A process that holds
    // the endpoint lists again only when told: announce the set the new
    // session's catalog must hold. Marked first, so the re-list cannot land
    // before the mark; every listing answered from here reads this binding.
    // Only an engine the driver waits on (`awaitMcpTools`) needs it: Codex
    // reads its tools at `session/new` and is not told.
    let toolsRefreshMark: number | undefined
    if (freshSession && plan.sessionToolsFixed && plan.awaitMcpTools) {
      toolsRefreshMark = session.toolsListings()
      await session.refreshTools()
    }
    return {
      freshSession,
      ...(toolsRefreshMark !== undefined ? { toolsRefreshMark } : {}),
      ...(nested && plan.sessionToolsFixed ? { session: {
        read: () => nestedSessions.get(key) ?? null,
        save: (sessionId: string) => { nestedSessions.set(key, sessionId) }
      } } : {}),
      sessionReady: () => { if (nested) nestedDigests.set(key, hash); else conductorSessionRepo.save(input.chatId, agent.id, hash) },
      sessionLost: () => { if (nested) forgetNested(key); else conductorSessionRepo.save(input.chatId, agent.id, '') },
      observe: (notification) => entry!.correlation.observe(notification),
      owns: (id) => entry!.correlation.owns(id),
      ownsCodeModeCalls: !nested && isChatConductor(agent),
      offers: (toolName) => entry!.session.offers(toolName),
      offered: (toolName) => entry!.session.offered(toolName),
      allow: (tool, source) => entry!.session.allow(tool, source),
      toolsListings: () => entry!.session.toolsListings(),
      toolsListed: (after, timeoutMs, signal) => entry!.session.toolsListed(after, timeoutMs, signal),
      hasCalls: () => binding.pending > 0,
      close: () => {
        input.signal.removeEventListener('abort', abort)
        // The engine ending/crashing cannot leave a child parked indefinitely.
        if (binding.pending > 0) abort()
        if (entry!.binding === binding) {
          // Whatever Code Mode call this turn left running will not finish in it.
          entry!.correlation.endTurn()
          entry!.binding = null
        }
        // Released during this turn: nothing else can bind it, so it goes now.
        if (entry!.retiring && !entry!.binding) {
          retiring.delete(entry!)
          void entry!.session.dispose()
        }
      }
    }
  },
  async refresh(chatId: string): Promise<void> {
    await Promise.all(live(chatId).map((entry) => entry.session.refreshTools()))
  },
  /** The agent's addons changed: every live session of it, in any chat, re-lists. */
  async refreshAgent(agentId: string): Promise<void> {
    await Promise.all(live().filter((entry) => entry.agent.id === agentId).map((entry) => entry.session.refreshTools()))
  },
  /** The follow-up a between-turn call was waiting for will not open. */
  abandonWaiters(chatId: string, agentId: string, reason: string): void {
    const entry = entries.get(JSON.stringify([chatId, agentId]))
    if (entry && !entry.binding) for (const waiter of entry.waiters) waiter.reject(new Error(`The conductor could not open a turn for this call: ${reason}.`))
  },
  abortAgent(agentId: string): void {
    for (const entry of live()) if (entry.agent.id === agentId) { entry.session.abortCalls('The conductor process exited'); for (const waiter of entry.waiters) waiter.reject(new Error('The conductor session ended.')) }
  },
  async shutdown(): Promise<void> {
    for (const entry of live()) for (const waiter of entry.waiters) waiter.reject(new Error('The app is closing.'))
    entries.clear()
    retiring.clear()
    await server.dispose()
  }
}

onMcpToolsChanged((providerId) => {
  for (const entry of live()) {
    const ids = [...chatMcpRepo.listProviderIds(entry.chatId), ...chatOnDemandMcpRepo.listProviderIds(entry.chatId), ...addonIds(entry.agent, entry.scope)]
    if (ids.includes(providerId)) void entry.session.refreshTools().catch((error) => logger.warn('Could not refresh conductor tools', { error: String(error) }))
  }
})

installChatSessionForgetter((chatId, agentId) => {
  for (const [key, entry] of entries) if (entry.chatId === chatId && (!agentId || agentId === entry.agent.id)) {
    entries.delete(key)
    forgetNested(key)
    // Waiters only park while no turn is bound (a binding resolves them), so
    // for a retiring entry this is empty; none can join while it stays bound.
    for (const waiter of entry.waiters) waiter.reject(new Error('The conductor session ended.'))
    if (entry.binding) {
      // A turn is running on this endpoint: disposing it now drops the
      // engine's tools mid-turn (ENDPOINT_NOT_FOUND on its next reconnect).
      // The lease's close() disposes it instead.
      entry.retiring = true
      retiring.add(entry)
      generations.set(key, (generations.get(key) ?? 0) + 1)
    } else void entry.session.dispose()
  }
})
