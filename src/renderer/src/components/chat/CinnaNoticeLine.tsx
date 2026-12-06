import { useState } from 'react'
import { CheckCircle2, CircleSlash, ChevronDown, Hammer, Undo2, XCircle, type LucideIcon } from 'lucide-react'
import type { CapabilitySystemNotice } from '../../../../shared/capabilityDiscovery'

/** The sentence and glyph a continuation's notice is drawn as. Built from the notice, never from the content. */
export function cinnaNoticeSentence(notice: CapabilitySystemNotice): { text: string; icon: LucideIcon; tone: string } {
  const muted = 'text-[var(--color-text-muted)]'
  if (notice.kind === 'building_mode') return { text: 'Switched this chat to building mode', icon: Hammer, tone: muted }
  const action = notice.action ?? null
  // A phase-2 action's item is not an addon (S5); phase 1 keeps its words.
  const phase2 = action === 'use_in_chat' || action === 'delegate' || action === 'install_agent'
  const title = notice.title || (phase2 ? 'the item' : 'the addon')
  const success = 'text-[var(--color-success)]'
  const danger = 'text-[var(--color-danger)]'
  switch (notice.state) {
    case 'ready': {
      const text =
        action === 'use_in_chat' ? `Told the agent: you shared ${title}`
          : action === 'delegate' ? `Told the agent: you approved delegating to ${title}`
            : action === 'install_agent' ? `Told the agent: ${title} is installed as a new agent`
              : action === 'connect' ? `Told the agent: ${title} is connected`
                : `Told the agent: ${title} is installed`
      return { text, icon: CheckCircle2, tone: success }
    }
    case 'failed': {
      const text =
        action === 'use_in_chat' ? `Told the agent: sharing ${title} failed`
          : action === 'delegate' ? `Told the agent: delegating to ${title} failed`
            : action === 'install_agent' ? `Told the agent: installing ${title} as a new agent failed`
              : action === 'connect' ? `Told the agent: connecting ${title} failed`
                : `Told the agent: installing ${title} failed`
      return { text, icon: XCircle, tone: danger }
    }
    case 'dismissed':
      return { text: `Told the agent: you dismissed ${title}`, icon: CircleSlash, tone: muted }
    case 'undone':
      return { text: `Told the agent: ${title} was removed`, icon: Undo2, tone: muted }
  }
}

/**
 * A desktop-authored continuation (`[Cinna] …`) as one centred status line,
 * not a bubble: the person did not write it and the agent did not say it.
 * The words actually sent are behind the chevron, as plain text.
 */
export function CinnaNoticeLine({ notice, content }: { notice: CapabilitySystemNotice; content: string }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const { text, icon: Icon, tone } = cinnaNoticeSentence(notice)
  const label = open ? 'Hide what was sent' : 'Show what was sent'
  return (
    <div className="my-1 flex justify-center" data-cinna-notice={notice.kind === 'building_mode' ? 'building_mode' : notice.state}>
      <div className="w-full max-w-lg min-w-0 rounded-lg bg-[var(--color-bg-secondary)] px-3 py-1.5 text-[11px] text-[var(--color-text-secondary)]">
        <div className="flex min-w-0 items-center gap-1.5">
          <Icon size={12} aria-hidden="true" className={`shrink-0 ${tone}`} />
          <span className="min-w-0 flex-1 truncate" title={text}>{text}</span>
          <button type="button" aria-expanded={open} aria-label={label} title={label} onClick={() => setOpen((value) => !value)}
            className="shrink-0 rounded p-0.5 text-[var(--color-text-secondary)] transition-colors hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text)]">
            <ChevronDown size={12} aria-hidden="true" className={`transition-transform duration-150 ${open ? 'rotate-180' : ''}`} />
          </button>
        </div>
        {open && (
          <p data-cinna-notice-content className="mt-1 whitespace-pre-wrap break-words text-[var(--color-text-muted)]">
            Sent to the agent: {content}
          </p>
        )}
      </div>
    </div>
  )
}
