import { useCallback, useRef } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { useChatStore } from '../../stores/chat.store'

export interface ComposerTargetStream {
  /** The store's port stream is running, and it is this composer's chat's. */
  portStreaming: boolean
  /** That stream's request id, or null. */
  requestId: string | null
  /** What that running turn took in from the user (steered messages). */
  steeredTexts: string[]
}

const NO_STEERED: string[] = []

/**
 * The chat store holds one port stream: the chat last on screen's. A composer
 * reads it only when that chat is its own target, so one mounted beside
 * another chat (the task page's, a new-chat composer) never shows, steers or
 * stops another chat's turn. The steered texts go through `useShallow`, by
 * element, so streamed chunks do not re-render the composer.
 */
export function useComposerTargetStream(chatId: string | null): ComposerTargetStream {
  const portStreaming = useChatStore((state) => chatId !== null && state.activeChatId === chatId && state.isStreaming)
  const requestId = useChatStore((state) =>
    chatId !== null && state.activeChatId === chatId ? state.activeRequestId : null)
  const steeredTexts = useChatStore(useShallow((state) =>
    chatId === null || state.activeChatId !== chatId
      ? NO_STEERED
      : state.streamingBlocks.flatMap((block) => (block.type === 'user' && block.content.trim() ? [block.content] : []))))
  return { portStreaming, requestId, steeredTexts }
}

/**
 * Where the composer's send errors go: the caller's sink when it gives one
 * (`onSendError`, with its current `sendError` for the comparisons), else the
 * chat store's `sendError`, which the chat workspace shows as a banner.
 * `current()` reads the sink's present value, for callbacks that compare.
 */
export function useComposerSendError(
  sendError: string | null | undefined,
  onSendError: ((message: string | null) => void) | undefined
): { setSendError: (message: string | null) => void; current: () => string | null } {
  const storeSet = useChatStore((state) => state.setSendError)
  const sinkRef = useRef({ sendError, onSendError })
  sinkRef.current = { sendError, onSendError }
  const setSendError = useCallback((message: string | null): void => {
    const sink = sinkRef.current.onSendError
    if (sink) sink(message)
    else storeSet(message)
  }, [storeSet])
  const current = useCallback((): string | null =>
    sinkRef.current.onSendError ? sinkRef.current.sendError ?? null : useChatStore.getState().sendError,
  [])
  return { setSendError, current }
}
