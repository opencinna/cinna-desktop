import { Menu, type BrowserWindow, type ContextMenuParams, type MenuItemConstructorOptions } from 'electron'

/**
 * The right-click menu of a text field: Cut, Copy, Paste and Select All, each
 * greyed out when Chromium says it cannot apply (nothing selected, a read-only
 * field, an empty clipboard). Null for anything that is not editable, so the
 * rest of the page keeps no menu at all, as before.
 *
 * The items are the same Edit roles the application menu carries, so a Paste
 * here is exactly ⌘V: the page receives a real `paste` event and the
 * composer's own handlers (images, copied files, long-text chips) run.
 */
export function editContextMenuTemplate(
  params: Pick<ContextMenuParams, 'isEditable' | 'editFlags'>
): MenuItemConstructorOptions[] | null {
  if (!params.isEditable) return null
  const flags = params.editFlags
  return [
    { role: 'cut', enabled: flags.canCut },
    { role: 'copy', enabled: flags.canCopy },
    { role: 'paste', enabled: flags.canPaste },
    { type: 'separator' },
    { role: 'selectAll', enabled: flags.canSelectAll }
  ]
}

/**
 * Show the edit menu on a right-click in any editable field of `win`. A page
 * that opens its own menu calls `preventDefault()` on `contextmenu`, and then
 * Electron emits no `context-menu` event, so the app's custom menus are
 * unaffected.
 */
export function installEditContextMenu(win: BrowserWindow): void {
  win.webContents.on('context-menu', (_event, params) => {
    const template = editContextMenuTemplate(params)
    if (!template) return
    Menu.buildFromTemplate(template).popup({ window: win })
  })
}
