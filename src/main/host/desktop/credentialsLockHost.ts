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
 *
 * Phase 2 (sealed storage) runs through the vault helper's session, not here: this module
 * only turns it on where it can apply ({@link installCredentialsSealing}). Where the helper
 * answers `credentials.availability` ok, the helper raises the read's prompt instead of
 * `promptTouchID`; everywhere else the presence below is used as it was.
 */
import { app, BrowserWindow, dialog, powerMonitor, systemPreferences } from 'electron'
import type { RuntimeHost } from '../runtimeHost'
import { createLogger } from '../../logger/logger'
import { createFakePresence } from './credlockFakePresence'
import { credentialsSealing } from '../../services/credentialsLock/sealing'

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

/**
 * Phase 2 on Apple silicon macOS, unless the E2E hook (`CINNA_CREDLOCK_FAKE=1`, unpackaged) is
 * on: that keeps the fake presence and never touches the helper. Whether the helper can seal
 * here (macOS 15+, a trusted parent, a Secure Enclave) is asked on first use, not now.
 */
export function installCredentialsSealing(): void {
  if (process.env['CINNA_CREDLOCK_FAKE'] === '1' && !app.isPackaged) return
  if (process.platform !== 'darwin' || process.arch !== 'arm64') return
  credentialsSealing.enable()
}
