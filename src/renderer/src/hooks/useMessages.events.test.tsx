import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderHook, act, waitFor } from '@testing-library/react'
import { createElement, type ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'

/**
 * Right after a profile switch the history's first read can answer from
 * before main's first sync of that profile, and `messages:changed` lands
 * while that read is still out. A plain invalidate joins a first fetch (no
 * data yet) and the empty answer stays; the list showed nothing until the
 * Inbox was opened again.
 */

let changed: (() => void) | null = null
const answers: Array<(value: unknown) => void> = []
const history = vi.fn(() => new Promise((resolve) => answers.push(resolve)))

;(window as unknown as { api: unknown }).api = {
  messages: {
    history,
    refresh: () => Promise.resolve(),
    onChanged: (handler: () => void) => {
      changed = handler
      return () => { changed = null }
    },
    onDraftChanged: () => () => undefined
  }
}

const { useAuthStore } = await import('../stores/auth.store')
const { useMessageHistory, useUserMessageEvents } = await import('./useMessages')

describe('useUserMessageEvents — a change during the history’s first read', () => {
  it('reads the history again, so the answer from before the change is not kept', async () => {
    useAuthStore.getState().setCurrentUser({ id: 'profile-b' } as never)
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const wrapper = ({ children }: { children: ReactNode }): React.JSX.Element =>
      createElement(QueryClientProvider, { client }, children)

    const { result } = renderHook(() => {
      useUserMessageEvents()
      return useMessageHistory(true)
    }, { wrapper })
    await waitFor(() => expect(history).toHaveBeenCalledTimes(1))

    // Main's first sync lands while the first read is still out.
    await act(async () => changed?.())
    await act(async () => answers[0]?.({ messages: [], mutes: [], error: null }))

    await waitFor(() => expect(history).toHaveBeenCalledTimes(2))
    await act(async () => answers[1]?.({ messages: [{ id: 'm1' }], mutes: [], error: null }))
    await waitFor(() => expect(result.current.data?.messages).toEqual([{ id: 'm1' }]))
  })
})
