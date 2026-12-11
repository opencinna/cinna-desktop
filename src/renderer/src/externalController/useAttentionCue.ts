import { useEffect, useRef, useState } from 'react'
import { EMPTY_LIVE_SESSIONS } from '../../../shared/liveSessions'
import { ATTENTION_GAP_MS, observeAttention, type AttentionChat, type AttentionState } from './attentionCue'
import { useLiveFeedStore } from './liveFeed'
import { onPrimaryControllerChange, sendToPrimaryController } from './store'
import { useControllerVoiceStore } from './voiceBridge'

/** Sounds `attention` on the controller when a session starts waiting for the user. */
export function useAttentionCue(chats: readonly AttentionChat[] | undefined, openChatId: string | null): void {
  const live = useLiveFeedStore((s) => s.feed?.live)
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
    const next = observeAttention(state.current, { live, chats, openChatId })
    state.current = next.state
    // A cue held back by voice is dropped, not played later.
    if (!next.started || useControllerVoiceStore.getState().phase !== 'idle') return
    const now = performance.now()
    if (now - sentAt.current < ATTENTION_GAP_MS) return
    if (sendToPrimaryController({ t: 'snd', cue: 'attention' })) sentAt.current = now
  }, [live, chats, openChatId, link])
}
