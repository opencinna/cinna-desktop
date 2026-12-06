/**
 * Capability discovery as the app runs it: {@link createCapabilityService}
 * over the app's own services, the tool provider `conductorBridge` offers a
 * folder agent's own session, and {@link installCapabilityDiscovery}, which
 * `hub/core.ts` calls once at start.
 *
 * Core service — no Electron. Platform work goes through the services it
 * calls (the system browser through `serviceCredentialService` and the host's
 * `shell.openExternal`, the renderer through `publishEvent`).
 */

import { reloadPicksUpNewAddons } from '../../agents/drivers/sessionAddons'
import { acpProcessPool } from '../../agents/drivers/acp/acpPool'
import { visibleChat } from '../../auth/chatScope'
import { userActivation } from '../../auth/activation'
import { getProfileScopeUserId, getSettingsScopeUserId } from '../../auth/scope'
import { capabilityProposalRepo } from '../../db/capabilityProposals'
import { chatRepo } from '../../db/chats'
import { conductorSessionRepo } from '../../db/conductorSessions'
import { messageRepo } from '../../db/messages'
import { mcpProviderRepo } from '../../db/mcpProviders'
import { userRepo } from '../../db/users'
import { onPublishedEvent, publishEvent } from '../../host/events'
import { runtimeHost } from '../../host/runtimeHost'
import { createLogger } from '../../logger/logger'
import { mcpManager } from '../../mcp/manager'
import { onMcpToolsChanged } from '../../mcp/toolChanges'
import { isVaultAgent } from '../../vault/isVaultAgent'
import { SERVICE_CREDENTIALS_CHANGED } from '../../../shared/serviceCredentials'
import { effectiveEngine } from '../../../shared/engine'
import { addonDirectory } from '../addonDirectory'
import { addonPolicies } from '../addonDirectory/policy'
import { catalogService } from '../catalogService'
import { cinnaSend } from '../cinna-http'
import { inboxService } from '../inboxService'
import { localAgentService } from '../localAgents/localAgentService'
import { defaultEngineService } from '../localAgents/defaultEngineService'
import { mcpService } from '../mcpService'
import { runExecutionService } from '../runExecutionService'
import { onRunClosed } from '../runExecutionState'
import { serviceCredentialService } from '../serviceCredentials/service'
import { CapabilitiesToolProvider } from './toolProvider'
import { createCapabilityService, type CapabilityScope, type CapabilitySession } from './service'

const logger = createLogger('capability-discovery')

/** A core call that never answers must not hold a capability tool call (and the agent's turn) open. */
const CORE_CALL_TIMEOUT_MS = 20_000
function withinCoreTimeout<T>(call: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`core did not answer within ${CORE_CALL_TIMEOUT_MS / 1000} s`)), CORE_CALL_TIMEOUT_MS)
    call.then(
      (value) => { clearTimeout(timer); resolve(value) },
      (err) => { clearTimeout(timer); reject(err) }
    )
  })
}

function folderAgent(settingsUserId: string, agentId: string): { name: string; engine: string } | null {
  if (isVaultAgent(agentId)) return null
  try {
    const agent = localAgentService.get(settingsUserId, agentId)
    return { name: agent.name, engine: effectiveEngine(agent.runtime, defaultEngineService.current()) }
  } catch {
    return null
  }
}

