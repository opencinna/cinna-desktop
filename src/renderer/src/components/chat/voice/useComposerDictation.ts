import { useCallback, useLayoutEffect, useMemo, useRef, type RefObject } from 'react'
import { dictatedText, dictationGoal, displayTyped, editOntoGoal } from './dictationSpan'
import { useTypedText } from './useTypedText'
import { useLiveDictation, useLiveDictationStore, type LiveDictation } from './liveDictation.store'
import { useVoiceErrorToast } from './useVoiceErrorToast'
import type { DictationTarget } from './VoiceInputButton'

/** What the textarea shows while a dictation is live, and where its unconfirmed partial sits. */
export interface DictationView {
  value: string
  start: number
  partialStart: number
  partialEnd: number
  caret: number
}

export interface ComposerDictation {
  /** The whole transcript after stop, where live dictation is not available. */
  appendDictation: (text: string) => void
  /** The voice button's errors, as toasts. */
  showVoiceError: (message: string | null) => void
  liveDictation: LiveDictation | null
  /** Null while no dictation is live. */
  dictationView: DictationView | null
  /** What the textarea shows: the draft, with the live words in place. */
  textValue: string
  /** For `VoiceInputButton`'s `dictation`. */
  dictationTarget: DictationTarget
  /** Ends a live dictation keeping what is shown (a paste, a drop). */
  freezeDictation: () => void
  /** The textarea's `onSelect`: a caret the user moves stays where they put it. */
  handleDictationSelect: (e: React.SyntheticEvent<HTMLTextAreaElement>) => void
  /**
   * Call first in the textarea's `onChange`: a keystroke ends a live
   * dictation keeping its words, plus the key.
   */
  endDictationOnEdit: (e: React.ChangeEvent<HTMLTextAreaElement>) => void
  /** Call first in `onKeyDown`; `true` when it handled the key (Esc cancels, Enter sends). */
  handleDictationKey: (e: React.KeyboardEvent<HTMLTextAreaElement>) => boolean
}

type Mark = { offset: number; fromEnd: boolean }

/**
 * A composer's side of voice input: the transcript joining the draft, and,
 * while main streams, the live words shown at their span. Shared by every
 * composer that has the mic (the chat composer, the build page's), so a
 * dictation behaves the same in each. The composer renders `textValue`, the
 * `DictationMirror` while `dictationView` is set, and wires the handlers.
 *
 * `setInput` must write a store, so a transcription that finishes after the
 * composer unmounted still lands in its draft.
 */
