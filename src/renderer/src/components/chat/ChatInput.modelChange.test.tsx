import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentActiveSession, AgentBackgroundWorkResult, ChatLastRun, ChatLastRunResult } from '../../../../shared/agentSessions'

/**
 * "The last run used X. This agent now uses Y": the row's whole life in a real
 * composer, and the row of a turn waiting for the agent's process.
 */

const chatDetail = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))
const agents = vi.hoisted(() => ({ current: [] as unknown[] }))
const readiness = vi.hoisted(() => ({ current: null as unknown }))
const runStart = vi.hoisted(() => vi.fn())
const sessionListeners = vi.hoisted(() => new Set<() => void>())
let answer: () => Promise<ChatLastRunResult>
let sessions: AgentActiveSession[]
let stops: (agentId: string, chatId: string | null) => Promise<AgentBackgroundWorkResult>

function namespace(methods: Record<string, unknown>): unknown {
  return new Proxy(methods, {
    get: (target, method: string) => method in target ? target[method] : method.startsWith('on') ? () => () => undefined : async () => []
  })
}
const folder = { id: 'folder:a', name: 'Books', kind: 'kit', readiness: 'ok', readinessReason: null, findings: [], credentials: [], skills: [], runtime: { engine: 'codex' },
  resolvedRuntime: { engine: 'codex', credentialId: null, source: 'file', choice: null, conflict: null } }
const agent = {
  id: 'folder:a', name: 'Books', description: null, protocol: 'acp', hasAccessToken: false, cardData: null, skills: null, enabled: true, source: 'folder',
  remoteMetadata: null, localPath: '/a', localRootId: 'r', driver: 'acp', capabilities: { attachments: 'none', commands: 'card', auth: 'none' }, readiness: null, createdAt: new Date(0)
}
;(window as unknown as { api: unknown }).api = new Proxy({}, {
  get(_t, ns: string) {
    if (ns === 'agents') return namespace({ list: async () => agents.current, checkReadiness: async () => readiness.current })
    if (ns === 'chat') return namespace({ get: async () => chatDetail.current })
    if (ns === 'run') return namespace({ start: runStart })
    if (ns === 'localAgents') return namespace({ list: async () => ({ agents: [folder], roots: [], errors: [] }) })
    if (ns === 'engine') return namespace({ defaultRuntime: async () => ({ engine: 'opencode' }), modelCatalog: async () => undefined })
    if (ns === 'sessionTelemetry') return namespace({ get: async () => ({ ok: true, telemetry: null }) })
    if (ns === 'agentSessions') return namespace({
      lastRun: () => answer(), backgroundWork: (agentId: string, chatId: string | null) => stops(agentId, chatId), active: async () => ({ ok: true, sessions }),
      onChanged: (listener: () => void) => { sessionListeners.add(listener); return () => sessionListeners.delete(listener) }
    })
    return namespace({})
  }
})
Element.prototype.scrollIntoView = function scrollIntoView(): void {}

const { ChatInput } = await import('./ChatInput')
const { modelChangeHint, modelChangeNotice, processWaitNotice } = await import('./composerRunModelNotices')
const { assembleNoticeRows } = await import('./ComposerReadiness')
const { useComposerDraftStore } = await import('../../stores/composerDraft.store')
const { useChatStore } = await import('../../stores/chat.store')

const CHANGED: ChatLastRun = {
  last: { engine: 'codex', model: 'a', name: 'GPT-6-Luna' }, current: { engine: 'codex', model: 'b', name: 'GPT-5.6-Terra' }, differs: true
}
const says = (lastRun: ChatLastRun | null, running = false) => async (): Promise<ChatLastRunResult> => ({ ok: true, running, lastRun })
const row = (): HTMLElement | null => screen.queryByText(/^The last run used/)
const settle = (): Promise<void> => act(async () => { await new Promise((r) => setTimeout(r, 5)) })
const push = (): Promise<void> => act(async () => { for (const listener of sessionListeners) listener(); await new Promise((r) => setTimeout(r, 5)) })
let client: QueryClient
const setChat = (over: Record<string, unknown>): void => {
  chatDetail.current = { ...chatDetail.current, ...over }
  act(() => { client.setQueryData(['chat', 'chat-1'], chatDetail.current) })
}

