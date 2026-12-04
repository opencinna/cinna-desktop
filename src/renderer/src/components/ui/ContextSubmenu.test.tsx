import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ContextMenu } from './ContextMenu'
import { ContextSubmenuItem, SUBMENU_DELAY_MS, SUBMENU_OVERLAP_PX, submenuPosition } from './ContextSubmenu'

/** The cascading submenu: where it opens, how the keyboard and the pointer open and close it, and that it is part of its menu. */

describe('submenuPosition', () => {
  const viewport = { width: 1000, height: 800 }
  const parent = { left: 100, right: 300, top: 50 }

  it('opens to the right of the menu, lapping its edge, its top at the item’s', () => {
    expect(submenuPosition({ top: 120 }, parent, { width: 240, height: 200 }, viewport)).toEqual({ left: 300 - SUBMENU_OVERLAP_PX, top: 120, side: 'right' })
  })

  it('flips to the left, lapping the same, when the right has no room', () => {
    const near = { left: 700, right: 900, top: 50 }
    expect(submenuPosition({ top: 120 }, near, { width: 240, height: 200 }, viewport)).toEqual({ left: 700 - 240 + SUBMENU_OVERLAP_PX, top: 120, side: 'left' })
  })

  it('is kept inside the window vertically', () => {
    expect(submenuPosition({ top: 700 }, parent, { width: 240, height: 200 }, viewport).top).toBe(800 - 200 - 8)
    expect(submenuPosition({ top: -20 }, parent, { width: 240, height: 200 }, viewport).top).toBe(8)
  })
})

describe('ContextSubmenuItem', () => {
  afterEach(() => vi.useRealTimers())

  function renderMenu(onClose = vi.fn(), onPick = vi.fn()): { onClose: ReturnType<typeof vi.fn>; onPick: ReturnType<typeof vi.fn> } {
    render(
      <ContextMenu x={10} y={10} anchor={null} label="Parent" onClose={onClose}>
        <button type="button" role="menuitem">First</button>
        <ContextSubmenuItem label="More things" trigger="More">
          <button type="button" role="menuitem" onClick={onPick}>Inner one</button>
          <button type="button" role="menuitem">Inner two</button>
        </ContextSubmenuItem>
        <button type="button" role="menuitem">Last</button>
      </ContextMenu>
    )
    return { onClose, onPick }
  }
  const item = (): HTMLElement => within(screen.getByRole('menu', { name: 'Parent' })).getByRole('menuitem', { name: 'More' })
  const submenu = (): HTMLElement | null => screen.queryByRole('menu', { name: 'More things' })

  it('opens beside the menu on ArrowRight with focus on its first item; ArrowLeft and Escape close it alone, focus back on the item', () => {
    const { onClose } = renderMenu()
    expect(item().getAttribute('aria-haspopup')).toBe('menu')
    expect(item().getAttribute('aria-expanded')).toBe('false')
    fireEvent.keyDown(item(), { key: 'ArrowRight' })
    expect(submenu()).toBeTruthy()
    expect(item().getAttribute('aria-expanded')).toBe('true')
    expect(document.activeElement).toBe(within(submenu()!).getByRole('menuitem', { name: 'Inner one' }))
    // Its arrows move inside it, not in the parent.
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(within(submenu()!).getByRole('menuitem', { name: 'Inner two' }))
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowLeft' })
    expect(submenu()).toBeNull()
    expect(document.activeElement).toBe(item())

    fireEvent.keyDown(item(), { key: 'Enter' })
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(submenu()).toBeNull()
    expect(document.activeElement).toBe(item())
    expect(onClose).not.toHaveBeenCalled()
    // Escape in the parent closes everything.
    fireEvent.keyDown(item(), { key: 'Escape' })
    expect(onClose).toHaveBeenCalled()
  })

  it('is part of its menu: a press inside it is not outside, a press outside closes the menu', () => {
    const { onClose, onPick } = renderMenu()
    fireEvent.click(item())
    const inner = within(submenu()!).getByRole('menuitem', { name: 'Inner one' })
    fireEvent.pointerDown(inner)
    fireEvent.click(inner)
    expect(onPick).toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    fireEvent.pointerDown(document.body)
    expect(onClose).toHaveBeenCalled()
  })

  it('opens on a rest over the item, and closes on a rest over another item of the menu', () => {
    vi.useFakeTimers()
    renderMenu()
    fireEvent.pointerEnter(item())
    expect(submenu()).toBeNull()
    act(() => { vi.advanceTimersByTime(SUBMENU_DELAY_MS) })
    expect(submenu()).toBeTruthy()
    // Passing over another item on the way does not close it if the pointer reaches the submenu in time.
    const last = within(screen.getByRole('menu', { name: 'Parent' })).getByRole('menuitem', { name: 'Last' })
    fireEvent.pointerOver(last)
    fireEvent.pointerEnter(submenu()!)
    act(() => { vi.advanceTimersByTime(SUBMENU_DELAY_MS) })
    expect(submenu()).toBeTruthy()
    fireEvent.pointerOver(last)
    act(() => { vi.advanceTimersByTime(SUBMENU_DELAY_MS) })
    expect(submenu()).toBeNull()
  })
})
