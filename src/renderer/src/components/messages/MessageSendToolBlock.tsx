import { Check, Loader2, Send } from 'lucide-react'
import { useMessageApprovals } from '../../hooks/useMessages'
import { MessageApprovalCard } from './MessageApprovalCard'
import { parseMessageSendResult } from '../../../../shared/messages'

const LINE = 'text-[11px] text-[var(--color-text-secondary)]'

/**
 * `messages_send` in the transcript, live and after a reload: the approval
 * card while it waits, then one line saying what became of it — "Sent to …",
 * or why it was not sent, in the tool's own sentence.
 */
export function MessageSendToolBlock({
  chatId,
  toolCallId,
  input,
  status,
  result,
  error
}: {
  chatId: string
  toolCallId: string
  input: Record<string, unknown> | null | undefined
  status: 'pending' | 'done' | 'error'
  result?: unknown
  error?: string
}): React.JSX.Element {
  const approvals = useMessageApprovals(status === 'pending' ? chatId : null)
  const title = typeof input?.title === 'string' ? input.title : 'message'

  if (status === 'pending') {
    const approval = approvals.find((entry) => entry.toolCallId === toolCallId)
    if (approval) return <MessageApprovalCard summary={approval} />
    return (
      <div className={`flex items-center gap-1.5 ${LINE}`} data-message-tool="pending">
        <Loader2 size={11} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
        Preparing “{title}”…
      </div>
    )
  }
  const parsed = status === 'done' ? parseMessageSendResult(result) : null
  if (parsed?.status === 'sent') {
    return (
      <div className={`flex min-w-0 items-center gap-1.5 ${LINE}`} data-message-tool="sent" title={`“${title}”`}>
        <Check size={12} aria-hidden="true" className="shrink-0 text-[var(--color-success)]" />
        <span className="truncate">{parsed.message}</span>
      </div>
    )
  }
  const reason = parsed ? (parsed.status === 'declined' ? 'you cancelled' : parsed.message) : (error ?? (typeof result === 'string' ? result : 'the request failed'))
  return (
    <div className={`flex min-w-0 items-start gap-1.5 ${LINE}`} data-message-tool={parsed?.status === 'declined' ? 'declined' : 'failed'}>
      <Send size={12} aria-hidden="true" className="mt-px shrink-0 text-[var(--color-text-muted)]" />
      <span className="break-words">Not sent — {reason}</span>
    </div>
  )
}
