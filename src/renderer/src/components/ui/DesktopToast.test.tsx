import { act, fireEvent, render, screen } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { showUndoToast, UNDO_TOAST_MS, useToastStore } from '../../stores/toast.store'
import { DesktopToast } from './DesktopToast'

beforeEach(() => useToastStore.setState({ toast: null }))
afterEach(() => vi.useRealTimers())

describe('an undo toast', () => {
  it('lasts at least five seconds, longer while the pointer is on it', () => {
    vi.useFakeTimers()
    expect(UNDO_TOAST_MS).toBeGreaterThanOrEqual(5000)
    showUndoToast('Archived “a”.', async () => {})
    render(createElement(DesktopToast))
    act(() => { vi.advanceTimersByTime(UNDO_TOAST_MS - 100) })
    fireEvent.mouseEnter(screen.getByTestId('desktop-toast'))
    act(() => { vi.advanceTimersByTime(30_000) })
    expect(screen.queryByTestId('desktop-toast')).not.toBeNull()
    fireEvent.mouseLeave(screen.getByTestId('desktop-toast'))
    act(() => { vi.advanceTimersByTime(150) })
    expect(screen.queryByTestId('desktop-toast')).toBeNull()
  })

  it('runs Undo and closes once it lands', async () => {
    const undo = vi.fn(async () => {})
    showUndoToast('Archived “a”.', undo)
    render(createElement(DesktopToast))
    expect(screen.getByTestId('toast-action').textContent).toBe('Undo')
    await act(async () => { fireEvent.click(screen.getByTestId('toast-action')) })
    expect(undo).toHaveBeenCalledOnce()
    expect(screen.queryByTestId('desktop-toast')).toBeNull()
  })

  it('says why when Undo fails even after a newer toast took its place', async () => {
    let fail: (err: Error) => void = () => {}
    showUndoToast('Archived “a”.', () => new Promise<void>((_, reject) => { fail = reject }))
    render(createElement(DesktopToast))
    fireEvent.click(screen.getByTestId('toast-action'))
    act(() => { showUndoToast('Archived “b”.', async () => {}) })
    await act(async () => { fail(new Error('core is down')) })
    expect(screen.getByRole('alert').textContent).toContain('core is down')
  })

  it('says why when Undo fails', async () => {
    showUndoToast('Archived “a”.', async () => { throw new Error('core is down') })
    render(createElement(DesktopToast))
    await act(async () => { fireEvent.click(screen.getByTestId('toast-action')) })
    expect(screen.getByRole('alert').textContent).toContain('core is down')
  })
})
