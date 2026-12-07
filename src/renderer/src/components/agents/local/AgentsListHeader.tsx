import { useEffect } from 'react'
import { createPortal } from 'react-dom'
import { Plus, Search } from 'lucide-react'
import { usePopover } from '../../ui/usePopover'
import { NO_AGENT_FILTER, isAgentFilterOn, type AgentListFilter } from './agentListFilter'

const PLACES: Array<{ value: AgentListFilter['place']; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'local', label: 'Local' },
  { value: 'remote', label: 'Remote' }
]

/**
 * The Agents list's header: its search, revealed on hover like the Chats
 * header's, and the `+`. The search popover filters the list under it live.
 *
 * Closing the popover keeps the filter: a click on a filtered row closes it on
 * mousedown, and a list that grew back then would put another row under the
 * click. While a filter is on the button stays visible, in the accent color.
 * Escape clears the filter and closes.
 */
export function AgentsListHeader({ filter, onFilter, onAdd }: {
  filter: AgentListFilter
  onFilter: (filter: AgentListFilter) => void
  onAdd: () => void
}): React.JSX.Element {
  // Anchored to both buttons, so the popover opens beside the `+`, not over it.
  const { open, setOpen, triggerRef, popoverRef, style } = usePopover<HTMLDivElement>('right')
  const filtering = isAgentFilterOn(filter)

  const positioned = style !== null
  useEffect(() => {
    if (!open || !positioned) return
    const field = popoverRef.current?.querySelector('input')
    field?.focus()
    field?.select()
  }, [open, positioned, popoverRef])

  return (
    <div className="group/agents-header flex items-center justify-between px-3 pt-1 pb-1">
      <span className="text-[10px] uppercase tracking-wide text-[var(--color-text-muted)]">
        Agents
      </span>
      <div ref={triggerRef} className="flex items-center">
        <button
          type="button"
          onClick={() => setOpen(!open)}
          aria-haspopup="dialog"
          aria-expanded={open}
          className={`p-1 rounded hover:bg-[var(--color-bg-hover)] transition-[color,background-color,opacity] focus-visible:opacity-100 group-hover/agents-header:opacity-100 ${
            filtering ? 'text-[var(--color-accent)]' : 'text-[var(--color-text-muted)] hover:text-[var(--color-text)]'
          } ${open || filtering ? 'opacity-100' : 'opacity-0'}`}
          title={filtering ? 'Search agents (filter on)' : 'Search agents'}
          aria-label="Search agents"
        >
          <Search size={14} />
        </button>
        <button
          type="button"
          onClick={() => {
            setOpen(false)
            onAdd()
          }}
          className="p-1 rounded hover:bg-[var(--color-bg-hover)] text-[var(--color-text-muted)] hover:text-[var(--color-text)] transition-colors"
          // Not "New agent" any more: this opens a choice between scaffolding
          // one and pointing at a folder that already is one. It also has to
          // differ from the "New agent" card the dialog then shows, or the two
          // are one ambiguous name to a screen reader and to every test.
          //
          // It always opens the dialog. With no usable agents folder, the
          // dialog's New agent choice raises the folder question instead
          // (the list's `onCreateFolder`), since it could not finish; the
          // other choices need no folder (ux_rules rule 9).
          title="Add an agent"
          aria-label="Add an agent"
        >
          <Plus size={14} />
        </button>
      </div>
      {open && style && createPortal(
        <div
          ref={popoverRef}
          role="dialog"
          aria-label="Search agents"
          style={style}
          // A click on a badge or the padding leaves the caret in the field.
          onMouseDown={(event) => {
            if (!(event.target instanceof HTMLInputElement)) event.preventDefault()
          }}
          onKeyDown={(event) => {
            if (event.key !== 'Escape') return
            event.stopPropagation()
            onFilter(NO_AGENT_FILTER)
            setOpen(false)
            triggerRef.current?.querySelector('button')?.focus()
          }}
          className="z-50 w-60 space-y-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-overlay-panel)] backdrop-blur-xl p-2 shadow-xl"
        >
          <div role="group" aria-label="Show agents" className="flex gap-1">
            {PLACES.map(({ value, label }) => (
              <button
                key={value}
                type="button"
                aria-pressed={filter.place === value}
                onClick={() => onFilter({ ...filter, place: value })}
                className={`rounded-full border px-2 py-0.5 text-[11px] transition-colors ${
                  filter.place === value
                    ? 'border-[var(--color-accent)] text-[var(--color-text)]'
                    : 'border-[var(--color-border)] text-[var(--color-text-secondary)] hover:text-[var(--color-text)]'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="relative">
            <Search size={12} aria-hidden="true" className="absolute left-2 top-1/2 -translate-y-1/2 text-[var(--color-text-muted)]" />
            <input
              type="text"
              aria-label="Search agents"
              placeholder="Search agents"
              value={filter.query}
              onChange={(event) => onFilter({ ...filter, query: event.target.value })}
              className="w-full rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] py-1 pl-7 pr-2 text-xs text-[var(--color-text)] placeholder:text-[var(--color-text-muted)] focus:border-[var(--color-accent)] focus:outline-none"
            />
          </div>
        </div>,
        document.body
      )}
    </div>
  )
}
