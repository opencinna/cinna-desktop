import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** `CINNA_REPOS_FILE` and the helper that reads it: the file's exact content per state, and the helper's creation. */

const at = vi.hoisted(() => ({ userData: '', plugins: [] as unknown[], access: 'ok', states: vi.fn(), template: '' }))
vi.mock('../../logger/logger', () => ({ createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }) }))
vi.mock('../../host/runtimeHost', () => ({ runtimeHost: { getPath: () => at.userData } }))
vi.mock('../../auth/scope', () => ({ getProfileScopeUserId: () => 'profile' }))
vi.mock('../../db/agentAddonOff', () => ({ pluginsOffFor: () => new Set() }))
vi.mock('../../kit/contractStore', () => ({ getTemplateRoot: () => at.template }))
vi.mock('../../kit/manifestIo', () => ({ manifestPath: (dir: string) => dir, readManifest: () => ({}) }))
vi.mock('../catalogSkillService', () => ({ changeability: async () => at.access }))
vi.mock('../catalogSkillUpdates', () => ({ activeListing: () => null }))
vi.mock('../github/githubAuthService', () => ({ githubAuthService: { repoStates: at.states } }))
vi.mock('../pluginSkills', () => ({ cachedPlugins: () => at.plugins }))
vi.mock('../serviceCredentials/helper', () => ({ REPOS_HELPER_PATH: 'scripts/cinna_repos.py' }))

const { prepareReposFile, reposFilePath } = await import('./reposFile')

const TEMPLATE = join(process.cwd(), 'resources/cinna-agent-kit/templates/agent')
const AGENT = 'folder:a'
let root: string, dir: string
const need = (over: Record<string, unknown> = {}) => ({ role: 'specs', url: 'https://github.com/Acme/Specs', owner: null, access: 'write', description: 'x', ...over })
const plugin = (repositories: unknown[], pin: Record<string, unknown> = {}) => ({ pin: { name: 'writer', marketplace_name: 'Official', entry_uuid: 'e', ...pin }, dir: '/cache', tree: { repositories, mcp: [] } })
const answer = (...states: string[]): void => { at.states.mockResolvedValue(states.map((state) => ({ state, ...(state === 'needs_access' ? { installUrl: 'https://github.com/x' } : {}) }))) }
const write = (userId: string | null = 'u'): Promise<string | null> => prepareReposFile({ id: AGENT, path: dir }, userId)
const file = (): unknown => JSON.parse(readFileSync(reposFilePath(AGENT), 'utf8'))
const helper = (): string => join(dir, 'scripts/cinna_repos.py')

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cinna-repos-file-'))
  at.userData = join(root, 'userData')
  dir = join(root, 'agent')
  mkdirSync(join(dir, 'scripts'), { recursive: true })
  at.plugins = []
  at.access = 'ok'
  at.template = TEMPLATE
  at.states.mockReset()
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('the file', () => {
  it('holds every declared repository, exactly', async () => {
    at.plugins = [
      plugin([need(), need({ role: 'product', url: null, owner: 'acme', access: 'read' }), need({ role: 'web', url: null })], { repositories: { web: 'https://github.com/acme/Web.git' } }),
      plugin([need({ role: 'lab', url: 'https://gitlab.com/a/b' })], { name: 'other', marketplace_name: undefined }),
      { pin: { name: 'not-cached' }, dir: null, tree: null }
    ]
    mkdirSync(join(dir, 'app-data/repos/acme__Web/.git'), { recursive: true })
    answer('needs_access', 'needs_choice', 'ready', 'unsupported_host')
    const path = await write()
    expect(path).toBe(reposFilePath(AGENT))
    expect(path!.startsWith(join(at.userData, 'plugin-repos') + '/')).toBe(true)
    expect(file()).toEqual({
      schema: 1,
      repositories: [
        { plugin: 'writer@Official', role: 'specs', url: 'https://github.com/Acme/Specs', owner: 'Acme', name: 'Specs', access: 'write', path: 'app-data/repos/Acme__Specs', cloned: false, status: 'needs_access' },
        { plugin: 'writer@Official', role: 'product', url: null, owner: null, name: null, access: 'read', path: null, cloned: false, status: 'needs_choice' },
        { plugin: 'writer@Official', role: 'web', url: 'https://github.com/acme/Web', owner: 'acme', name: 'Web', access: 'write', path: 'app-data/repos/acme__Web', cloned: true, status: 'ready' },
        { plugin: 'other', role: 'lab', url: 'https://gitlab.com/a/b', owner: 'a', name: 'b', access: 'write', path: 'app-data/repos/a__b', cloned: false, status: 'unsupported_host' }
      ]
    })
    expect(at.states).toHaveBeenCalledWith('u', [
      { url: 'https://github.com/Acme/Specs', access: 'write' }, { url: null, access: 'read' }, { url: 'https://github.com/acme/Web', access: 'write' }, { url: 'https://gitlab.com/a/b', access: 'write' }
    ])
    expect(statSync(path!).mode & 0o777).toBe(0o600)
  })

  it('is an empty list, with no GitHub read and no helper, when nothing is declared; its path stays when a plugin comes', async () => {
    at.plugins = [plugin([]), { pin: { name: 'not-cached' }, dir: null, tree: null }]
    const before = await write()
    expect(file()).toEqual({ schema: 1, repositories: [] })
    expect(at.states).not.toHaveBeenCalled()
    expect(existsSync(helper())).toBe(false)
    at.plugins = [plugin([need()])]
    answer('ready')
    expect(await write()).toBe(before)
    expect(file()).toMatchObject({ repositories: [{ status: 'ready' }] })
  })

  it('asks for no one when no one profile holds the agent', async () => {
    at.plugins = [plugin([need()])]
    answer('unknown')
    await write(null)
    expect(at.states.mock.calls[0][0]).toBeNull()
    expect(file()).toMatchObject({ repositories: [{ status: 'unknown' }] })
  })

  it('answers null when it cannot be written, never a throw', async () => {
    writeFileSync(at.userData, 'a file where the folder goes')
    expect(await write()).toBeNull()
  })

  it.each([['ready', 0, ''], ['unknown', 0, ''], ['needs_access', 1, 'Finish setup under the message box'], ['needs_sign_in', 1, 'Finish setup under the message box'], ['needs_reconnect', 1, 'has expired']])(
    'is what the bundled helper reads: %s', async (state, code, sentence) => {
      at.plugins = [plugin([need()])]
      answer(state)
      const path = await write()
      const run = spawnSync('python3', [helper(), 'require', 'specs'], { cwd: dir, encoding: 'utf8', env: { ...process.env, CINNA_REPOS_FILE: path! } })
      expect(run.status).toBe(code)
      if (code === 0) expect(JSON.parse(run.stdout)).toMatchObject({ owner: 'Acme', name: 'Specs', status: state })
      else expect(run.stderr).toContain(sentence)
    })
})

