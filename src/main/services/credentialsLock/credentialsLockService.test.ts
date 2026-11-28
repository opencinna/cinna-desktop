import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const host = vi.hoisted(() => ({ home: '', prompts: [] as string[], answers: [] as Array<(ok: boolean) => void>, presence: true as boolean, holdMs: undefined as number | undefined }))
vi.mock('../../host/runtimeHost', () => ({ runtimeHost: {
  getPath: () => host.home,
  get presence() {
    if (!host.presence) return undefined
    return { method: 'system', holdMs: host.holdMs, prompt: (reason: string) => { host.prompts.push(reason); return new Promise<boolean>(resolve => host.answers.push(resolve)) } }
  }
} }))
vi.mock('../../host/events', () => ({ publishEvent: vi.fn() }))
import { credentialsLockReason, credentialsLockService as lock, credentialsScratchDir, CREDENTIALS_LOCK_DEADLINE_MS, CREDENTIALS_LOCK_HOLD_MS } from './credentialsLockService'
import { turnLock } from '../localAgents/turnLock'
import { publishEvent } from '../../host/events'
import { CREDENTIALS_LOCK_CHANGED } from '../../../shared/credentialsLock'

let folder: string
const agent = (lockAfterMs = 30_000) => ({ name: 'Ledger', lockAfterMs, scratch: credentialsScratchDir(folder) })
const answer = (ok: boolean) => { const next = host.answers.shift(); if (!next) throw new Error('no prompt is up'); next(ok) }
const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve() }

beforeEach(() => {
  host.home = mkdtempSync(join(tmpdir(), 'cinna-credlock-')); host.prompts = []; host.answers = []; host.presence = true; host.holdMs = undefined
  folder = join(host.home, 'agent'); mkdirSync(folder)
  vi.mocked(publishEvent).mockClear()
})
afterEach(() => { vi.useRealTimers(); lock.reset(); turnLock.releaseAll(); rmSync(host.home, { recursive: true, force: true }) })

