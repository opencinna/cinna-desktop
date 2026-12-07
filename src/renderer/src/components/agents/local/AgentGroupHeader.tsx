import { ChevronRight } from 'lucide-react'

/**
 * An Agents sidebar group's title. A click collapses or expands the group. Only
 * a collapsed one carries an icon, at the right, in the rows' chat-button column.
 */
export function AgentGroupHeader({ label, title, collapsed, onToggle, className }: {
  label: string
  title?: string
  collapsed: boolean
  onToggle: () => void
  className: string
}): React.JSX.Element {
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={!collapsed}
      // "Local" alone is also the search popover's badge.
      aria-label={`${label} group`}
      title={title}
      className={`flex w-full items-center gap-1 pr-2.5 text-left text-[10px] uppercase tracking-wide text-[var(--color-text-muted)] hover:text-[var(--color-text)] transition-colors rounded outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-accent)] ${className}`}
    >
      <span className="min-w-0 flex-1 truncate">{label}</span>
      <span className={`flex w-4 shrink-0 justify-center transition-opacity duration-200 motion-reduce:transition-none ${collapsed ? '' : 'opacity-0'}`}>
        <ChevronRight size={12} aria-hidden="true" />
      </span>
    </button>
  )
}
