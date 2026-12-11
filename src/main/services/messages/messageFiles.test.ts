import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkMessageFiles, readCheckedFile, readMessageFiles } from './messageFiles'
import { MESSAGE_LIMITS } from '../../../shared/messages'

let root: string
let agentDir: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'msg-files-'))
  agentDir = join(root, 'agent')
  mkdirSync(join(agentDir, 'reports', 'q3'), { recursive: true })
  writeFileSync(join(agentDir, 'reports', 'q3', 'summary.md'), '# Q3')
  writeFileSync(join(agentDir, 'notes.txt'), 'notes')
  writeFileSync(join(root, 'outside.txt'), 'secret elsewhere')
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const refusal = (paths: unknown): string => {
  const checked = checkMessageFiles(agentDir, paths)
  if (checked.ok) throw new Error('expected a refusal')
  return checked.message
}

describe('the files of messages_send (V10, client side)', () => {
  it('keeps relative paths inside the folder, with their sizes, once each', () => {
    expect(checkMessageFiles(agentDir, undefined)).toEqual({ ok: true, files: [] })
    const checked = checkMessageFiles(agentDir, ['reports/q3/summary.md', './notes.txt', 'notes.txt'])
    expect(checked.ok && checked.files.map(({ path, size }) => ({ path, size }))).toEqual([
      { path: 'reports/q3/summary.md', size: 4 },
      { path: 'notes.txt', size: 5 }
    ])
  })

  it('refuses an absolute path and a path outside the folder, naming the file', () => {
    expect(refusal([join(agentDir, 'notes.txt')])).toMatch(/is an absolute path/)
    expect(refusal(['../outside.txt'])).toMatch(/`\.\.\/outside\.txt` is outside your workspace folder/)
    expect(refusal(['reports/../../outside.txt'])).toMatch(/outside your workspace folder/)
  })

  it('refuses a symlink anywhere on the way, without following it', () => {
    symlinkSync(join(root, 'outside.txt'), join(agentDir, 'link.txt'))
    expect(refusal(['link.txt'])).toMatch(/`link\.txt` goes through a symlink/)
    symlinkSync(join(agentDir, 'reports'), join(agentDir, 'alias'))
    expect(refusal(['alias/q3/summary.md'])).toMatch(/goes through a symlink \(`alias`\)/)
  })

  it('refuses a folder, a missing file and the folder itself', () => {
    expect(refusal(['reports'])).toMatch(/`reports` is a folder/)
    expect(refusal(['missing.md'])).toMatch(/`missing\.md` does not exist/)
    expect(refusal(['.'])).toMatch(/workspace folder itself/)
  })

  it('refuses secrets and excluded paths', () => {
    writeFileSync(join(agentDir, '.env'), 'KEY=1')
    expect(refusal(['.env'])).toMatch(/`\.env` is a secret file/)
    writeFileSync(join(agentDir, 'prod.env'), 'KEY=1')
    expect(refusal(['prod.env'])).toMatch(/`prod\.env` is a secret file/)
    writeFileSync(join(agentDir, 'id.pem'), 'x')
    expect(refusal(['id.pem'])).toMatch(/secret file/)
    mkdirSync(join(agentDir, 'credentials'))
    writeFileSync(join(agentDir, 'credentials', 'token.txt'), 'x')
    expect(refusal(['credentials/token.txt'])).toMatch(/is under `credentials\/`/)
    mkdirSync(join(agentDir, '.git'))
    writeFileSync(join(agentDir, '.git', 'config'), 'x')
    expect(refusal(['.git/config'])).toMatch(/is under `\.git\/`/)
  })

  it('refuses a file over 25 MiB, more than 50 MiB in total, and more than 20 files', () => {
    const big = join(agentDir, 'big.bin')
    writeFileSync(big, '')
    truncateSync(big, MESSAGE_LIMITS.fileBytes + 1)
    expect(refusal(['big.bin'])).toMatch(/`big\.bin` is larger than 25 MiB/)
    for (const name of ['a.bin', 'b.bin', 'c.bin']) {
      writeFileSync(join(agentDir, name), '')
      truncateSync(join(agentDir, name), 20 * 1024 * 1024)
    }
    expect(refusal(['a.bin', 'b.bin', 'c.bin'])).toMatch(/more than 50 MiB in total/)
    expect(refusal(Array.from({ length: 21 }, (_, i) => `f${i}.txt`))).toMatch(/at most 20 files/)
  })

  it('reads the files again at Send, refusing one that became a symlink since', () => {
    const read = readMessageFiles(agentDir, ['notes.txt'])
    expect(read.ok && read.files.map((file) => [file.path, file.data.toString()])).toEqual([['notes.txt', 'notes']])
    rmSync(join(agentDir, 'notes.txt'))
    symlinkSync(join(root, 'outside.txt'), join(agentDir, 'notes.txt'))
    const again = readMessageFiles(agentDir, ['notes.txt'])
    expect(again.ok).toBe(false)
  })

  it('opens only the file the check saw: a swapped file or a folder turned symlink is refused', () => {
    const checked = checkMessageFiles(agentDir, ['notes.txt', 'reports/q3/summary.md'])
    if (!checked.ok) throw new Error(checked.message)
    const [notes, summary] = checked.files
    const rootReal = realpathSync(agentDir)
    expect(readCheckedFile(notes, rootReal, 1000)?.toString()).toBe('notes')
    // Another file at the same path (a different inode).
    renameSync(join(agentDir, 'notes.txt'), join(root, 'moved.txt'))
    writeFileSync(join(agentDir, 'notes.txt'), 'other')
    expect(readCheckedFile(notes, rootReal, 1000)).toBeNull()
    // The parent folder swapped for a symlink to a folder outside, holding a file of the same name.
    mkdirSync(join(root, 'elsewhere'))
    renameSync(join(agentDir, 'reports'), join(root, 'reports-away'))
    renameSync(join(root, 'reports-away', 'q3'), join(root, 'elsewhere', 'q3'))
    symlinkSync(join(root, 'elsewhere'), join(agentDir, 'reports'))
    const outside = lstatSync(join(root, 'elsewhere', 'q3', 'summary.md'))
    expect(readCheckedFile({ abs: summary.abs, dev: outside.dev, ino: outside.ino }, rootReal, 1000)).toBeNull()
  })

  describe('case-insensitive exclusion and app-data/storage', () => {
    const put = (rel: string): void => {
      mkdirSync(join(agentDir, ...rel.split('/').slice(0, -1)), { recursive: true })
      writeFileSync(join(agentDir, ...rel.split('/')), 'x')
    }

    it('refuses excluded folders and files whatever their letter case', () => {
      for (const rel of ['Credentials/x.txt', 'App-Data/x.txt', 'Node_Modules/x.js', '.GIT/config', '.ENV', 'Key.PEM', '.DS_STORE']) {
        put(rel)
        expect(refusal([rel]), rel).toMatch(/never sent/)
      }
    })

    it('judges what follows app-data/storage/ by the normal rules and keeps the rest of app-data refused', () => {
      put('app-data/storage/r.csv')
      put('App-Data/Storage/sub/r2.csv')
      put('app-data/desktop.json')
      put('app-data/storage/credentials/t.txt')
      put('app-data/storage/.env')
      put('app-data/storage/.hidden')
      put('app-data/storage/node_modules/m.js')
      expect(checkMessageFiles(agentDir, ['app-data/storage/r.csv', 'App-Data/Storage/sub/r2.csv']).ok).toBe(true)
      expect(refusal(['app-data/desktop.json'])).toMatch(/app data/)
      expect(refusal(['app-data/storage/credentials/t.txt'])).toMatch(/credentials/)
      expect(refusal(['app-data/storage/.env'])).toMatch(/secret file/)
      expect(refusal(['app-data/storage/.hidden'])).toMatch(/hidden file/)
      expect(refusal(['app-data/storage/node_modules/m.js'])).toMatch(/dependencies/)
    })

    it('refuses a file named storage directly under app-data', () => {
      put('app-data/storage')
      expect(refusal(['app-data/storage'])).toMatch(/app data/)
    })

    it('refuses two paths that differ only in letter case, and keeps an exact duplicate once', () => {
      writeFileSync(join(agentDir, 'a.txt'), 'a')
      writeFileSync(join(agentDir, 'A.txt'), 'a')
      const message = refusal(['a.txt', 'A.txt'])
      expect(message).toMatch(/`a\.txt` and `A\.txt`/)
      expect(message).toMatch(/Nothing was sent; attach one of them\.$/)
      expect(checkMessageFiles(agentDir, ['a.txt', 'a.txt']).ok).toBe(true)
    })
  })
})
