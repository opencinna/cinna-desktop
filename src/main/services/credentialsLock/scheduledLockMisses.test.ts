import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const host = vi.hoisted(() => ({ home: '', answers: [] as Array<(ok: boolean) => void> }))
vi.mock('../../host/runtimeHost', () => ({ runtimeHost: {
  getPath: () => host.home,
  presence: { method: 'system', holdMs: 50, prompt: () => new Promise<boolean>(resolve => host.answers.push(resolve)) }
} }))
vi.mock('../../host/events', () => ({ publishEvent: vi.fn() }))
import { credentialsLockService as lock, credentialsScratchDir } from './credentialsLockService'
import { scheduledLockMisses as misses } from './scheduledLockMisses'
import { turnLock } from '../localAgents/turnLock'

/**
 * The main-side signal behind the Inbox item for a scheduled run that could not
 * unlock: the lock service records a read it answered `locked` only while a
 * scheduled run holds the agent, with why, and the schedule's completion takes it.
 */

let folder: string
const agent = () => ({ name: 'Ledger', lockAfterMs: 30_000, scratch: credentialsScratchDir(folder) })
const answer = (ok: boolean) => { const next = host.answers.shift(); if (!next) throw new Error('no prompt is up'); next(ok) }

beforeEach(() => {
  host.home = mkdtempSync(join(tmpdir(), 'cinna-credlock-misses-')); host.answers = []
  folder = join(host.home, 'agent'); mkdirSync(folder)
})
afterEach(() => { lock.reset(); misses.reset(); turnLock.releaseAll(); rmSync(host.home, { recursive: true, force: true }) })

