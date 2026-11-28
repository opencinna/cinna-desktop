import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createElement, type ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Tell the agent (Credentials Lock notices) through the composer: an empty composer sends the
 * ready-made message on the normal send path, as Enter would; a draft is never sent or dropped,
 * the message goes after it instead.
 */

const runStart = vi.hoisted(() => vi.fn(async (_input: unknown) => ({ ok: true })))
const tell = vi.hoisted(() => ({ current: null as ((text: string) => void) | null }))

vi.mock('./ComposerReadiness', async (importActual) => {
  const actual = await importActual<typeof import('./ComposerReadiness')>()
  return {
    ...actual,
    useComposerNotices: (...args: Parameters<typeof actual.useComposerNotices>) => {
      tell.current = args[5] ?? null
      return { notices: [], dialog: null }
    }
  }
})

function namespace(methods: Record<string, unknown>): unknown {
  return new Proxy(methods, {
    get: (target, method: string) =>
      method in target ? target[method] : method.startsWith('on') ? () => () => undefined : async () => []
  })
}
const agentList = [{
  id: 'agent-1', name: 'Invoices', description: null, protocol: 'a2a', cardUrl: 'http://127.0.0.1:9/card',
  endpointUrl: null, protocolInterfaceUrl: null, protocolInterfaceVersion: null, hasAccessToken: false,
  cardData: null, skills: null, enabled: true, source: 'local', remoteTargetType: null, remoteTargetId: null,
  remoteMetadata: null, localPath: null, localRootId: null, driver: 'a2a',
  capabilities: { attachments: 'none', commands: 'card', auth: 'none' }, readiness: null, createdAt: new Date('2026-01-01T00:00:00Z')
}]
const chatDetail = { id: 'chat-1', agentId: 'agent-1', router: 'direct', modeId: null, providerId: null, modelId: null, messages: [] }
;(window as unknown as { api: unknown }).api = new Proxy({}, {
  get(_t, ns: string) {
    if (ns === 'agents') return namespace({ list: async () => agentList, checkReadiness: async () => null, listCliCommands: async () => [] })
    if (ns === 'chat') return namespace({ get: async () => chatDetail })
    if (ns === 'run') return namespace({ start: runStart })
    if (ns === 'localAgents') return namespace({ list: async () => ({ agents: [], errors: [] }) })
    if (ns === 'engine') return namespace({ defaultRuntime: async () => ({ engine: 'opencode' }) })
    if (ns === 'sessionTelemetry') return namespace({ get: async () => ({ ok: true, telemetry: null }) })
    return namespace({})
  }
})
Element.prototype.scrollIntoView = function scrollIntoView(): void {}

const { ChatInput } = await import('./ChatInput')
const { useComposerDraftStore } = await import('../../stores/composerDraft.store')

function mount(): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(['agents'], agentList)
  client.setQueryData(['chat', 'chat-1'], chatDetail)
  const wrapper = ({ children }: { children: ReactNode }): React.JSX.Element => createElement(QueryClientProvider, { client }, children)
  render(createElement(ChatInput, { chatId: 'chat-1', onNewChatLike: vi.fn() }), { wrapper })
}
const settle = (): Promise<void> => act(async () => { await new Promise((r) => setTimeout(r, 0)) })
const sentText = (): string => JSON.stringify(runStart.mock.calls[0]?.[0] ?? null)

beforeEach(() => {
  useComposerDraftStore.setState({ drafts: {} })
  runStart.mockClear()
  tell.current = null
})

describe('Tell the agent', () => {
  it('an empty composer sends the message as the next one', async () => {
    mount()
    await settle()
    expect(tell.current).toBeTypeOf('function')
    act(() => tell.current!('Cinna moved `A` out of credentials/.env.'))
    await waitFor(() => expect(runStart).toHaveBeenCalledTimes(1))
    expect(sentText()).toContain('Cinna moved `A` out of credentials/.env.')
    await waitFor(() => expect((screen.getByRole('combobox') as HTMLTextAreaElement).value).toBe(''))
  })

  it('a draft is kept and not sent: the message goes after it, and the composer takes focus', async () => {
    mount()
    await settle()
    const box = screen.getByRole('combobox') as HTMLTextAreaElement
    act(() => { box.blur() })
    fireEvent.change(box, { target: { value: 'my half-written draft  ' } })
    act(() => tell.current!('Please declare a slot.'))
    await settle()
    await act(async () => { await new Promise((r) => requestAnimationFrame(() => r(null))) })
    expect(box.value).toBe('my half-written draft\n\nPlease declare a slot.')
    expect(document.activeElement).toBe(box)
    expect(runStart).not.toHaveBeenCalled()
  })
})
