import { useEffect, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { AlertTriangle, CheckCircle2, Circle, HelpCircle, RefreshCw } from 'lucide-react'
import { usePopover } from '../ui/usePopover'
import { switchThumbClass, switchTrackClass } from '../ui/SwitchTrack'

/**
 * The shell a Settings tab is built from.
 *
 * Local Agents is the first caller; the older tabs (Features, Local
 * Development, AI Credentials) match the scale and the shapes with their own
 * markup and should move over as they are next touched.
 *
 * A settings tab is a **stack of titled sections**, not a stack of cards. The
 * section title is what a user scans for ("where do I set the engine path?");
 * a card is one setting or one list inside the answer. Local Agents was four
 * unlabelled cards and a loose button, at a type scale two steps smaller than
 * the tab beside it, and the only way to find anything in it was to read all
 * of it.
 *
 * The type scale is the one the rest of Settings settled on — 14px for a
 * title, 13px for the sentence under it, 12px for monospace paths and 11px for
 * badges. `text-xs` / `text-[10px]` / `text-[9px]` are the *app-chrome* scale,
 * correct on the agent page and in chat and wrong here: they render a settings
 * tab two steps smaller than the one beside it, which is what made Local
 * Agents read as a different application (ux_rules rule 12).
 */

/**
 * One titled group of settings.
 *
 * `action` is the section-wide verb (Rescan, Refresh) — it belongs beside the
 * title rather than inside the first card, because it acts on everything in
 * the section. It is a labelled button, not a bare icon: an icon alone next to
 * a muted uppercase title is not discoverable before it is hovered
 * (ux_rules rule 11).
 */
export function SettingsSection({
  title,
  info,
  action,
  children
}: {
  title: string
  /**
   * The section's explanation, behind a {@link SettingsInfoTip} beside the
   * title. Prose that every visit after the first has to scroll past belongs
   * here rather than in a paragraph under the heading.
   */
  info?: ReactNode
  action?: ReactNode
  children: ReactNode
}): React.JSX.Element {
  return (
    <section>
      <div className="mb-2 flex min-h-[26px] items-center gap-1.5">
        <h2 className="text-[14px] font-semibold uppercase tracking-wider text-[var(--color-text-muted)]">
          {title}
        </h2>
        {info}
        {action ? (
          <>
            <div className="flex-1" />
            {action}
          </>
        ) : null}
      </div>
      <div className="space-y-3">{children}</div>
    </section>
  )
}

/** One setting, or one paragraph about one setting. */
export function SettingsCard({
  children,
  className = '',
  flush = false
}: {
  children: ReactNode
  className?: string
  /**
   * No padding, clipped to the corners: for a collapsible card whose header is
   * a full-width button with its own padding (a profile on User Accounts). A
   * `p-0` in `className` would fight `p-4` on stylesheet order instead.
   */
  flush?: boolean
}): React.JSX.Element {
  return (
    <div
      className={`rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)] ${flush ? 'overflow-hidden' : 'p-4'} ${className}`}
    >
      {children}
    </div>
  )
}

/**
 * A card holding a list of like things (folders, status lines), divided rather
 * than spaced: the divider is what says "these are the same kind of thing",
 * where a gap says "these are unrelated".
 */
export function SettingsRows({
  children,
  insetDividers = false
}: {
  children: ReactNode
  /** Align dividers with the row content inside a group of related settings. */
  insetDividers?: boolean
}): React.JSX.Element {
  return (
    <div className={`divide-y divide-[var(--color-border)] overflow-hidden rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)] ${
      insetDividers ? 'px-4 [&>*]:px-0' : ''
    }`}>
      {children}
    </div>
  )
}

/** One row of a {@link SettingsRows} list. Padding matches {@link SettingsCard}. */
export function SettingsRow({
  children,
  className = ''
}: {
  children: ReactNode
  className?: string
}): React.JSX.Element {
  return <div className={`px-4 py-3 ${className}`}>{children}</div>
}

/**
 * The label above a control, with its explanation behind the `(?)` beside it.
 *
 * `info` is the standing prose — what the setting is for, what the choice
 * means. It goes in a {@link SettingsInfoTip} rather than a paragraph under
 * the label, because prose is read once and scrolled past on every visit after
 * (ux_rules rule 12). The tip's accessible name is `infoLabel`, or
 * "About <label>" when the label is a plain string.
 */
export function SettingsLabel({
  htmlFor,
  info,
  infoLabel,
  children
}: {
  htmlFor?: string
  /** The explanation behind the `(?)`. Nothing that changes belongs here. */
  info?: ReactNode
} & (
  | { children: string; infoLabel?: string }
  /** A label that is not plain text has to name its own tip (ux_rules rule 10). */
  | { children: ReactNode; infoLabel: string }
)): React.JSX.Element {
  const label = (
    <label htmlFor={htmlFor} className="text-[14px] font-medium text-[var(--color-text)]">
      {children}
    </label>
  )
  if (info === undefined) return label
  // The union guarantees a string label whenever `infoLabel` is absent.
  const name = infoLabel !== undefined ? infoLabel : `About ${children as string}`
  return (
    <div className="flex items-center gap-1.5">
      {label}
      <SettingsInfoTip label={name}>{info}</SettingsInfoTip>
    </div>
  )
}

/**
 * A one-line setting: the label, its `(?)`, and the switch the label names.
 *
 * Rows that are only a label and a switch belong in one {@link SettingsRows}
 * list rather than a card each, and the sentence that says what the switch
 * does is standing explanation, which lives behind the `(?)` (ux_rules rule
 * 12). `id` is required so the label names the switch (rule 10); `title` is
 * the branching state sentence the switch carries as a tooltip.
 */
export function SettingsToggleRow({
  id,
  label,
  description,
  checked,
  disabled = false,
  onToggle,
  title
}: {
  id: string
  label: string
  /** The standing explanation, behind the `(?)` beside the label. */
  description: ReactNode
  checked: boolean
  disabled?: boolean
  onToggle: () => void
  title: string
}): React.JSX.Element {
  return (
    <SettingsRow className="flex items-center gap-3">
      <div className="min-w-0 flex-1">
        <SettingsLabel htmlFor={id} info={<p>{description}</p>}>
          {label}
        </SettingsLabel>
      </div>
      <SettingsSwitch id={id} checked={checked} disabled={disabled} onToggle={onToggle} title={title} />
    </SettingsRow>
  )
}

/**
 * The app's toggle switch (the Toggle Switch Pattern): a `role="switch"`
 * button, named by the `<label htmlFor={id}>` beside it.
 */
export function SettingsSwitch({
  id,
  checked,
  disabled = false,
  onToggle,
  title,
  labelledBy
}: {
  id: string
  checked: boolean
  disabled?: boolean
  onToggle: () => void
  title?: string
  /** The id of the text that names the switch, when that text is not a `<label>` (so clicking it toggles nothing). */
  labelledBy?: string
}): React.JSX.Element {
  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      {...(labelledBy ? { 'aria-labelledby': labelledBy } : {})}
      disabled={disabled}
      onClick={onToggle}
      title={title}
      className={`${switchTrackClass(checked)} ${disabled ? 'cursor-not-allowed opacity-50' : ''}`}
    >
      <div className={switchThumbClass(checked)} />
    </button>
  )
}

