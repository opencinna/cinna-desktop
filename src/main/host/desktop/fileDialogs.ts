/**
 * The desktop's `runtimeHost.dialogs`: native open and save dialogs over the focused window, for
 * Credentials Lock's Replace… of a Secret file and Save a copy…. Core asks through the host and
 * reads or writes the file itself; this module only answers a path.
 *
 * `CINNA_CREDLOCK_FAKE=1` in an unpackaged build answers from `<userData>/credlock-fake.json`
 * instead (`{"openFile": "<path>" | null, "saveFile": "<path>" | null}`, read on every dialog;
 * missing is a cancel), so an E2E never meets a native dialog.
 */
import { app, BrowserWindow, dialog } from 'electron'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { RuntimeHost } from '../runtimeHost'
import { createLogger } from '../../logger/logger'
import { CREDLOCK_FAKE_ANSWER_FILE } from './credlockFakePresence'

const logger = createLogger('file-dialogs')

function fakeAnswer(key: 'openFile' | 'saveFile'): string | null {
  try {
    const value = (JSON.parse(readFileSync(join(app.getPath('userData'), CREDLOCK_FAKE_ANSWER_FILE), 'utf8')) as Record<string, unknown>)[key]
    return typeof value === 'string' && value ? value : null
  } catch { return null }
}

export function desktopFileDialogs(): NonNullable<RuntimeHost['dialogs']> {
  const fake = process.env['CINNA_CREDLOCK_FAKE'] === '1' && !app.isPackaged
  return {
    async openFile({ title }) {
      if (fake) return fakeAnswer('openFile')
      try {
        const owner = BrowserWindow.getFocusedWindow()
        const options = { title, properties: ['openFile' as const] }
        const picked = owner ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options)
        return picked.canceled || picked.filePaths.length === 0 ? null : picked.filePaths[0]
      } catch (error) {
        logger.warn('The open dialog failed', { error: error instanceof Error ? error.message : String(error) })
        return null
      }
    },
    async saveFile({ title, defaultName }) {
      if (fake) return fakeAnswer('saveFile')
      try {
        const owner = BrowserWindow.getFocusedWindow()
        const options = { title, defaultPath: join(app.getPath('downloads'), defaultName) }
        const picked = owner ? await dialog.showSaveDialog(owner, options) : await dialog.showSaveDialog(options)
        return picked.canceled || !picked.filePath ? null : picked.filePath
      } catch (error) {
        logger.warn('The save dialog failed', { error: error instanceof Error ? error.message : String(error) })
        return null
      }
    }
  }
}