describe('scheduled lock misses', () => {
  it('records a refused read while a scheduled run holds the agent', async () => {
    const hold = turnLock.acquireShared('a1', 'command', { userId: 'u1', chatless: 'schedule', runId: 'r1' })
    const read = lock.request('a1', agent(), ['Gmail (work)'])
    answer(false)
    expect(await read).toBe(false)
    hold.release()
    expect(misses.take('r1')).toMatchObject({ agentName: 'Ledger', credentialNames: ['Gmail (work)'], reason: 'refused' })
    expect(misses.take('r1')).toBeNull()
  })

  it('records a read nobody answered within the hold as timed out', async () => {
    const hold = turnLock.acquireShared('a1', 'command', { userId: 'u1', chatless: 'schedule', runId: 'r1' })
    expect(await lock.request('a1', agent(), ['Odoo'])).toBe(false)
    hold.release()
    expect(misses.take('r1')?.reason).toBe('timeout')
  })

  it('records a read cut by a lock as locked', async () => {
    const hold = turnLock.acquireShared('a1', 'command', { userId: 'u1', chatless: 'schedule', runId: 'r1' })
    const read = lock.request('a1', agent(), ['Odoo'])
    lock.lock('a1')
    expect(await read).toBe(false)
    hold.release()
    expect(misses.take('r1')?.reason).toBe('locked')
  })

  it('records nothing for a chat turn, an approved read, or a client that went away', async () => {
    const turn = turnLock.acquireShared('a1', 'turn', { userId: 'u1' })
    const refused = lock.request('a1', agent(), ['Gmail'])
    answer(false)
    await refused
    turn.release()
    expect(misses.take('r1')).toBeNull()

    const hold = turnLock.acquireShared('a2', 'command', { userId: 'u1', chatless: 'schedule', runId: 'r1' })
    const approved = lock.request('a2', { ...agent(), name: 'Other' }, ['Gmail'])
    answer(true)
    expect(await approved).toBe(true)
    lock.lock('a2')
    const gone = new AbortController()
    const left = lock.request('a2', { ...agent(), name: 'Other' }, ['Gmail'], gone.signal)
    gone.abort()
    expect(await left).toBe(false)
    hold.release()
    expect(misses.take('r1')).toBeNull()
  })

  it('blames nobody while anything else holds the agent too, or a schedule hold with no run id', async () => {
    const mine = turnLock.acquireShared('a1', 'command', { userId: 'u1', chatless: 'schedule', runId: 'r1' })
    const chat = turnLock.acquireShared('a1', 'turn', { userId: 'u1' })
    misses.record('a1', 'Ledger', ['Gmail'], 'refused')
    chat.release()
    const theirs = turnLock.acquireShared('a1', 'command', { userId: 'u1', chatless: 'schedule', runId: 'r2' })
    misses.record('a1', 'Ledger', ['Gmail'], 'refused')
    theirs.release(); mine.release()
    expect(misses.take('r1')).toBeNull()
    expect(misses.take('r2')).toBeNull()
    const anonymous = turnLock.acquireShared('a1', 'command', { userId: 'u1', chatless: 'schedule' })
    misses.record('a1', 'Ledger', ['Gmail'], 'refused')
    anonymous.release()
    const alone = turnLock.acquireShared('a1', 'command', { userId: 'u1', chatless: 'schedule', runId: 'r3' })
    misses.record('a1', 'Ledger', ['Gmail'], 'refused')
    alone.release()
    expect(misses.take('r3')?.reason).toBe('refused')
  })

  it('a scheduled prompt run’s turn (its chat shows it: no chatless, its job run id) is recorded like a command; with a chat turn beside it, or approved, it is not', async () => {
    const turn = turnLock.acquireShared('a1', 'turn', { userId: 'u1', runId: 'job-run-1' })
    const refused = lock.request('a1', agent(), ['Gmail'])
    answer(false)
    expect(await refused).toBe(false)
    expect(await lock.request('a1', agent(), ['Odoo'])).toBe(false) // nobody answered: joins, then times out
    turn.release()
    expect(misses.take('job-run-1')).toMatchObject({ credentialNames: ['Gmail', 'Odoo'], reason: 'timeout' })

    const again = turnLock.acquireShared('a1', 'turn', { userId: 'u1', runId: 'job-run-2' })
    const chat = turnLock.acquireShared('a1', 'turn', { userId: 'u1' })
    const shared = lock.request('a1', agent(), ['Gmail'])
    answer(false)
    await shared
    chat.release()
    const approved = lock.request('a1', agent(), ['Gmail'])
    answer(true)
    expect(await approved).toBe(true)
    again.release()
    expect(misses.take('job-run-2')).toBeNull()
  })

  it('a read already past its deadline counts as timed out for the run', async () => {
    const turn = turnLock.acquireShared('a1', 'turn', { userId: 'u1', runId: 'job-run-3' })
    expect(await lock.request('a1', agent(), ['Gmail'], undefined, Date.now() - 1)).toBe(false)
    turn.release()
    expect(misses.take('job-run-3')?.reason).toBe('timeout')
  })

  it('raises one Inbox item per agent and schedule, per profile, until dismissed', () => {
    const miss = { agentName: 'Ledger', credentialNames: ['Gmail'], reason: 'timeout' as const, at: 1000 }
    const first = misses.raise('u1', { agentId: 'a1', scheduleName: 'Daily', miss })
    const second = misses.raise('u1', { agentId: 'a1', scheduleName: 'Daily', miss: { ...miss, at: 2000 } })
    misses.raise('u1', { agentId: 'a1', scheduleName: 'Weekly', miss })
    expect(misses.list('u1').map((item) => [item.scheduleName, item.at.getTime()])).toEqual([['Daily', 2000], ['Weekly', 1000]])
    expect(misses.list('u2')).toEqual([])
    expect(misses.dismiss('u1', first.id)).toBe(false)
    expect(misses.dismiss('u2', second.id)).toBe(false)
    expect(misses.dismiss('u1', second.id)).toBe(true)
    expect(misses.list('u1').map((item) => item.scheduleName)).toEqual(['Weekly'])
    expect(misses.dismiss('u1', 42)).toBe(false)
  })
})
