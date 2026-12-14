import { useEffect } from 'react'

/**
 * Escape closes an open `usePopover` menu, and only the menu: it is stopped
 * on `document`, before a dialog's window listener (`useDialogChrome`) would
 * take it as Escape for the whole dialog, as `ContextMenu` does. Focus goes
 * back to the trigger, so the next Escape is the dialog's.
 */
export function useMenuEscape(open: boolean, close: () => void, triggerRef?: React.RefObject<HTMLElement | null>): void {
  useEffect(() => {
    if (!open) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.isComposing) return
      event.preventDefault()
      event.stopPropagation()
      close()
      triggerRef?.current?.focus({ preventScroll: true })
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open, close, triggerRef])
}