describe('the helper', () => {
  beforeEach(() => { at.plugins = [plugin([need()])]; answer('ready') })
  const bundled = (): string => readFileSync(join(TEMPLATE, 'scripts/cinna_repos.py'), 'utf8')

  it('is created from the template, scripts/ included', async () => {
    rmSync(join(dir, 'scripts'), { recursive: true })
    await write()
    expect(readFileSync(helper(), 'utf8')).toBe(bundled())
  })

  it('never replaces one that is there, a dangling link included', async () => {
    writeFileSync(helper(), '# mine\n')
    await write()
    expect(readFileSync(helper(), 'utf8')).toBe('# mine\n')
    rmSync(helper())
    symlinkSync(join(root, 'nowhere.py'), helper())
    await write()
    expect(lstatSync(helper()).isSymbolicLink()).toBe(true)
    expect(existsSync(join(root, 'nowhere.py'))).toBe(false)
  })

  it('is not written through a linked scripts folder', async () => {
    rmSync(join(dir, 'scripts'), { recursive: true })
    mkdirSync(join(root, 'elsewhere'))
    symlinkSync(join(root, 'elsewhere'), join(dir, 'scripts'))
    expect(await write()).not.toBeNull()
    expect(existsSync(join(root, 'elsewhere/cinna_repos.py'))).toBe(false)
  })

  it.each(['read_only', 'access_unknown'])('is not written into an agent that is not the person’s to change (%s)', async (access) => {
    at.access = access
    expect(await write()).not.toBeNull()
    expect(existsSync(helper())).toBe(false)
  })

  it('that cannot be created leaves the file written', async () => {
    at.template = join(root, 'no-template')
    expect(await write()).not.toBeNull()
    expect(file()).toMatchObject({ repositories: [{ role: 'specs' }] })
  })
})
