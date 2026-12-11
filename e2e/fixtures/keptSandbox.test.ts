import { existsSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { assertSafeKeptRoot, claimKeptRoot, filesHolding, KEPT_MARKER, keptRoot, prepareKeptSandbox, removeTree, staleAgentFolders } from './keptSandbox'

const made: string[] = []
const temp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'kept-sandbox-test-'))
  made.push(dir)
  return dir
}
afterEach(() => {
  while (made.length > 0) rmSync(made.pop()!, { recursive: true, force: true })
})

describe('keptRoot and assertSafeKeptRoot', () => {
  it('defaults under ~/.cache/cinna-e2e and honours CINNA_E2E_KEEP_DIR', () => {
    expect(keptRoot('lane', {}, '/home/me')).toBe('/home/me/.cache/cinna-e2e/lane')
    expect(keptRoot('lane', { CINNA_E2E_KEEP_DIR: '/data/kept' }, '/home/me')).toBe('/data/kept')
  })

  it('refuses the home, its parents, and the places a real profile lives', () => {
    const home = '/home/me'
    for (const bad of ['/home/me', '/home', '/', '/home/me/Library/Application Support/cinna-desktop', '/home/me/.config/cinna', '/home/me/Library']) {
      expect(() => assertSafeKeptRoot(bad, home), bad).toThrow()
    }
    expect(() => assertSafeKeptRoot('/home/me/../me/Library/x', home)).toThrow()
    expect(() => assertSafeKeptRoot('relative/dir', home)).toThrow(/absolute/)
    expect(() => assertSafeKeptRoot('/home/me/.cache/cinna-e2e/lane', home)).not.toThrow()
  })
})

describe('prepareKeptSandbox', () => {
  const options = (root: string, extra: object = {}) => ({ root, pathExport: 'export PATH="/x"\n', fresh: false, lane: 'lane', home: '/nonexistent-home-for-test', ...extra })

  it('builds home and userData with a marker, and rewrites the rc files instead of appending', () => {
    const root = join(temp(), 'kept')
    const first = prepareKeptSandbox(options(root))
    expect(first).toEqual({ root, home: join(root, 'home'), userData: join(root, 'userData') })
    expect(readFileSync(join(root, KEPT_MARKER), 'utf8')).toBe('lane\n')
    prepareKeptSandbox(options(root))
    prepareKeptSandbox(options(root))
    expect(readFileSync(join(root, 'home', '.zshrc'), 'utf8')).toBe('export PATH="/x"\n')
  })

  it('keeps what is in the folder across runs, and FRESH removes exactly it', () => {
    const root = join(temp(), 'kept')
    prepareKeptSandbox(options(root))
    writeFileSync(join(root, 'userData', 'cinna.db'), 'signed-in')
    prepareKeptSandbox(options(root))
    expect(readFileSync(join(root, 'userData', 'cinna.db'), 'utf8')).toBe('signed-in')
    prepareKeptSandbox(options(root, { fresh: true }))
    expect(existsSync(join(root, 'userData', 'cinna.db'))).toBe(false)
    expect(existsSync(join(root, KEPT_MARKER))).toBe(true)
  })

  it('never removes or adopts a folder that lacks the marker', () => {
    const root = join(temp(), 'foreign')
    mkdirSync(root)
    writeFileSync(join(root, 'precious.txt'), 'mine')
    expect(() => prepareKeptSandbox(options(root, { fresh: true }))).toThrow(/not removed/)
    expect(() => prepareKeptSandbox(options(root))).toThrow(/not made by this lane/)
    expect(readFileSync(join(root, 'precious.txt'), 'utf8')).toBe('mine')
  })

  it('accepts a folder the lane claimed before writing results into it, with and without FRESH', () => {
    for (const fresh of [false, true]) {
      const root = join(temp(), 'kept')
      claimKeptRoot(root, 'lane', '/nonexistent-home-for-test')
      mkdirSync(join(root, 'results'))
      writeFileSync(join(root, 'results', 'run.json'), '{}')
      expect(() => prepareKeptSandbox(options(root, { fresh }))).not.toThrow()
      expect(existsSync(join(root, 'results', 'run.json'))).toBe(!fresh)
    }
  })

  it('does not claim a foreign folder, and writes nothing into it', () => {
    const root = join(temp(), 'foreign')
    mkdirSync(root)
    writeFileSync(join(root, 'precious.txt'), 'mine')
    expect(() => claimKeptRoot(root, 'lane', '/nonexistent-home-for-test')).toThrow(/not made by this lane/)
    expect(existsSync(join(root, KEPT_MARKER))).toBe(false)
  })

  it('refuses a marker of another lane for FRESH', () => {
    const root = join(temp(), 'other')
    prepareKeptSandbox(options(root, { lane: 'other-lane' }))
    expect(() => prepareKeptSandbox(options(root, { fresh: true }))).toThrow(/not removed/)
  })
})

describe('filesHolding', () => {
  it('names the files that hold a secret, never the secret', () => {
    const dir = temp()
    mkdirSync(join(dir, 'a'))
    writeFileSync(join(dir, 'a', 'one.txt'), 'prefix SECRET-VALUE-123 suffix')
    writeFileSync(join(dir, 'two.txt'), 'nothing here')
    expect(filesHolding(dir, ['SECRET-VALUE-123', 'x'])).toEqual([join('a', 'one.txt')])
  })
})

describe('FRESH with read-only caches', () => {
  it('removes a marker-checked folder holding 0444 files in 0555 folders', () => {
    const root = join(temp(), 'kept')
    prepareKeptSandbox({ root, pathExport: 'x\n', fresh: false, lane: 'lane', home: '/nonexistent-home-for-test' })
    const cache = join(root, 'userData', 'marketplace-skills', 'skill')
    mkdirSync(cache, { recursive: true })
    writeFileSync(join(cache, 'SKILL.md'), 'x')
    chmodSync(join(cache, 'SKILL.md'), 0o444)
    chmodSync(cache, 0o555)
    chmodSync(join(root, 'userData', 'marketplace-skills'), 0o555)
    prepareKeptSandbox({ root, pathExport: 'x\n', fresh: true, lane: 'lane', home: '/nonexistent-home-for-test' })
    expect(existsSync(join(root, 'userData', 'marketplace-skills'))).toBe(false)
    expect(existsSync(join(root, KEPT_MARKER))).toBe(true)
  })
})

describe('staleAgentFolders and removeTree', () => {
  it('finds only agent folders whose manifest name matches exactly, and removes read-only trees', () => {
    const home = temp()
    for (const [dir, name] of [['a', 'Plugin requirements abc123'], ['b', 'Plugin requirements abc123 and mine'], ['c', 'Other']] as const) {
      mkdirSync(join(home, dir))
      writeFileSync(join(home, dir, 'cinna-agent.json'), JSON.stringify({ name }))
    }
    mkdirSync(join(home, 'd'))
    expect(staleAgentFolders(home, /^Plugin requirements [0-9a-f]{6}$/)).toEqual([join(home, 'a')])
    expect(staleAgentFolders(join(home, 'missing'), /./)).toEqual([])
    mkdirSync(join(home, 'a', 'ro'))
    writeFileSync(join(home, 'a', 'ro', 'f'), 'x')
    chmodSync(join(home, 'a', 'ro'), 0o555)
    removeTree(join(home, 'a'))
    expect(existsSync(join(home, 'a'))).toBe(false)
  })
})
