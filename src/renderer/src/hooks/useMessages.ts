import { useEffect } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { create } from 'zustand'
import { useAuthStore } from '../stores/auth.store'
import type { MessageApprovalSummary, MessagesSupport } from '../../../shared/messages'

/** Every user-messages query; a `messages:approvals-changed` event reads the approvals again. */
export const MESSAGES_KEY = ['messages'] as const

const UNSUPPORTED: MessagesSupport = { supported: false }

interface SupportState {
  /** The profile the answer is for; an answer for another profile is no answer. */
  profileId: string | null
  support: MessagesSupport
  set: (profileId: string, support: MessagesSupport) => void
}

/** Main's answer to "can this profile send messages?", loaded by {@link useMessagesSupportLoader}. */
export const useMessagesSupportStore = create<SupportState>((set) => ({
  profileId: null,
  support: UNSUPPORTED,
  set: (profileId, support) => set({ profileId, support })
}))

/**
 * Whether the active profile can send user messages (a signed-in Cinna
 * account whose core carries them). False until main has answered for this
 * profile, and on any failure — every message surface stays hidden then (V9).
 */
export function useMessagesSupport(): MessagesSupport {
  const profileId = useAuthStore((s) => s.currentUser?.id ?? null)
  const answered = useMessagesSupportStore((s) => s.profileId)
  const support = useMessagesSupportStore((s) => s.support)
  return profileId !== null && answered === profileId ? support : UNSUPPORTED
}

/**
 * Asks main for the profile's support when the profile changes and when the
 * window regains focus, and takes the answer main pushes whenever it changes.
 * Mounted once, in the messages host.
 */
export function useMessagesSupportLoader(): void {
  const profileId = useAuthStore((s) => s.currentUser?.id ?? null)
  useEffect(() => {
    if (profileId === null) return
    let cancelled = false
    // A pushed answer is newer than a reply to a question asked before it.
    let pushes = 0
    const load = (): void => {
      const asked = pushes
      window.api.messages
        .support()
        .then((support) => {
          if (!cancelled && pushes === asked) useMessagesSupportStore.getState().set(profileId, support)
        })
        .catch(() => {
          if (!cancelled && pushes === asked) useMessagesSupportStore.getState().set(profileId, UNSUPPORTED)
        })
    }
    load()
    window.addEventListener('focus', load)
    const unsubscribePush = window.api.messages.onSupportChanged((payload) => {
      if (cancelled || payload.profileId !== profileId) return
      pushes += 1
      useMessagesSupportStore.getState().set(profileId, payload.support)
    })
    return () => {
      cancelled = true
      window.removeEventListener('focus', load)
      unsubscribePush()
    }
  }, [profileId])
}

/** Reads the pending sends again when main says one opened, changed or settled. Mounted once. */
export function useMessageEvents(): void {
  const queryClient = useQueryClient()
  useEffect(
    () =>
      window.api.messages.onApprovalsChanged(() => {
        void queryClient.invalidateQueries({ queryKey: [...MESSAGES_KEY, 'approvals'] })
        void queryClient.invalidateQueries({ queryKey: [...MESSAGES_KEY, 'approval'] })
      }),
    [queryClient]
  )
}

const NO_APPROVALS: MessageApprovalSummary[] = []

/** A chat's pending sends (approval cards). */
export function useMessageApprovals(chatId: string | null): MessageApprovalSummary[] {
  const profileId = useAuthStore((s) => s.currentUser?.id ?? null)
  const { data } = useQuery({
    queryKey: [...MESSAGES_KEY, 'approvals', profileId, chatId],
    queryFn: () => window.api.messages.approvals(chatId as string),
    enabled: chatId !== null && profileId !== null
  })
  return data ?? NO_APPROVALS
}

/** One pending send by its Inbox address, or null once it no longer waits. */
export function useMessageApproval(requestId: string | null): { approval: MessageApprovalSummary | null; loading: boolean } {
  const profileId = useAuthStore((s) => s.currentUser?.id ?? null)
  const { data, isPending } = useQuery({
    queryKey: [...MESSAGES_KEY, 'approval', profileId, requestId],
    queryFn: () => window.api.messages.approval(requestId as string),
    enabled: requestId !== null && profileId !== null
  })
  return { approval: data ?? null, loading: requestId !== null && isPending }
}
