import { credentialHelper } from '../services/serviceCredentials/helper'
import type { ManifestStamp } from '../kit/manifestIo'
import { userActivation } from '../auth/activation'
import { ipcHandle } from './_wrap'
import { serviceCredentialService as service } from '../services/serviceCredentials/service'
import { agentAccountsService } from '../services/serviceCredentials/agentAccountsService'
import type { ServiceCredentialInput, ServiceCredentialResult } from '../../shared/serviceCredentials'
async function outcome<T>(fn: () => T | Promise<T>): Promise<ServiceCredentialResult<T>> {
  try { userActivation.requireActivated(); return { ok: true, value: await fn() } }
  catch (error) {
    const code = (error as { code?: string }).code ?? 'credential_error'
    // Service errors contain deliberate fixed copy; transport errors never include payloads.
    return { ok: false, code, message: error instanceof Error ? error.message : 'Credential operation failed.' }
  }
}
export function registerServiceCredentialHandlers(): void {
  ipcHandle('service-credentials:helper', (_, id: string) => outcome(() => credentialHelper.status(id)))
  ipcHandle('service-credentials:update-helper', (_, id: string, stamp: ManifestStamp) => outcome(() => credentialHelper.update(id, stamp)))
  ipcHandle('service-credentials:list', (_, userId: string, serverUrl: string | null) => outcome(() => service.snapshot(userId, serverUrl)))
  ipcHandle('service-credentials:save', (_, input: ServiceCredentialInput) => outcome(() => service.save(input)))
  ipcHandle('service-credentials:remove', (_, id: string) => outcome(() => service.remove(id)))
  ipcHandle('service-credentials:sync', (_, userId: string, serverUrl: string) => outcome(() => {
    if (!userId || !serverUrl) throw new Error('Open this profile’s credentials again before syncing.')
    return service.sync(userId, serverUrl)
  }))
  ipcHandle('service-credentials:attachments', (_, id: string) => outcome(() => service.attachments(id)))
  ipcHandle('service-credentials:attach-options', (_, id: string) => outcome(() => service.attachOptions(id)))
  ipcHandle('service-credentials:set-attachments', (_, id: string, group: string, refs: string[]) => outcome(() => service.setAttachments(id, group, refs)))
  ipcHandle('service-credentials:attach', (_, id: string, group: string, ref: string) => outcome(() => service.attach(id, group, ref)))
  ipcHandle('service-credentials:setup-state', (_, id: string) => outcome(() => service.setupState(id)))
  // The accounts the agent's credentials come from that cannot supply them now (the composer's warning rows).
  ipcHandle('service-credentials:unavailable-accounts', (_, id: string) => outcome(() => agentAccountsService.unavailable(id)))
  ipcHandle('service-credentials:setup-skills', (_, id: string) => outcome(() => service.autoAttachSkills(id)))
  // OAuth connect (Google, `oauth2_app`): the flow lives in main; refusals come back as `{ok: false, code}`.
  ipcHandle('service-credentials:create-oauth', (_, id: string, group: string, type: string, oauthAppId?: string | null) => outcome(() => service.createOAuth(id, group, type, oauthAppId)))
  // The account's enabled OAuth applications (New OAuth application credential, Finish setup's picker).
  ipcHandle('service-credentials:oauth-apps', (_, id: string, group?: string | null) => outcome(() => service.oauthApps(id, group)))
  // One slot's applications: Core's match for an `oauth2_app` skill or plugin slot, else the account's whole list (`matched: false`).
  ipcHandle('service-credentials:slot-oauth-apps', (_, id: string, slotKey: string) => outcome(() => service.slotOAuthApps(id, slotKey)))
  ipcHandle('service-credentials:reconnect-oauth', (_, id: string, group: string, ref: string) => outcome(() => service.reconnectOAuth(id, group, ref)))
  // Authorize one missing OAuth slot (Finish setup, the composer): main reads its type and Service URI from its own scan.
  ipcHandle('service-credentials:authorize-slot', (_, id: string, slotKey: string, oauthAppId?: string | null) => outcome(() => service.authorizeSlot(id, slotKey, oauthAppId)))
  ipcHandle('service-credentials:oauth-flow', (_, id: string) => outcome(() => service.oauthFlow(id)))
  ipcHandle('service-credentials:reopen-oauth', (_, id: string, flowId: string) => outcome(() => service.reopenOAuth(id, flowId)))
  ipcHandle('service-credentials:cancel-oauth', (_, id: string, flowId: string) => outcome(() => service.cancelOAuth(id, flowId)))
}