beforeEach(async () => {
  answer = says(CHANGED)
  sessions = []
  stops = async () => ({ ok: true, stops: false })
  runStart.mockReset()
  useComposerDraftStore.setState({ drafts: {} })
  useChatStore.setState({ activeChatId: 'chat-1', pendingUserMessage: null, isStreaming: false, sendError: null })
  agents.current = [agent]
  chatDetail.current = { id: 'chat-1', agentId: 'folder:a', router: 'direct', modeId: null, providerId: null, modelId: null, messages: [], activeRunId: null }
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(['agents'], agents.current)
  client.setQueryData(['chat', 'chat-1'], chatDetail.current)
  render(createElement(QueryClientProvider, { client }, createElement(ChatInput, { chatId: 'chat-1' })))
})
afterEach(cleanup)

const send = async (): Promise<void> => {
  const box = document.querySelector('textarea')!
  fireEvent.change(box, { target: { value: 'Go on' } })
  fireEvent.keyDown(box, { key: 'Enter' })
  await waitFor(() => expect(runStart).toHaveBeenCalled())
}

describe('the model-change row in an open chat', () => {
  it('shows with Send live, goes with the send, stays away through the turn, and does not flash at its end', async () => {
    await waitFor(() => expect(row()?.textContent).toBe('The last run used GPT-6-Luna. This agent now uses GPT-5.6-Terra, so your next message will too.'))
    expect(screen.queryByRole('button', { name: 'Dismiss' })).toBeNull()
    let started!: (result: unknown) => void
    runStart.mockReturnValue(new Promise((resolve) => { started = resolve }))
    await send()
    expect(row()).toBeNull()
    // The send is over for the composer, and main has not shown the turn yet.
    await settle(); await push()
    expect(row()).toBeNull()
    await act(async () => { started({ kind: 'started' }) })
    setChat({ activeRunId: 'run-1', messages: [{ id: 'm', role: 'user', content: 'Go on' }] })
    await push()
    expect(row()).toBeNull()
    // The turn ends with the old answer still cached and the new one on its way.
    let reply!: (result: ChatLastRunResult) => void
    answer = () => new Promise((resolve) => { reply = resolve })
    act(() => useChatStore.setState({ pendingUserMessage: null }))
    setChat({ activeRunId: null })
    await settle()
    expect(row()).toBeNull()
    await act(async () => { reply({ ok: true, running: false, lastRun: { ...CHANGED, last: CHANGED.current, differs: false } }) })
    await settle()
    expect(row()).toBeNull()
  })

  it('stays away while the read after the turn fails, and follows the next one that succeeds', async () => {
    // Mutation: release the hold when `refetch` resolves, and the old answer flashes back.
    await waitFor(() => expect(row()).not.toBeNull())
    setChat({ activeRunId: 'run-1' })
    await settle()
    const failed = vi.fn(async () => { throw new Error('unreadable') })
    answer = failed
    setChat({ activeRunId: null })
    // The query's own retry comes after a second.
    await waitFor(() => expect(client.getQueryState(['agent-sessions', 'last-run', 'chat-1', 'folder:a'])?.status).toBe('error'), { timeout: 4000 })
    expect(failed).toHaveBeenCalledTimes(2)
    await settle()
    expect(row()).toBeNull()
    answer = says(CHANGED)
    await push()
    await waitFor(() => expect(row()).not.toBeNull())
  })

  it('comes back when the send was refused, or the turn failed before its prompt', async () => {
    await waitFor(() => expect(row()).not.toBeNull())
    runStart.mockRejectedValue(new Error('refused'))
    await send()
    await waitFor(() => expect(row()).not.toBeNull())
    setChat({ activeRunId: 'run-1' })
    await settle()
    expect(row()).toBeNull()
    setChat({ activeRunId: null })
    await waitFor(() => expect(row()).not.toBeNull())
  })

  it('follows a save pushed by main, and hides while main says a turn holds the chat', async () => {
    await waitFor(() => expect(row()).not.toBeNull())
    answer = says(CHANGED, true)
    await push()
    expect(row()).toBeNull()
    answer = says({ ...CHANGED, differs: false })
    await push()
    expect(row()).toBeNull()
    answer = says(CHANGED)
    await push()
    expect(row()).not.toBeNull()
  })

  it('explains itself on focus, outside the panel that could clip it', async () => {
    await waitFor(() => expect(row()).not.toBeNull())
    const help = screen.getByRole('button', { name: 'What the model change means' })
    act(() => help.focus())
    const tip = await screen.findByRole('dialog', { name: 'What the model change means', hidden: true })
    expect(tip.textContent).toContain('so your next message uses more of your plan or budget.')
    expect(tip.parentElement).toBe(document.body)
    expect(help.getAttribute('aria-description')).toBe(tip.textContent)
  })
})

