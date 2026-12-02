import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LOGIN_MARKS_FILE, LOGIN_MARK_SETTLE_MS, RejectedLoginMark, loginMarkSlot, type LoginMark, type LoginMarkSlot } from './loginMarkStore'

vi.mock('../../../logger/logger', () => ({ createLogger: () => ({ warn: vi.fn(), debug: vi.fn(), info: vi.fn() }) }))

let dir: string
let file: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cinna-marks-'))
  file = join(dir, LOGIN_MARKS_FILE)
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('loginMarkSlot', () => {
  it('keeps each engine’s mark apart, owner-only, and leaves no temporary file', () => {
    const claude = loginMarkSlot(() => file, 'claude')
    const codex = loginMarkSlot(() => file, 'codex')
    expect(claude.load()).toBeNull()
    claude.save({ fingerprint: 'a', markedAt: 1 })
    codex.save({ fingerprint: null, markedAt: 2 })
    expect(claude.load()).toEqual({ fingerprint: 'a', markedAt: 1 })
    expect(codex.load()).toEqual({ fingerprint: null, markedAt: 2 })
    expect(statSync(file).mode & 0o777).toBe(0o600)
    claude.save(null)
    expect(claude.load()).toBeNull()
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ codex: { fingerprint: null, markedAt: 2 } })
    expect(readdirSync(dir)).toEqual([LOGIN_MARKS_FILE])
  })

  it('reads a corrupt or misshapen file as no marks, and saving over it never throws', () => {
    writeFileSync(file, '{not json')
    const claude = loginMarkSlot(() => file, 'claude')
    expect(claude.load()).toBeNull()
    expect(() => claude.save({ fingerprint: 'a', markedAt: 1 })).not.toThrow()
    expect(claude.load()).toEqual({ fingerprint: 'a', markedAt: 1 })
    writeFileSync(file, JSON.stringify({ claude: { fingerprint: 7, markedAt: 'x' } }))
    expect(claude.load()).toBeNull()
  })

  it('never throws when the path cannot be resolved or written', () => {
    const broken = loginMarkSlot(() => { throw new Error('userData not set') }, 'codex')
    expect(broken.load()).toBeNull()
    expect(() => broken.save({ fingerprint: null, markedAt: 1 })).not.toThrow()
    writeFileSync(join(dir, 'blocker'), '')
    const unwritable = loginMarkSlot(() => join(dir, 'blocker', LOGIN_MARKS_FILE), 'codex')
    expect(() => unwritable.save({ fingerprint: null, markedAt: 1 })).not.toThrow()
  })
})

describe('RejectedLoginMark settle window', () => {
  const SETTLE = LOGIN_MARK_SETTLE_MS
  function setup(initial: LoginMark | null = null, fp: string | null = 'A') {
    let now = 1_000_000
    let fingerprint = fp
    const timers: Array<() => void> = []
    const store: LoginMarkSlot & { mark: LoginMark | null } = {
      mark: initial,
      load: () => store.mark,
      save: (next) => { store.mark = next }
    }
    const make = (): RejectedLoginMark => new RejectedLoginMark({
      fingerprint: async () => fingerprint,
      store,
      ttlMs: 0,
      now: () => now,
      setTimer: (fn) => { timers.push(fn) },
      log: { warn: vi.fn(), info: vi.fn() }
    })
    return {
      store, make, timers,
      write: (next: string | null) => { fingerprint = next },
      tick: (ms: number) => { now += ms },
      flush: () => new Promise((resolve) => setTimeout(resolve, 0))
    }
  }

  it('a write by the refused CLI inside the window is adopted; a later change ends the mark', async () => {
    const t = setup()
    const mark = t.make()
    mark.mark()
    await t.flush()
    expect(t.store.mark).toEqual({ fingerprint: 'A', markedAt: 1_000_000, settled: false })
    t.tick(5_000)
    t.write('B')
    await mark.recheck(true)
    expect(mark.active).toBe(true)
    expect(t.store.mark?.fingerprint).toBe('B')
    t.tick(SETTLE)
    await mark.recheck(true)
    expect(mark.active).toBe(true)
    t.write('C')
    await mark.recheck(true)
    expect(mark.active).toBe(false)
    expect(t.store.mark).toBeNull()
  })

  it('a late write with no recheck in the window is settled by the timer', async () => {
    const t = setup()
    const mark = t.make()
    mark.mark()
    await t.flush()
    t.tick(5_000)
    t.write('B')
    t.timers[0]()
    await t.flush()
    expect(t.store.mark).toEqual({ fingerprint: 'B', markedAt: 1_000_000, settled: true })
    t.tick(10 * 60_000)
    await mark.recheck(true)
    expect(mark.active).toBe(true)
  })

  it('a null read at the window end keeps the previous baseline', async () => {
    const t = setup()
    const mark = t.make()
    mark.mark()
    await t.flush()
    t.write(null)
    t.timers[0]()
    await t.flush()
    expect(t.store.mark).toEqual({ fingerprint: 'A', markedAt: 1_000_000, settled: true })
  })

  it('a login made outside after the window still ends the mark', async () => {
    const t = setup()
    const mark = t.make()
    mark.mark()
    await t.flush()
    t.timers[0]()
    await t.flush()
    t.tick(SETTLE + 1)
    t.write('B')
    await mark.recheck(true)
    expect(mark.active).toBe(false)
  })

  it('a clear during the window leaves nothing for the timer to store', async () => {
    const t = setup()
    const mark = t.make()
    mark.mark()
    await t.flush()
    mark.clear()
    t.timers[0]()
    await t.flush()
    expect(t.store.mark).toBeNull()
    expect(mark.active).toBe(false)
  })

  it('a repeated mark restarts the window and ignores the earlier timer', async () => {
    const t = setup()
    const mark = t.make()
    mark.mark()
    await t.flush()
    t.tick(SETTLE - 1)
    mark.mark()
    await t.flush()
    t.write('B')
    t.timers[0]()
    await t.flush()
    expect(t.store.mark?.settled).toBe(false)
    t.tick(SETTLE - 1)
    await mark.recheck(true)
    expect(mark.active).toBe(true)
  })

  it('a stored unsettled mark whose window has passed compares: a login made outside the app while it was closed ends it', async () => {
    const t = setup({ fingerprint: 'A', markedAt: 1, settled: false }, 'B')
    const mark = t.make()
    await mark.recheck(true)
    expect(mark.active).toBe(false)
  })

  it('a stored unsettled mark still inside its window re-baselines on its first recheck instead of ending', async () => {
    const t = setup({ fingerprint: 'A', markedAt: 1_000_000 - 5_000, settled: false }, 'B')
    const mark = t.make()
    await mark.recheck(true)
    expect(mark.active).toBe(true)
    expect(t.store.mark).toEqual({ fingerprint: 'B', markedAt: 1_000_000 - 5_000, settled: false })
    t.tick(SETTLE)
    await mark.recheck(true)
    expect(t.store.mark?.settled).toBe(true)
    t.write('C')
    await mark.recheck(true)
    expect(mark.active).toBe(false)
  })

  it('a stored mark without the settled field compares as before', async () => {
    const t = setup({ fingerprint: 'A', markedAt: 1 }, 'B')
    const mark = t.make()
    await mark.recheck(true)
    expect(mark.active).toBe(false)
  })
})
