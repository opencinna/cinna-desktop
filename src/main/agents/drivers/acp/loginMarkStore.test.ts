import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LOGIN_MARKS_FILE, loginMarkSlot } from './loginMarkStore'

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
