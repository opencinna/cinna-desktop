import { userActivation } from '../auth/activation'
import { getProfileScopeUserId, getSettingsScopeUserId } from '../auth/scope'
import { capabilityService } from '../services/capabilityDiscovery'
import type { CapabilityScope } from '../services/capabilityDiscovery/service'
import {
  CAPABILITIES_IPC,
  type CapabilityActionResult,
  type CapabilityProposalDto,
  type CapabilitySimpleResult,
  type CapabilityTrustedSourceDto
} from '../../shared/capabilityDiscovery'
import { ipcHandle } from './_wrap'

const str = (value: unknown): string => (typeof value === 'string' ? value.slice(0, 200) : '')
const field = (input: unknown, key: string): unknown =>
  input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>)[key] : undefined

/** The active profile reads its own proposals and chats; folder agents and policy live in the settings scope. */
function scope(): CapabilityScope {
  userActivation.requireActivated()
  return { profileUserId: getProfileScopeUserId(), settingsUserId: getSettingsScopeUserId() }
}

/**
 * Capability discovery (`src/shared/capabilityDiscovery.ts`): a chat's
 * proposals, the card's actions, the chat's building flag and the trusted
 * auto-install sources. Thin: the activation gate, the scope, only ids and
 * the two enum values crossing; the service checks the chat is visible to the
 * profile. Every answer — refusals included — is data.
 */
export function registerCapabilityDiscoveryHandlers(): void {
  ipcHandle(CAPABILITIES_IPC.list, (_event, input?: unknown): CapabilityProposalDto[] => capabilityService.list(scope(), str(field(input, 'chatId'))))

  ipcHandle(CAPABILITIES_IPC.install, (_event, input?: unknown): Promise<CapabilityActionResult> => {
    const remember = field(input, 'rememberSource')
    return capabilityService.install(scope(), str(field(input, 'proposalId')), remember === 'agent' || remember === 'user' ? remember : undefined)
  })

  ipcHandle(CAPABILITIES_IPC.dismiss, (_event, input?: unknown): Promise<CapabilityActionResult> => capabilityService.dismiss(scope(), str(field(input, 'proposalId'))))
  ipcHandle(CAPABILITIES_IPC.retry, (_event, input?: unknown): Promise<CapabilityActionResult> => capabilityService.retry(scope(), str(field(input, 'proposalId'))))
  ipcHandle(CAPABILITIES_IPC.skipSignin, (_event, input?: unknown): Promise<CapabilityActionResult> => capabilityService.skipSignin(scope(), str(field(input, 'proposalId'))))
  ipcHandle(CAPABILITIES_IPC.signin, (_event, input?: unknown): Promise<CapabilityActionResult> =>
    capabilityService.signin(scope(), str(field(input, 'proposalId')), typeof field(input, 'slot') === 'string' ? (field(input, 'slot') as string).slice(0, 1000) : '')
  )
  ipcHandle(CAPABILITIES_IPC.undo, (_event, input?: unknown): Promise<CapabilityActionResult> => capabilityService.undo(scope(), str(field(input, 'proposalId'))))

  ipcHandle(CAPABILITIES_IPC.switchToBuilding, (_event, input?: unknown): Promise<CapabilitySimpleResult> => capabilityService.switchToBuilding(scope(), str(field(input, 'chatId'))))
  ipcHandle(CAPABILITIES_IPC.buildingMode, (_event, input?: unknown): boolean => capabilityService.buildingMode(scope(), str(field(input, 'chatId'))))

  ipcHandle(CAPABILITIES_IPC.trustedSources, (): Promise<CapabilityTrustedSourceDto[]> => capabilityService.trustedSources(scope()))
  ipcHandle(CAPABILITIES_IPC.revokeTrustedSource, (_event, input?: unknown): Promise<CapabilitySimpleResult> => capabilityService.revokeTrustedSource(scope(), str(field(input, 'id'))))
}
