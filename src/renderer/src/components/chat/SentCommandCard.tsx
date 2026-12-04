import { createPortal } from 'react-dom'
import { Info, RotateCcw, Terminal } from 'lucide-react'
import { runAgainForm, sentCommandFor, type CliCommand } from '../../../../shared/cliCommands'
import { useHoverPopover } from '../ui/useHoverPopover'
import { NoticeButton } from './ComposerNoticePanel'
import { metaPopoverClass } from './SessionActivityBadges'

/** One argument row of a sent command: the field's label, and the value as sent (may be empty). */
export interface SentCommandRow {
  label: string
  value: string
}

/**
 * The command a sent user message is: the one stored with it when it still
 * opens the text, else the one of the commands the chat's composer offers now
 * that it opens with (a message from before commands were stored) — else
 * null, and the message is plain text.
 */
export function resolveSentCommand(
  content: string,
  stored: CliCommand | null | undefined,
  offered: readonly CliCommand[]
): CliCommand | null {
  if (stored && sentCommandFor(content, [stored])) return stored
  return offered.length > 0 ? sentCommandFor(content, offered) : null
}

/**
 * The argument rows a sent command shows. A plugin command's come from the
 * form Run again would open (`runAgainForm`): a row per field up to the last
 * filled one, or one "Arguments" row holding the arguments exactly as sent
 * when they do not fit the fields. The agent's own `/run:` commands take
 * their arguments as one string. No arguments, no rows.
 */
export function sentCommandRows(content: string, command: CliCommand): SentCommandRow[] {
  const args = content.trim().slice(command.command.length).trim()
  if (args === '') return []
  if (!command.plugin) return [{ label: 'Arguments', value: args }]
  const { fields, values } = runAgainForm(command.plugin, args)
  let last = -1
  values.forEach((value, i) => {
    if (value.trim() !== '') last = i
  })
  return fields.slice(0, last + 1).map((field, i) => ({ label: field.label, value: values[i] ?? '' }))
}

/**
 * A sent `/` command in its user bubble: the invocation with what it is (its
 * plugin, or the agent's own), the arguments it was sent with, and Run again
 * while the composer still offers it. The bubble's Copy text takes the
 * message verbatim (`data-message-markdown`), and the card's text is
 * selectable like any message.
 */
export function SentCommandCard({
  content,
  command,
  onRunAgain
}: {
  content: string
  command: CliCommand
  /** Present only for a plugin command the chat's composer still offers. */
  onRunAgain?: () => void
}): React.JSX.Element {
  const rows = sentCommandRows(content, command)
  const description = command.description.trim()
  return (
    <div data-testid="sent-command-card" data-message-markdown={content} className="flex min-w-0 flex-col select-text">
      <div className="flex min-h-[26px] items-center gap-1.5">
        <Terminal size={11} className="shrink-0 text-[var(--color-text-secondary)]" aria-hidden="true" />
        <span className="min-w-0 break-all font-mono text-[11px] font-medium text-[var(--color-text)]">{command.command}</span>
        {description && <AboutCommand command={command.command} description={description} />}
        {onRunAgain && (
          <NoticeButton
            onClick={onRunAgain}
            title={`Open ${command.command} with these arguments`}
            className="ml-auto shrink-0 pl-1.5"
          >
            <RotateCcw size={12} aria-hidden="true" />
            <span>Run again</span>
          </NoticeButton>
        )}
      </div>
      <div className="text-[11px] text-[var(--color-text-muted)]">
        {command.plugin ? `${command.plugin.title} plugin` : 'This agent'}
      </div>
      {rows.length > 0 && (
        <dl className="m-0 mt-1.5 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-xs">
          {rows.map((row, i) => (
            <div key={i} className="contents">
              <dt className="text-[var(--color-text-muted)]">{row.label}</dt>
              <dd className="m-0 min-w-0 whitespace-pre-wrap break-words text-[var(--color-text)]">{row.value}</dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  )
}

/** The shared meta popover sized to its text, not the fixed 20rem, and never wider than 20rem. */
const popoverClass = metaPopoverClass.replace('w-80 max-w-[calc(100vw-16px)]', 'w-max max-w-80')

/** The (i) beside the invocation: the command's description on hover or keyboard focus. */
function AboutCommand({ command, description }: { command: string; description: string }): React.JSX.Element {
  const popover = useHoverPopover<HTMLButtonElement, HTMLDivElement>('below-right')
  return (
    <>
      <button
        ref={popover.triggerRef}
        type="button"
        aria-label={`About ${command}`}
        className="shrink-0 rounded p-0.5 text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-accent)]"
        {...popover.triggerProps}
      >
        <Info size={12} aria-hidden="true" />
      </button>
      {popover.open &&
        createPortal(
          <div
            ref={popover.popoverRef}
            aria-label={`About ${command}`}
            style={popover.style ?? { position: 'fixed', visibility: 'hidden' }}
            className={`${popoverClass} px-3`}
            {...popover.popoverProps}
          >
            {description}
          </div>,
          document.body
        )}
    </>
  )
}
