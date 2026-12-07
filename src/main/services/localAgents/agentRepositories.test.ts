import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MAX_REPOSITORY_ENTRIES, githubRepoOfRemote, listAgentRepositories } from './agentRepositories'

let base = ''
let agentDir = ''
let repos = ''
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'cinna-repos-'))
  agentDir = join(base, 'agent')
  repos = join(agentDir, 'app-data', 'repos')
  mkdirSync(repos, { recursive: true })
})
afterEach(() => rmSync(base, { recursive: true, force: true }))

const SHA = 'a'.repeat(40)
const origin = (url: string): string => `[core]\n\tbare = false\n[remote "origin"]\n\turl = ${url}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`
function clone(folder: string, { url = 'https://github.com/acme/web.git', head = 'ref: refs/heads/main\n', config = origin(url), parent = repos } = {}): string {
  const git = join(parent, folder, '.git')
  mkdirSync(git, { recursive: true })
  writeFileSync(join(git, 'HEAD'), head)
  writeFileSync(join(git, 'config'), config)
  return git
}
const list = (): ReturnType<typeof listAgentRepositories> => listAgentRepositories(agentDir)

describe('githubRepoOfRemote', () => {
  it.each([
    'https://github.com/acme/web.git',
    'https://github.com/acme/web',
    'https://github.com/acme/web.git/',
    'HTTPS://GitHub.com:443/acme/web',
    'https://x-access-token:ghp_SECRET@github.com/acme/web.git',
    'ssh://git@github.com/acme/web.git',
    'ssh://git@github.com:22/acme/web',
    'git@github.com:acme/web.git',
    'github.com:acme/web',
    'git@github.com:/acme/web.git'
  ])('reads %s', (url) => expect(githubRepoOfRemote(url)).toBe('acme/web'))

  it.each([
    '',
    'https://gitlab.com/acme/web.git',
    'https://github.com.evil.test/acme/web',
    'https://github.com@evil.test/acme/web',
    'https://evil.test/@github.com/acme/web',
    'https://evil.test?@github.com/acme/web',
    'https://notgithub.com/acme/web',
    'git@gitlab.com:acme/web.git',
    'user:ghp_SECRET@github.com/acme/web',
    'https://github.com/ghp_SECRET@acme/web',
    'https://github.com/acme',
    'https://github.com/acme/web/tree/main',
    'https://github.com/acme/web?token=ghp_SECRET',
    'https://github.com/../web',
    'https://github.com/acme/..',
    'https://github.com/acme/..git',
    'https://github.com/./web',
    'git@github.com:../web',
    '/srv/git/acme/web.git',
    'file:///srv/acme/web'
  ])('refuses %j', (url) => expect(githubRepoOfRemote(url)).toBeNull())
})

