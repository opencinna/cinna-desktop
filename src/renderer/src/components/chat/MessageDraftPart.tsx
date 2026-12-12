import type { MessagePart } from '../../../../shared/messageParts'
import { MessageDraftCard } from '../messages/MessageDraftCard'

/**
 * A `message_draft` part in the transcript (user messages step 2, D-b): the
 * draft's card when the profile's core offers drafts (`messages >= 2`, gated
 * inside {@link MessageDraftCard}), otherwise the part's own line as plain
 * text ("Message to approve: <title>").
 */
export function MessageDraftPart({ part }: { part: Pick<MessagePart, 'text' | 'draft'> }): React.JSX.Element | null {
  const line = part.text ? (
    <p data-testid="message-draft-line" className="text-[12px] text-[var(--color-text-secondary)] whitespace-pre-wrap break-words">
      {part.text}
    </p>
  ) : null
  if (!part.draft) return line
  return (
    <div data-testid="message-draft-part">
      <MessageDraftCard draftId={part.draft.draftId} fallback={line} />
    </div>
  )
}
