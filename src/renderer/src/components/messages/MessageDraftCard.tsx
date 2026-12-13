import { useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { CircleSlash, Clock, Send } from 'lucide-react'
import { MessageComposeCard, type MessageComposeEdits } from './MessageComposeCard'
import { messageDraftKey, useMessageDraft, useMessagesSupport } from '../../hooks/useMessages'
import { INBOX_QUERY_KEY } from '../../hooks/useInbox'
import { useFilePreviewStore } from '../../stores/filePreview.store'
import { unwrapIpcError } from '../../utils/ipcError'
import { previewKindFor } from '../../../../shared/filePreview'
import {
  draftStatusLine,
  draftsSupported,
  type MessageDraftDetail,
  type MessageDraftOutcome,
  type MessageDraftSendEdits,
  type MessageRecipient
} from '../../../../shared/messages'

const MUTED = 'text-[var(--color-text-muted)]'

/**
 * A message a cloud agent or the CLI prepared on core, waiting for its
 * owner (user messages step 2, D-c/D-d): the same card as an agent's
 * `messages_send` ({@link MessageComposeCard}) — recipient (a picker while
 * `to` matched several people or nobody), title, summary, brief, files
 * (removable in Edit; a row previews the file or saves it, the right-click
 * menu downloads it), Don't send / Edit / Send. Core holds the draft; a
 * pick is saved there at once so every surface sees it.
 *
 * Settled (sent, declined, expired): one quiet line instead of the card.
 * A refusal says why and closes nothing (UX rule 6): "changed somewhere
 * else" shows the draft as core holds it now with the sentence, and the
 * card stays.
 *
 * Each answer is written into the query cache from here, not from a
 * mutate-level callback, so it lands even when the card unmounted while
 * the request ran. Nothing is read or shown unless the profile's core says
 * `messages >= 2`; `fallback` stands in then.
 */
export function MessageDraftCard({ draftId, compact, fallback, onActed, heading, fill }: {
  draftId: string
  /** Leaves out the brief until Edit (a list row). */
  compact?: boolean
  /** Rendered instead when the profile's core does not offer drafts. */
  fallback?: React.ReactNode
  /** The card's heading instead of "<source> wants to send a message" (a row that names the source itself). */
  heading?: string
  /** Fills its container (a row that sets the width). */
  fill?: boolean
  /** Send or Don't send was pressed (called before the answer, so a list can keep the row while it settles). */
  onActed?: () => void
}): React.JSX.Element | null {
  const support = useMessagesSupport()
  const on = draftsSupported(support)
  const queryClient = useQueryClient()
  const { data, isPending } = useMessageDraft(draftId, on)
  /** A sentence from the last answer (a refusal that re-read the draft, a failed pick). */
  const [notice, setNotice] = useState<string | null>(null)
  /** A recipient pick is being saved on core: Send waits, or core would refuse it as changed. */
  const [picking, setPicking] = useState(0)
  /** The last draft read, kept while a later read fails, so a dropped connection closes nothing. */
  const last = useRef<MessageDraftDetail | null>(null)
  /** Once the recipient needed a pick in this mount, the picker stays (nothing below it moves after the pick). */
  const unsettled = useRef(false)
  /** The sentence about `to` from before the pick, kept after it for the same reason. */
  const note = useRef<string | null>(null)

  if (data?.ok) last.current = data.draft
  else if (data?.draft) last.current = data.draft
  const draft = last.current

  if (!on) return <>{fallback ?? null}</>
  if (!draft) {
    if (isPending || !data || data.ok) return null
    return <p data-testid="message-draft-unavailable" className={`text-[11px] ${MUTED}`}>{data.message}</p>
  }

  const status = draftStatusLine(draft)
  if (status !== null) {
    return (
      <div data-message-draft={draftId} data-status={draft.status}>
        <p data-testid="message-draft-status" className={`flex items-center gap-1.5 text-[12px] ${draft.status === 'sent' ? 'text-[var(--color-text-secondary)]' : MUTED}`}>
          {draft.status === 'sent'
            ? <Send size={12} aria-hidden="true" className="shrink-0" />
            : draft.status === 'expired'
              ? <Clock size={12} aria-hidden="true" className="shrink-0" />
              : <CircleSlash size={12} aria-hidden="true" className="shrink-0" />}
          <span className="min-w-0 truncate">{status}</span>
        </p>
        {notice && <p data-testid="message-draft-note" className={`mt-0.5 text-[11px] ${MUTED}`}>{notice}</p>}
      </div>
    )
  }

  if (draft.recipientState !== 'resolved') unsettled.current = true
  const readError = data && !data.ok ? data.message : null

  const store = (next: MessageDraftDetail): void => {
    last.current = next
    queryClient.setQueryData<MessageDraftOutcome>(messageDraftKey(draftId), { ok: true, draft: next })
  }

  /** What an answer means for the card; returns the sentence to show under the buttons, if any. */
  const settle = (out: MessageDraftOutcome): string | null => {
    void queryClient.invalidateQueries({ queryKey: INBOX_QUERY_KEY })
    if (out.ok) {
      store(out.draft)
      return null
    }
    if (out.draft) {
      store(out.draft)
      if (out.code === 'draft_changed') {
        setNotice(out.message)
        return null
      }
      if (out.code === 'draft_expired') {
        setNotice(out.message)
        return null
      }
      // `draft_not_pending`: answered elsewhere; its settled line says how.
      if (out.code === 'draft_not_pending' && out.draft.status !== 'pending') return null
    }
    return out.message
  }

  const sendEdits = (edits: MessageComposeEdits | undefined): MessageDraftSendEdits | undefined => {
    if (!edits) return undefined
    const next: MessageDraftSendEdits = {}
    if (edits.recipient) next.recipientId = edits.recipient.id
    if (edits.title !== undefined) next.title = edits.title
    if (edits.summary !== undefined) next.summary = edits.summary
    if (edits.body !== undefined) next.body = edits.body
    if (edits.removedFiles && edits.removedFiles.length > 0) next.removeFileIds = edits.removedFiles
    return Object.keys(next).length ? next : undefined
  }

  const onAnswer = async (action: 'send' | 'cancel', edits: MessageComposeEdits | undefined): Promise<string | null> => {
    setNotice(null)
    onActed?.()
    const out = action === 'send'
      ? await window.api.messages.sendDraft(draftId, sendEdits(edits))
      : await window.api.messages.declineDraft(draftId)
    return settle(out)
  }

  const onPickRecipient = (person: MessageRecipient): void => {
    setNotice(null)
    setPicking((n) => n + 1)
    window.api.messages
      .pickDraftRecipient(draftId, person.id)
      .then((out) => {
        if (out.ok) store(out.draft)
        else {
          if (out.draft) store(out.draft)
          setNotice(out.message)
        }
      })
      .catch((err) => setNotice(unwrapIpcError(err, 'The choice couldn’t be saved on Cinna; it goes with Send.')))
      .finally(() => setPicking((n) => n - 1))
  }

  const onDownloadFile = async (key: string): Promise<string | null> => {
    const name = draft.files.find((file) => file.id === key)?.name ?? 'file'
    const result = await window.api.messages.saveDraftFile({ draftId, fileId: key, name })
    return result.ok ? null : result.message
  }

  // The preview's own failures (core refused, too large) show in it, as for a received message's file.
  const onPreviewFile = async (key: string): Promise<string | null> => {
    const file = draft.files.find((entry) => entry.id === key)
    if (!file) return 'That file is no longer on Cinna.'
    const kind = previewKindFor(file.name, file.mimeType || undefined)
    if (!kind) return onDownloadFile(key)
    await useFilePreviewStore.getState().openMessageFilePreview({ holder: 'draft', id: draftId, fileId: file.id, filename: file.name, mimeType: file.mimeType }, kind)
    return null
  }

  const recipientNote = draft.recipientState === 'ambiguous'
    ? `More than one person matches “${draft.to}”; pick one.`
    : draft.recipientState === 'unknown'
      ? `No one on ${support.instanceName || 'Cinna'} matches “${draft.to}”; search for the person.`
      : null
  if (recipientNote) note.current = recipientNote

  return (
    <MessageComposeCard
      compact={compact}
      fill={fill}
      view={{
        id: `draft-${draftId}`,
        heading: heading ?? `${draft.agent?.name && draft.agent.name !== draft.sourceLabel ? `${draft.sourceLabel} (${draft.agent.name})` : draft.sourceLabel} wants to send a message`,
        to: draft.to,
        recipient: draft.recipient,
        recipientUnsettled: unsettled.current,
        candidates: draft.candidates,
        recipientNote: unsettled.current ? note.current : null,
        title: draft.title,
        summary: draft.summary,
        body: draft.body,
        files: draft.files.map((file) => ({ key: file.id, label: file.name, size: file.size, ...(file.mimeType ? { mimeType: file.mimeType } : {}) })),
        replyTo: draft.replyTo,
        busy: false,
        holding: picking > 0,
        error: notice ?? readError
      }}
      onAnswer={onAnswer}
      onPickRecipient={onPickRecipient}
      onPreviewFile={onPreviewFile}
      onDownloadFile={onDownloadFile}
      rootProps={{ 'data-testid': 'message-draft-card', 'data-message-draft': draftId }}
    />
  )
}