/**
 * One line of **live value** under a label — the folder path, what a choice
 * currently resolves to. Never standing explanation: that goes behind the
 * `(?)` ({@link SettingsLabel}'s `info`), so a card is a label, a control and
 * at most one line of status (ux_rules rule 12).
 *
 * It sits **above** the control, so a message that arrives after the user acts
 * (a save error, a "takes effect on restart" note) can be rendered last and
 * move nothing the user is about to click (ux_rules rule 1).
 */
export function SettingsHint({
  children,
  className = ''
}: {
  children: ReactNode
  className?: string
}): React.JSX.Element {
  return (
    <p className={`text-[13px] leading-relaxed text-[var(--color-text-muted)] ${className}`}>
      {children}
    </p>
  )
}

/**
 * A prerequisite, stated where the control that fixes it lives.
 *
 * A dot and a line, never a coloured strip: a healthy state is not an
 * announcement (ux_rules rule 2). `action` is the one button that changes the
 * state being reported.
 *
 * **Three tones, because "not ok" is two different things.** `warning` is for a
 * state the user has to do something about; `neutral` is for one that is merely
 * not true yet and resolves itself. An amber triangle over "the engine is not
 * running" — which the next chat starts on its own — is the healthy state
 * wearing an alarm, and teaches the user to ignore the triangle for the case
 * where it means something.
 */
