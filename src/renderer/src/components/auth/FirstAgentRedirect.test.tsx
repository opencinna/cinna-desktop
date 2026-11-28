import { act, fireEvent, render } from '@testing-library/react'
import { StrictMode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkingRuntimeFacts } from '../../hooks/useWorkingRuntime'

/**
 * The end of a first run that gave Cinna an AI source: straight into Add an
 * agent at its name step, on the Agents tab — but only for a user with nothing
 * yet and something that runs, decided once on facts that are in, and never
 * over a user who has already started doing something.
 */
const facts = vi.hoisted(() => ({
  runtime: { known: true, working: true, refreshing: false } as WorkingRuntimeFacts,
  presence: { loaded: true, failed: false, none: true, refreshing: false } as {
    loaded: boolean
    failed: boolean
    none: boolean
    refreshing: boolean
    settled?: boolean
  },
  homeAccess: 'ready' as string | undefined,
  homeSettling: false
}))

vi.mock('../../hooks/useWorkingRuntime', () => ({ useWorkingRuntime: () => facts.runtime }))
// `settled` follows `loaded` unless a test says otherwise (a Cinna account before its first sync).
vi.mock('../agents/local/useAgentPresence', () => ({
  useAgentPresence: () => ({ settled: facts.presence.loaded, ...facts.presence })
}))
vi.mock('../../hooks/useLocalAgents', () => ({
  useAgentsHomeQuestion: () => facts.homeAccess,
  useAgentsHomeSettling: () => facts.homeSettling
}))

const { FirstAgentRedirect, FIRST_AGENT_REDIRECT_WAIT_MS, FIRST_AGENT_REDIRECT_CINNA_WAIT_MS } = await import('./FirstAgentRedirect')
const { useUIStore } = await import('../../stores/ui.store')
const { useAuthStore } = await import('../../stores/auth.store')

function mount(strict = false) {
  const tree = () => (strict ? <StrictMode><FirstAgentRedirect /></StrictMode> : <FirstAgentRedirect />)
  const view = render(tree())
  return { rerender: () => view.rerender(tree()) }
}

const ui = () => useUIStore.getState()

