import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createElement, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LiveSession, LiveSessionsSnapshot } from '../../../shared/liveSessions'

/**
 * Quick Navigation: Recent sessions (centre, default focus) and Tasks, driven
 * by the keyboard the way the controller drives it, present only while the
 * experimental API is on.
 */

let appSettings: Record<string, unknown> = { experimentalControllerApi: true }
vi.mock('../hooks/useAppSettings', () => ({ useAppSettings: () => ({ data: appSettings }) }))

const day = (n: number): Date => new Date(2026, 10, n)
const chats = [
  { id: 'c-old', title: 'Old chat', updatedAt: day(1), activeRunId: null },
  { id: 'c-new', title: 'New chat', updatedAt: day(5), activeRunId: 'run-1' },
  { id: 'c-hidden', title: 'Job chat', updatedAt: day(9), hiddenFromList: true },
  { id: 'c-mid', title: 'Mid chat', updatedAt: day(3), taskHeld: true }
]
const tasks = [
  { id: 't-a', title: 'Task A', status: 'open', statusLabel: null, chat: null, updatedAt: day(2) },
  { id: 't-b', title: 'Task B', status: 'blocked', statusLabel: null, chat: { running: false }, updatedAt: day(4) }
]
const chatList = vi.fn(async () => chats)
const taskList = vi.fn(async (_query: unknown) => tasks)
const agentStatusList = vi.fn(async () => ({ success: true, items: [] }))
const liveGet = vi.fn(async (): Promise<LiveSessionsSnapshot> => ({ sessions: [], plan: null }))
const refreshPlan = vi.fn(async () => undefined)
const telemetryGet = vi.fn(async (_chatId: string) => ({ ok: true, telemetry: null }))
let pushLive: ((s: LiveSessionsSnapshot) => void) | null = null
;(window as unknown as { api: Record<string, unknown> }).api = {
  app: { setTheme: async () => undefined },
  chat: { list: chatList, onTitleUpdated: () => () => {} },
  tasks: { list: taskList },
  sessionTelemetry: { get: telemetryGet, onChanged: () => () => {} },
  agents: { list: async () => [], onRemoteSyncComplete: () => () => {}, onReadinessChanged: () => () => {} },
  agentStatus: { list: agentStatusList },
  liveSessions: {
    get: liveGet,
    refreshPlan,
    onChanged: (handler: (s: LiveSessionsSnapshot) => void) => {
      pushLive = handler
      return () => { pushLive = null }
    }
  }
}

const { QuickNavOverlay } = await import('./QuickNavOverlay')
const { useUIStore } = await import('../stores/ui.store')
const { useChatStore } = await import('../stores/chat.store')
const { ControllerLink } = await import('./session')
const { Listeners } = await import('./transports')
const store = await import('./store')

function wrapper({ children }: { children: ReactNode }): React.JSX.Element {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return createElement(QueryClientProvider, { client }, children)
}

const key = (k: string): void => {
  act(() => {
    fireEvent.keyDown(window, { key: k })
  })
}
const selected = (): string[] => screen.queryAllByRole('option', { selected: true }).map((o) => o.textContent ?? '')

beforeEach(() => {
  appSettings = { experimentalControllerApi: true }
  useUIStore.setState({ quickNavOpen: false, quickNavColumn: 'recent', quickNavIndex: 0, activeView: 'chat', activeTaskId: null })
  useChatStore.setState({ activeChatId: null })
  chatList.mockClear()
  taskList.mockClear()
})
afterEach(() => {
  useUIStore.setState({ quickNavOpen: false })
})