export function SettingsStatusRow({
  tone,
  label,
  detail,
  action
}: {
  tone: 'ok' | 'warning' | 'neutral'
  /** Text, or an element when the line needs more (a truncating span with a title). */
  label: ReactNode
  /** One line under the label; omitted when there is nothing true to add. */
  detail?: ReactNode
  action?: ReactNode
}): React.JSX.Element {
  return (
    <div className="flex items-start gap-2.5">
      {tone === 'ok' ? (
        <CheckCircle2 size={15} className="mt-0.5 shrink-0 text-[var(--color-success)]" />
      ) : tone === 'warning' ? (
        <AlertTriangle size={15} className="mt-0.5 shrink-0 text-[var(--color-warning)]" />
      ) : (
        /*
          A small **filled** dot, not a 15px hollow ring. Stacked under two
          green ticks of the same size, an empty circle reads as an unticked
          checkbox — an item not done yet, which is a quieter version of the
          "you must act" the neutral tone exists to stop saying. The guidelines'
          Status Indicator Pattern is a filled dot, and rule 2 asks for a dot.
          The wrapper holds the icon column's width so the three tones align.
        */
        <span className="mt-0.5 flex h-[15px] w-[15px] shrink-0 items-center justify-center">
          <Circle size={7} className="fill-current text-[var(--color-text-muted)]" />
        </span>
      )}
      <div className="min-w-0 flex-1">
        <div className="text-[14px] font-medium text-[var(--color-text)]">{label}</div>
        {detail != null && (
          <div className="mt-0.5 text-[13px] leading-relaxed text-[var(--color-text-muted)]">
            {detail}
          </div>
        )}
      </div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </div>
  )
}

/** A bordered secondary button — section actions, and the verb inside a row. */
export function SettingsButton({
  onClick,
  disabled,
  title,
  'aria-label': ariaLabel,
  'aria-busy': ariaBusy,
  'aria-disabled': ariaDisabled,
  'aria-describedby': ariaDescribedBy,
  children
}: {
  onClick: () => void
  disabled?: boolean
  title?: string
  'aria-label'?: string
  'aria-busy'?: boolean
  /** Keep a temporarily unavailable action focusable while it completes. */
  'aria-disabled'?: boolean
  /** Where an `aria-disabled` button's reason is said (a title alone is not reachable). */
  'aria-describedby'?: string
  children: ReactNode
}): React.JSX.Element {
  return (
    <button
      type="button"
      onClick={() => { if (!ariaDisabled) onClick() }}
      disabled={disabled}
      title={title}
      aria-label={ariaLabel}
      aria-busy={ariaBusy}
      aria-disabled={ariaDisabled}
      aria-describedby={ariaDescribedBy}
      className="ambient-button inline-flex shrink-0 items-center gap-1.5 rounded-md border border-[var(--color-border)]
        bg-[var(--color-bg-secondary)] px-2.5 py-1 text-[13px] font-medium text-[var(--color-text)]
        transition-colors hover:bg-[var(--color-bg-hover)] disabled:cursor-not-allowed disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
    >
      {children}
    </button>
  )
}

