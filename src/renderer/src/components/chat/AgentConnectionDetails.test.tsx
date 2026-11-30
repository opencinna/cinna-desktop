import { act, cleanup, render, waitFor } from '@testing-library/react'
import { createElement } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentData } from '../../../../preload'
import type { CredentialsLockStatusDto } from '../../../../shared/credentialsLock'
import { AgentConnectionDetails, credentialsRowState } from './AgentConnectionDetails'

vi.mock('../agents/local/RuntimePanel', () => ({ RuntimePanel: () => null }))

/** The "Local" popup's Credentials row (Credentials Lock round 2, R5) in every state. */

let status: CredentialsLockStatusDto
let slots: unknown[]
const OFF: CredentialsLockStatusDto = {
  enabled: false, lockAfterMs: 300_000, state: 'locked', until: null, method: 'system', pending: null, helperOutdated: false,
  outside: [], protectedNotice: null, sealing: 'unavailable', sealingNew: false, sealedBy: null
}

beforeEach(() => {
  status = { ...OFF }
  slots = [{ name: 'vendor' }]
  ;(window as unknown as { api: unknown }).api = {
    credentialsLock: { status: vi.fn(async () => status), onChanged: () => () => {} },
    localAgents: { get: vi.fn(async () => ({ ok: true, value: { id: 'folder:alpha', name: 'Alpha', path: '/tmp/alpha', kind: 'kit', credentials: slots } })) },
    vault: { status: vi.fn(async () => ({ engine: 'claude' })) }
  }
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

function renderDetails(source: 'folder' | 'vault' = 'folder'): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const agent = { id: source === 'vault' ? 'vault:alpha' : 'folder:alpha', name: 'Alpha', source } as unknown as AgentData
  render(createElement(QueryClientProvider, { client }, createElement(AgentConnectionDetails, { agent })))
}
const row = async (): Promise<HTMLElement> => waitFor(() => {
  const el = document.querySelector('[data-credentials-row]')
  expect(el).toBeTruthy()
  return el as HTMLElement
})

describe('AgentConnectionDetails Credentials row', () => {
  it('locked', async () => {
    status = { ...OFF, enabled: true }
    renderDetails()
    const el = await row()
    expect(el.getAttribute('data-credentials-row')).toBe('locked')
    expect(el.textContent).toBe('Protected · Locked')
  })

  it('unlocked: a live countdown', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    status = { ...OFF, enabled: true, state: 'unlocked', until: Date.now() + 252_000 }
    renderDetails()
    const el = await row()
    expect(el.getAttribute('data-credentials-row')).toBe('unlocked')
    expect(el.textContent).toBe('Protected · Unlocked, locks in 4:12')
    await act(async () => { vi.advanceTimersByTime(2_000) })
    expect(el.textContent).toBe('Protected · Unlocked, locks in 4:10')
  })

  it('unlocked until Cinna quits', async () => {
    status = { ...OFF, enabled: true, state: 'unlocked', until: null }
    renderDetails()
    expect((await row()).textContent).toBe('Protected · Unlocked until Cinna quits')
  })

  it('something outside the lock wins, in the warning tone', async () => {
    status = { ...OFF, enabled: true, outside: [{ name: 'FOO', where: 'env', reason: 'undeclared' }] }
    renderDetails()
    const el = await row()
    expect(el.getAttribute('data-credentials-row')).toBe('outside')
    expect(el.textContent).toBe('Protected · 1 value outside the lock')
    expect(el.className).toContain('--color-warning')
    expect(credentialsRowState({ ...status, outside: [status.outside[0], status.outside[0]] }, { credentials: [] })).toBe('outside')
  })

  it('files among what stays outside count as items (§3.5); values alone keep "values"', async () => {
    status = { ...OFF, enabled: true, outside: [{ name: 'FOO', where: 'env', reason: 'undeclared' }, { name: 'signing.bin', where: 'file', reason: 'too_large' }] }
    renderDetails()
    expect((await row()).textContent).toBe('Protected · 2 items outside the lock')
    cleanup()
    status = { ...OFF, enabled: true, outside: [{ name: 'signing.bin', where: 'file', reason: 'too_large' }] }
    renderDetails()
    expect((await row()).textContent).toBe('Protected · 1 item outside the lock')
    cleanup()
    status = { ...OFF, enabled: true, outside: [{ name: 'FOO', where: 'env', reason: 'undeclared' }, { name: 'BAR', where: 'env', reason: 'undeclared' }] }
    renderDetails()
    expect((await row()).textContent).toBe('Protected · 2 values outside the lock')
  })

  it('lock off with credentials: stored as files, muted', async () => {
    renderDetails()
    const el = await row()
    expect(el.getAttribute('data-credentials-row')).toBe('files')
    expect(el.textContent).toBe('Stored as files in this folder')
    expect(el.className).toContain('--color-text-muted')
  })

  it('lock off without credentials: no row', async () => {
    slots = []
    renderDetails()
    await waitFor(() => expect(document.body.textContent).toContain('/tmp/alpha'))
    expect(document.querySelector('[data-credentials-row]')).toBeNull()
    expect(document.body.textContent).not.toContain('Credentials')
  })

  it('a vault agent: inside the vault', async () => {
    renderDetails('vault')
    const el = await row()
    expect(el.getAttribute('data-credentials-row')).toBe('vault')
    expect(el.textContent).toBe('Inside the vault')
  })
})
