import { userActivation } from '../auth/activation'
import { externalControllerStatus, setExternalControllerRendererReady } from '../host/desktop/externalController'
import type { ExternalControllerStatus } from '../../shared/externalController/link'
import { ipcHandle } from './_wrap'

/** The experimental external controller API: status only. Links arrive as posted ports, not invokes. */
export function registerExternalControllerHandlers(): void {
  ipcHandle('external-controller:status', (): ExternalControllerStatus => {
    userActivation.requireActivated()
    return externalControllerStatus()
  })
  // The renderer's onLink subscription went live or away: gates loopback sockets.
  ipcHandle('external-controller:ready', (event, ready: unknown): void => {
    setExternalControllerRendererReady(event.sender.id, ready === true)
  })
}