/**
 * The one "fetch this again from the server" button of a settings section's
 * header (Catalog, profile Agents, AI Credentials, Credentials): the same
 * label, icon and busy spin everywhere, and its width never changes while it
 * runs (ux_rules rule 1).
 */
export function SettingsRefreshButton({
  onClick,
  busy,
  disabled,
  title
}: {
  onClick: () => void
  busy: boolean
  disabled?: boolean
  title?: string
}): React.JSX.Element {
  return (
    // aria-disabled while busy, not disabled: the button keeps keyboard focus
    // through the run instead of dropping it to the page.
    <SettingsButton onClick={onClick} disabled={disabled} aria-disabled={busy || undefined} aria-busy={busy} title={title}>
      <RefreshCw size={12} className={busy ? 'animate-spin motion-reduce:animate-none' : ''} aria-hidden="true" />
      Refresh
    </SettingsButton>
  )
}

/** The dashed "Add …" button that closes a list. */
export function SettingsAddButton({
  onClick,
  disabled,
  children
}: {
  onClick: () => void
  disabled?: boolean
  children: ReactNode
}): React.JSX.Element {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-dashed
        border-[var(--color-border)] px-3 py-2.5 text-[13px] font-medium text-[var(--color-text-muted)]
        transition-colors hover:border-[var(--color-text-muted)] hover:text-[var(--color-text-secondary)]
        disabled:opacity-50"
    >
      {children}
    </button>
  )
}

/**
 * An icon-only row action (Reveal, Forget, Check for updates).
 *
 * It carries the same border and raised background as {@link SettingsButton},
 * because without them a muted glyph beside a muted sub-line is the same colour
 * as the prose and is not discoverable until it is hovered (ux_rules rule 11).
 * Dropping the label is a space decision; dropping the affordance is not.
 */
export function SettingsIconButton({
  onClick,
  disabled,
  title,
  'aria-label': ariaLabel,
  'aria-expanded': ariaExpanded,
  danger = false,
  children
}: {
  onClick: (event: React.MouseEvent<HTMLButtonElement>) => void
  disabled?: boolean
  title: string
  'aria-label': string
  /** An icon that opens a form below its row (the Credentials tab's Edit pencil). */
  'aria-expanded'?: boolean
  danger?: boolean
  children: ReactNode
}): React.JSX.Element {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      aria-label={ariaLabel}
      aria-expanded={ariaExpanded}
      className={`shrink-0 rounded-md border border-[var(--color-border)] bg-[var(--color-bg-secondary)]
        p-1.5 text-[var(--color-text-secondary)] transition-colors disabled:opacity-40 ${
          danger
            ? 'hover:border-[var(--color-danger)]/40 hover:bg-[var(--color-danger)]/20 hover:text-[var(--color-danger)]'
            : 'hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text)]'
        }`}
    >
      {children}
    </button>
  )
}

/** A small non-interactive tag beside a title (Home, Added folder). */
export function SettingsBadge({
  children,
  title,
  tone = 'neutral'
}: {
  children: ReactNode
  title?: string
  /** `danger` for a tag that warns (the vault's Test helper); `warning` for a caution (Experimental). */
  tone?: 'neutral' | 'warning' | 'danger'
}): React.JSX.Element {
  return (
    <span
      title={title}
      className={`shrink-0 rounded px-1.5 py-px text-[11px] ${
        tone === 'danger'
          ? 'bg-[var(--color-danger)]/15 font-medium text-[var(--color-danger)]'
          : tone === 'warning'
            ? 'bg-[var(--color-warning)]/15 font-medium text-[var(--color-warning)]'
            : 'bg-[var(--color-bg-tertiary)] text-[var(--color-text-secondary)]'
      }`}
    >
      {children}
    </span>
  )
}