describe('credentials lock service', () => {
  it('words the reason with the first credential and how many more', () => {
    expect(credentialsLockReason('Ledger', ['Gmail (work)'])).toBe('Ledger wants to use Gmail (work)')
    expect(credentialsLockReason('Ledger', ['Gmail (work)', 'Odoo', 'Odoo', 'Stripe'])).toBe('Ledger wants to use Gmail (work) and 2 more')
    expect(credentialsLockReason('Ledger', [])).toBe('Ledger wants to use its credentials')
  })

  it('raises one prompt per agent, joins later reads, and answers them all on approval', async () => {
    const first = lock.request('a1', agent(), ['Gmail'])
    const second = lock.request('a1', agent(), ['Odoo'])
    const other = lock.request('a2', { ...agent(), name: 'Other' }, ['Stripe'])
    expect(host.prompts).toEqual(['Ledger wants to use Gmail', 'Other wants to use Stripe'])
    expect(lock.status('a1').pending?.credentialNames).toEqual(['Gmail', 'Odoo'])
    answer(true)
    expect(await first).toBe(true); expect(await second).toBe(true)
    expect(lock.isUnlocked('a1')).toBe(true); expect(lock.isUnlocked('a2')).toBe(false)
    expect(lock.status('a1')).toMatchObject({ state: 'unlocked', pending: null, method: 'system' })
    // The scratch directory exists only while unlocked, 0700.
    expect(statSync(credentialsScratchDir(folder)).mode & 0o777).toBe(0o700)
    // Unlocked: answered at once, no new prompt.
    expect(await lock.request('a1', agent(), ['Gmail'])).toBe(true)
    expect(host.prompts).toHaveLength(2)
    answer(false)
    expect(await other).toBe(false)
    expect(vi.mocked(publishEvent)).toHaveBeenCalledWith(CREDENTIALS_LOCK_CHANGED, { agentId: 'a1' })
  })

  it('locks when the window ends, counted from the last read; a held agent re-arms and counts from release', async () => {
    vi.useFakeTimers()
    const read = lock.request('a1', agent(30_000), ['Gmail']); answer(true); await read
    vi.advanceTimersByTime(20_000)
    await lock.request('a1', agent(30_000), ['Gmail']) // a read restarts the window
    vi.advanceTimersByTime(20_000)
    expect(lock.isUnlocked('a1')).toBe(true)
    const turn = turnLock.acquireShared('a1', 'turn')
    vi.advanceTimersByTime(60_000) // the window ended twice while the turn held the agent
    expect(lock.isUnlocked('a1')).toBe(true)
    vi.advanceTimersByTime(1_000)
    turn.release() // counted afresh from here
    vi.advanceTimersByTime(29_000)
    expect(lock.isUnlocked('a1')).toBe(true)
    vi.advanceTimersByTime(1_500)
    expect(lock.isUnlocked('a1')).toBe(false)
    expect(existsSync(credentialsScratchDir(folder))).toBe(false)
  })

  it('a touch (turn or command start) restarts an unlocked window; Until Cinna quits never times out', async () => {
    vi.useFakeTimers()
    const read = lock.request('a1', agent(30_000), []); answer(true); await read
    vi.advanceTimersByTime(25_000); lock.touch('a1'); vi.advanceTimersByTime(25_000)
    expect(lock.isUnlocked('a1')).toBe(true)
    vi.advanceTimersByTime(6_000)
    expect(lock.isUnlocked('a1')).toBe(false)
    const forever = lock.request('a2', agent(0), []); answer(true); await forever
    vi.advanceTimersByTime(24 * 3600_000)
    expect(lock.status('a2')).toMatchObject({ state: 'unlocked', until: null })
  })

  it('fails a held read when the hold ends, yet a late approval still unlocks and new reads join that prompt', async () => {
    vi.useFakeTimers()
    const held = lock.request('a1', agent(), ['Gmail'])
    vi.advanceTimersByTime(CREDENTIALS_LOCK_HOLD_MS)
    expect(await held).toBe(false)
    expect(lock.status('a1').pending).toBeNull()
    const joined = lock.request('a1', agent(), ['Gmail'])
    expect(host.prompts).toHaveLength(1) // the stale prompt is still up: joined, not raised again
    answer(true)
    await flush()
    expect(await joined).toBe(true)
    expect(lock.isUnlocked('a1')).toBe(true)
  })

  it('one deadline: the hold is capped at what is left of it, and a request past it is refused without a prompt', async () => {
    vi.useFakeTimers()
    expect(CREDENTIALS_LOCK_DEADLINE_MS).toBeGreaterThan(CREDENTIALS_LOCK_HOLD_MS)
    expect(CREDENTIALS_LOCK_DEADLINE_MS).toBeLessThan(120_000) // the readers' HTTP timeout
    expect(lock.deadline(1_000)).toBe(1_000 + CREDENTIALS_LOCK_DEADLINE_MS)
    // 20 s of the deadline already spent (a slow build): the hold gets what is left, not 90 s.
    const late = lock.request('a1', agent(), ['Gmail'], undefined, Date.now() + 5_000)
    vi.advanceTimersByTime(4_999)
    await flush()
    let settled: boolean | undefined
    void late.then(v => { settled = v })
    await flush()
    expect(settled).toBeUndefined()
    vi.advanceTimersByTime(1)
    expect(await late).toBe(false)
    answer(false); await flush()
    const prompts = host.prompts.length
    expect(await lock.request('a1', agent(), ['Gmail'], undefined, Date.now())).toBe(false)
    expect(host.prompts).toHaveLength(prompts)
    // A shortened hold (the E2E fake) scales the deadline in proportion.
    host.holdMs = 9_000
    expect(lock.deadline(0)).toBe(Math.round(9_000 * CREDENTIALS_LOCK_DEADLINE_MS / CREDENTIALS_LOCK_HOLD_MS))
  })

  it('a shorter host hold, a client gone, and no presence on the host', async () => {
    vi.useFakeTimers()
    host.holdMs = 500
    const held = lock.request('a1', agent(), ['Gmail'])
    vi.advanceTimersByTime(500)
    expect(await held).toBe(false)
    const gone = new AbortController()
    const dropped = lock.request('a1', agent(), ['Gmail'], gone.signal)
    gone.abort()
    expect(await dropped).toBe(false)
    expect(lock.status('a1').pending).toBeNull()
    vi.useRealTimers()
    host.presence = false
    expect(await lock.request('a3', agent(), ['Gmail'])).toBe(false)
    expect(lock.method()).toBe('in-app')
  })

  it('lockAll and lock fail held reads, remove scratch directories and lock every agent', async () => {
    const one = lock.request('a1', agent(), ['Gmail']); answer(true); await one
    writeFileSync(join(credentialsScratchDir(folder), 'key.json'), '{}')
    const held = lock.request('a2', agent(), ['Odoo'])
    lock.lockAll('screen locked')
    expect(await held).toBe(false)
    expect(lock.isUnlocked('a1')).toBe(false)
    expect(existsSync(credentialsScratchDir(folder))).toBe(false)
    // Unlock up front (the notice's Unlock): the prompt still up is not raised twice.
    expect(await lock.unlock('a2', agent())).toBe('prompt_open')
    answer(true); await flush()
    expect(lock.isUnlocked('a2')).toBe(true)
    lock.lock('a2')
    expect(lock.isUnlocked('a2')).toBe(false)
    const up = lock.unlock('a2', agent())
    answer(false)
    expect(await up).toBe('denied')
  })

  it('shows one sheet at a time per agent: the setter waits for a read’s prompt, and a read waits for the setter', async () => {
    const read = lock.request('a1', agent(), ['Gmail'])
    const setter = lock.confirm('a1', { action: 'lock-off', agentName: 'Ledger', reason: 'Turn off Credentials Lock for Ledger' })
    await flush()
    expect(host.prompts).toEqual(['Ledger wants to use Gmail'])
    answer(false)
    expect(await read).toBe(false)
    await flush()
    expect(host.prompts).toEqual(['Ledger wants to use Gmail', 'Turn off Credentials Lock for Ledger'])
    const next = lock.request('a1', agent(), ['Odoo'])
    await flush()
    expect(host.prompts).toHaveLength(2) // waits for the setter's sheet
    answer(true)
    expect(await setter).toBe(true)
    await flush()
    expect(host.prompts.at(-1)).toBe('Ledger wants to use Odoo')
    answer(true)
    expect(await next).toBe(true)
    // Another agent's sheet is not held up by this one's.
    const other = lock.confirm('a2', { action: 'lock-longer', agentName: 'Other', reason: 'Keep Other\'s credentials unlocked longer' })
    await flush()
    expect(host.prompts.at(-1)).toBe('Keep Other\'s credentials unlocked longer')
    answer(true); expect(await other).toBe(true)
  })

  it('tells its listeners each time an agent locks', async () => {
    const seen: string[] = []
    lock.onLocked(id => seen.push(id))
    const read = lock.request('a1', agent(), []); answer(true); await read
    lock.lock('a1'); lock.lockAll('sleep'); lock.forget('a1')
    expect(seen.filter(id => id === 'a1').length).toBeGreaterThanOrEqual(2)
  })

  it('sweeps every scratch directory at startup', () => {
    const dir = credentialsScratchDir(folder)
    mkdirSync(join(dir, '123'), { recursive: true }); writeFileSync(join(dir, '123', 'k.json'), '{}')
    lock.sweepScratch()
    expect(existsSync(join(host.home, 'credentials-scratch'))).toBe(false)
  })
})
