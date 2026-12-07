import { Activity } from 'lucide-react'
import { useUIStore } from '../../stores/ui.store'
import { useAgentStatus } from '../../hooks/useAgentStatus'
import { SEVERITY_DOT, worstSeverity } from '../../constants/agentSeverity'

/**
 * Fixed-size top-bar button that opens the agent-status overlay and shows a
 * severity dot for the worst current status, muted agents left out. Shown for every account: a folder
 * agent reports a status without a Cinna account, and with nothing to report the
 * button is a plain glyph with no dot.
 */
export function AgentStatusButton({ className = '' }: { className?: string }): React.JSX.Element {
  const agentStatusOpen = useUIStore((s) => s.agentStatusOpen)
  const setAgentStatusOpen = useUIStore((s) => s.setAgentStatusOpen)
  const { active: statuses, refetch } = useAgentStatus()
  const worst = worstSeverity(statuses)
  const title =
    statuses.length === 0
      ? 'Agent status'
      : `Agent status — ${statuses.length} agent${statuses.length === 1 ? '' : 's'}${worst ? ` · worst: ${worst}` : ''}`

  return (
    <button
      type="button"
      onClick={() => {
        const next = !agentStatusOpen
        setAgentStatusOpen(next)
        // Opening the overlay kicks off a fresh batch fetch so the user sees
        // current statuses, not whatever the 45s poll happened to have cached.
        if (next) refetch()
      }}
      title={title}
      aria-label={title}
      aria-pressed={agentStatusOpen}
      className={`relative flex h-[29px] w-[29px] shrink-0 items-center justify-center aria-pressed:bg-[var(--color-accent)]/15 aria-pressed:text-[var(--color-accent)] ${className}`}
    >
      <Activity size={15} aria-hidden="true" />
      {worst && (
        <span
          aria-hidden="true"
          className={`absolute top-0.5 right-0.5 w-1.5 h-1.5 rounded-full ${SEVERITY_DOT[worst]}`}
        />
      )}
    </button>
  )
}
