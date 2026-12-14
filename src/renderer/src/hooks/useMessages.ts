import { useEffect } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { create } from 'zustand'
import { useAuthStore } from '../stores/auth.store'
import { INBOX_QUERY_KEY } from './useInbox'
import type { MessageActionOutcome, MessageAgentChoice, MessageApprovalSummary, MessageDelegationChat, MessageDraftOutcome, MessagesSupport, UserMessageFull, UserMessagesHistory } from '../../../shared/messages'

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
        // A send settled closes its `msg_` ask in main: the badge and the list read it now, not at the next poll.
        void queryClient.invalidateQueries({ queryKey: INBOX_QUERY_KEY })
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

// ---- Part B: received messages --------------------------------------------

/**
 * Main's copy of the profile's messages changed: the Inbox (its cards and
 * badge) and the history read again. On window focus main reads what changed,
 * only while the profile's core carries messages. Mounted once.
 */
export function useUserMessageEvents(): void {
  const queryClient = useQueryClient()
  const { supported } = useMessagesSupport()
  useEffect(
    () =>
      window.api.messages.onChanged(() => {
        // Cancel first: an invalidate during a query's first fetch (no data yet, as
        // right after a profile switch) joins that fetch, so the answer read before
        // this change would be kept as fresh.
        const fresh = (queryKey: readonly unknown[]): void =>
          void queryClient.cancelQueries({ queryKey }).then(() => queryClient.invalidateQueries({ queryKey }))
        fresh(INBOX_QUERY_KEY)
        fresh([...MESSAGES_KEY, 'history'])
        // Step 2: a draft card reads its draft again (the pending list moved with it).
        fresh([...MESSAGES_KEY, 'draft'])
      }),
    [queryClient]
  )
  // Step 2: one draft changed (core's event or an action in any window): its cards and the Inbox.
  useEffect(
    () =>
      window.api.messages.onDraftChanged?.((payload) => {
        void queryClient.invalidateQueries({ queryKey: messageDraftKey(payload.draftId) })
        void queryClient.invalidateQueries({ queryKey: INBOX_QUERY_KEY })
      }),
    [queryClient]
  )
  useEffect(() => {
    if (!supported) return
    const refresh = (): void => {
      void window.api.messages.refresh().catch(() => {})
    }
    window.addEventListener('focus', refresh)
    return () => window.removeEventListener('focus', refresh)
  }, [supported])
}

/** The folder agents a message can be opened with or made a task for. Read when a picker opens. */
export function useMessageAgents(enabled: boolean): { agents: MessageAgentChoice[]; loading: boolean } {
  const profileId = useAuthStore((s) => s.currentUser?.id ?? null)
  const { data, isPending } = useQuery({
    queryKey: [...MESSAGES_KEY, 'agents', profileId],
    queryFn: () => window.api.messages.agents(),
    enabled: enabled && profileId !== null,
    staleTime: 0
  })
  return { agents: data ?? [], loading: enabled && isPending }
}

/** The history (received handled or archived, sent, mutes); `box=sent` is read when it opens. */
export function useMessageHistory(enabled: boolean) {
  const profileId = useAuthStore((s) => s.currentUser?.id ?? null)
  return useQuery<UserMessagesHistory>({
    queryKey: [...MESSAGES_KEY, 'history', profileId],
    queryFn: () => window.api.messages.history(),
    enabled: enabled && profileId !== null
  })
}

/** A thread, oldest first, read when a history row expands. */
export function useMessageThread(threadId: string | null) {
  const profileId = useAuthStore((s) => s.currentUser?.id ?? null)
  return useQuery<{ ok: true; messages: UserMessageFull[] } | { ok: false; message: string }>({
    queryKey: [...MESSAGES_KEY, 'thread', profileId, threadId],
    queryFn: () => window.api.messages.thread(threadId as string),
    enabled: threadId !== null && profileId !== null
  })
}

/** Every profile's and message's {@link useMessageDelegations} key; a successful Delegate invalidates it. */
export const MESSAGE_DELEGATIONS_KEY = [...MESSAGES_KEY, 'delegations'] as const

/** The chats a received message was delegated to (Open with agent), newest first. */
export function useMessageDelegations(messageId: string | null) {
  const profileId = useAuthStore((s) => s.currentUser?.id ?? null)
  return useQuery<MessageActionOutcome<{ chats: MessageDelegationChat[] }>>({
    queryKey: [...MESSAGE_DELEGATIONS_KEY, profileId, messageId],
    queryFn: () => window.api.messages.delegations(messageId as string),
    enabled: messageId !== null && profileId !== null
  })
}

// ---- Step 2: drafts on core ---------------------------------------------------

/** One draft's query key (design: `['messages','draft',id]`). */
export const messageDraftKey = (draftId: string): readonly unknown[] => [...MESSAGES_KEY, 'draft', draftId]

/**
 * One draft as core holds it now (`messages:draft`): its body and, while
 * pending, the people matching `to`. Read only while `enabled` (the profile's
 * core says `messages >= 2`); every answer, refusals included, is data.
 */
export function useMessageDraft(draftId: string, enabled: boolean) {
  return useQuery<MessageDraftOutcome>({
    queryKey: messageDraftKey(draftId),
    queryFn: () => window.api.messages.draft(draftId),
    enabled
  })
}
