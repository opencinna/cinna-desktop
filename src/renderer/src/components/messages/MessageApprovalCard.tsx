import { MessageComposeCard, type MessageComposeEdits } from './MessageComposeCard'
import { useMessageApproval } from '../../hooks/useMessages'
import { downloadAgentFileRef, useFilePreviewStore } from '../../stores/filePreview.store'
import type { AgentFileRef } from '../../../../shared/agentFiles'
import type { MessageApprovalEdits, MessageApprovalSummary, MessageFile } from '../../../../shared/messages'

/**
 * A file the agent attaches, as the agent-file preview and download take it:
 * main's absolute path inside the agent folder (what `agent-files:authorize`
 * accepts), named by its folder-relative path.
 */
export function messageFileRef(file: MessageFile): AgentFileRef {
  return { text: file.path, path: file.absPath, displayPath: file.path, kind: 'file', inside: true }
}

/**
 * An agent asks to send a message (user messages D2): who it goes to, the
 * title and summary, the brief for their agent in full, the files — and
 * Don't send / Edit / Send. The call waits on this card, in the transcript and in
 * the Inbox alike. Edit turns the text editable and lets files be removed,
 * never added. A file row previews the file from the agent's folder (the
 * file preview's own agent-file view) or saves a copy; its right-click menu
 * offers Download. A refused send says why under the buttons and the card stays.
 * The look is {@link MessageComposeCard}'s, shared with a draft on core.
 */
export function MessageApprovalCard({ summary, onAnswered }: {
  summary: MessageApprovalSummary
  /** Sent, declined or failed for good: the sentence that settled it (the Inbox keeps its row with it). */
  onAnswered?: (sentence: string) => void
}): React.JSX.Element {
  const id = summary.requestId

  const approvalEdits = (edits: MessageComposeEdits | undefined): MessageApprovalEdits | undefined => {
    if (!edits) return undefined
    const next: MessageApprovalEdits = {}
    if (edits.recipient) next.recipient = edits.recipient
    if (edits.title !== undefined) next.title = edits.title
    if (edits.summary !== undefined) next.summary = edits.summary
    if (edits.body !== undefined) next.body = edits.body
    if (edits.removedFiles && edits.removedFiles.length > 0) {
      const removed = new Set(edits.removedFiles)
      next.files = summary.files.filter((file) => !removed.has(file.path)).map((file) => file.path)
    }
    return Object.keys(next).length ? next : undefined
  }

  const onAnswer = async (action: 'send' | 'cancel', edits: MessageComposeEdits | undefined): Promise<string | null> => {
    const result = await window.api.messages.answerApproval({ requestId: id, action, ...(action === 'send' ? { edits: approvalEdits(edits) } : {}) })
    if (!result.ok) return result.message
    onAnswered?.(result.message)
    return null
  }

  const fileFor = (key: string): MessageFile | undefined => summary.files.find((file) => file.path === key)

  const onPreviewFile = async (key: string): Promise<string | null> => {
    const file = fileFor(key)
    if (!file) return 'That file is no longer part of the message.'
    // The preview's own failures (a refused path, a vanished file) open it saying why.
    await useFilePreviewStore.getState().openAgentFile(summary.agentId, messageFileRef(file))
    return null
  }

  const onDownloadFile = async (key: string): Promise<string | null> => {
    const file = fileFor(key)
    if (!file) return 'That file is no longer part of the message.'
    const outcome = await downloadAgentFileRef(summary.agentId, messageFileRef(file))
    return outcome.status === 'failed' ? outcome.error : null
  }

  return (
    <MessageComposeCard
      view={{
        id,
        heading: `${summary.agentName} wants to send a message`,
        to: summary.to,
        recipient: summary.recipient,
        recipientUnsettled: !summary.recipient,
        candidates: summary.candidates,
        recipientNote: summary.recipientNote,
        title: summary.title,
        summary: summary.summary,
        body: summary.body,
        files: summary.files.map((file) => ({ key: file.path, label: file.path, size: file.size })),
        replyTo: summary.replyTo,
        busy: summary.busy,
        error: summary.error
      }}
      onAnswer={onAnswer}
      onPreviewFile={onPreviewFile}
      onDownloadFile={onDownloadFile}
      rootProps={{ 'data-testid': 'message-approval-card', 'data-message-approval': id }}
    />
  )
}

/**
 * The Inbox row of a `msg_…` ask: the same card as the transcript's, read by
 * its address. Once it no longer waits (another window answered, the turn
 * ended), the row's own rendering (`fallback`) stands until the row settles.
 */
export function MessageApprovalForRequest({ requestId, fallback, onAnswered }: {
  requestId: string
  fallback: React.ReactNode
  onAnswered?: (sentence: string) => void
}): React.JSX.Element {
  const { approval, loading } = useMessageApproval(requestId)
  if (approval) return <MessageApprovalCard summary={approval} onAnswered={onAnswered} />
  // Nothing while it loads, so the generic question never flashes before the card.
  return <>{loading ? null : fallback}</>
}