/** Keep labels on the left and controls aligned in a right-hand column. */
export const settingsControlRowClass =
  'grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] items-center gap-4 [&>*]:min-w-0'

/** Compact selectors occupy the rightmost third of a settings row. */
export const settingsDropdownRowClass =
  'grid grid-cols-[minmax(0,1fr)_33%] items-center gap-4 [&>*]:min-w-0'

/** The shared text-input shell — same metrics as every other settings input. */
export const settingsInputClass =
  'w-full rounded-md border border-[var(--color-border)] bg-[var(--color-bg-secondary)] px-2.5 py-1.5 ' +
  'text-[13px] text-[var(--color-text)] focus:border-[var(--color-accent)] focus:outline-none'

/**
 * The dismissal and focus rules every settings dialog keeps, in one place.
 *
 * Escape and an outside click are ignored while `pending` — dismissing would
 * cancel nothing and only hide what is happening (ux_rules rule 5) — Tab is
 * confined to the dialog, and focus enters on mount and returns to the trigger
 * on close.
 *
 * Shared because it was written three times and only got all four rules right
 * once: the two dialogs that skipped the Tab trap left the row's own destructive
 * **Forget** button reachable behind an `aria-modal` overlay, and a screen-reader
 * user was never told the dialog had opened.
 */
export function useDialogChrome({
  modalRef,
  initialFocusRef,
  pending,
  onDismiss,
  dismissible = true
}: {
  modalRef: RefObject<HTMLElement | null>
  /** Focused on mount. The recoverable choice, so Enter on arrival cancels. */
  initialFocusRef: RefObject<HTMLElement | null>
  pending: boolean
  onDismiss: () => void
  /** False while the dialog holds the user's typing: neither Escape nor a press outside may discard it; only its own Cancel closes it. */
  dismissible?: boolean
}): void {
  useEffect(() => {
    const returnTo = document.activeElement as HTMLElement | null
    initialFocusRef.current?.focus()
    return () => returnTo?.focus?.()
    // Once, on mount: re-focusing whenever the ref identity changed would drag
    // focus back to Cancel while the user was tabbing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    // Dialogs stack: one opened from inside another (Share with a person over
    // Who can use) is portaled after it. Only the topmost answers Escape, Tab
    // and outside presses, so a press inside the upper dialog is not an
    // outside press for the one beneath it.
    const isTopmost = (): boolean => {
      const own = modalRef.current
      // A caller whose modal is not marked as one keeps the old behaviour.
      if (!own?.matches('[role="dialog"][aria-modal="true"]')) return true
      const dialogs = document.querySelectorAll('[role="dialog"][aria-modal="true"]')
      return dialogs[dialogs.length - 1] === own
    }
    const onKey = (event: KeyboardEvent): void => {
      if (!isTopmost()) return
      // Escape while an info tip is open is the tip's (it is portaled outside the modal).
      if (event.key === 'Escape' && !pending && dismissible && !event.isComposing && document.querySelector(`[${INFO_TIP_ATTR}]`) === null) onDismiss()
      if (event.key !== 'Tab' || !modalRef.current) return
      const focusable = modalRef.current.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
      )
      if (focusable.length === 0) return
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      const active = document.activeElement
      const inside = modalRef.current.contains(active)
      if (event.shiftKey && (active === first || !inside)) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && (active === last || !inside)) {
        event.preventDefault()
        first.focus()
      }
    }
    const onClick = (event: MouseEvent): void => {
      if (pending || !dismissible || !isTopmost()) return
      // A press on an open info tip or a field's dropdown is not a press outside: both live in <body>.
      if ((event.target as Element | null)?.closest?.(`[${INFO_TIP_ATTR}], [${DIALOG_POPOVER_ATTR}]`)) return
      if (modalRef.current && !modalRef.current.contains(event.target as Node)) onDismiss()
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('mousedown', onClick)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('mousedown', onClick)
    }
  }, [modalRef, pending, onDismiss, dismissible])
}