export const capabilityService = createCapabilityService({
  now: () => Date.now(),
  proposals: capabilityProposalRepo,
  chat: (profileUserId, chatId) => {
    const chat = visibleChat(profileUserId, chatId)
    if (!chat || chat.deletedAt) return null
    return { id: chat.id, userId: chat.userId, agentId: chat.agentId, buildingMode: chat.buildingMode }
  },
  setBuilding: (ownerUserId, chatId) => chatRepo.setBuildingMode(ownerUserId, chatId),
  offersTools: (settingsUserId, agentId) => folderAgent(settingsUserId, agentId) !== null,
  agentName: (settingsUserId, agentId) => folderAgent(settingsUserId, agentId)?.name ?? null,
  policy: (settingsUserId) => addonPolicies.get(settingsUserId),
  isCinnaProfile: (profileUserId) => {
    const user = userRepo.get(profileUserId)
    return !!user && user.type === 'cinna_user' && !!user.cinnaServerUrl
  },
  coreGet: async (profileUserId, path) => {
    const answer = await withinCoreTimeout(cinnaSend(profileUserId, path, { method: 'GET' }))
    return { status: answer.status, body: answer.body }
  },
  coreSend: async (profileUserId, method, path, json) => {
    const answer = await withinCoreTimeout(cinnaSend(profileUserId, path, { method, ...(json === undefined ? {} : { json }) }))
    return { status: answer.status, body: answer.body }
  },
  directory: addonDirectory,
  findMcpByRef: (settingsUserId, ref) => mcpProviderRepo.findByRegistryRef(settingsUserId, ref)?.id ?? null,
  credentialSetup: (agentId) => serviceCredentialService.setupState(agentId),
  authorizeSlot: (agentId, slotKey, oauthAppId) => serviceCredentialService.authorizeSlot(agentId, slotKey, oauthAppId),
  signinWaiting: (agentId, slotKey) => {
    const flow = serviceCredentialService.oauthFlow(agentId)
    return !!flow && flow.slot === slotKey && flow.state === 'waiting'
  },
  reopenSignin: async (agentId, slotKey) => {
    const flow = serviceCredentialService.oauthFlow(agentId)
    if (!flow || flow.slot !== slotKey || flow.state !== 'waiting') return false
    await serviceCredentialService.reopenOAuth(agentId, flow.id)
    return true
  },
  connectMcp: (settingsUserId, mcpProviderId) => mcpService.connect(settingsUserId, mcpProviderId),
  mcpConnected: (mcpProviderId) => mcpManager.getConnection(mcpProviderId)?.status === 'connected',
  isRunning: (chatId) => runExecutionService.isRunning(chatId),
  onRunClosed: (listener) => onRunClosed((chatId) => listener(chatId)),
  startContinuation: async (scope, chatId, content, parts) => {
    const handle = runExecutionService.start(scope, { chatId, content }, {
      inputOrigin: 'cinna',
      systemParts: parts,
      queueWhenBusy: true,
      observe: (ctx, event) => inboxService.recordRunEvent(ctx, event)
    })
    await handle.accepted
  },
  saveStatusLine: (chatId, content, parts) => {
    messageRepo.saveSystem({ chatId, content, parts })
  },
  prepareNextTurn: (settingsUserId, agentId, chatId) => {
    // The process goes once its turns end: the next one starts with the agent's
    // pins as they are now (Claude's plugins, OpenCode's skills paths, the prompt's skill list).
    acpProcessPool.retire(agentId)
    // Claude reloads a session into the new process with its plugins and skills
    // read again. The others fix a session's skill list (Codex's and Antigravity's
    // are in its instructions, OpenCode's in its system prompt): a fresh session,
    // with the transcript replayed, is what carries the new ones.
    // Every chat of the agent, not only this one: the others resume with the old list too.
    const engine = folderAgent(settingsUserId, agentId)?.engine
    if (!engine || !reloadPicksUpNewAddons(engine)) {
      conductorSessionRepo.save(chatId, agentId, '')
      conductorSessionRepo.clearAgent(agentId)
    }
  },
  publish: (channel, payload) => publishEvent(channel, payload, 'all'),
  currentScope: (): CapabilityScope | null =>
    userActivation.isActivated() ? { profileUserId: getProfileScopeUserId(), settingsUserId: getSettingsScopeUserId() } : null,
  log: (level, message, fields) => logger[level](message, fields ?? {}),
  openExternal: (url) => runtimeHost.shell.openExternal(url),
  quickInstallAgent: async (profileUserId, bundleId) => {
    // The install's id is the new agent's id.
    const installed = await catalogService.quickInstall(profileUserId, bundleId)
    return { agentId: installed.installId, agentName: installed.agentName }
  }
})

/** The agent's capability tools for one folder agent's own session in one chat. */
export function capabilitiesToolProviderFor(session: CapabilitySession): CapabilitiesToolProvider {
  return new CapabilitiesToolProvider(session, capabilityService)
}

let installed = false

/**
 * Once per process, from `hub/core.ts`: installs the last app was running are
 * failed, and proposals waiting on a sign-in follow credential and connector
 * changes.
 */
export function installCapabilityDiscovery(): void {
  if (installed) return
  installed = true
  try {
    const count = capabilityService.recoverInterrupted()
    if (count > 0) logger.info('installs interrupted by the last quit marked failed', { count })
  } catch (err) {
    logger.warn('could not read interrupted capability installs', { error: err instanceof Error ? err.message : String(err) })
  }
  try {
    capabilityService.postPendingContinuations()
  } catch (err) {
    logger.warn('could not post pending capability continuations', { error: err instanceof Error ? err.message : String(err) })
  }
  onPublishedEvent(SERVICE_CREDENTIALS_CHANGED, () => capabilityService.credentialsChanged())
  onMcpToolsChanged((providerId) => capabilityService.mcpChanged(providerId))
}