export function useComposerDictation({ draftKey, input, setInput, textareaRef }: {
  draftKey: string
  input: string
  setInput: (update: (draft: string) => string) => void
  textareaRef: RefObject<HTMLTextAreaElement | null>
}): ComposerDictation {
  // Dictated text joins the draft after a space, and the cursor goes to its end.
  // One from a draft the user has since left must not move the caret in the
  // one they are in now.
  const liveDraftKey = useRef(draftKey)
  liveDraftKey.current = draftKey
  const appendDictation = useCallback((text: string) => {
    setInput((current) => (current && !/\s$/.test(current) ? `${current} ${text}` : `${current}${text}`))
    const textarea = textareaRef.current
    if (!textarea || liveDraftKey.current !== draftKey) return
    textarea.focus()
    requestAnimationFrame(() => textarea.setSelectionRange(textarea.value.length, textarea.value.length))
  }, [setInput, draftKey, textareaRef])
  const showVoiceError = useVoiceErrorToast()
  // A live dictation shows its partial at its span; only confirmed text is in
  // the draft. Typing, a paste or a drop ends it keeping what is shown, Esc
  // keeps only the confirmed text, Enter stops and sends once the words land.
  // The words are typed out toward what the engine reports, a revision
  // backspaced and retyped (useTypedText); the draft already holds the
  // confirmed part. What is typed beyond the confirmed text is drawn lighter.
  const liveDictation = useLiveDictation(draftKey)
  const dictationConfirmed = liveDictation ? dictatedText(input, liveDictation.span) : ''
  const dictationTargetText = liveDictation ? dictationGoal(dictationConfirmed, liveDictation.partial) : ''
  const typedDictation = useTypedText(dictationTargetText, liveDictation !== null)
  const dictationView = useMemo<DictationView | null>(() => {
    if (!liveDictation) return null
    const shown = displayTyped(input, liveDictation.span, typedDictation)
    const confirmedShown = Math.min(typedDictation.length, dictationConfirmed.length)
    return { value: shown.value, start: shown.start, partialStart: shown.start + confirmedShown, partialEnd: shown.end, caret: shown.end }
  }, [liveDictation, input, typedDictation, dictationConfirmed])
  const textValue = dictationView?.value ?? input
  const dictationTarget = useMemo(() => ({ draftKey, setDraft: setInput }), [draftKey, setInput])
  const freezeDictation = useCallback(() => {
    useLiveDictationStore.getState().live[draftKey]?.controls.freeze()
  }, [draftKey])
  // The caret follows the dictation's end unless the user put it elsewhere;
  // there it keeps its place, counted from the end when it sits after the
  // dictation, since the text grows only at the dictation.
  // A user selection is kept whole: each end as an offset from the start
  // when before the dictation, from the end when after it.
  const dictationCaret = useRef<{ follow: boolean; start: Mark; end: Mark } | null>(null)
  const appliedCaret = useRef<{ start: number; end: number } | null>(null)
  useLayoutEffect(() => {
    const el = textareaRef.current
    if (!dictationView || !liveDictation || !el) {
      dictationCaret.current = null
      appliedCaret.current = null
      return
    }
    if (document.activeElement !== el) return
    const caret = (dictationCaret.current ??= { follow: true, start: { offset: 0, fromEnd: false }, end: { offset: 0, fromEnd: false } })
    const replace = liveDictation.span.replace
    let start: number
    let end: number
    if (caret.follow && replace && dictationView.partialEnd === dictationView.partialStart) {
      // The selection it will replace stays selected until the first words.
      start = replace.from
      end = replace.to
    } else if (caret.follow) {
      start = end = dictationView.caret
    } else {
      const at = (mark: Mark): number => Math.max(0, Math.min(mark.fromEnd ? el.value.length - mark.offset : mark.offset, el.value.length))
      start = at(caret.start)
      end = at(caret.end)
    }
    appliedCaret.current = { start, end }
    if (el.selectionStart !== start || el.selectionEnd !== end) el.setSelectionRange(start, end)
  }, [dictationView, liveDictation, textareaRef])
  const handleDictationSelect = (e: React.SyntheticEvent<HTMLTextAreaElement>): void => {
    if (!dictationView) return
    const el = e.currentTarget
    const { selectionStart: start, selectionEnd: end } = el
    const applied = appliedCaret.current
    if (applied && applied.start === start && applied.end === end) return
    if (start === end && end === dictationView.caret) {
      dictationCaret.current = { follow: true, start: { offset: 0, fromEnd: false }, end: { offset: 0, fromEnd: false } }
      return
    }
    const mark = (pos: number): Mark => pos >= dictationView.partialEnd && pos > dictationView.partialStart
      ? { offset: el.value.length - pos, fromEnd: true }
      : { offset: pos, fromEnd: false }
    dictationCaret.current = { follow: false, start: mark(start), end: mark(end) }
    appliedCaret.current = { start, end }
  }
  // The event's value holds only what was typed out so far, so the key is
  // moved onto the whole text (words still typing out, confirmed ones above
  // all, would be lost otherwise).
  const endDictationOnEdit = (e: React.ChangeEvent<HTMLTextAreaElement>): void => {
    if (!liveDictation) return
    if (!dictationView) {
      liveDictation.controls.freeze()
      return
    }
    const el = e.target
    const full = displayTyped(input, liveDictation.span, dictationTargetText)
    const moved = editOntoGoal(
      { value: dictationView.value, start: dictationView.start, end: dictationView.partialEnd },
      el.value,
      el.selectionEnd,
      full,
      typedDictation,
      dictationTargetText
    )
    liveDictation.controls.freeze()
    if (moved && moved.value !== el.value) {
      el.value = moved.value
      el.setSelectionRange(moved.caret, moved.caret)
    }
  }
  const handleDictationKey = (e: React.KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (!liveDictation || e.nativeEvent.isComposing) return false
    if (e.key === 'Escape') {
      e.preventDefault()
      liveDictation.controls.cancel()
      return true
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      liveDictation.controls.send()
      return true
    }
    return false
  }
  return { appendDictation, showVoiceError, liveDictation, dictationView, textValue, dictationTarget, freezeDictation, handleDictationSelect, endDictationOnEdit, handleDictationKey }
}
