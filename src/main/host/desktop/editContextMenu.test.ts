import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ Menu: {} }))

import { editContextMenuTemplate } from './editContextMenu'

const allFlags = {
  canUndo: false,
  canRedo: false,
  canCut: true,
  canCopy: true,
  canPaste: true,
  canDelete: true,
  canSelectAll: true,
  canEditRichly: false
}

describe('editContextMenuTemplate', () => {
  it('offers no menu outside an editable field', () => {
    expect(editContextMenuTemplate({ isEditable: false, editFlags: allFlags })).toBeNull()
  })

  it('lists Cut, Copy, Paste and Select All in a text field', () => {
    const template = editContextMenuTemplate({ isEditable: true, editFlags: allFlags })
    expect(template?.map((item) => item.role ?? item.type)).toEqual(['cut', 'copy', 'paste', 'separator', 'selectAll'])
    expect(template?.filter((item) => item.role).every((item) => item.enabled)).toBe(true)
  })

  it('disables what Chromium says cannot apply', () => {
    const template = editContextMenuTemplate({
      isEditable: true,
      editFlags: { ...allFlags, canCut: false, canCopy: false, canPaste: false }
    })
    const enabled = Object.fromEntries(
      (template ?? []).filter((item) => item.role).map((item) => [item.role, item.enabled])
    )
    expect(enabled).toEqual({ cut: false, copy: false, paste: false, selectAll: true })
  })
})
