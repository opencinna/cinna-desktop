import { useId, type ReactNode } from 'react'
import { CONTEXT_MENU_ITEM } from './ContextMenu'
import { SwitchTrack } from './SwitchTrack'

/**
 * An on/off setting inside a menu: the label, and the app's switch at the
 * right edge, scaled to the row. The whole row is the control
 * (`role="menuitemcheckbox"`, so the menus' arrow-key navigation reaches it).
 *
 * This is the one way to show a boolean in a menu: not a check mark (which
 * reads as "the current pick"), and not a Fixed / On Hover radio pair (which
 * reads as two checkboxes switching each other off). Check marks stay for
 * genuine multi-choice radio groups, such as the microphone list.
 *
 * Toggling does not close the menu, so the user sees the switch move; the
 * caller closes it when the toggle makes the menu meaningless (hiding the
 * very button the menu belongs to).
 */
export function MenuSwitchItem({
  label,
  checked,
  onToggle,
  description,
  icon,
  status,
  disabled = false,
  className = CONTEXT_MENU_ITEM
}: {
  label: string
  checked: boolean
  onToggle: () => void
  /** A second, muted line under the label: what "on" means, when the label alone cannot say it. */
  description?: ReactNode
  /** A leading glyph, as the menu's other items carry (an addon's kind). Decorative. */
  icon?: ReactNode
  /**
   * A status glyph before the switch (a connector that is not connected), and
   * its sentence, read as part of the row's description: the row is named by
   * its label alone, so a glyph inside it would not be heard.
   */
  status?: { glyph: ReactNode; label: string }
  disabled?: boolean
  /** The row's classes; defaults to the shared menu row with a keyboard focus mark. */
  className?: string
}): React.JSX.Element {
  const descriptionId = useId()
  const statusId = useId()
  const describedBy = [description ? descriptionId : null, status ? statusId : null].filter(Boolean).join(' ')
  return (
    <button
      type="button"
      role="menuitemcheckbox"
      aria-checked={checked}
      // Named by the label alone; the description is read as a description.
      aria-label={label}
      aria-describedby={describedBy || undefined}
      disabled={disabled}
      className={className}
      onClick={onToggle}
    >
      {icon}
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate">{label}</span>
        {description && (
          <span id={descriptionId} className="text-[10px] leading-snug text-[var(--color-text-muted)]">
            {description}
          </span>
        )}
      </span>
      {status && (
        <>
          <span aria-hidden className="inline-flex shrink-0">{status.glyph}</span>
          <span id={statusId} className="sr-only">{status.label}</span>
        </>
      )}
      <SwitchTrack checked={checked} size="sm" />
    </button>
  )
}
