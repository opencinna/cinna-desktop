/**
 * Credentials Lock as a window asks for it: the Security tab's status, Lock now and
 * Unlock. The setting itself is `localAgentService.setCredentialsLock`. Every answer is
 * data (codes as data: a thrown code never reaches the renderer).
 *
 * Core module: no Electron.
 */
import { localAgentService } from '../localAgents/localAgentService'
import { desktopStateService } from '../localAgents/desktopStateService'
import { credentialHelper } from '../serviceCredentials/helper'
import { isVaultAgent } from '../../vault/isVaultAgent'
import { credentialsLockService, credentialsScratchDir, type CredentialsLockAgent } from './credentialsLockService'
import { DEFAULT_CREDENTIALS_LOCK_AFTER_MS, type CredentialsLockResult, type CredentialsLockSetting, type CredentialsLockStatusDto } from '../../../shared/credentialsLock'

interface Located { name: string; path: string; setting: CredentialsLockSetting | null }

function locate(userId: string, agentId: string): Located | null {
  if (typeof agentId !== 'string' || isVaultAgent(agentId)) return null
  try {
    const a = localAgentService.get(userId, agentId)
    return { name: a.name || agentId, path: a.path, setting: desktopStateService.read(a.path, a.kind).credentialsLock ?? null }
  } catch { return null }
}
function lockAgent(located: Located, setting: CredentialsLockSetting): CredentialsLockAgent {
  return { name: located.name, lockAfterMs: setting.lockAfterMs, scratch: credentialsScratchDir(located.path) }
}
function helperOutdated(agentId: string): boolean {
  try { return credentialHelper.predatesBroker(agentId) } catch { return false }
}

export const credentialsLockApi = {
  status(userId: string, agentId: string): CredentialsLockStatusDto {
    const located = locate(userId, agentId)
    const live = credentialsLockService.status(agentId)
    if (!located?.setting) {
      return { enabled: false, lockAfterMs: DEFAULT_CREDENTIALS_LOCK_AFTER_MS, state: 'locked', until: null, method: live.method, pending: null,
        helperOutdated: located ? helperOutdated(agentId) : false }
    }
    return { enabled: true, lockAfterMs: located.setting.lockAfterMs, ...live, helperOutdated: helperOutdated(agentId) }
  },

  set(userId: string, agentId: string, value: unknown): Promise<CredentialsLockResult> {
    return localAgentService.setCredentialsLock(userId, agentId, value)
  },

  lockNow(userId: string, agentId: string): CredentialsLockResult {
    const located = locate(userId, agentId)
    if (!located) return { ok: false, code: isVaultAgent(agentId) ? 'vault_agent' : 'not_found' }
    if (!located.setting) return { ok: false, code: 'not_enabled' }
    credentialsLockService.lock(agentId, 'lock now')
    return { ok: true }
  },

  /** The notice's Unlock: raise the prompt for what is held, or unlock up front. */
  async unlock(userId: string, agentId: string): Promise<CredentialsLockResult> {
    const located = locate(userId, agentId)
    if (!located) return { ok: false, code: isVaultAgent(agentId) ? 'vault_agent' : 'not_found' }
    if (!located.setting) return { ok: false, code: 'not_enabled' }
    const outcome = await credentialsLockService.unlock(agentId, lockAgent(located, located.setting))
    return outcome === 'unlocked' ? { ok: true } : { ok: false, code: outcome }
  }
}
