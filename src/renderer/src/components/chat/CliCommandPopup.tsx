import type { RefObject } from 'react'
import { SlidersHorizontal, Terminal } from 'lucide-react'
import { ADDON_KIND } from '../agents/local/AddonRow'
import type { CliCommand } from '../../hooks/useCliCommands'
import { MentionPopup } from './MentionPopup'

interface CliCommandPopupProps {
  /** Already-filtered list — ChatInput owns the filter predicate. */
  items: CliCommand[]
  selectedIndex: number
  onSelect: (command: CliCommand) => void
  onClose: () => void
  listboxId: string
  /** Input that owns the popup — clicks inside it are treated as "inside". */
  anchorRef?: RefObject<HTMLElement | null>
  /**
   * Whether the agent has plugin commands at all — read from the unfiltered
   * list, so the header, the group headings and the key-hint footer stay put
   * while the user narrows the list by typing (ux rule 1).
   */
  hasPluginCommands: boolean
  /** Open a plugin command's form: what → does, for the mouse. */
  onOpenForm: (command: CliCommand) => void
}

/** The group heading of a command: the agent's own, or the plugin it comes from. */
export function commandGroupLabel(command: CliCommand): string {
  if (!command.plugin) return 'This agent'
  const title = command.plugin.title
  return /\bplugin$/i.test(title) ? title : `${title} plugin`
}

const KBD = 'inline-flex min-w-4 justify-center rounded border border-[var(--color-border)] px-1 font-mono text-[9px] leading-[14px]'

const PluginIcon = ADDON_KIND.plugin.icon

export function CliCommandPopup({ hasPluginCommands, onOpenForm, ...props }: CliCommandPopupProps): React.JSX.Element | null {
  // → does nothing on the agent's own commands: the hint dims there (colour only, rule 1).
  const formOnActive = !!props.items[props.selectedIndex]?.plugin
  return (
    <MentionPopup<CliCommand>
      {...props}
      header={hasPluginCommands ? 'Commands' : 'Agent Commands'}
      ariaLabel="Agent commands"
      renderIcon={(cmd, { isActive }) => {
        const Icon = cmd.plugin ? PluginIcon : Terminal
        return <Icon size={12} className={isActive ? 'text-[var(--color-on-accent)]' : 'text-[var(--color-text-muted)]'} />
      }}
      width={hasPluginCommands ? 'w-96' : 'w-80'}
      getKey={(cmd, i) => `${cmd.slug}-${i}`}
      getPrimary={(cmd) => cmd.command}
      getSecondary={(cmd) => cmd.description}
      secondaryClamp="line-clamp-2"
      getGroup={hasPluginCommands ? commandGroupLabel : undefined}
      renderTrailing={(cmd, { isActive }) =>
        cmd.plugin ? (
          <button
            type="button"
            title="Fill in arguments"
            aria-label={`Fill in arguments for ${cmd.command}`}
            onClick={() => onOpenForm(cmd)}
            className={`inline-flex size-6 items-center justify-center rounded-md transition-colors ${
              isActive
                ? 'text-[var(--color-on-accent)] hover:bg-[var(--color-on-accent)]/15'
                : 'text-[var(--color-text-muted)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text)]'
            }`}
          >
            <SlidersHorizontal size={12} />
          </button>
        ) : null
      }
      footer={
        hasPluginCommands ? (
          <span className="flex items-center gap-3">
            <span className="flex items-center gap-1"><kbd className={KBD}>↵</kbd> Insert</span>
            <span className={`flex items-center gap-1 transition-opacity ${formOnActive ? '' : 'opacity-40'}`}><kbd className={KBD}>→</kbd> Fill in arguments</span>
          </span>
        ) : undefined
      }
    />
  )
}
