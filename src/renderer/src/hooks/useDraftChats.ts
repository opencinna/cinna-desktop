import { useMemo } from 'react'
import { useAuthStore } from '../stores/auth.store'
import { composerDraftHasContent, composerDraftKey, useComposerDraftStore } from '../stores/composerDraft.store'

/**
 * Which of the listed chats hold an unsent message (`written`), which of those
 * are being sent right now, and which are empty because theirs went out
 * (`sent`). Selected as one string, so a keystroke in the composer
 * re-renders the list only when a draft starts or ends.
 */
export function useDraftChats(chats: readonly { id: string }[] | undefined): { written: Set<string>; sending: Set<string>; sent: Set<string> } {
  const profileId = useAuthStore((s) => s.currentUser?.id)
  const keys = useMemo(
    () => (chats ?? []).map((chat) => ({ id: chat.id, key: composerDraftKey(profileId, `chat:${chat.id}`) })),
    [chats, profileId]
  )
  const state = useComposerDraftStore((s) => {
    const written: string[] = []
    const sending: string[] = []
    const sent: string[] = []
    for (const { id, key } of keys) {
      const draft = s.drafts[key]
      if (!draft) continue
      if (draft.sent) sent.push(id)
      if (!composerDraftHasContent(draft)) continue
      written.push(id)
      if (draft.sending) sending.push(id)
    }
    return JSON.stringify([written, sending, sent])
  })
  return useMemo(() => {
    const [written, sending, sent] = JSON.parse(state) as [string[], string[], string[]]
    return { written: new Set(written), sending: new Set(sending), sent: new Set(sent) }
  }, [state])
}