beforeEach(() => {
  vi.useFakeTimers()
  facts.runtime = { known: true, working: true, refreshing: false }
  facts.presence = { loaded: true, failed: false, none: true, refreshing: false }
  facts.homeAccess = 'ready'
  facts.homeSettling = false
  useAuthStore.setState({ currentUser: { id: 'local', type: 'local_user' } as never })
  useUIStore.setState({ activeView: 'chat', sidebarTab: 'chats', addAgentDialog: null, addAgentWelcome: false, activeLocalAgentId: 'folder:old' })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('FirstAgentRedirect', () => {
  it('opens Add an agent at its name step on the Agents tab, with nothing selected', () => {
    mount()
    expect(ui().sidebarTab).toBe('agents')
    expect(ui().activeView).toBe('local-agent')
    expect(ui().activeLocalAgentId).toBeNull()
    expect(ui().addAgentDialog).toBe('name')
    // As first run's welcome, not the plain New agent step.
    expect(ui().addAgentWelcome).toBe(true)
  })

  it('opens it once under StrictMode', () => {
    const open = vi.spyOn(useUIStore.getState(), 'openFirstAgentWelcome')
    mount(true)
    expect(ui().addAgentDialog).toBe('name')
    expect(open).toHaveBeenCalledTimes(1)
    open.mockRestore()
  })

  it('does nothing when the user already has an agent (a Cinna account that brought some)', () => {
    facts.presence = { loaded: true, failed: false, none: false, refreshing: false }
    mount()
    expect(ui().sidebarTab).toBe('chats')
    expect(ui().addAgentDialog).toBeNull()
  })

  it('does nothing when nothing can run (a server that provisioned no credentials)', () => {
    facts.runtime = { known: true, working: false, refreshing: false }
    mount()
    expect(ui().sidebarTab).toBe('chats')
    expect(ui().addAgentDialog).toBeNull()
  })

  it('does nothing when the agent list cannot be read', () => {
    facts.presence = { loaded: false, failed: true, none: false, refreshing: false }
    const view = mount()
    facts.presence = { loaded: true, failed: false, none: true, refreshing: false }
    view.rerender()
    expect(ui().addAgentDialog).toBeNull()
  })

  it('waits for the facts, deciding on none being re-read, then opens it', () => {
    // Mutation: decide on stale facts mid-refetch (the auth probe from before
    // the connect still saying signed out), and the redirect is lost.
    facts.runtime = { known: true, working: false, refreshing: true }
    const view = mount()
    expect(ui().addAgentDialog).toBeNull()
    act(() => vi.advanceTimersByTime(FIRST_AGENT_REDIRECT_WAIT_MS - 100))
    facts.runtime = { known: true, working: true, refreshing: false }
    view.rerender()
    expect(ui().addAgentDialog).toBe('name')
  })

  it('drops the intent when the facts are late', () => {
    // Mutation: no bound, and a dialog lands over a user who has been looking
    // at the new-chat screen for a while.
    facts.runtime = { known: false, working: false, refreshing: false }
    const view = mount()
    act(() => vi.advanceTimersByTime(FIRST_AGENT_REDIRECT_WAIT_MS))
    facts.runtime = { known: true, working: true, refreshing: false }
    view.rerender()
    expect(ui().sidebarTab).toBe('chats')
    expect(ui().addAgentDialog).toBeNull()
  })

  it.each([
    ['a pointer press', () => fireEvent.pointerDown(document.body)],
    ['a mouse press', () => fireEvent.mouseDown(document.body)],
    ['a key press', () => fireEvent.keyDown(document.body, { key: 'a' })]
  ])('drops the intent on %s in the shell before it opened', (_label, act_) => {
    facts.presence = { loaded: false, failed: false, none: false, refreshing: false }
    const view = mount()
    act_()
    facts.presence = { loaded: true, failed: false, none: true, refreshing: false }
    view.rerender()
    expect(ui().sidebarTab).toBe('chats')
    expect(ui().addAgentDialog).toBeNull()
  })

  it('only lands on the Agents tab when the agents home needs consent first', () => {
    // Mutation: open the dialog anyway, and it stacks on the folder question.
    facts.homeAccess = 'needs_consent'
    mount()
    expect(ui().sidebarTab).toBe('agents')
    expect(ui().activeView).toBe('local-agent')
    expect(ui().addAgentDialog).toBeNull()
  })

  it('waits for a home being created by opening the tab, then opens the dialog', () => {
    facts.homeSettling = true
    const view = mount()
    expect(ui().sidebarTab).toBe('agents')
    expect(ui().addAgentDialog).toBeNull()
    facts.homeSettling = false
    view.rerender()
    expect(ui().addAgentDialog).toBe('name')
  })

  it('does not open the dialog when the user acts on the Agents tab before the home settled', () => {
    facts.homeSettling = true
    const view = mount()
    fireEvent.pointerDown(document.body)
    facts.homeSettling = false
    view.rerender()
    expect(ui().addAgentDialog).toBeNull()
  })

  describe('a Cinna account', () => {
    beforeEach(() => {
      useAuthStore.setState({ currentUser: { id: 'u1', type: 'cinna_user' } as never })
    })

    it('opens no dialog when its agents arrive after working settled', () => {
      // The local rows say none; the first remote sync has not finished.
      facts.presence = { loaded: true, failed: false, none: true, refreshing: false, settled: false }
      const view = mount()
      act(() => vi.advanceTimersByTime(FIRST_AGENT_REDIRECT_WAIT_MS + 500))
      expect(ui().addAgentDialog).toBeNull()
      // The sync lands with the server's agents.
      facts.presence = { loaded: true, failed: false, none: false, refreshing: false, settled: true }
      view.rerender()
      expect(ui().sidebarTab).toBe('chats')
      expect(ui().addAgentDialog).toBeNull()
    })

    it('waits up to its longer bound for the first sync, then opens the dialog when there are none', () => {
      facts.presence = { loaded: true, failed: false, none: true, refreshing: false, settled: false }
      const view = mount()
      act(() => vi.advanceTimersByTime(FIRST_AGENT_REDIRECT_CINNA_WAIT_MS - 100))
      facts.presence = { loaded: true, failed: false, none: true, refreshing: false, settled: true }
      view.rerender()
      expect(ui().addAgentDialog).toBe('name')
    })

    it('drops the intent when the first sync is later than that', () => {
      facts.presence = { loaded: true, failed: false, none: true, refreshing: false, settled: false }
      const view = mount()
      act(() => vi.advanceTimersByTime(FIRST_AGENT_REDIRECT_CINNA_WAIT_MS))
      facts.presence = { loaded: true, failed: false, none: true, refreshing: false, settled: true }
      view.rerender()
      expect(ui().addAgentDialog).toBeNull()
    })

    it('still drops it on the first key press', () => {
      facts.presence = { loaded: true, failed: false, none: true, refreshing: false, settled: false }
      const view = mount()
      fireEvent.keyDown(document.body, { key: 'a' })
      facts.presence = { loaded: true, failed: false, none: true, refreshing: false, settled: true }
      view.rerender()
      expect(ui().addAgentDialog).toBeNull()
    })
  })

  it('never acts again once it has decided', () => {
    const view = mount()
    act(() => ui().setAddAgentDialog(null))
    view.rerender()
    act(() => vi.advanceTimersByTime(FIRST_AGENT_REDIRECT_WAIT_MS * 2))
    expect(ui().addAgentDialog).toBeNull()
  })
})