describe('the background-work row', () => {
  const TEXT = 'Sending stops this agent’s background work.'
  const work = (): HTMLElement | null => screen.queryByText(TEXT)
  const yes = async (): Promise<AgentBackgroundWorkResult> => ({ ok: true, stops: true })
  const no = async (): Promise<AgentBackgroundWorkResult> => ({ ok: true, stops: false })
  afterEach(() => { readiness.current = null })

  it('follows main’s pushes, goes with the send and the turn, and does not flash at its end', async () => {
    await waitFor(() => expect(row()).not.toBeNull())
    expect(work()).toBeNull()
    stops = yes
    await push()
    expect(work()).not.toBeNull()
    expect(screen.getByRole('button', { name: 'Why the background work stops' }).getAttribute('aria-description'))
      .toBe('This agent’s settings changed, so it restarts for your next message. Anything it still runs in the background, in any of its chats, stops then.')
    let started!: (result: unknown) => void
    runStart.mockReturnValue(new Promise((resolve) => { started = resolve }))
    await send()
    expect(work()).toBeNull()
    await settle(); await push()
    expect(work()).toBeNull()
    await act(async () => { started({ kind: 'started' }) })
    setChat({ activeRunId: 'run-1', messages: [{ id: 'm', role: 'user', content: 'Go on' }] })
    await push()
    expect(work()).toBeNull()
    let reply!: (result: AgentBackgroundWorkResult) => void
    stops = () => new Promise((resolve) => { reply = resolve })
    act(() => useChatStore.setState({ pendingUserMessage: null }))
    setChat({ activeRunId: null })
    await settle()
    expect(work()).toBeNull()
    await act(async () => { reply({ ok: true, stops: false }) })
    await settle()
    expect(work()).toBeNull()
  })

  it('keeps the newer of two overlapping answers, the first read’s included', async () => {
    // Mutation: drop `initialData` and the push during the first read asks nothing.
    cleanup()
    const replies: ((result: AgentBackgroundWorkResult) => void)[] = []
    stops = () => new Promise((resolve) => { replies.push(resolve) })
    client.clear()
    client.setQueryData(['agents'], agents.current)
    client.setQueryData(['chat', 'chat-1'], chatDetail.current)
    render(createElement(QueryClientProvider, { client }, createElement(ChatInput, { chatId: 'chat-1' })))
    await waitFor(() => expect(replies.length).toBeGreaterThan(0))
    const first = replies.length
    await push()
    expect(replies.length).toBeGreaterThan(first)
    await act(async () => { replies.at(-1)!({ ok: true, stops: false }) })
    await act(async () => { for (const reply of replies) reply({ ok: true, stops: true }) })
    await settle()
    expect(work()).toBeNull()
  })

  it('shows on the new-chat screen for the picked agent, which names no chat', async () => {
    cleanup()
    const asked = vi.fn(yes)
    stops = asked
    render(createElement(QueryClientProvider, { client }, createElement(ChatInput, {
      chatId: null, selectedAgent: agent as never, pendingAgentIds: ['folder:a'], routerInfo: { router: 'direct', agentName: 'Books', answererName: 'Books' }
    })))
    await waitFor(() => expect(work()).not.toBeNull())
    expect(asked).toHaveBeenCalledWith('folder:a', null)
  })

  it('is not shown for an agent Send is refused for', async () => {
    cleanup()
    stops = yes
    const refused = { state: 'not_logged_in', reason: 'Codex is not logged in.', login: 'codex' }
    readiness.current = refused
    client.setQueryData(['agents'], agents.current = [{ ...agent, readiness: refused }])
    render(createElement(QueryClientProvider, { client }, createElement(ChatInput, { chatId: 'chat-1' })))
    expect((await screen.findAllByText(/not logged in/)).length).toBeGreaterThan(0)
    await push()
    expect(work()).toBeNull()
    stops = no
  })

  it('stands beside the stale-model or the model-change row, right before it', () => {
    const named = (key: string): never => ({ key, tone: 'warning', icon: null, text: '' }) as never
    const parts = { folder: null, readinessItem: null, readiness: null, reasonId: 'r', credentials: null, accounts: { rows: [], loaded: true, aiCredentialCovered: false },
      skillCredentials: null, aiCredential: null, findings: named('findings'), modelChange: named('model-change'), backgroundWork: named('background-work') }
    expect(assembleNoticeRows({ ...parts, staleModel: named('stale-model') }).map((r) => r.key)).toEqual(['background-work', 'stale-model', 'findings'])
    expect(assembleNoticeRows({ ...parts, staleModel: null }).map((r) => r.key)).toEqual(['background-work', 'model-change', 'findings'])
  })
})