/**
 * Marks an open {@link SettingsInfoTip}'s popover. It is portaled to `<body>`
 * outside a `<dialog>`, so a modal built of plain elements (the Run Script
 * window) checks for it: a press on it is not a press outside, and Escape
 * while it is open is the tip's.
 */
export const INFO_TIP_ATTR = 'data-info-tip'

/**
 * Marks a dropdown a dialog's field portals into <body> (the people search's
 * answers), so a press on it is not taken for a press outside the dialog.
 */
export const DIALOG_POPOVER_ATTR = 'data-dialog-popover'

/**
 * The `(?)` beside a section title or a control's label, and the paragraph
 * behind it. {@link SettingsSection} takes one through `info`, and so does
 * {@link SettingsLabel}, which is the common case.
 *
 * **Why the prose moved in here.** A settings screen is read once and used many
 * times: the sentence that explains *why* a setting exists is exactly right on
 * the first visit and is scrollage on every one after it. Three explanatory
 * paragraphs stacked above three controls pushed the controls themselves below
 * the fold, which is the thing ux_rules rule 2 is about — a page is a control
 * surface first, and what the user can *know* is discoverable rather than
 * displayed.
 *
 * What stays outside it: anything that changes, and anything that is a
 * consequence rather than an explanation. A warning about *this machine's*
 * state, a save error, the version of a detected tool — those are facts the user
 * must not have to hunt for, and they stay on the surface: as a one-line status
 * that is filled in every state, or rendered only when they exist, last in the
 * card (rule 12). A tip holds only the standing explanation, so nothing in it
 * can move.
 *
 * Click to open, not hover: hover is not an affordance on a touchpad's first
 * pass (rule 11), and a popover that opens on hover cannot be read by anyone
 * who needs to move the pointer into it. Escape and an outside click close it,
 * through the same `usePopover` every menu on this surface uses.
 */
export function SettingsInfoTip({
  label,
  children
}: {
  /** The accessible name — "About the default runtime". Never bare "?". */
  label: string
  children: ReactNode
}): React.JSX.Element {
  // Above when there is no room below: a tip on the last row of a tab would
  // otherwise open past the bottom of the window.
  const popover = usePopover<HTMLButtonElement, HTMLDivElement>('below-right', { flipWhenNoRoom: true })
  useEffect(() => {
    if (!popover.open) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      // Inside a modal <dialog>, Escape would otherwise also close the dialog.
      // Cancelling the keydown keeps the close request to the tip alone.
      event.preventDefault()
      popover.setOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [popover])
  return (
    <>
      <button
        ref={popover.triggerRef}
        type="button"
        aria-label={label}
        aria-expanded={popover.open}
        onClick={() => popover.setOpen(!popover.open)}
        className={`inline-flex shrink-0 items-center justify-center rounded-full p-0.5 transition-colors
          hover:text-[var(--color-text)] ${
            popover.open ? 'text-[var(--color-text)]' : 'text-[var(--color-text-muted)]'
          }`}
      >
        <HelpCircle size={14} />
      </button>
      {popover.open &&
        popover.style &&
        createPortal(
          <div
            ref={popover.popoverRef}
            role="dialog"
            aria-label={label}
            style={popover.style}
            {...{ [INFO_TIP_ATTR]: '' }}
            className="app-popover-surface z-50 w-[22rem] max-w-[calc(100vw-2rem)] space-y-2 rounded-lg
              border border-[var(--color-border)] p-3 text-[13px] leading-relaxed
              text-[var(--color-text-secondary)] shadow-xl"
          >
            {children}
          </div>,
          // A modal <dialog> sits in the top layer and makes the rest of the
          // document inert, so a tip portaled to <body> from inside one would
          // render behind it. Portal into the dialog instead.
          popover.triggerRef.current?.closest('dialog') ?? document.body
        )}
    </>
  )
}
