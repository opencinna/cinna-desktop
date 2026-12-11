import { describe, expect, it, vi } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'

const host = vi.hoisted(() => ({ isPackaged: false, resourcesPath: '/packaged', appPath: '/repo', userData: '' }))
vi.mock('../host/runtimeHost', () => ({ runtimeHost: {
  get isPackaged() { return host.isPackaged }, get resourcesPath() { return host.resourcesPath },
  getAppPath: () => host.appPath, getPath: () => host.userData
} }))
import { CREDENTIAL_ENV, engineCredentialEnv, ensureSkillRuntime, prepareGithubGitConfig, reposKeySuffix, skillRuntimeCopiesDir, skillRuntimeSourceDir, withSkillRuntime } from './skillRuntime'

const repoRoot = process.cwd()
const SHIM = join(repoRoot, 'resources', 'skill-runtime')

describe('the engine env of a folder agent', () => {
  const dir = () => '/res/skill-runtime'

  it('puts the skill runtime first on PYTHONPATH for a kit agent, keeping what was there', () => {
    expect(engineCredentialEnv({ PATH: '/bin' }, { path: '/a/credentials/credentials.json', skillRuntime: true }, dir))
      .toEqual({ PATH: '/bin', CINNA_SLOTS_FILE: '/a/credentials/credentials.json', CINNA_CREDENTIALS_PATH: '/a/credentials/credentials.json', PYTHONPATH: '/res/skill-runtime' })
    expect(engineCredentialEnv({ PYTHONPATH: ['/mine', '/res/skill-runtime', ''].join(delimiter) }, { skillRuntime: true }, dir).PYTHONPATH)
      .toBe(['/res/skill-runtime', '/mine'].join(delimiter))
  })

  it('leaves a bare folder’s PYTHONPATH alone, and drops a stale credentials path', () => {
    expect(engineCredentialEnv({ PYTHONPATH: '/mine', CINNA_CREDENTIALS_PATH: '/stale' }, { skillRuntime: false }, dir)).toEqual({ PYTHONPATH: '/mine' })
    expect(engineCredentialEnv({ CINNA_CREDENTIALS_PATH: '/stale' }, { skillRuntime: true }, dir)).toEqual({ PYTHONPATH: '/res/skill-runtime' })
  })

  it('names the plugin repositories file, always dropping an inherited one', () => {
    expect(engineCredentialEnv({ CINNA_REPOS_FILE: '/stale' }, { skillRuntime: false }, dir)).toEqual({})
    expect(engineCredentialEnv({ CINNA_REPOS_FILE: '/stale' }, { skillRuntime: false, reposFile: '/ud/plugin-repos/a.json' }, dir)).toEqual({ CINNA_REPOS_FILE: '/ud/plugin-repos/a.json' })
  })

  it('keys a pooled engine by the repositories file: the same profile gives the same key, another does not', () => {
    const a = (file: string): string => reposKeySuffix(engineCredentialEnv({}, { skillRuntime: false, reposFile: file }, dir))
    expect(a('/ud/plugin-repos/agent-p1.json')).toBe(':repos:agent-p1.json')
    expect(a('/ud/plugin-repos/agent-p1.json')).toBe(a('/ud/plugin-repos/agent-p1.json'))
    expect(a('/ud/plugin-repos/agent-p2.json')).not.toBe(a('/ud/plugin-repos/agent-p1.json'))
    expect(reposKeySuffix({})).toBe('')
    expect(reposKeySuffix({ CINNA_REPOS_FILE: 'C:\\ud\\a.json' })).toBe(':repos:a.json')
  })

  const stale = Object.fromEntries(Object.values(CREDENTIAL_ENV).flat().map((name) => [name, 'stale']))
  const endpoint = { url: 'http://127.0.0.1:9/credentials', token: 'refresh-bearer' }
  const broker = { url: 'http://127.0.0.1:9/credentials/all', token: 'broker-bearer', scratch: '/scratch' }
  const both = (neutral: string, legacy: string, value: string) => ({ [neutral]: value, [legacy]: value })

  it('sets every credential variable under both names, dropping inherited values of both', () => {
    expect(Object.keys(stale)).toHaveLength(10)
    expect(engineCredentialEnv(stale, { skillRuntime: false }, dir)).toEqual({})
    expect(engineCredentialEnv(stale, { skillRuntime: false, path: '/c.json' }, dir))
      .toEqual(both('CINNA_SLOTS_FILE', 'CINNA_CREDENTIALS_PATH', '/c.json'))
    expect(engineCredentialEnv(stale, { skillRuntime: false, tokenEndpoint: endpoint }, dir)).toEqual({
      ...both('CINNA_SLOTS_REFRESH_URL', 'CINNA_CREDENTIALS_TOKEN_URL', endpoint.url),
      ...both('CINNA_SLOTS_BEARER', 'CINNA_CREDENTIALS_TOKEN', endpoint.token)
    })
    expect(engineCredentialEnv(stale, { skillRuntime: false, path: '/c.json', broker }, dir)).toEqual({
      ...both('CINNA_SLOTS_BROKER_URL', 'CINNA_CREDENTIALS_URL', broker.url),
      ...both('CINNA_SLOTS_BEARER', 'CINNA_CREDENTIALS_TOKEN', broker.token),
      ...both('CINNA_SLOTS_SCRATCH', 'CINNA_CREDENTIALS_SCRATCH', broker.scratch)
    })
  })

  it('exports no CINNA_ name an engine’s secret scrub would strip, apart from the legacy credential names', () => {
    const legacy = ['CINNA_CREDENTIALS_PATH', 'CINNA_CREDENTIALS_TOKEN_URL', 'CINNA_CREDENTIALS_TOKEN', 'CINNA_CREDENTIALS_URL', 'CINNA_CREDENTIALS_SCRATCH']
    const github = { url: 'http://127.0.0.1:9/github', token: 'bearer', identityProfile: 'p1' }
    const all = { skillRuntime: true, path: '/c.json', tokenEndpoint: endpoint, githubEndpoint: github }
    // Only our own names: git's GIT_CONFIG_KEY_n and python's PYTHONPATH are not ours to choose.
    const names = [...new Set([all, { ...all, broker }].flatMap((prepared) =>
      Object.keys(engineCredentialEnv({}, prepared, dir, () => '/u/gh-shim/gh', () => '/u/p1.gitconfig'))))]
      .filter((name) => name.startsWith('CINNA_'))
    expect(names).toEqual(expect.arrayContaining([...legacy, 'CINNA_GITHUB_URL', 'CINNA_GITHUB_BEARER']))
    const scrubbed = /AUTH|KEY|TOKEN|SECRET|PASS|PASSWORD|PWD|JWT|CREDENTIAL|CREDENTIALS|COOKIE/
    expect(names.filter((name) => scrubbed.test(name)).sort()).toEqual([...legacy].sort())
  })

  it('a kit agent with the GitHub endpoint gets git pointed at the gh wrapper, after the user entries; stable across turns', () => {
    const wrapper = () => '/u/gh-shim/gh'
    const github = { url: 'http://127.0.0.1:9/github', token: 'bearer' }
    const base = { PATH: '/bin', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.pager', GIT_CONFIG_VALUE_0: 'cat' }
    const env = engineCredentialEnv(base, { skillRuntime: false, githubEndpoint: github }, dir, wrapper)
    expect(env).toEqual({
      ...base,
      CINNA_GITHUB_URL: github.url,
      CINNA_GITHUB_BEARER: github.token,
      GIT_CONFIG_COUNT: '4',
      GIT_CONFIG_KEY_1: 'credential.https://github.com.helper',
      GIT_CONFIG_VALUE_1: '',
      GIT_CONFIG_KEY_2: 'credential.https://github.com.helper',
      GIT_CONFIG_VALUE_2: "!'/u/gh-shim/gh' auth git-credential",
      GIT_CONFIG_KEY_3: 'credential.https://github.com.useHttpPath',
      GIT_CONFIG_VALUE_3: 'true'
    })
    // The next turn's env is built from the same base, or from this one: the same result.
    expect(engineCredentialEnv(env, { skillRuntime: false, githubEndpoint: github }, dir, wrapper)).toEqual(env)
    // No endpoint (a bare folder): no entries, and ours that an env carried go, the user's stay.
    expect(engineCredentialEnv(base, { skillRuntime: false }, dir, wrapper)).toEqual(base)
    expect(engineCredentialEnv(env, { skillRuntime: false }, dir, wrapper)).toEqual(base)
    // No wrapper on disk: the endpoint, but no helper naming a missing file.
    expect(engineCredentialEnv({ PATH: '/bin' }, { skillRuntime: false, githubEndpoint: github }, dir, () => null))
      .toEqual({ PATH: '/bin', CINNA_GITHUB_URL: github.url, CINNA_GITHUB_BEARER: github.token })
  })

  it('names the GitHub bearer so no engine env filter reads it as a secret, and drops the old name', () => {
    const github = { url: 'http://127.0.0.1:9/github', token: 'bearer' }
    const env = engineCredentialEnv({ CINNA_GITHUB_AUTH: 'inherited' }, { skillRuntime: false, githubEndpoint: github }, dir, () => null)
    expect(env).toEqual({ CINNA_GITHUB_URL: github.url, CINNA_GITHUB_BEARER: github.token })
    // Claude Code's subprocess scrub strips any name with one of these words (2.1.318: `_AUTH` took
    // CINNA_GITHUB_AUTH out of the agent's Bash); the contract checks the real binary.
    for (const name of Object.keys(env)) {
      expect(name).not.toMatch(/(^|_)(TOKENS?|SECRETS?|PASSWORDS?|PASSWD|PASSPHRASE|KEYS?|AUTH|COOKIE|PAT|DSN|CREDENTIALS?|CREDS|APIKEY|PWD|PASS|JWT)(?=$|[_0-9])/i)
    }
  })

  it('a kit agent held for a signed-in profile gets that profile’s identity config as GIT_CONFIG_GLOBAL; never over the user’s own', () => {
    const ours = '/u/Application Support/Cinna/github-identity/p1.gitconfig'
    const seen: string[] = []
    const gitConfig = (userId: string) => { seen.push(userId); return ours }
    const github = { url: 'http://127.0.0.1:9/github', token: 'bearer', identityProfile: 'p1' }
    const env = engineCredentialEnv({ HOME: '/home/me' }, { skillRuntime: false, githubEndpoint: github }, dir, () => null, gitConfig)
    expect(env).toEqual({ HOME: '/home/me', CINNA_GITHUB_URL: github.url, CINNA_GITHUB_BEARER: github.token, GIT_CONFIG_GLOBAL: ours })
    // Named by profile only (the file is written at prepare from main's own HOME), and stable across turns.
    expect(seen).toEqual(['p1'])
    expect(engineCredentialEnv(env, { skillRuntime: false, githubEndpoint: github }, dir, () => null, gitConfig)).toEqual(env)
    // The user's own GIT_CONFIG_GLOBAL is left alone.
    expect(engineCredentialEnv({ GIT_CONFIG_GLOBAL: '/home/me/.mine' }, { skillRuntime: false, githubEndpoint: github }, dir, () => null, gitConfig).GIT_CONFIG_GLOBAL).toBe('/home/me/.mine')
    // No profile (nothing holds it, or a conflict), or no endpoint at all: ours goes.
    const { identityProfile: _p, ...noProfile } = github
    expect(engineCredentialEnv(env, { skillRuntime: false, githubEndpoint: noProfile }, dir, () => null, gitConfig).GIT_CONFIG_GLOBAL).toBeUndefined()
    expect(engineCredentialEnv(env, { skillRuntime: false }, dir, () => null, gitConfig)).toEqual({ HOME: '/home/me' })
    // The file could not be written: no variable naming it.
    expect(engineCredentialEnv({}, { skillRuntime: false, githubEndpoint: github }, dir, () => null, () => null).GIT_CONFIG_GLOBAL).toBeUndefined()
    // Not a secret-looking name: Claude's subprocess scrub keeps it.
    expect('GIT_CONFIG_GLOBAL').not.toMatch(/(^|_)(TOKENS?|SECRETS?|PASSWORDS?|KEYS?|AUTH|CREDENTIALS?|PASS|PWD|JWT)(?=$|[_0-9])/i)
  })

  it('the identity config is written once per profile from main’s own HOME, the same whatever a launch env carries', () => {
    host.userData = mkdtempSync(join(tmpdir(), 'skill-runtime-identity-'))
    try {
      const path = prepareGithubGitConfig('p1', { HOME: '/home/me' })!
      const content = readFileSync(path, 'utf8')
      const github = { url: 'http://127.0.0.1:9/github', token: 'bearer', identityProfile: 'p1' }
      // Claude's narrowed env has no XDG_CONFIG_HOME; a kit command's or Codex's does.
      const claude = engineCredentialEnv({ HOME: '/home/me' }, { skillRuntime: false, githubEndpoint: github }, dir, () => null)
      const codex = engineCredentialEnv({ HOME: '/home/me', XDG_CONFIG_HOME: '/home/me/xdg' }, { skillRuntime: false, githubEndpoint: github }, dir, () => null)
      expect([claude.GIT_CONFIG_GLOBAL, codex.GIT_CONFIG_GLOBAL]).toEqual([path, path])
      expect(readFileSync(path, 'utf8')).toBe(content)
      expect(content).toContain(join('/home/me', '.config', 'git', 'config'))
    } finally { rmSync(host.userData, { recursive: true, force: true }) }
  })

  it('reads the runtime from the repo in development', () => {
    expect(skillRuntimeSourceDir()).toBe(join('/repo', 'resources', 'skill-runtime'))
    expect(withSkillRuntime({}, '/x')).toEqual({ PYTHONPATH: '/x' })
  })

  it('ships the runtime as its own resource, outside the asar, without bytecode', () => {
    const yml = readFileSync(join(repoRoot, 'electron-builder.yml'), 'utf8')
    expect(yml).toContain("  - '!resources/skill-runtime/**'")
    expect(yml).toMatch(/- from: resources\/skill-runtime\n\s+to: skill-runtime\n\s+filter:\n\s+- '\*\*\/\*'\n\s+- '!\*\*\/__pycache__\/\*\*'/)
  })
})

describe('the copy of the skill runtime under userData', () => {
  function sandbox() {
    const base = mkdtempSync(join(tmpdir(), 'cinna-skill-runtime-copy-'))
    const source = join(base, 'Resources', 'skill-runtime')
    mkdirSync(join(source, 'core', 'cinna_api', '__pycache__'), { recursive: true })
    writeFileSync(join(source, 'core', '__init__.py'), '')
    writeFileSync(join(source, 'core', 'cinna_api', '__init__.py'), 'VERSION = 1\n')
    writeFileSync(join(source, 'core', 'cinna_api', '__pycache__', 'x.pyc'), 'bytecode')
    Object.assign(host, { isPackaged: true, resourcesPath: join(base, 'Resources'), userData: join(base, 'userData') })
    return { base, source, done: () => { Object.assign(host, { isPackaged: false, resourcesPath: '/packaged', userData: '' }); rmSync(base, { recursive: true, force: true }) } }
  }

  it('puts the userData copy on PYTHONPATH, never the shipped folder inside the app bundle', () => {
    const { source, done } = sandbox()
    try {
      const path = engineCredentialEnv({}, { skillRuntime: true }).PYTHONPATH
      expect(path.startsWith(join(host.userData, 'skill-runtime') + '/')).toBe(true)
      expect(path.startsWith(source)).toBe(false)
      expect(readFileSync(join(path, 'core', 'cinna_api', '__init__.py'), 'utf8')).toBe('VERSION = 1\n')
      // Bytecode the shipped tree may carry is not copied.
      expect(existsSync(join(path, 'core', 'cinna_api', '__pycache__'))).toBe(false)
    } finally { done() }
  })

  it('copies once, and rebuilds only when the shipped tree changes, removing the old copy', () => {
    const { source, done } = sandbox()
    try {
      const first = ensureSkillRuntime()!
      expect(first).toBe(join(skillRuntimeCopiesDir(), first.split('/').pop()!))
      // Python's bytecode beside the copy survives another turn: nothing is copied again.
      mkdirSync(join(first, 'core', '__pycache__'))
      writeFileSync(join(first, 'core', '__pycache__', 'written-by-python.pyc'), '')
      expect(ensureSkillRuntime()).toBe(first)
      expect(existsSync(join(first, 'core', '__pycache__', 'written-by-python.pyc'))).toBe(true)

      writeFileSync(join(source, 'core', 'cinna_api', '__init__.py'), 'VERSION = 2\n')
      const second = ensureSkillRuntime()!
      expect(second).not.toBe(first)
      expect(readFileSync(join(second, 'core', 'cinna_api', '__init__.py'), 'utf8')).toBe('VERSION = 2\n')
      expect(readdirSync(skillRuntimeCopiesDir())).toEqual([second.split('/').pop()])
    } finally { done() }
  })

  it('gives no PYTHONPATH entry when the copy cannot be made', () => {
    const { source, done } = sandbox()
    try {
      rmSync(source, { recursive: true, force: true })
      expect(ensureSkillRuntime()).toBeNull()
      expect(engineCredentialEnv({ PATH: '/bin' }, { skillRuntime: true })).toEqual({ PATH: '/bin' })
    } finally { done() }
  })
})

const python = spawnSync('python3', ['--version']).status === 0
const credentialsFile = [
  { id: 'c1', name: 'ERP placeholder', type: 'api_token', service_uri: 'erp-api', is_placeholder: true, credential_data: {} },
  { id: 'c2', name: 'ERP', type: 'api_token', service_uri: 'erp-api', is_placeholder: false, credential_data: { http_header_value: 'Bearer erp' } },
  { id: 'c3', name: 'CRM draft', type: 'odoo', service_uri: 'crm', is_placeholder: true, credential_data: {} },
  { id: 'k1', name: 'Producer key', type: 'agent_api', service_uri: 'producer', is_placeholder: false, unavailable_reason: 'key_revoked', key_status: 'revoked_by_issuer', credential_data: { base_url: 'https://p.example' } },
  { id: 'current_user', name: 'me', type: 'current_user', service_uri: 'me', is_placeholder: false, credential_data: { email: 'me@example.test' } }
]

/** Run a script against the shim, isolated (`-I` ignores PYTHONPATH, so the path is inserted here) and writing no bytecode. */
function run(script: string, env: Record<string, string | undefined>): string {
  return execFileSync('python3', ['-I', '-B', '-c', `import sys; sys.path.insert(0, ${JSON.stringify(SHIM)})\n${script}`], { env: { PATH: process.env.PATH, ...env } as NodeJS.ProcessEnv, encoding: 'utf8' }).trim()
}

describe.skipIf(!python)('core.cinna_api on a desktop', () => {
  it('finds credentials by slot as core does: filled first, then why not', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cinna-skill-runtime-'))
    try {
      const file = join(dir, 'credentials.json')
      writeFileSync(file, JSON.stringify(credentialsFile))
      const out = run(`
from core.cinna_api import credentials, CredentialMissing
print(credentials.require_slot('erp-api')['id'])
print(credentials.by_slot('me'))
for slot in ('crm', 'producer', 'nothing'):
    try:
        credentials.require_slot(slot)
    except CredentialMissing as e:
        print(e.reason, e.key_status)
print(credentials.by_type('odoo')['id'], [c['id'] for c in credentials.all_by_type('api_token')], credentials.get('ERP')['id'], len(credentials.all()))
try:
    credentials.require_slot('nothing')
except CredentialMissing as e:
    print(e)
try:
    credentials.agent_api_session('erp-api')
except ValueError as e:
    print('ValueError')
`, { CINNA_CREDENTIALS_PATH: file })
      expect(out.split('\n')).toEqual([
        'c2',
        'None',
        'not_configured None',
        'key_revoked revoked_by_issuer',
        'not_linked None',
        "c3 ['c1', 'c2'] c2 5",
        "credential_missing: no credential for slot 'nothing' is linked to this agent. Fix: open the agent's Credentials tab and link a credential whose service URI (slot) is 'nothing'.",
        'ValueError'
      ])
      // Re-read on every call, envelope tolerated.
      writeFileSync(file, JSON.stringify({ credentials: [credentialsFile[2]] }))
      expect(run(`from core.cinna_api import credentials\nprint(credentials.by_slot('erp-api'), credentials.by_slot('crm')['id'])`, { CINNA_CREDENTIALS_PATH: file })).toBe('None c3')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('an own skill’s script falls back to the agent’s slot (record, then .env); a script elsewhere does not', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cinna-own-skill-'))
    try {
      const script = `import sys; sys.path.insert(0, ${JSON.stringify(SHIM)})
from core.cinna_api import credentials
import json
print(json.dumps([(credentials.by_slot(s) or {}).get('credential_data') for s in sys.argv[1:]]))
`
      const own = join(dir, 'agent', 'skills', 'erp', 'scripts')
      const cached = join(dir, 'cache', 'skills', 'erp', 'scripts')
      for (const folder of [own, cached, join(dir, 'agent', 'credentials')]) mkdirSync(folder, { recursive: true })
      for (const folder of [own, cached]) writeFileSync(join(folder, 'read.py'), script)
      writeFileSync(join(dir, 'agent', 'cinna-agent.json'), JSON.stringify({ credentials: [
        { name: 'erp-api', type: 'api_token', env_prefix: 'ERP_', fields: ['email', 'api_token_type', 'api_token_template', 'api_token'] },
        { name: 'Custom', type: 'api_token', service_uri: 'custom.example' },
        { name: 'mail', type: 'email_imap', fields: ['host', 'port', 'is_ssl'] },
        { name: 'half', type: 'odoo', fields: ['url', 'login'] },
        { name: 'google', type: 'gmail_oauth' }
      ] }))
      writeFileSync(join(dir, 'agent', 'credentials', '.env'), [
        'ERP_EMAIL=me@example.test', 'ERP_API_TOKEN="t1"',
        'CUSTOM_API_TOKEN=t2', 'CUSTOM_API_TOKEN_TYPE=custom', 'CUSTOM_API_TOKEN_TEMPLATE=X-Api-Key: {TOKEN}',
        'export MAIL_HOST=imap.example', 'MAIL_PORT=993', 'MAIL_IS_SSL=true', 'HALF_URL=https://x', 'GOOGLE_X=1'
      ].join('\n'))
      const read = (folder: string, env: Record<string, string> = {}) => JSON.parse(execFileSync('python3', ['-B', join(folder, 'read.py'), 'erp-api', 'custom.example', 'mail', 'half', 'google', 'Custom'],
        { env: { PATH: process.env.PATH, ...env } as NodeJS.ProcessEnv, encoding: 'utf8' }))
      const derived = { http_query_name: null, http_query_value: null, params: {}, secret_param_keys: [] }
      expect(read(own)).toEqual([
        { http_header_name: 'Authorization', http_header_value: 'Bearer t1', auth_scheme: 'bearer', ...derived },
        { http_header_name: 'X-Api-Key', http_header_value: 't2', auth_scheme: 'custom', ...derived },
        { host: 'imap.example', port: 993, is_ssl: true },
        null, null, null
      ])
      expect(read(cached)).toEqual([null, null, null, null, null, null])
      // Attached for the agent's slot by name (what Credentials Lock makes): over .env. One carrying the slot: first.
      const file = join(dir, 'credentials.json')
      const named = { id: 'n', name: 'erp-api', type: 'api_token', service_uri: null, is_placeholder: false, credential_data: { from: 'name' } }
      writeFileSync(file, JSON.stringify([named]))
      expect(read(own, { CINNA_SLOTS_FILE: file })[0]).toEqual({ from: 'name' })
      writeFileSync(file, JSON.stringify([named, { ...named, id: 's', name: 'x', service_uri: 'erp-api', credential_data: { from: 'slot' } }]))
      expect(read(own, { CINNA_SLOTS_FILE: file })[0]).toEqual({ from: 'slot' })
      // Attached but sealed or not filled in: said so, never an older .env value. A record of another type decides nothing.
      const requires = `import sys; sys.path.insert(0, ${JSON.stringify(SHIM)})
from core.cinna_api import credentials, CredentialMissing
try:
    print(credentials.require_slot('erp-api')['id'])
except CredentialMissing as e:
    print(e.reason)
`
      writeFileSync(join(own, 'require.py'), requires)
      const required = (entry: Record<string, unknown>) => {
        writeFileSync(file, JSON.stringify([{ ...named, ...entry }]))
        return execFileSync('python3', ['-B', join(own, 'require.py')], { env: { PATH: process.env.PATH, CINNA_SLOTS_FILE: file } as NodeJS.ProcessEnv, encoding: 'utf8' }).trim()
      }
      expect(required({ unavailable_reason: 'sealed' })).toBe('sealed')
      expect(required({ name: 'x', service_uri: 'erp-api', unavailable_reason: 'sealed' })).toBe('sealed')
      expect(required({ is_placeholder: true })).toBe('not_configured')
      expect(required({ type: 'odoo', service_uri: 'erp-api' })).toBe('env:erp-api')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('api_token helpers: api_token_auth for any scheme, api_token_headers refusing query, credential_param with core’s messages', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cinna-api-token-'))
    try {
      const file = join(dir, 'credentials.json')
      const entry = (id: string, data: Record<string, unknown>, type = 'api_token') => ({ id, name: id, type, service_uri: id, is_placeholder: false, credential_data: data })
      writeFileSync(file, JSON.stringify([
        entry('basic', { http_header_name: 'Authorization', http_header_value: 'Basic bWVAb3JnLmNvbTp0b2s=', http_query_name: null, http_query_value: null, auth_scheme: 'basic', params: { email: 'me@org.com' }, secret_param_keys: [] }),
        entry('query', { http_header_name: null, http_header_value: null, http_query_name: 'api_key', http_query_value: 'tok', auth_scheme: 'query', params: { region: 'eu' }, secret_param_keys: [] }),
        // A payload from before contract 1.39.0: the header pair alone.
        entry('old', { http_header_name: 'X-Key', http_header_value: 'v' }),
        entry('empty', { http_header_name: 'Authorization', http_header_value: '', auth_scheme: 'bearer' }),
        entry('mail', { host: 'h' }, 'email_imap')
      ]))
      const out = run(`
from core.cinna_api import credentials, CredentialError, CredentialMissing
print(credentials.api_token_auth('basic'), credentials.api_token_headers('basic'))
print(credentials.api_token_auth('query'))
print(credentials.api_token_auth('old'), credentials.api_token_headers('old'))
print(credentials.credential_param('basic', 'email'), credentials.credential_param('basic', 'org', required=False), credentials.credential_param('old', 'org', False))
for call in (lambda: credentials.api_token_headers('query'), lambda: credentials.credential_param('old', 'org'), lambda: credentials.api_token_auth('empty'), lambda: credentials.api_token_auth('mail'), lambda: credentials.credential_param('nothing', 'x')):
    try:
        call()
    except CredentialError as e:
        print(type(e).__name__, e.reason, e)
    except CredentialMissing as e:
        print(type(e).__name__, e.reason)
`, { CINNA_SLOTS_FILE: file })
      expect(out.split('\n')).toEqual([
        "{'headers': {'Authorization': 'Basic bWVAb3JnLmNvbTp0b2s='}, 'query': {}} {'Authorization': 'Basic bWVAb3JnLmNvbTp0b2s='}",
        "{'headers': {}, 'query': {'api_key': 'tok'}}",
        "{'headers': {'X-Key': 'v'}, 'query': {}} {'X-Key': 'v'}",
        'me@org.com None None',
        "CredentialError api_token credential 'query' uses query auth; use api_token_auth()",
        "CredentialError api_token credential 'old' has no parameter 'org'. Add it under Advanced parameters.",
        "CredentialError api_token credential 'empty' has no token value. Fix: open the agent's Credentials tab and fill in the token.",
        "CredentialError api_token credential 'mail' is of type 'email_imap', not 'api_token'.",
        'CredentialMissing not_linked'
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('an own skill’s api_token slot from .env: basic and query derived, params secret per declared_fields, the .env hint on a missing param', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cinna-own-api-token-'))
    try {
      const own = join(dir, 'agent', 'skills', 'jira', 'scripts')
      for (const folder of [own, join(dir, 'agent', 'credentials')]) mkdirSync(folder, { recursive: true })
      writeFileSync(join(own, 'read.py'), `import sys, json; sys.path.insert(0, ${JSON.stringify(SHIM)})
from core.cinna_api import credentials, CredentialError
print(json.dumps(credentials.require_slot('jira')['credential_data'], sort_keys=True))
print(credentials.api_token_auth('maps'))
print(credentials.credential_param('jira', 'pin'))
try:
    credentials.credential_param('jira', 'org')
except CredentialError as e:
    print(e)
`)
      writeFileSync(join(dir, 'agent', 'cinna-agent.json'), JSON.stringify({ credentials: [
        { name: 'jira', type: 'api_token', env_prefix: 'JIRA_', fields: ['api_token', 'basic_username'], declared_fields: [{ key: 'email' }, { key: 'pin', secret: true }] },
        { name: 'maps', type: 'api_token', env_prefix: 'MAPS_' }
      ] }))
      writeFileSync(join(dir, 'agent', 'credentials', '.env'), [
        'JIRA_API_TOKEN=tok', 'JIRA_API_TOKEN_TYPE=basic', 'JIRA_BASIC_USERNAME={param.email}', 'JIRA_PARAM_EMAIL=me@org.com', 'JIRA_PARAM_PIN=0042',
        'MAPS_API_TOKEN=m', 'MAPS_API_TOKEN_TYPE=query', 'MAPS_QUERY_PARAM_NAME=key'
      ].join('\n'))
      const out = execFileSync('python3', ['-B', join(own, 'read.py')], { env: { PATH: process.env.PATH } as NodeJS.ProcessEnv, encoding: 'utf8' }).trim().split('\n')
      expect(JSON.parse(out[0])).toEqual({ http_header_name: 'Authorization', http_header_value: 'Basic bWVAb3JnLmNvbTp0b2s=', http_query_name: null, http_query_value: null,
        auth_scheme: 'basic', params: { email: 'me@org.com', pin: '0042' }, secret_param_keys: ['pin'] })
      expect(out.slice(1)).toEqual([
        "{'headers': {}, 'query': {'key': 'm'}}",
        '0042',
        "credential 'jira' has no parameter 'org'. Add it under Advanced parameters. In credentials/.env set JIRA_PARAM_ORG."
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reads the file by its new name, by the old one when the new is empty, and the new one first', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cinna-skill-runtime-'))
    try {
      const file = join(dir, 'credentials.json')
      writeFileSync(file, JSON.stringify(credentialsFile))
      const script = `from core.cinna_api import credentials\nprint(len(credentials.all()))`
      // The scrubbed case: no CINNA_CREDENTIALS_* at all.
      expect(run(script, { CINNA_SLOTS_FILE: file })).toBe('5')
      for (const empty of ['', '  ']) expect(run(script, { CINNA_SLOTS_FILE: empty, CINNA_CREDENTIALS_PATH: file })).toBe('5')
      expect(run(script, { CINNA_SLOTS_FILE: file, CINNA_CREDENTIALS_PATH: join(dir, 'absent.json') })).toBe('5')
      expect(run(script, { CINNA_SLOTS_FILE: join(dir, 'absent.json'), CINNA_CREDENTIALS_PATH: file })).toBe('0')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reads the broker, token endpoint and scratch variables by new name first, old when the new is empty', () => {
    const script = `
from core.cinna_api import credentials as _c
import sys
m = sys.modules['core.cinna_api.credentials']
for names in (m.BROKER_URL_ENV, m.BROKER_TOKEN_ENV, m.SCRATCH_ENV, m.TOKEN_URL_ENV):
    print(m._env(*names))
`
    const neutral = { CINNA_SLOTS_BROKER_URL: 'nb', CINNA_SLOTS_BEARER: 'nt', CINNA_SLOTS_SCRATCH: 'ns', CINNA_SLOTS_REFRESH_URL: 'nr' }
    const old = { CINNA_CREDENTIALS_URL: 'ob', CINNA_CREDENTIALS_TOKEN: 'ot', CINNA_CREDENTIALS_SCRATCH: 'os', CINNA_CREDENTIALS_TOKEN_URL: 'or' }
    expect(run(script, neutral).split('\n')).toEqual(['nb', 'nt', 'ns', 'nr'])
    expect(run(script, { ...old, ...neutral }).split('\n')).toEqual(['nb', 'nt', 'ns', 'nr'])
    expect(run(script, { ...old, ...Object.fromEntries(Object.keys(neutral).map((name) => [name, ' '])) }).split('\n')).toEqual(['ob', 'ot', 'os', 'or'])
  })

  it('says an administrator disabled the OAuth application behind a token-less entry', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cinna-skill-runtime-'))
    try {
      const file = join(dir, 'credentials.json')
      writeFileSync(file, JSON.stringify([{ id: 'o1', name: 'Odoo', type: 'oauth2_app', service_uri: 'odoo', is_placeholder: false, unavailable_reason: 'oauth_app_disabled', credential_data: {} }]))
      const out = run(`
from core.cinna_api import credentials, CredentialMissing
try:
    credentials.require_slot('odoo')
except CredentialMissing as e:
    print(e.reason)
    print(e)
`, { CINNA_CREDENTIALS_PATH: file })
      expect(out).toContain('oauth_app_disabled')
      expect(out).toContain('an administrator disabled this OAuth application')
      expect(out).toContain('it works again once an administrator enables the application.')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reads nothing without CINNA_CREDENTIALS_PATH, and never calls the platform for a token', () => {
    expect(run(`
from core.cinna_api import credentials, CredentialMissing, CredentialRefreshError
print(credentials.all())
try:
    credentials.access_token('c2')
except CredentialRefreshError as e:
    print(e.code)
`, { CINNA_CREDENTIALS_PATH: undefined, BACKEND_URL: 'http://127.0.0.1:9', AGENT_AUTH_TOKEN: 't', ENV_ID: 'e' }).split('\n')).toEqual(['[]', 'credential_not_linked'])
  })
})
