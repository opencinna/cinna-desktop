import { useEffect, useRef, useState } from 'react'
import { EMPTY_LIVE_SESSIONS } from '../../../shared/liveSessions'
import { ATTENTION_GAP_MS, observeAttention, type AttentionChat, type AttentionState } from './attentionCue'
import { useChatDetail } from '../hooks/useChat'
import { useLiveFeedStore } from './liveFeed'
import { onPrimaryControllerChange, sendToPrimaryController } from './store'
import { useControllerVoiceStore } from './voiceBridge'

/** Sounds `attention` on the controller when a session starts waiting for the user. */
export function useAttentionCue(chats: readonly AttentionChat[] | undefined, openChatId: string | null): void {
  const live = useLiveFeedStore((s) => s.feed?.live)
  // The list leaves hidden chats out. A record cached from an earlier visit is
  // not used: what changed since would sound on opening.
  const detail = useChatDetail(openChatId)
  const record = detail.isFetchedAfterMount ? detail.data : null
  const hidden = record && record.id === openChatId && record.hiddenFromList ? record : null
  const hiddenId = hidden?.id
  const hiddenResult = hidden?.lastRunResult
  const state = useRef<AttentionState | null>(null)
  const sentAt = useRef(-Infinity)
  // A controller that came or took over starts from what already waits.
  const [link, setLink] = useState(0)
  useEffect(
    () => onPrimaryControllerChange(() => {
      state.current = null
      setLink((n) => n + 1)
    }),
    []
  )
  useEffect(() => {
    // No controller, or not read yet (also after a profile switch).
    if (!live || live === EMPTY_LIVE_SESSIONS || !chats) {
      state.current = null
      return
    }
    const openUnlisted = hiddenId ? { id: hiddenId, lastRunResult: hiddenResult } : null
    const next = observeAttention(state.current, { live, chats, openChatId, openUnlisted })
    state.current = next.state
    // A cue held back by voice is dropped, not played later.
    if (!next.started || useControllerVoiceStore.getState().phase !== 'idle') return
    const now = performance.now()
    if (now - sentAt.current < ATTENTION_GAP_MS) return
    if (sendToPrimaryController({ t: 'snd', cue: 'attention' })) sentAt.current = now
  }, [live, chats, openChatId, hiddenId, hiddenResult, link])
}
