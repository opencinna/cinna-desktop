import { ipcHandle } from './_wrap'
import { userActivation } from '../auth/activation'
import { getProfileScopeUserId, getSettingsScopeUserId } from '../auth/scope'
import { credentialsLockApi } from '../services/credentialsLock/credentialsLockApi'
import { scheduledLockMisses } from '../services/credentialsLock/scheduledLockMisses'
import type { CredentialsEnvImportPlanResult, CredentialsEnvImportResult, CredentialsLockResult, CredentialsLockStatusDto } from '../../shared/credentialsLock'

/**
 * Credentials Lock: transport only. Status, the setting (which prompts for a looser
 * one), Lock now, Unlock (which prompts), the `.env` import's plan and run, and Dismiss for the Inbox's item about a
 * scheduled run that could not unlock. Every failure is data with a code.
 * Changes are pushed on `credentials-lock:changed` with `{ agentId }`.
 */
export function registerCredentialsLockHandlers(): void {
  ipcHandle('credentials-lock:status', (_event, agentId: string): Promise<CredentialsLockStatusDto> => {
    userActivation.requireActivated()
    return credentialsLockApi.status(getSettingsScopeUserId(), agentId)
  })

  ipcHandle('credentials-lock:set', (_event, agentId: string, value: unknown): Promise<CredentialsLockResult> => {
    userActivation.requireActivated()
    return credentialsLockApi.set(getSettingsScopeUserId(), agentId, value)
  })

  ipcHandle('credentials-lock:lock-now', (_event, agentId: string): CredentialsLockResult => {
    userActivation.requireActivated()
    return credentialsLockApi.lockNow(getSettingsScopeUserId(), agentId)
  })

  ipcHandle('credentials-lock:unlock', (_event, agentId: string): Promise<CredentialsLockResult> => {
    userActivation.requireActivated()
    return credentialsLockApi.unlock(getSettingsScopeUserId(), agentId)
  })

  ipcHandle('credentials-lock:unseal', (_event, agentId: string): Promise<CredentialsLockResult> => {
    userActivation.requireActivated()
    return credentialsLockApi.unseal(getSettingsScopeUserId(), agentId)
  })

  /** What Import… would move out of `credentials/.env`, with the file's stamp to hand back. */
  ipcHandle('credentials-lock:env-import-plan', (_event, agentId: string): CredentialsEnvImportPlanResult => {
    userActivation.requireActivated()
    return credentialsLockApi.envImportPlan(getSettingsScopeUserId(), agentId)
  })

  ipcHandle('credentials-lock:env-import', (_event, agentId: string, token: unknown): Promise<CredentialsEnvImportResult> => {
    userActivation.requireActivated()
    return credentialsLockApi.envImport(getSettingsScopeUserId(), agentId, token)
  })

  /** Dismiss an Inbox item for a scheduled run that could not unlock (profile scope, like the Inbox). */
  ipcHandle('credentials-lock:dismiss-inbox', (_event, id: unknown): CredentialsLockResult => {
    userActivation.requireActivated()
    return scheduledLockMisses.dismiss(getProfileScopeUserId(), id) ? { ok: true } : { ok: false, code: 'not_found' }
  })
}
