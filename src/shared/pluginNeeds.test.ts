import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { isGithubRepoUrl, isOutstanding, normalizeRepoUrl, pluginNeedNotes, pluginNeedSteps, repoUrlParts, SETUP_WAITING_PHRASE, SETUP_WAITING_SENTENCE, type PluginMcpNeedDto, type PluginRepoNeedDto, type RepoNeedState } from './pluginNeeds'

const repo = (state: RepoNeedState, over: Partial<PluginRepoNeedDto> = {}): PluginRepoNeedDto => ({
  role: 'specs', declaredUrl: 'https://github.com/acme/specs', url: 'https://github.com/acme/specs', chosen: false, ownerHint: null,
  owner: 'acme', name: 'specs', access: 'read', description: null, state, ...over
})
const choice = (over: Partial<PluginRepoNeedDto> = {}): PluginRepoNeedDto =>
  repo('needs_choice', { role: 'product', declaredUrl: null, url: null, chosen: true, owner: null, name: null, ...over })
const mcp = (state: PluginMcpNeedDto['state'], server = 'jira'): PluginMcpNeedDto => ({ server, description: null, state })
const needs = (repositories: PluginRepoNeedDto[], servers: PluginMcpNeedDto[] = [], canChoose = true) => ({ canChoose, mcp: servers, repositories })
const keys = (...args: Parameters<typeof pluginNeedSteps>): string[] => pluginNeedSteps(...args).map((step) => step.key)

describe('repository urls', () => {
  it('normalises the host and the tail, and keeps owner and repository as written', () => {
    expect(normalizeRepoUrl('HTTPS://GitHub.com/Acme/Product-Specs.GIT//')).toBe('https://github.com/Acme/Product-Specs')
    expect(normalizeRepoUrl('https://github.com/a/b.git.git')).toBe('https://github.com/a/b.git')
    expect(normalizeRepoUrl(null)).toBeNull()
    expect(normalizeRepoUrl('https://github.com/a')).toBeNull()
    expect(repoUrlParts('https://git.example.com/a/b')).toEqual({ host: 'git.example.com', owner: 'a', name: 'b' })
  })

  it('only github.com itself is GitHub', () => {
    expect(isGithubRepoUrl('https://GITHUB.com/a/b')).toBe(true)
    for (const url of ['https://github.com.evil.example/a/b', 'https://gist.github.com/a/b', 'https://gitlab.com/a/b', null]) expect(isGithubRepoUrl(url)).toBe(false)
  })
})

describe('the steps left', () => {
  it('lists servers, one account step, one access step per owner, then the choices', () => {
    const all = needs([
      repo('needs_access', { role: 'a' }), repo('needs_access', { role: 'b', owner: 'ACME' }), repo('needs_access', { role: 'c', owner: 'globex' }),
      repo('needs_sign_in', { role: 'd' }), repo('needs_sign_in', { role: 'e' }), choice()
    ], [mcp('needs_sign_in'), mcp('error', 'wiki'), mcp('ready', 'ok'), mcp('blocked', 'no')])
    expect(keys(all)).toEqual(['mcp:jira', 'mcp:wiki', 'github', 'access:acme', 'access:globex', 'choose:product'])
    const access = pluginNeedSteps(all).find((step) => step.key === 'access:acme')
    expect(access?.kind === 'github_access' && access.repositories.map((need) => need.role)).toEqual(['a', 'b'])
  })

  it('a choice brings the sign-in its picker needs, and waits for it', () => {
    expect(pluginNeedSteps(needs([choice()]), 'signed_out')).toMatchObject([{ key: 'github', reconnect: false }, { key: 'choose:product', ready: false }])
    expect(pluginNeedSteps(needs([choice()]), 'expired')).toMatchObject([{ key: 'github', reconnect: true }, { key: 'choose:product', ready: false }])
    expect(pluginNeedSteps(needs([choice()]), 'connected')).toMatchObject([{ key: 'choose:product', ready: true }])
  })

  it('counts nothing for what this person cannot act on, and says it as a note', () => {
    const idle = needs([repo('ready'), repo('unknown'), repo('unsupported_host', { role: 'lab' }), choice()], [mcp('blocked')], false)
    expect(isOutstanding(idle, 'signed_out')).toBe(false)
    expect(pluginNeedNotes(idle).map((note) => note.kind)).toEqual(['mcp_blocked', 'unsupported_host', 'owner_chooses'])
  })

  it('does not say the owner chooses while who may change the agent is not known', () => {
    const unread = { ...needs([choice()], [], false), chooseUnknown: true as const }
    expect(pluginNeedNotes(unread)).toEqual([])
    expect(isOutstanding(unread, 'connected')).toBe(false)
  })
})

it('the bundled repositories helper says the words a waiting turn is told by', () => {
  expect(readFileSync('resources/cinna-agent-kit/templates/agent/scripts/cinna_repos.py', 'utf8')).toContain(SETUP_WAITING_PHRASE)
  expect(readFileSync('resources/cinna-agent-kit/templates/agent/scripts/cinna_repos.py', 'utf8')).toContain(`"${SETUP_WAITING_SENTENCE}"`)
})