describe('the waiting row', () => {
  it('shows in the waiting chat, opens the one it waits for, and goes with the wait', async () => {
    sessions = [{ agentId: 'folder:a', chatId: 'chat-1', title: 'New', waiting: { reason: 'changed', on: { chatId: 'chat-0', title: 'Reconcile' } } }]
    setChat({ activeRunId: 'run-1' })
    expect(await screen.findByText('This agent’s settings changed, so your message waits for “Reconcile” to finish.')).toBeTruthy()
    sessions = [{ ...sessions[0], waiting: undefined }]
    await push()
    expect(screen.queryByText(/your message waits/)).toBeNull()
    sessions = [{ ...sessions[0], waiting: { reason: 'changed', on: { chatId: 'chat-0', title: 'Reconcile' } } }]
    await push()
    fireEvent.click(screen.getByRole('button', { name: 'Open' }))
    expect(useChatStore.getState().activeChatId).toBe('chat-0')
  })

  it('has true words and no Open when no chat holds the process', () => {
    const notice = processWaitNotice({ reason: 'changed', on: null }, () => undefined)
    expect(notice).toMatchObject({ text: 'This agent’s settings changed, so your message waits for its other work to finish.' })
    expect(notice?.action).toBeUndefined()
    const title = 'Reconcile the August supplier invoices'
    expect(processWaitNotice({ reason: 'restart', on: { chatId: 'c', title } }, () => undefined)).toMatchObject({
      text: 'This agent has to restart, so your message waits for “Reconcile the August suppli…” to finish.',
      title: `This agent has to restart, so your message waits for “${title}” to finish.`
    })
  })
})

describe('the words', () => {
  it('say the size when known, and what another engine does', () => {
    const claude: ChatLastRun = { ...CHANGED, last: { ...CHANGED.last, engine: 'claude' }, current: { ...CHANGED.current, engine: 'claude' } }
    expect(modelChangeHint(claude, 120_400)).toBe('The new model has to re-read the whole conversation (~120K tokens), so your next message uses more of your plan or budget.')
    expect(modelChangeHint(claude, null)).toContain('re-read the whole conversation, so')
    expect(modelChangeHint(CHANGED, 120_400)).toBe('Codex has to re-read or summarise the whole conversation (~120K tokens) for the new model, so your next message uses more of your plan or budget.')
    expect(modelChangeHint({ ...claude, current: CHANGED.current }, 120_400)).toBe('Codex starts a new session and is sent this chat’s transcript, so your next message uses more of your plan or budget.')
  })

  it('gives way to the stale-model row', () => {
    const stale = { key: 'stale-model', tone: 'warning', icon: null, text: '' } as never
    const parts = { folder: null, readinessItem: null, readiness: null, reasonId: 'r', credentials: null, accounts: { rows: [], loaded: true, aiCredentialCovered: false },
      skillCredentials: null, aiCredential: null, findings: null, modelChange: modelChangeNotice(CHANGED, null) }
    expect(assembleNoticeRows({ ...parts, staleModel: stale }).map((r) => r.key)).toEqual(['stale-model'])
    expect(assembleNoticeRows({ ...parts, staleModel: null }).map((r) => r.key)).toEqual(['model-change'])
  })
})