describe('QuickNavOverlay', () => {
  it('opens from the test hook with sessions newest first (none hidden) and tasks to the right', async () => {
    render(createElement(QuickNavOverlay), { wrapper })
    expect(screen.queryByRole('dialog')).toBeNull()
    act(() => window.__cinnaExternalController!.openQuickNav())
    const recent = await screen.findByRole('listbox', { name: 'Recent sessions' })
    await waitFor(() => expect(recent.querySelectorAll('[role="option"]')).toHaveLength(3))
    expect([...recent.querySelectorAll('[role="option"]')].map((o) => o.textContent)).toEqual(['New chatRunning', 'Mid chatHeld by a task', 'Old chat'])
    const tasksList = await screen.findByRole('listbox', { name: 'Tasks' })
    await waitFor(() => expect(tasksList.querySelectorAll('[role="option"]')).toHaveLength(2))
    expect(taskList).toHaveBeenCalledWith({ rootOnly: true })
    expect([...tasksList.querySelectorAll('[role="option"]')].map((o) => o.textContent)).toEqual(['Task BWaiting', 'Task AReady'])
    // Recent holds the default focus.
    expect(selected()).toEqual(['New chatRunning'])
  })

  it('arrows move the focus, Enter opens the focused session and closes', async () => {
    render(createElement(QuickNavOverlay), { wrapper })
    act(() => useUIStore.getState().setQuickNavOpen(true))
    await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(5))
    key('ArrowDown')
    key('ArrowDown')
    expect(selected()).toEqual(['Old chat'])
    key('ArrowDown')
    expect(selected()).toEqual(['Old chat'])
    key('ArrowUp')
    key('Enter')
    expect(useChatStore.getState().activeChatId).toBe('c-mid')
    expect(useUIStore.getState().activeView).toBe('chat')
    expect(useUIStore.getState().quickNavOpen).toBe(false)
  })

  it('right moves to Tasks; Enter opens the task; Esc closes without opening', async () => {
    render(createElement(QuickNavOverlay), { wrapper })
    act(() => useUIStore.getState().setQuickNavOpen(true))
    await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(5))
    key('ArrowLeft')
    expect(selected()).toEqual(['New chatRunning'])
    key('ArrowRight')
    expect(selected()).toEqual(['Task BWaiting'])
    key('Enter')
    expect(useUIStore.getState().activeView).toBe('task')
    expect(useUIStore.getState().activeTaskId).toBe('t-b')
    act(() => useUIStore.getState().setQuickNavOpen(true))
    key('Escape')
    expect(useUIStore.getState().quickNavOpen).toBe(false)
    expect(useUIStore.getState().activeTaskId).toBe('t-b')
  })

  it('leaves Esc and Enter to a modal opened above it (keys from outside the panel)', async () => {
    render(createElement(QuickNavOverlay), { wrapper })
    act(() => useUIStore.getState().setQuickNavOpen(true))
    await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(5))
    const modalButton = document.createElement('button')
    document.body.appendChild(modalButton)
    const onKey = vi.fn()
    modalButton.addEventListener('keydown', onKey)
    act(() => {
      fireEvent.keyDown(modalButton, { key: 'Escape' })
      fireEvent.keyDown(modalButton, { key: 'Enter' })
    })
    expect(useUIStore.getState().quickNavOpen).toBe(true)
    expect(onKey).toHaveBeenCalledTimes(2)
    expect(useChatStore.getState().activeChatId).toBeNull()
    // The same key from the panel is the overlay's.
    act(() => {
      fireEvent.keyDown(screen.getByRole('dialog').querySelector('[tabindex="-1"]')!, { key: 'Escape' })
    })
    expect(useUIStore.getState().quickNavOpen).toBe(false)
    modalButton.remove()
  })

  it('a click on a row opens it', async () => {
    render(createElement(QuickNavOverlay), { wrapper })
    act(() => useUIStore.getState().setQuickNavOpen(true))
    await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(5))
    fireEvent.click(screen.getByRole('option', { name: /Old chat/ }))
    expect(useChatStore.getState().activeChatId).toBe('c-old')
    expect(useUIStore.getState().quickNavOpen).toBe(false)
  })

  it('empty columns get a quiet line', async () => {
    chatList.mockResolvedValueOnce([])
    taskList.mockResolvedValueOnce([])
    render(createElement(QuickNavOverlay), { wrapper })
    act(() => useUIStore.getState().setQuickNavOpen(true))
    expect(await screen.findByText('No recent sessions.')).toBeTruthy()
    expect(await screen.findByText('No tasks.')).toBeTruthy()
    expect(screen.queryAllByRole('option')).toHaveLength(0)
  })

  it('setting off: nothing, no hook, and an open overlay closes', async () => {
    const view = render(createElement(QuickNavOverlay), { wrapper })
    act(() => useUIStore.getState().setQuickNavOpen(true))
    expect(await screen.findByRole('dialog', { name: 'Quick Navigation' })).toBeTruthy()
    appSettings = { experimentalControllerApi: false }
    view.rerender(createElement(QuickNavOverlay))
    expect(useUIStore.getState().quickNavOpen).toBe(false)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(window.__cinnaExternalController).toBeUndefined()
  })

  it('keys do nothing while it is closed', async () => {
    render(createElement(QuickNavOverlay), { wrapper })
    key('Escape')
    key('ArrowDown')
    expect(useUIStore.getState().quickNavOpen).toBe(false)
    expect(useUIStore.getState().quickNavIndex).toBe(0)
  })
})

