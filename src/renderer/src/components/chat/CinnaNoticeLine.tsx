import { CheckCircle2, CircleSlash, Clock, Hammer, Send, Undo2, XCircle, type LucideIcon } from 'lucide-react'
import type { CapabilitySystemNotice } from '../../../../shared/capabilityDiscovery'
import { clipText } from '../../utils/toolStepPairs'
import { DisclosureBlock } from './DisclosureBlock'

/** The sentence and glyph a continuation's notice is drawn as. Built from the notice, never from the content. */
export function cinnaNoticeSentence(notice: CapabilitySystemNotice): { text: string; icon: LucideIcon } {
  if (notice.kind === 'building_mode') return { text: 'Switched this chat to building mode', icon: Hammer }
  if (notice.kind === 'message_draft') {
    // The draft's own card says what happened and to whom; this line says what the agent was told.
    switch (notice.state) {
      case 'sent':
        return { text: 'Told the agent: you sent it.', icon: Send }
      case 'declined':
        return { text: "Told the agent: you didn't send it.", icon: CircleSlash }
      case 'expired':
        return { text: 'Told the agent: it expired unsent.', icon: Clock }
    }
  }
  const action = notice.action ?? null
  // A phase-2 action's item is not an addon (S5); phase 1 keeps its words.
  const phase2 = action === 'use_in_chat' || action === 'delegate' || action === 'install_agent'
  const title = notice.title || (phase2 ? 'the item' : 'the addon')
  switch (notice.state) {
    case 'ready': {
      const text =
        action === 'use_in_chat' ? `Told the agent: you shared ${title}`
          : action === 'delegate' ? `Told the agent: you approved delegating to ${title}`
            : action === 'install_agent' ? `Told the agent: ${title} is installed as a new agent`
              : action === 'connect' ? `Told the agent: ${title} is connected`
                : `Told the agent: ${title} is installed`
      return { text, icon: CheckCircle2 }
    }
    case 'failed': {
      const text =
        action === 'use_in_chat' ? `Told the agent: sharing ${title} failed`
          : action === 'delegate' ? `Told the agent: delegating to ${title} failed`
            : action === 'install_agent' ? `Told the agent: installing ${title} as a new agent failed`
              : action === 'connect' ? `Told the agent: connecting ${title} failed`
                : `Told the agent: installing ${title} failed`
      return { text, icon: XCircle }
    }
    case 'dismissed':
      return { text: `Told the agent: you dismissed ${title}`, icon: CircleSlash }
    case 'undone':
      return { text: `Told the agent: ${title} was removed`, icon: Undo2 }
  }
}

/** What the notice's dot and line are found by: `building_mode`, `message_draft:<state>`, or the proposal's state. */
export function cinnaNoticeId(notice: CapabilitySystemNotice): string {
  if (notice.kind === 'building_mode') return 'building_mode'
  return notice.kind === 'message_draft' ? `message_draft:${notice.state}` : notice.state
}

/** A message about something that failed: red, where the others are blue. */
export function cinnaNoticeFailed(notice: CapabilitySystemNotice): boolean {
  return notice.kind === 'capability_proposal' && notice.state === 'failed'
}

/** The blue of the desktop's own messages, the same as an agent notice's dot; red for a failure. */
const iconTone = (notice: CapabilitySystemNotice): string =>
  cinnaNoticeFailed(notice) ? 'text-[var(--color-danger)]' : 'text-[var(--color-severity-info)]'

/**
 * A desktop-authored continuation (`[Cinna] …`) as one quiet line, not a
 * bubble: the person did not write it and the agent did not say it. In compact
 * mode it is a blue dot (red for a failure) among the tool steps and this is its expanded row. The
 * words actually sent are behind the chevron, as plain text.
 */
export function CinnaNoticeLine({ notice, content }: { notice: CapabilitySystemNotice; content: string }): React.JSX.Element {
  const { text, icon: Icon } = cinnaNoticeSentence(notice)
  return (
    <div data-cinna-notice={cinnaNoticeId(notice)}>
      <DisclosureBlock icon={<Icon size={11} aria-hidden="true" className={`shrink-0 ${iconTone(notice)}`} />} header={<span title={text}>{text}</span>}>
        <p data-cinna-notice-content className="px-2.5 pb-2 text-[11px] whitespace-pre-wrap break-words text-[var(--color-text-muted)]">
          Sent to the agent: {content}
        </p>
      </DisclosureBlock>
    </div>
  )
}

const PREVIEW_MAX_LINES = 12
const PREVIEW_MAX_CHARS = 800

/** The notice in its dot's hover preview: the sentence, then the head of what was sent (a shared article can be 20k characters). */
export function CinnaNoticePreview({ notice, content }: { notice: CapabilitySystemNotice; content: string }): React.JSX.Element {
  const { text, icon: Icon } = cinnaNoticeSentence(notice)
  return (
    <>
      <div className="flex items-start gap-1 text-[var(--color-text)]">
        <Icon size={11} aria-hidden="true" className={`mt-0.5 shrink-0 ${iconTone(notice)}`} />
        <span className="min-w-0 break-words">{text}</span>
      </div>
      <p className="mt-1 whitespace-pre-wrap break-words text-[var(--color-text-secondary)]">
        {clipText(content, PREVIEW_MAX_LINES, PREVIEW_MAX_CHARS).text}
      </p>
    </>
  )
}
