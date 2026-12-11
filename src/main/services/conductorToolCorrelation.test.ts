import { describe, expect, it, vi } from 'vitest'
import type { SessionNotification } from '@agentclientprotocol/sdk'
import { ConductorToolCorrelation } from './conductorToolCorrelation'
const frame = (id: string, name: string): SessionNotification => ({ sessionId: 's', update: { sessionUpdate: 'tool_call', toolCallId: id, title: `mcp.cinna.${name}`, status: 'in_progress', rawInput: { server: 'cinna', tool: name } } })
describe('Cinna tool correlation', () => {
  it('matches concurrent Codex calls by name and arrival order without reusing an id', () => {
    const tracker = new ConductorToolCorrelation()
    tracker.observe(frame('one', 'search'))
    tracker.observe(frame('two', 'search'))
    tracker.observe(frame('three', 'read'))
    expect(tracker.claim('read', 'fallback')).toBe('three')
    expect(tracker.claim('search', 'fallback')).toBe('one')
    expect(tracker.claim('search', 'fallback')).toBe('two')
    expect(tracker.claim('search', 'next')).toBe('next')
  })
  it('gives a denied call’s id to no later call', () => {
    const tracker = new ConductorToolCorrelation()
    tracker.observe(frame('denied', 'search'))
    tracker.observe({ sessionId: 's', update: { sessionUpdate: 'tool_call_update', toolCallId: 'denied', status: 'failed' } })
    tracker.observe(frame('next', 'search'))
    expect(tracker.claim('search', 'fallback')).toBe('next')
    // Codex ends its prompt on a denied ask, with no update for the call.
    tracker.observe(frame('cut-off', 'search'))
    tracker.endTurn()
    tracker.observe(frame('after', 'search'))
    expect(tracker.claim('search', 'fallback')).toBe('after')
  })
  it('suppresses delayed ACP echoes after MCP has already assigned its own id', () => {
    const tracker = new ConductorToolCorrelation()
    expect(tracker.claim('search', 'mcp-first')).toBe('mcp-first')
    tracker.observe(frame('late-echo', 'search'))
    expect(tracker.owns('late-echo')).toBe(true)
    tracker.observe(frame('new-call', 'search'))
    expect(tracker.claim('search', 'fallback')).toBe('new-call')
  })
  it('honors Claude metadata ids and leaves native file tools alone', () => {
    const tracker = new ConductorToolCorrelation()
    expect(tracker.claim('search', 'claude-id', true)).toBe('claude-id')
    expect(tracker.owns('claude-id')).toBe(true)
    expect(tracker.observe({ sessionId: 's', update: { sessionUpdate: 'tool_call', toolCallId: 'native', title: 'Read' } })).toBe(false)
    expect(tracker.owns('native')).toBe(false)
  })
  it('holds a call that outran its ACP tool_call until the notice arrives', async () => {
    const tracker = new ConductorToolCorrelation()
    const id = tracker.claim('search', 'mcp-first')
    let released = false
    const waiting = tracker.sighted(id, 60_000).then(() => { released = true })
    await Promise.resolve()
    expect(released).toBe(false)
    tracker.observe(frame('late-echo', 'search'))
    await waiting
    expect(released).toBe(true)
  })
  it('does not hold a call whose ACP tool_call came first, and holds a Claude id until its own notice', async () => {
    const tracker = new ConductorToolCorrelation()
    tracker.observe(frame('seen', 'search'))
    await tracker.sighted(tracker.claim('search', 'fallback'), 60_000)
    let released = false
    const waiting = tracker.sighted(tracker.claim('read', 'claude-id', true), 60_000).then(() => { released = true })
    tracker.observe(frame('other', 'read'))
    await Promise.resolve()
    expect(released).toBe(false)
    tracker.observe(frame('claude-id', 'read'))
    await waiting
    expect(released).toBe(true)
  })
  it('gives up waiting at the cap and on abort, so an engine without notices is only delayed', async () => {
    vi.useFakeTimers()
    try {
      const tracker = new ConductorToolCorrelation()
      const capped = tracker.sighted(tracker.claim('search', 'never'), 1_000)
      await vi.advanceTimersByTimeAsync(1_000)
      await capped
      await tracker.sighted('never', 1_000)
      const controller = new AbortController()
      const aborted = tracker.sighted(tracker.claim('search', 'stopped'), 1_000, controller.signal)
      controller.abort()
      await aborted
    } finally { vi.useRealTimers() }
  })
  it('forgets a call whose notice never came, so the next call of that name is released by its own notice', async () => {
    vi.useFakeTimers()
    try {
      const tracker = new ConductorToolCorrelation()
      const lost = tracker.sighted(tracker.claim('search', 'lost'), 1_000)
      await vi.advanceTimersByTimeAsync(1_000)
      await lost
      let released = false
      const next = tracker.sighted(tracker.claim('search', 'next'), 1_000).then(() => { released = true })
      tracker.observe(frame('acp-next', 'search'))
      await vi.advanceTimersByTimeAsync(0)
      expect(released).toBe(true)
      await next
    } finally { vi.useRealTimers() }
  })
})

