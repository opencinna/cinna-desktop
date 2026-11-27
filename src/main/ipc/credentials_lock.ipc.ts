import { ipcHandle } from './_wrap'
import { userActivation } from '../auth/activation'
import { getSettingsScopeUserId } from '../auth/scope'
import { credentialsLockApi } from '../services/credentialsLock/credentialsLockApi'
import type { CredentialsLockResult, CredentialsLockStatusDto } from '../../shared/credentialsLock'

/**
 * Credentials Lock: transport only. Status, the setting (which prompts for a looser
 * one), Lock now and Unlock (which prompts). Every failure is data with a code.
 * Changes are pushed on `credentials-lock:changed` with `{ agentId }`.
 */
export function registerCredentialsLockHandlers(): void {
  ipcHandle('credentials-lock:status', (_event, agentId: string): CredentialsLockStatusDto => {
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
}
