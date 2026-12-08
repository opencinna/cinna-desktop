import { EMPTY_COMPOSER_DRAFT, useComposerDraftStore, type ComposerDraft } from '../stores/composerDraft.store'
import { dropQueuedComposerFiles } from './composerUpload'

/** Longest excerpt handed to the row's tooltip, which clamps it to two lines. */
const EXCERPT_LENGTH = 160

/** The start of the draft on one line: its text, else what is attached to it. */
export function composerDraftExcerpt(draft: ComposerDraft): string {
  const text = draft.text.trim() || draft.pastes[0]?.text.trim() || draft.files.attachments[0]?.filename ||
    draft.notes[0]?.title || draft.pathRefs[0]?.displayPath || ''
  return text.slice(0, EXCERPT_LENGTH * 2).replace(/\s+/g, ' ').slice(0, EXCERPT_LENGTH)
}

/**
 * Empties what the user wrote and attached; uploaded files are removed as their
 * chip's × removes them. Nothing happens while the draft is being sent.
 */
export function discardComposerDraft(key: string): void {
  const draft = useComposerDraftStore.getState().drafts[key]
  if (!draft || draft.sending) return
  const { attachments } = draft.files
  dropQueuedComposerFiles(key)
  const { text, notes, pathRefs, pastes, files } = EMPTY_COMPOSER_DRAFT
  useComposerDraftStore.getState().update(key, () => ({ text, notes, pathRefs, pastes, files }))
  for (const attachment of attachments) {
    if (attachment.source === 'pending') continue
    void window.api.files.remove({ id: attachment.id, source: attachment.source ?? 'cinna' }).catch(() => {})
  }
}
