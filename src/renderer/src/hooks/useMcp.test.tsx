import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook } from '@testing-library/react'
import { createElement, type ReactNode } from 'react'
import { expect, it, vi } from 'vitest'
import { useMcpProviders, useUpsertMcpProvider } from './useMcp'
import { addonPluginStatusKey } from './useAddonDirectory'

it('throws main’s refusal with its sentence and its code, so a policy refusal is told from a retry', async () => {
  const upsert = vi.fn(async () => ({ id: '', success: false, ok: false as const, code: 'policy' as const, message: 'Your admin does not allow connectors from public MCP registries.' }))
  window.api = { mcp: { upsert } } as never
  const client = new QueryClient()
  const { result } = renderHook(() => useUpsertMcpProvider(), {
    wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children)
  })
  await expect(result.current.mutateAsync({ name: 'Ledger', transportType: 'streamable-http' })).rejects.toMatchObject({
    message: 'Your admin does not allow connectors from public MCP registries.',
    code: 'policy'
  })
})

it('a connector status change reads every agent’s plugin status again, so a plugin row shows its sign-in step', () => {
  let notify: () => void = () => undefined
  window.api = { mcp: { list: vi.fn(async () => []), onStatusChanged: (cb: () => void) => { notify = cb; return () => undefined } } } as never
  const client = new QueryClient()
  client.setQueryData(addonPluginStatusKey('agent-1'), { ok: true, plugins: [] })
  client.setQueryData(addonPluginStatusKey('agent-2'), { ok: true, plugins: [] })
  renderHook(() => useMcpProviders(), {
    wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children)
  })
  expect(client.getQueryState(addonPluginStatusKey('agent-1'))?.isInvalidated).toBe(false)
  act(() => notify())
  expect(client.getQueryState(addonPluginStatusKey('agent-1'))?.isInvalidated).toBe(true)
  expect(client.getQueryState(addonPluginStatusKey('agent-2'))?.isInvalidated).toBe(true)
})