describe('listAgentRepositories', () => {
  it('lists an agent folder that is itself a symlink', async () => {
    clone('web')
    symlinkSync(agentDir, join(base, 'linked-agent'))
    expect((await listAgentRepositories(join(base, 'linked-agent'))).map((r) => r.repo)).toEqual(['acme/web'])
  })

  it('names a clone by its origin, sorted by name in any case, one row per folder', async () => {
    clone('z', { url: 'git@github.com:acme/Api.git' })
    clone('copy-2')
    clone('copy-1')
    clone('a', { url: 'https://github.com/Zeta/tool' })
    expect(await list()).toEqual([
      { repo: 'acme/Api', branch: 'main', relPath: 'app-data/repos/z', url: 'https://github.com/acme/Api' },
      { repo: 'acme/web', branch: 'main', relPath: 'app-data/repos/copy-1', url: 'https://github.com/acme/web' },
      { repo: 'acme/web', branch: 'main', relPath: 'app-data/repos/copy-2', url: 'https://github.com/acme/web' },
      { repo: 'Zeta/tool', branch: 'main', relPath: 'app-data/repos/a', url: 'https://github.com/Zeta/tool' }
    ])
  })

  it('reads what git itself writes', async () => {
    const dir = join(repos, 'real')
    execFileSync('git', ['init', '-q', '-b', 'fix/a/b', dir])
    execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', 'https://github.com/acme/web.git'])
    expect(await list()).toMatchObject([{ repo: 'acme/web', branch: 'fix/a/b' }])
  })

  it('lets nothing of a credential in the remote out', async () => {
    clone('a', { url: 'https://x-access-token:ghp_SECRET@github.com/acme/web.git' })
    clone('b', { url: 'https://ghp_SECRET@github.com/acme/web.git' })
    const found = await list()
    expect(found).toHaveLength(2)
    expect(JSON.stringify(found)).not.toContain('SECRET')
    expect(found.map((entry) => entry.url)).toEqual(['https://github.com/acme/web', 'https://github.com/acme/web'])
  })

  it('keeps a branch’s slashes; a detached HEAD, a tag ref and a reftable stub are no branch', async () => {
    clone('a', { head: 'ref: refs/heads/feature/x/y\n' })
    clone('b', { head: `${SHA}\n` })
    clone('c', { head: 'ref: refs/tags/v1\n' })
    clone('d', { head: 'ref: refs/heads/.invalid\n' })
    expect((await list()).map((entry) => entry.branch)).toEqual(['feature/x/y', null, null, null])
  })

  it('reads git-config as git does: quotes, comments, the first url, the section’s case', async () => {
    clone('a', { config: '[REMOTE "origin"] URL = "https://github.com/acme/quoted" ; note\n' })
    clone('b', { config: `[remote "upstream"]\n\turl = https://github.com/other/up\n${origin('https://github.com/acme/second # note')}\turl = https://github.com/acme/third\n` })
    clone('c', { config: '[remote "Origin"]\n\turl = https://github.com/acme/case\n' })
    clone('d', { config: '[remote "origin"]\n\tpushurl = https://github.com/acme/push\n# url = https://github.com/acme/comment\n' })
    expect((await list()).map((entry) => entry.repo)).toEqual(['acme/quoted', 'acme/second'])
  })

  it('leaves out everything that is not a GitHub clone', async () => {
    clone('other-host', { url: 'https://gitlab.com/acme/web.git' })
    clone('no-origin', { config: '[core]\n\tbare = false\n' })
    clone('bad-head', { head: 'garbage' })
    clone('big-head', { head: `ref: refs/heads/${'x'.repeat(5000)}` })
    clone('big-config', { config: origin('https://github.com/acme/web') + '#'.repeat(300 * 1024) })
    rmSync(join(clone('no-config'), 'config'))
    rmSync(join(clone('no-head'), 'HEAD'))
    mkdirSync(join(repos, 'plain'))
    mkdirSync(join(repos, 'worktree'))
    writeFileSync(join(repos, 'worktree', '.git'), `gitdir: ${clone('real', { parent: base })}\n`)
    writeFileSync(join(repos, 'file'), 'x')
    const pipe = clone('pipe')
    rmSync(join(pipe, 'config'))
    execFileSync('mkfifo', [join(pipe, 'config')])
    expect(await list()).toEqual([])
  })

  // Each target is a valid clone outside the agent folder: only the link keeps it off the list.
  it.each(['app-data', 'app-data/repos', 'app-data/repos/web', 'app-data/repos/web/.git', 'app-data/repos/web/.git/HEAD', 'app-data/repos/web/.git/config'])(
    'refuses a symlink at %s',
    async (level) => {
      clone('web')
      expect(await list()).toHaveLength(1)
      renameSync(join(agentDir, level), join(base, 'outside'))
      symlinkSync(join(base, 'outside'), join(agentDir, level))
      expect(await list()).toEqual([])
    }
  )

  it('is empty without the folder, or with a file in its place', async () => {
    rmSync(repos, { recursive: true })
    expect(await list()).toEqual([])
    writeFileSync(repos, 'x')
    expect(await list()).toEqual([])
    rmSync(join(agentDir, 'app-data'), { recursive: true })
    expect(await list()).toEqual([])
  })

  it('fails when the agent folder itself is missing or is a file', async () => {
    rmSync(agentDir, { recursive: true })
    await expect(list()).rejects.toMatchObject({ code: 'ENOENT' })
    writeFileSync(agentDir, 'x')
    await expect(list()).rejects.toMatchObject({ code: 'ENOTDIR' })
  })

  describe('hostile config text', () => {
    const timed = async (config: string): Promise<number> => {
      clone('evil', { config })
      const start = performance.now()
      await list()
      return performance.now() - start
    }

    it('reads a section header of 250K spaces in under a second', async () => {
      expect(await timed(`[a${' '.repeat(250_000)}x`)).toBeLessThan(1000)
    })

    it('reads a url of 200K slashes in under a second', async () => {
      expect(await timed(origin(`https://github.com/a${'/'.repeat(200_000)}x`))).toBeLessThan(1000)
    })

    it('reads many short lines in under a second', async () => {
      expect(await timed(`${'[a \n'.repeat(50_000)}`)).toBeLessThan(1000)
      expect(githubRepoOfRemote(`https://github.com/${'a'.repeat(2100)}/b`)).toBeNull()
    })
  })

  it.skipIf(process.getuid?.() === 0)('fails on a folder it may not read, and skips one such clone', async () => {
    clone('web')
    const closed = join(repos, 'closed')
    clone('closed')
    chmodSync(closed, 0)
    try {
      expect(await list()).toHaveLength(1)
      for (const dir of [repos, join(agentDir, 'app-data')]) {
        chmodSync(dir, 0)
        await expect(list()).rejects.toMatchObject({ code: 'EACCES' })
        chmodSync(dir, 0o755)
      }
    } finally {
      chmodSync(join(agentDir, 'app-data'), 0o755)
      chmodSync(repos, 0o755)
      chmodSync(closed, 0o755)
    }
  })

  it('reads a bounded number of entries', async () => {
    for (let i = 0; i < MAX_REPOSITORY_ENTRIES + 5; i++) clone(`r${i}`)
    expect(await list()).toHaveLength(MAX_REPOSITORY_ENTRIES)
  })
})
