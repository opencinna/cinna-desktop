import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

vi.mock('../logger/logger', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }))
vi.mock('./localAgents/localAgentService', () => ({ localAgentService: {} }))
vi.mock('../db/agentAddonOff', () => ({ pluginsOffFor: () => new Set() }))
vi.mock('./pluginSkills', () => ({ cachedPlugins: () => [] }))
const vault = vi.hoisted(() => ({ ids: new Set<string>() }))
vi.mock('../vault/isVaultAgent', () => ({ isVaultAgent: (id: string) => vault.ids.has(id) }))

const { pluginCommandEntries, listPluginCommandEntries } = await import('./pluginCommandMenu')
const { localAgentService } = await import('./localAgents/localAgentService')
const { readPluginTree } = await import('./pluginTree')
type Plugins = Parameters<typeof pluginCommandEntries>[0]

let dir: string
const write = (rel: string, body: string): void => {
  mkdirSync(join(dir, rel, '..'), { recursive: true })
  writeFileSync(join(dir, rel), body)
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cinna-cmd-menu-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('pluginCommandEntries', () => {
  it('lists each cached plugin’s commands as /<pin>:<command>, sorted, with its title and argument hints', () => {
    write('.claude-plugin/plugin.json', JSON.stringify({ name: 'notion', displayName: 'Notion' }))
    write('commands/search.md', "---\ndescription: Search Notion.\nargument-hint: query terms\n---\nFind $ARGUMENTS")
    write('commands/find.md', 'No frontmatter')
    write('commands/tasks/build.md', '---\ndescription: Build a task\nargs: task_url\n---\nBody')
    const plugins = [
      { pin: { name: 'notion' }, dir, tree: readPluginTree(dir) },
      { pin: { name: 'gone' }, dir: null, tree: null }
    ] as unknown as Plugins
    expect(pluginCommandEntries(plugins)).toEqual([
      { slug: 'notion:find', name: 'find', description: '', command: '/notion:find', plugin: { name: 'notion', title: 'Notion', argumentHint: null, args: [] } },
      { slug: 'notion:search', name: 'search', description: 'Search Notion.', command: '/notion:search', plugin: { name: 'notion', title: 'Notion', argumentHint: 'query terms', args: [] } },
      { slug: 'notion:tasks:build', name: 'tasks:build', description: 'Build a task', command: '/notion:tasks:build', plugin: { name: 'notion', title: 'Notion', argumentHint: null, args: ['task_url'] } }
    ])
  })
})

describe('listPluginCommandEntries', () => {
  it('lists nothing for a vault agent, without asking for its folder', () => {
    const get = vi.fn(() => { throw new Error('vault_agent') })
    Object.assign(localAgentService, { get })
    vault.ids.add('folder:v')
    expect(listPluginCommandEntries('u', 'folder:v')).toEqual([])
    expect(get).not.toHaveBeenCalled()
  })
})
