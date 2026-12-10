import { userActivation } from '../auth/activation'
import { getProfileScopeUserId } from '../auth/scope'
import { appSettingsRepo } from '../db/appSettings'
import { liveSessionsService } from '../services/liveSessionsService'
import { getMainWindow } from '../index'
import { ipcHandle } from './_wrap'
import { EMPTY_LIVE_SESSIONS, LIVE_SESSIONS_CHANGED_CHANNEL, type LiveSessionsSnapshot } from '../../shared/liveSessions'

/** Only the external controller shows these, so nothing is read or sent while its API is off. */
const enabled = (): boolean => appSettingsRepo.get('experimentalControllerApi') === true

export function registerLiveSessionsHandlers(): void {
  /** Who the last push was for, and what it said: the same again is not sent. */
  let sent = ''
  liveSessionsService.onChange(() => {
    if (!userActivation.isActivated() || !enabled()) {
      sent = ''
      return
    }
    const win = getMainWindow()
    if (!win || win.isDestroyed()) return
    const userId = getProfileScopeUserId()
    const snapshot = liveSessionsService.snapshot(userId)
    const next = JSON.stringify([userId, snapshot])
    if (next === sent) return
    sent = next
    win.webContents.send(LIVE_SESSIONS_CHANGED_CHANNEL, snapshot)
  })

  ipcHandle('liveSessions:get', (): LiveSessionsSnapshot => {
    userActivation.requireActivated()
    return enabled() ? liveSessionsService.snapshot(getProfileScopeUserId()) : EMPTY_LIVE_SESSIONS
  })

  ipcHandle('liveSessions:refreshPlan', async (): Promise<void> => {
    userActivation.requireActivated()
    if (enabled()) await liveSessionsService.refreshPlan(getProfileScopeUserId())
  })
}