describe('a bare-named MCP call (Antigravity)', () => {
  const call = (title: string, kind = 'other'): SessionNotification =>
    ({ sessionId: 's', update: { sessionUpdate: 'tool_call', toolCallId: 's:6', title, kind, status: 'in_progress', rawInput: { summary: 'probe' } } }) as unknown as SessionNotification

  it('is Cinna’s only when Cinna’s server served that name', () => {
    // Mutation: match `Running <tool>` without asking the server, and a user's
    // own MCP server's `search` is claimed as Cinna's.
    const served = new Set(['tasks_report'])
    const correlation = new ConductorToolCorrelation((name) => served.has(name))
    expect(correlation.observe(call('Running search'))).toBe(false)
    expect(correlation.observe(call('Running tasks_report'))).toBe(true)
    expect(correlation.claim('tasks_report', 'fallback')).toBe('s:6')
  })

  it('is never a shell call titled the same, nor anything without the server’s list', () => {
    const correlation = new ConductorToolCorrelation(() => true)
    expect(correlation.observe(call('Running tasks_report', 'execute'))).toBe(false)
    expect(new ConductorToolCorrelation().observe(call('Running tasks_report'))).toBe(false)
  })
  describe('OpenCode 2 Code Mode (`execute`, probed on 2.0.27)', () => {
    const exec = (status: string, rawOutput?: unknown): SessionNotification => ({ sessionId: 's', update: status === 'pending'
      ? { sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'execute', kind: 'other', status: 'pending', rawInput: {} }
      : { sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: status as 'completed', ...(rawOutput ? { rawOutput } : {}) } } as SessionNotification)

    it('does not hold a Cinna call made inside a running `execute`, which announces no call of its own', async () => {
      // Mutation: drop the Code Mode check in `claim` and every inner call waits the full cap.
      const tracker = new ConductorToolCorrelation()
      expect(tracker.observe(exec('pending'))).toBe(false)
      expect(tracker.claim('probe', 'cinna-1')).toBe('cinna-1')
      let released = false
      await Promise.race([tracker.sighted('cinna-1', 60_000).then(() => { released = true }), new Promise((resolve) => setTimeout(resolve, 20))])
      expect(released).toBe(true)
      expect(tracker.owns('c1')).toBe(false)
    })

    const chatRuntime = (): ConductorToolCorrelation => new ConductorToolCorrelation(undefined, { ownsCodeMode: true })

    it('owns a chat runtime’s `execute` that ran Cinna’s tools alone once it completes, and not one that ran anything else', () => {
      const cinnaOnly = chatRuntime()
      cinnaOnly.observe(exec('pending'))
      expect(cinnaOnly.observe(exec('completed', { metadata: { toolCalls: [{ tool: 'cinna.probe', status: 'completed' }, { tool: 'cinna.tasks_report', status: 'completed' }] } }))).toBe(true)
      expect(cinnaOnly.owns('c1')).toBe(true)
      // Finished: a later call is matched by name again.
      expect(cinnaOnly.claim('probe', 'later')).toBe('later')

      const mixed = chatRuntime()
      mixed.observe(exec('pending'))
      mixed.observe(exec('completed', { metadata: { toolCalls: [{ tool: 'cinna.probe' }, { tool: 'other.x' }] } }))
      expect(mixed.owns('c1')).toBe(false)
      const none = chatRuntime()
      none.observe(exec('pending'))
      none.observe(exec('completed', { metadata: { toolCalls: [] } }))
      expect(none.owns('c1')).toBe(false)
    })

    it('never owns a folder agent’s `execute`: its card was drawn while it ran and must keep its result', () => {
      // Mutation: drop the `ownsCodeMode` check and the folder agent's
      // finished card loses its result part (an owned id's parts are blanked).
      const folder = new ConductorToolCorrelation()
      folder.observe(exec('pending'))
      expect(folder.observe(exec('completed', { metadata: { toolCalls: [{ tool: 'cinna.probe', status: 'completed' }] } }))).toBe(false)
      expect(folder.owns('c1')).toBe(false)
    })

    it('forgets the running calls at the turn’s end, so a later call waits for its notice again', async () => {
      // Mutation: make `endTurn` a no-op and `claim` keeps skipping the wait.
      const tracker = new ConductorToolCorrelation()
      tracker.observe(exec('pending'))
      tracker.endTurn()
      tracker.claim('probe', 'cinna-2')
      let released = false
      await Promise.race([tracker.sighted('cinna-2', 60_000).then(() => { released = true }), new Promise((resolve) => setTimeout(resolve, 20))])
      expect(released).toBe(false)
      tracker.observe(frame('late', 'probe'))
      await Promise.resolve()
      expect(released).toBe(true)
    })
  })
})
