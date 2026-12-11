import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderHook } from '@testing-library/react'
import { createElement, type ReactNode } from 'react'
import { expect, it, vi } from 'vitest'
import { usePluginNeedsWatch } from './usePluginNeeds'

/** The needs are read again on each push that can move them, and on nothing else. */
it('re-reads on GitHub, folder, sharing, connector and credential pushes', () => {
  const pushes: Record<string, (payload?: unknown) => void> = {}
  const off = vi.fn()
  const on = (name: string) => (handler: (payload?: unknown) => void) => { pushes[name] = handler; return off }
  window.api = { github: { onChanged: on('github') }, localAgents: { onChanged: on('folder') }, sharing: { onChanged: on('sharing') }, mcp: { onStatusChanged: on('mcp') }, serviceCredentials: { onChanged: on('credentials') } } as never
  const client = new QueryClient()
  const invalidate = vi.spyOn(client, 'invalidateQueries')
  const view = renderHook(() => usePluginNeedsWatch(), { wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children) })
  pushes.folder({ agentId: 'a' })
  expect(invalidate.mock.calls).toEqual([[{ queryKey: ['plugin-needs', 'a'] }]])
  invalidate.mockClear()
  for (const name of ['mcp', 'credentials', 'sharing']) pushes[name]()
  pushes.folder({ agentId: null })
  expect(invalidate.mock.calls).toEqual(Array(4).fill([{ queryKey: ['plugin-needs'] }]))
  invalidate.mockClear()
  pushes.github({ userId: 'u' })
  expect(invalidate).toHaveBeenCalledWith({ queryKey: ['plugin-needs'] })
  view.unmount()
  expect(off).toHaveBeenCalledTimes(5)
})
