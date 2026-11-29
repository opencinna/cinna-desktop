import { FileText, type LucideIcon } from 'lucide-react'

interface AgentCardProps {
  title: string
  /**
   * The agent-relative file this card renders. Almost every card names one —
   * the page is a viewer over a folder, and a user who wants to know where a
   * value came from should be able to read it off the card rather than guess.
   *
   * Omitted only where the card is genuinely not a view of a file: a bare
   * agent's name is held on this machine, outside the user's folder, and
   * naming a file that does not hold it would be worse than naming none.
   */
  file?: string
  /** Reveal that file in the OS file manager. */
  onReveal?: () => void
  /**
   * What the reveal button promises, where `Reveal <file>` would be a lie —
   * a card whose action lands on the folder rather than on the file it names.
   */
  revealTitle?: string
  /**
   * The reveal is in flight and must not be clicked again — a card whose
   * action opens an editor rather than the file manager, where a second click
   * would open a second one.
   */
  revealDisabled?: boolean
  /**
   * The reveal's visible name in place of the file's path, where it opens something else than
   * the file (a locked agent's Credentials: Edit credentials). Also its accessible name.
   */
  revealLabel?: string
  /** The reveal's glyph in place of the file's, where it opens something else (Edit credentials' pencil). */
  revealIcon?: LucideIcon
  /** Right-aligned controls: a save indicator, an "add", a disabled action. */
  actions?: React.ReactNode
  children: React.ReactNode
}

/** The shell every card on the agent page shares. */
export function AgentCard({
  title,
  file,
  onReveal,
  revealTitle,
  revealDisabled,
  revealLabel,
  revealIcon: RevealIcon = FileText,
  actions,
  children
}: AgentCardProps): React.JSX.Element {
  return (
    <section className="rounded-lg border border-[var(--color-border)] bg-[var(--color-bg-secondary)] overflow-hidden">
      <header className="flex items-center gap-2 px-4 py-2.5 border-b border-[var(--color-border)]">
        <h2 className="text-xs font-medium text-[var(--color-text)]">{title}</h2>
        {file === undefined ? null : onReveal ? (
          <button
            type="button"
            onClick={onReveal}
            disabled={revealDisabled}
            title={revealTitle ?? `Reveal ${file}`}
            className={`flex items-center gap-1 text-[10px] ${revealLabel ? '' : 'font-mono'} text-[var(--color-text-muted)]
              hover:text-[var(--color-text-secondary)] transition-colors min-w-0 disabled:cursor-wait disabled:opacity-50`}
          >
            <RevealIcon size={11} className="shrink-0" />
            <span className="truncate">{revealLabel ?? file}</span>
          </button>
        ) : (
          <span className="flex items-center gap-1 text-[10px] font-mono text-[var(--color-text-muted)] min-w-0">
            <FileText size={11} className="shrink-0" />
            <span className="truncate">{file}</span>
          </span>
        )}
        <div className="flex-1" />
        {actions}
      </header>
      <div className="px-4 py-3">{children}</div>
    </section>
  )
}
