import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderHook, act } from '@testing-library/react'
import { createElement, type ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'

let onLogin: ((payload: { engine: 'claude' | 'codex' | 'antigravity' }) => void) | null = null
const none = (): (() => void) => () => undefined
;(window as unknown as { api: unknown }).api = {
  engine: {
    onState: none, onCodexState: none, onClaudeState: none, onAntigravityState: none,
    onLoginChanged: (handler: typeof onLogin) => { onLogin = handler; return () => { onLogin = null } }
  }
}

const { useEngineWatch } = await import('./useEngine')

describe('useEngineWatch — an engine login found gone', () => {
  it('re-reads that engine’s auth answer, the chat modes and the agents, and not another engine’s', async () => {
    const client = new QueryClient()
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    const wrapper = ({ children }: { children: ReactNode }): React.JSX.Element =>
      createElement(QueryClientProvider, { client }, children)
    renderHook(() => useEngineWatch(), { wrapper })
    await act(async () => onLogin?.({ engine: 'codex' }))
    const keys = invalidate.mock.calls.map(([filter]) => JSON.stringify((filter as { queryKey: unknown }).queryKey))
    expect(keys).toEqual(expect.arrayContaining([JSON.stringify(['codex-auth']), JSON.stringify(['chat-modes']), JSON.stringify(['agents'])]))
    expect(keys).not.toContain(JSON.stringify(['claude-auth']))
    expect(invalidate.mock.calls.every(([, options]) => (options as { cancelRefetch?: boolean }).cancelRefetch === false)).toBe(true)
  })
})
