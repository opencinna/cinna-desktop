import { renderHook, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

/** A plain chat's runtime login: the engine resolved from the chat-mode list, and the row it feeds. */

;(window as unknown as { api: unknown }).api = {}

const idle = { mutate: vi.fn(), reset: vi.fn(), isPending: false, isError: false, error: null, data: undefined }
vi.mock('../../hooks/useAgents', () => ({ useCheckAgentReadiness: () => idle }))
vi.mock('../../hooks/useAuth', () => ({ useCinnaReauth: () => idle }))
vi.mock('../../hooks/useVault', () => ({
  useVaultUnlock: () => idle,
  useVaultUnlockFailed: () => false,
  useVaultUnlocking: () => false,
  useVaultUnlockPercent: () => null,
  vaultErrorText: () => ''
}))
vi.mock('../../hooks/useLocalTools', () => ({
  useEngineLogin: (engine: string | null) => ({
    reset: vi.fn(), start: vi.fn(), cancel: vi.fn(), pending: false, phase: null, failure: null, engine
  })
}))

const { plainChatLoginEngine, runtimeLoginReadiness, useComposerReadiness, readinessNoticeItem } = await import('./ComposerReadiness')
const { ComposerNoticePanel } = await import('./ComposerNoticePanel')

const row = (engine: string, availability: string) =>
  ({ id: `rt-${engine}`, builtinEngine: engine, runtime: { engine, availability } }) as never
const mode = (id: string, engine: string | null) => ({ id, engine, builtinEngine: null }) as never

describe('plainChatLoginEngine', () => {
  const modes = [row('codex', 'needs_login'), row('claude', 'ready'), row('opencode', 'needs_login'), mode('m1', 'claude'), mode('m2', null)]

  it('names the runtime-mode engine that needs a login', () => {
    expect(plainChatLoginEngine(modes, 'rt-codex', 'claude')).toBe('codex')
  })

  it('falls back to the Default runtime engine for a mode with no engine, or no mode', () => {
    expect(plainChatLoginEngine(modes, 'm2', 'codex')).toBe('codex')
    expect(plainChatLoginEngine(modes, null, 'codex')).toBe('codex')
  })

  it('uses the mode\'s own engine over the default', () => {
    expect(plainChatLoginEngine(modes, 'm1', 'codex')).toBeNull()
  })

  it('names nothing for a ready engine, OpenCode, or no list', () => {
    expect(plainChatLoginEngine(modes, 'rt-claude', 'codex')).toBeNull()
    expect(plainChatLoginEngine(modes, null, 'opencode')).toBeNull()
    expect(plainChatLoginEngine(undefined, null, 'codex')).toBeNull()
  })
})

describe('useComposerReadiness for a plain chat', () => {
  it('offers Log in with no target when the runtime needs a login', () => {
    const { result } = renderHook(() => useComposerReadiness(null, 'hello', 'codex'))
    expect(result.current.blocksSend).toBe(false)
    expect(result.current.action?.label).toBe('Log in')
    const item = readinessNoticeItem(result.current, 'reason')
    render(<ComposerNoticePanel notices={item ? [item] : []} />)
    expect(screen.getByText('Log in')).toBeTruthy()
  })

  it('shows no row without a runtime login', () => {
    const { result } = renderHook(() => useComposerReadiness(null, 'hello', null))
    expect(result.current.notice).toBeNull()
    expect(result.current.action).toBeNull()
  })

  it('leaves an agent target to its own readiness', () => {
    const agent = { id: 'a1', capabilities: { auth: 'none' }, readiness: { state: 'unreachable', reason: 'Down.' } } as never
    const { result } = renderHook(() => useComposerReadiness(agent, '', 'codex'))
    expect(result.current.notice?.state).toBe('unreachable')
    const ok = { id: 'a2', capabilities: { auth: 'none' }, readiness: { state: 'ok' } } as never
    expect(renderHook(() => useComposerReadiness(ok, '', 'codex')).result.current.notice).toBeNull()
  })

  it('builds the not-logged-in answer for the engine', () => {
    expect(runtimeLoginReadiness('codex')?.login).toBe('codex')
    expect(runtimeLoginReadiness(null)).toBeNull()
  })
})
