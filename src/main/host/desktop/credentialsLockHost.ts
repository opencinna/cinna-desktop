/**
 * Credentials Lock on the desktop: the presence check behind `runtimeHost.presence`, and
 * the system events that lock every agent's credentials.
 *
 * macOS: `systemPreferences.promptTouchID(reason)`. It asks for user presence (Touch ID,
 * or the Mac password where there is no sensor, no enrolled finger or the lid is shut),
 * so it is used on every Mac and never gated on `canPromptTouchID()`, which is false in
 * exactly those cases. A rejection carries only text: any rejection is a refusal, and the
 * text is logged, never parsed. The prompt cannot be cancelled from here.
 *
 * Linux and Windows: a confirmation dialog in Cinna (Unlock / Cancel, Cancel the default).
 * No system check: anyone at the keyboard can confirm.
 *
 * `CINNA_CREDLOCK_FAKE=1` in an unpackaged build swaps in {@link createFakePresence}.
 */
import { app, BrowserWindow, dialog, powerMonitor, systemPreferences } from 'electron'
import type { RuntimeHost } from '../runtimeHost'
import { createLogger } from '../../logger/logger'
import { createFakePresence } from './credlockFakePresence'

const logger = createLogger('credentials-lock-host')

function systemPresence(): NonNullable<RuntimeHost['presence']> {
  return {
    method: 'system',
    async prompt(reason) {
      try {
        await systemPreferences.promptTouchID(reason)
        return true
      } catch (error) {
        logger.info('The presence prompt was not confirmed', { error: error instanceof Error ? error.message : String(error) })
        return false
      }
    }
  }
}

function inAppPresence(): NonNullable<RuntimeHost['presence']> {
  return {
    method: 'in-app',
    async prompt(reason) {
      const options = {
        type: 'question' as const,
        buttons: ['Unlock', 'Cancel'],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
        message: `${reason}.`,
        detail: 'Unlock this agent’s credentials for its unlock window?'
      }
      try {
        const owner = BrowserWindow.getFocusedWindow()
        const { response } = owner ? await dialog.showMessageBox(owner, options) : await dialog.showMessageBox(options)
        return response === 0
      } catch (error) {
        logger.warn('The unlock dialog failed', { error: error instanceof Error ? error.message : String(error) })
        return false
      }
    }
  }
}

let presence: NonNullable<RuntimeHost['presence']> | undefined

/** The desktop's presence check, made on first use (after the app is ready). */
export function desktopPresence(): NonNullable<RuntimeHost['presence']> {
  if (!presence) {
    presence = process.env['CINNA_CREDLOCK_FAKE'] === '1' && !app.isPackaged
      ? createFakePresence(() => app.getPath('userData'))
      : process.platform === 'darwin' ? systemPresence() : inAppPresence()
  }
  return presence
}

/**
 * Screen lock, sleep, fast user switch (the app losing the active session) and logout lock
 * every agent's credentials. `powerMonitor` is only available after the app is ready.
 */
export function installCredentialsLockSystemEvents(lockAll: (why: string) => void): void {
  powerMonitor.on('lock-screen', () => lockAll('screen locked'))
  powerMonitor.on('suspend', () => lockAll('sleep'))
  powerMonitor.on('user-did-resign-active', () => lockAll('user switched'))
  powerMonitor.on('shutdown', () => lockAll('logout'))
}