describe('Quick Navigation driven by a live controller link', () => {
  type Sent = Record<string, unknown>

  function connect() {
    const items = new Listeners<[{ kind: 'json'; text: string }]>()
    const closes = new Listeners<[]>()
    const sent: Sent[] = []
    const transport = {
      meta: { kind: 'ws' as const, label: 'Loopback 1' },
      send: (m: Sent) => { sent.push(m) },
      onItem: (l: (item: { kind: 'json'; text: string }) => void) => items.add(l),
      onClose: (l: () => void) => closes.add(l),
      close: () => closes.emit()
    }
    const link = new ControllerLink({ transport: transport as never, hostVersion: '0.14.0', freshState: store.controllerFreshSessionState })
    store.registerControllerLink(link)
    const say = (m: Sent): void => items.emit({ kind: 'json', text: JSON.stringify(m) })
    return { link, sent, say, ev: (e: string) => act(() => say({ t: 'ev', ev: e })) }
  }

  afterEach(() => store.resetExternalControllerStoreForTests())

  it('a fresh session gets the publisher’s state; a long click opens the list on the screen; moves update it once each', async () => {
    useChatStore.setState({ activeChatId: 'c-new' })
    const view = render(createElement(QuickNavOverlay), { wrapper })
    await waitFor(() => expect(chatList).toHaveBeenCalled())
    await act(async () => { await Promise.resolve() })
    const device = connect()
    device.say({ t: 'hello', proto: 1, dev: 'kind', fw: '0.1.0', id: 'abc' })
    await waitFor(() => expect(device.sent.map((m) => m.t)).toEqual(['welcome', 'mode', 'scr', 'scr']))
    expect(device.sent[1]).toEqual({ t: 'mode', mode: 'idle' })
    expect(device.sent[2]).toEqual({ t: 'scr', eye: 1, kind: 'text', title: 'New chat' })
    expect(device.sent[3]).toEqual({ t: 'scr', eye: 2, kind: 'status', title: 'New chat', sub: 'Running', state: 'running' })
    // Nothing goes twice for the link that just became primary.
    await act(async () => { await Promise.resolve() })
    expect(device.sent).toHaveLength(4)
    device.sent.length = 0
    device.ev('long-click')
    await waitFor(() => expect(screen.getAllByRole('option').length).toBeGreaterThan(0))
    await waitFor(() => expect(device.sent.find((m) => m.kind === 'list')).toBeTruthy())
    expect(device.sent[0]).toEqual({ t: 'mode', mode: 'quicknav' })
    expect(device.sent.find((m) => m.kind === 'list')).toMatchObject({ eye: 1, title: 'Recent', items: ['New chat', 'Mid chat', 'Old chat'], sel: 0 })
    device.sent.length = 0
    device.ev('up')
    expect(device.sent).toEqual([{ t: 'snd', cue: 'edge' }])
    device.sent.length = 0
    device.ev('down')
    expect(device.sent.filter((m) => m.t === 'scr').map((m) => m.eye)).toEqual([1, 2])
    expect(device.sent.find((m) => m.kind === 'list')).toMatchObject({ sel: 1 })
    device.ev('long-click')
    expect(useUIStore.getState().quickNavOpen).toBe(false)
    view.unmount()
  })

  it('live sessions: nothing read without a controller; one that draws them gets gauge and where, a v1 one keeps its screens', async () => {
    useChatStore.setState({ activeChatId: 'c-old' })
    agentStatusList.mockClear()
    liveGet.mockClear()
    refreshPlan.mockClear()
    const view = render(createElement(QuickNavOverlay), { wrapper })
    await waitFor(() => expect(chatList).toHaveBeenCalled())
    // Until the chat list has reached the screens.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)) })
    expect(liveGet).not.toHaveBeenCalled()
    expect(agentStatusList).not.toHaveBeenCalled()
    expect(telemetryGet).not.toHaveBeenCalled()
    expect(refreshPlan).not.toHaveBeenCalled()

    const device = connect()
    act(() => device.say({ t: 'hello', proto: 1, dev: 'kind', fw: '0.1.0', id: 'abc', caps: { kinds: ['list', 'status', 'rec', 'text', 'gauge', 'where'] } }))
    expect(device.sent.slice(2, 4)).toEqual([
      expect.objectContaining({ eye: 1, kind: 'gauge', act: 'status', sev: 'unknown' }),
      { t: 'scr', eye: 2, kind: 'where', title: 'Old chat', dots: ['idle'], cur: 0 }
    ])
    await waitFor(() => expect(liveGet).toHaveBeenCalled())
    expect(refreshPlan).toHaveBeenCalledTimes(1)
    const session: LiveSession = { chatId: 'c-new', since: 1, activity: 'bash', waiting: false, ended: false, telemetry: null }
    // The open chat's stored telemetry is read; a session starting elsewhere does not take its place.
    await waitFor(() => expect(telemetryGet).toHaveBeenCalledWith('c-old'))
    act(() => pushLive!({ sessions: [session, { ...session, chatId: 'not-in-the-list' }], plan: null }))
    await waitFor(() => expect(device.sent.filter((m) => m.kind === 'where').at(-1))
      .toEqual({ t: 'scr', eye: 2, kind: 'where', title: 'Old chat', dots: ['run', 'idle'], cur: 1 }))
    act(() => useChatStore.setState({ activeChatId: null }))
    await waitFor(() => expect(device.sent.filter((m) => m.kind === 'where').at(-1))
      .toEqual({ t: 'scr', eye: 2, kind: 'where', title: 'New chat', dots: ['run'], cur: 0 }))
    expect(device.sent.filter((m) => m.kind === 'gauge').at(-1)).toMatchObject({ act: 'bash' })

    // A second controller's handshake takes nothing from the first.
    const second = connect()
    act(() => second.say({ t: 'hello', proto: 1, dev: 'kind', fw: '0.1.0', id: 'def' }))
    expect(second.sent[2]).toEqual({ t: 'scr', eye: 1, kind: 'status', title: 'Running command', state: 'running' })
    const before = device.sent.filter((m) => m.t === 'scr').length
    act(() => pushLive!({ sessions: [{ ...session, activity: 'typing' }], plan: null }))
    await waitFor(() => expect(device.sent.filter((m) => m.kind === 'gauge').at(-1)).toMatchObject({ act: 'typing' }))
    expect(device.sent.filter((m) => m.t === 'scr')).toHaveLength(before + 1)

    // The first goes: the second takes over, with the screens it draws.
    act(() => device.link.close())
    await waitFor(() => expect(second.sent.filter((m) => m.eye === 1).at(-1)).toMatchObject({ kind: 'status', title: 'Typing' }))
    expect(second.sent.some((m) => m.kind === 'gauge' || m.kind === 'where')).toBe(false)
    act(() => second.link.close())
    await waitFor(() => expect(pushLive).toBeNull())
    view.unmount()
  })
})
