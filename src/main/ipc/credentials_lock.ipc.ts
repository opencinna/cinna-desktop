import { ipcHandle } from './_wrap'
import { userActivation } from '../auth/activation'
import { getProfileScopeUserId, getSettingsScopeUserId } from '../auth/scope'
import { credentialsLockApi } from '../services/credentialsLock/credentialsLockApi'
import { scheduledLockMisses } from '../services/credentialsLock/scheduledLockMisses'
import type { CredentialsLockOnPreviewResult, CredentialsLockResult, CredentialsLockStatusDto, CredentialsProtectedResult, CredentialsRevealResult } from '../../shared/credentialsLock'

/**
 * Credentials Lock: transport only. Status, the setting (which prompts for a looser
 * one), Lock now, Unlock (which prompts), Unseal, the Protected values list (Replace,
 * Reveal — which prompts —, Remove; for a Secret file Replace… and Save a copy…, whose dialogs
 * main opens), Dismiss for the auto-protection notice, what turning
 * the lock on would move, and Dismiss for the Inbox's item about a scheduled run that could
 * not unlock. Every failure is data with a code.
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

  /** The agent's protected records: names, types and field names, never a value. */
  ipcHandle('credentials-lock:protected', (_event, agentId: string): CredentialsProtectedResult => {
    userActivation.requireActivated()
    return credentialsLockApi.protectedList(getSettingsScopeUserId(), agentId)
  })

  /** Replace…: write-only, merged over the stored fields. No presence check. */
  ipcHandle('credentials-lock:replace', (_event, agentId: string, ref: unknown, values: unknown): Promise<CredentialsLockResult> => {
    userActivation.requireActivated()
    return credentialsLockApi.replace(getSettingsScopeUserId(), agentId, ref, values)
  })

  /** Reveal: presence first; the only path a value reaches a window. */
  ipcHandle('credentials-lock:reveal', (_event, agentId: string, ref: unknown): Promise<CredentialsRevealResult> => {
    userActivation.requireActivated()
    return credentialsLockApi.reveal(getSettingsScopeUserId(), agentId, ref)
  })

  /** Replace… for a Secret file: main's open dialog, then the chosen file replaces the content. No presence check. */
  ipcHandle('credentials-lock:replace-file', (_event, agentId: string, ref: unknown): Promise<CredentialsLockResult> => {
    userActivation.requireActivated()
    return credentialsLockApi.replaceFile(getSettingsScopeUserId(), agentId, ref)
  })

  /** Save a copy… of a Secret file: presence, then main's save dialog; the bytes never reach the window. */
  ipcHandle('credentials-lock:save-copy', (_event, agentId: string, ref: unknown): Promise<CredentialsLockResult> => {
    userActivation.requireActivated()
    return credentialsLockApi.saveCopy(getSettingsScopeUserId(), agentId, ref)
  })

  /** Remove: detach from this agent; the record goes when no other agent attaches it. */
  ipcHandle('credentials-lock:remove', (_event, agentId: string, ref: unknown): Promise<CredentialsLockResult> => {
    userActivation.requireActivated()
    return credentialsLockApi.remove(getSettingsScopeUserId(), agentId, ref)
  })

  /** Dismiss the composer's notice of an automatic protection. */
  ipcHandle('credentials-lock:dismiss-protected', (_event, agentId: string, id: unknown): CredentialsLockResult => {
    userActivation.requireActivated()
    return credentialsLockApi.dismissProtected(getSettingsScopeUserId(), agentId, id)
  })

  /** What turning the lock on would move into Cinna (P3's confirmation); works with the lock off. */
  ipcHandle('credentials-lock:lock-on-preview', (_event, agentId: string): Promise<CredentialsLockOnPreviewResult> => {
    userActivation.requireActivated()
    return credentialsLockApi.lockOnPreview(getSettingsScopeUserId(), agentId)
  })

  /** Dismiss an Inbox item for a scheduled run that could not unlock (profile scope, like the Inbox). */
  ipcHandle('credentials-lock:dismiss-inbox', (_event, id: unknown): CredentialsLockResult => {
    userActivation.requireActivated()
    return scheduledLockMisses.dismiss(getProfileScopeUserId(), id) ? { ok: true } : { ok: false, code: 'not_found' }
  })
}
