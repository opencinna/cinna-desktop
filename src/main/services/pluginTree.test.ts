import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { declaredPathIn, parseWithSchemaKind, pluginTitleOf, readPluginTree } from './pluginTree'

/**
 * A cached plugin's agents and hook events as its row lists them: agents by
 * the name their file gives itself, hook events from `hooks/hooks.json`, and
 * the plugin's own title from its manifest.
 */

let dir: string
const write = (rel: string, body: string): void => {
  mkdirSync(join(dir, rel, '..'), { recursive: true })
  writeFileSync(join(dir, rel), body)
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cinna-tree-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('readPluginTree', () => {
  it('names each agent by its frontmatter name, else its file, and lists the hook events with a hook', () => {
    write('agents/reviewer.md', '---\nname: "Code Reviewer"\ndescription: x\n---\nBody')
    write('agents/plain.md', 'No frontmatter')
    write('agents/notes.txt', 'not an agent')
    write('hooks/hooks.json', JSON.stringify({ hooks: { PreToolUse: [{ matcher: '*', hooks: [] }], Stop: [{}], Empty: [] } }))
    const tree = readPluginTree(dir)
    expect(tree.agents).toEqual(['Code Reviewer', 'plain'])
    expect(tree.hasAgents).toBe(true)
    expect(tree.hookEvents).toEqual(['PreToolUse', 'Stop'])
    expect(tree.hasHooks).toBe(true)
  })

  it('reads none of either when the folders are absent or hooks.json is not a map', () => {
    expect(readPluginTree(dir)).toMatchObject({ agents: [], hasAgents: false, hookEvents: [], hasHooks: false })
    write('hooks/hooks.json', '[1]')
    expect(readPluginTree(dir)).toMatchObject({ hookEvents: [], hasHooks: true })
  })

  it('titles a plugin by its manifest’s displayName, else its name', () => {
    expect(pluginTitleOf(dir)).toBeNull()
    write('.claude-plugin/plugin.json', JSON.stringify({ name: 'carbone' }))
    expect(pluginTitleOf(dir)).toBe('carbone')
    write('.claude-plugin/plugin.json', JSON.stringify({ name: 'carbone', displayName: 'Carbone Reports' }))
    expect(pluginTitleOf(dir)).toBe('Carbone Reports')
  })

  it('reads a skill from a declared skills path that is itself a skill folder (carbone-skill’s "./carbone")', () => {
    write('.claude-plugin/plugin.json', JSON.stringify({ name: 'carbone-skill', skills: './carbone' }))
    write('carbone/SKILL.md', '---\nname: carbone\ndescription: Render documents\n---\nBody')
    const tree = readPluginTree(dir)
    expect(tree.skills).toEqual(['carbone'])
    expect(tree.skillDirs).toEqual({ carbone: join(dir, 'carbone') })
  })

  it('supplements skills/ with each declared folder of skill folders, by the name the SKILL.md gives', () => {
    write('.claude-plugin/plugin.json', JSON.stringify({ name: 'p', skills: ['./more', 7, './missing'] }))
    write('skills/alpha/SKILL.md', '---\nname: alpha\n---\n')
    write('more/beta/SKILL.md', '---\nname: beta\n---\n')
    write('more/gamma/SKILL.md', '---\nname: "Gamma Skill"\n---\n')
    write('more/notes/readme.md', 'not a skill')
    const tree = readPluginTree(dir)
    expect(tree.skills).toEqual(['alpha', 'beta', 'Gamma Skill'])
    expect(tree.skillDirs.beta).toBe(join(dir, 'more', 'beta'))
  })

  it('reads a root SKILL.md as the plugin’s one skill only when nothing else is found', () => {
    write('.claude-plugin/plugin.json', JSON.stringify({ name: 'solo' }))
    write('SKILL.md', '---\ndescription: x\n---\n')
    expect(readPluginTree(dir)).toMatchObject({ skills: ['solo'], skillDirs: { solo: dir } })
    write('skills/real/SKILL.md', '---\nname: real\n---\n')
    expect(readPluginTree(dir).skills).toEqual(['real'])
  })

  it('refuses a declared path leading out of the plugin, through .. or a leading / or a link', () => {
    const outside = mkdtempSync(join(tmpdir(), 'cinna-tree-out-'))
    try {
      mkdirSync(join(outside, 'evil'), { recursive: true })
      writeFileSync(join(outside, 'evil', 'SKILL.md'), '---\nname: evil\n---\n')
      symlinkSync(outside, join(dir, 'link'))
      write('.claude-plugin/plugin.json', JSON.stringify({ name: 'p', skills: ['../' + outside.split('/').pop() + '/evil', join(outside, 'evil'), './link/evil'], commands: './link' }))
      expect(declaredPathIn(dir, './link/evil')).toBeNull()
      expect(declaredPathIn(dir, '../x')).toBeNull()
      expect(declaredPathIn(dir, '/etc')).toBeNull()
      expect(declaredPathIn(dir, './ok')).toBe(join(dir, 'ok'))
      const tree = readPluginTree(dir)
      expect(tree.skills).toEqual([])
      expect(tree.commands).toEqual([])
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })

  it('reads commands recursively from commands/ and each declared path (an array, a file or a folder), agents from declared folders', () => {
    write('.claude-plugin/plugin.json', JSON.stringify({ name: 'p', commands: ['./tools/cmds', './single.md'], agents: './crew' }))
    write('commands/a.md', 'A')
    write('commands/sub/b.md', 'B')
    write('tools/cmds/c.md', 'C')
    write('single.md', 'S')
    write('crew/helper.md', '---\nname: Helper\n---\n')
    const tree = readPluginTree(dir)
    expect(tree.commands.map((command) => command.name)).toEqual(['a', 'sub:b', 'c', 'single'])
    expect(tree.commands[1].path).toBe(join(dir, 'commands', 'sub', 'b.md'))
    expect(tree.agents).toEqual(['Helper'])
    expect(tree.declared).toEqual({ commands: ['./tools/cmds', './single.md'], agents: ['./crew'], hooks: [], lspServers: [] })
  })

  it('reads hook events and servers from declared files and inline maps', () => {
    write('.claude-plugin/plugin.json', JSON.stringify({ name: 'p', hooks: './cfg/hooks.json', mcpServers: ['./cfg/mcp.json', { inline: { url: 'https://x.test/mcp' } }], lspServers: './cfg/lsp.json' }))
    write('cfg/hooks.json', JSON.stringify({ hooks: { Stop: [{}] } }))
    write('cfg/mcp.json', JSON.stringify({ mcpServers: { files: { command: 'npx', args: ['-y', 'f'] } } }))
    write('cfg/lsp.json', JSON.stringify({ ts: { command: 'tsls' } }))
    write('.mcp.json', JSON.stringify({ base: { command: 'node' } }))
    const tree = readPluginTree(dir)
    expect(tree).toMatchObject({ hasHooks: true, hookEvents: ['Stop'], lspServers: ['ts'] })
    expect(tree.mcpServers.map((server) => server.name)).toEqual(['base', 'files', 'inline'])
  })
})

describe('readPluginCommand', () => {
  it('reads the template, description, argument hint and named args', async () => {
    const { readPluginCommand } = await import('./pluginTree')
    write('commands/a.md', "---\ndescription: Search it.\nargument-hint: 'query terms'\n---\nFind $ARGUMENTS")
    expect(readPluginCommand(join(dir, 'commands/a.md'))).toEqual({ template: 'Find $ARGUMENTS', description: 'Search it.', argumentHint: 'query terms', args: [] })
    write('commands/b.md', '---\ndescription: Build\nargs: task_url\n---\nBody')
    expect(readPluginCommand(join(dir, 'commands/b.md'))?.args).toEqual(['task_url'])
    write('commands/c.md', '---\nargs: [a, "b"]\n---\nBody')
    expect(readPluginCommand(join(dir, 'commands/c.md'))?.args).toEqual(['a', 'b'])
    write('commands/d.md', '---\nargs:\n  - first\n  - second\ndescription: x\n---\nBody')
    expect(readPluginCommand(join(dir, 'commands/d.md'))?.args).toEqual(['first', 'second'])
    write('commands/e.md', 'No frontmatter')
    expect(readPluginCommand(join(dir, 'commands/e.md'))).toEqual({ template: 'No frontmatter', description: null, argumentHint: null, args: [] })
  })
})

describe('.cinna-plugin/plugin.json as core reads it', () => {
  const slot = { slot: 'https://erp.example.com', type: 'api_token' }
  const problemOf = (text: string): string | null => { write('.cinna-plugin/plugin.json', text); return readPluginTree(dir).credentialsProblem }

  it.each([
    ['1', null], ['1 ', null], ['2', 'is not supported'], ['0', 'must be 1'], ['-1', 'must be 1'],
    ['1.0', "needs an integer 'schema'"], ['1e0', "needs an integer 'schema'"], ['1E0', "needs an integer 'schema'"], ['1.5', "needs an integer 'schema'"], ['2.0', "needs an integer 'schema'"],
    ['true', "needs an integer 'schema'"], ['"1"', "needs an integer 'schema'"], ['null', "needs an integer 'schema'"]
  ])('schema %s', (schema, problem) => {
    const text = `{"schema": ${schema}, "credentials": [${JSON.stringify(slot)}]}`
    if (problem === null) expect(problemOf(text)).toBeNull()
    else expect(problemOf(text)).toContain(problem)
  })

  it('takes the root schema only, and the last of a duplicate key', () => {
    expect(problemOf(`{"x": {"schema": 1.0}, "schema": 1, "credentials": [${JSON.stringify(slot)}]}`)).toBeNull()
    expect(problemOf(`{"schema": 1, "x": {"schema": 1.0}}`)).toBeNull()
    expect(problemOf(`{"credentials": [], "x": [{"schema": 1}]}`)).toContain("needs an integer 'schema'")
    expect(problemOf(`{"schema": 1.0, "schema": 1}`)).toBeNull()
    expect(problemOf(`{"schema": 1, "schema": 1.0}`)).toContain("needs an integer 'schema'")
    expect(problemOf(`{"schema": 1, "schema": "1"}`)).toContain("needs an integer 'schema'")
  })

  it('reports how the root schema was written, and nothing for a non-object', () => {
    expect(parseWithSchemaKind('{"schema": 1.0}')).toEqual({ value: { schema: 1 }, schemaIsInteger: false })
    expect(parseWithSchemaKind('[1]').schemaIsInteger).toBeNull()
  })

  it('reads a file with a UTF-8 BOM, and none that is not UTF-8', () => {
    const bom = '\uFEFF'
    expect(problemOf(`${bom}{"schema": 1, "credentials": [${JSON.stringify(slot)}]}`)).toBeNull()
    expect(readPluginTree(dir).credentials).toHaveLength(1)
    write('.claude-plugin/plugin.json', `${bom}{"name": "bommed"}`)
    write('.mcp.json', `${bom}{"mcpServers": {"files": {"command": "node"}}}`)
    expect(pluginTitleOf(dir)).toBe('bommed')
    expect(readPluginTree(dir).mcpServers.map((server) => server.name)).toEqual(['files'])
    expect(problemOf(`${bom}${bom}{"schema": 1}`)).toContain('not a readable JSON object')
    mkdirSync(join(dir, '.cinna-plugin'), { recursive: true })
    writeFileSync(join(dir, '.cinna-plugin/plugin.json'), Buffer.concat([Buffer.from('{"schema": 1, "credentials": [], "x": "'), Buffer.from([0xff, 0xfe]), Buffer.from('"}')]))
    expect(readPluginTree(dir).credentialsProblem).toContain('not a readable JSON object')
  })
})

describe('.cinna-plugin/plugin.json', () => {
  const slot = { slot: 'https://erp.example.com', type: 'oauth2_app', description: 'The ERP the reports read' }

  it('reads the declared slots in file order, ignoring unknown keys at both levels', () => {
    write('.cinna-plugin/plugin.json', JSON.stringify({
      schema: 1, future: { anything: true },
      credentials: [{ ...slot, extra: 1 }, { slot: 'https://api.example.com', type: 'api_token' }]
    }))
    expect(readPluginTree(dir)).toMatchObject({
      credentials: [slot, { slot: 'https://api.example.com', type: 'api_token', description: null }],
      credentialsProblem: null
    })
  })

  it('declares nothing and has no problem when the file is absent, or has no credentials key', () => {
    expect(readPluginTree(dir)).toMatchObject({ credentials: [], credentialsProblem: null })
    write('.cinna-plugin/plugin.json', JSON.stringify({ schema: 1 }))
    expect(readPluginTree(dir)).toMatchObject({ credentials: [], credentialsProblem: null })
  })

  it('declares nothing and says why for an invalid file, never naming SKILL.md', () => {
    const cases: Array<[string, string]> = [
      ['{not json', '.cinna-plugin/plugin.json is not a readable JSON object'],
      ['[1]', '.cinna-plugin/plugin.json is not a readable JSON object'],
      [JSON.stringify({ credentials: [slot] }), ".cinna-plugin/plugin.json needs an integer 'schema'"],
      [JSON.stringify({ schema: true, credentials: [slot] }), ".cinna-plugin/plugin.json needs an integer 'schema'"],
      [JSON.stringify({ schema: 0, credentials: [slot] }), '.cinna-plugin/plugin.json schema must be 1'],
      [JSON.stringify({ schema: 1, credentials: null }), 'The credentials in .cinna-plugin/plugin.json are invalid: it must be a list of entries, each with a slot and a type'],
      [JSON.stringify({ schema: 1, credentials: [slot, slot] }), "The credentials in .cinna-plugin/plugin.json are invalid: the slot 'https://erp.example.com' is declared twice"],
      [JSON.stringify({ schema: 1, credentials: [{ slot: 5, type: 'api_token' }] }), 'The credentials in .cinna-plugin/plugin.json are invalid: entry 1: slot must be text; quote it in .cinna-plugin/plugin.json'],
      [JSON.stringify({ schema: 1, credentials: [{ slot: 'x', type: 'mcp_provider' }] }), "The credentials in .cinna-plugin/plugin.json are invalid: the slot 'x' has type 'mcp_provider', which a skill cannot declare"]
    ]
    for (const [body, problem] of cases) {
      write('.cinna-plugin/plugin.json', body)
      const tree = readPluginTree(dir)
      expect(tree.credentials).toEqual([])
      expect(tree.credentialsProblem).toBe(problem)
      expect(tree.credentialsProblem).not.toContain('SKILL.md')
    }
  })

  it('ignores a file of a newer schema, with a problem naming it', () => {
    write('.cinna-plugin/plugin.json', JSON.stringify({ schema: 2, credentials: [slot] }))
    expect(readPluginTree(dir)).toMatchObject({
      credentials: [],
      credentialsProblem: '.cinna-plugin/plugin.json schema 2 is not supported (this version of Cinna reads schema 1)'
    })
  })

  it('reads credentials, repositories and servers apart: a bad one hides no other, a bad entry no other entry', () => {
    const repo = { role: 'specs', url: 'https://github.com/acme/specs', owner: null, access: 'read', description: null }
    write('.mcp.json', JSON.stringify({ mcpServers: { jira: { type: 'http', url: 'https://mcp.example.com' } } }))
    const file = (over: Record<string, unknown>): void =>
      write('.cinna-plugin/plugin.json', JSON.stringify({ schema: 1, credentials: [slot], repositories: [{ role: 'specs', url: repo.url }], mcp: [{ server: 'jira' }], ...over }))
    const needs = { repositories: [repo], mcp: [{ server: 'jira', description: null }] }
    file({})
    expect(readPluginTree(dir)).toMatchObject({ credentials: [slot], credentialsProblem: null, ...needs })
    file({ credentials: null })
    expect(readPluginTree(dir)).toMatchObject({ credentials: [], credentialsProblem: expect.stringContaining('invalid'), ...needs })
    file({ repositories: 'x', mcp: null })
    expect(readPluginTree(dir)).toMatchObject({ credentials: [slot], credentialsProblem: null, repositories: [], mcp: [] })
    file({ repositories: [{ role: 'X' }, { role: 'specs', url: repo.url }], mcp: [{ server: 'other' }, { server: 'jira' }] })
    expect(readPluginTree(dir)).toMatchObject({ credentials: [slot], credentialsProblem: null, ...needs })
    file({ schema: 2 })
    expect(readPluginTree(dir)).toMatchObject({ credentials: [], repositories: [], mcp: [] })
  })

  it('reads a linked declaration file as unreadable', () => {
    write('elsewhere.json', JSON.stringify({ schema: 1, credentials: [slot] }))
    mkdirSync(join(dir, '.cinna-plugin'), { recursive: true })
    symlinkSync(join(dir, 'elsewhere.json'), join(dir, '.cinna-plugin', 'plugin.json'))
    expect(readPluginTree(dir)).toMatchObject({ credentials: [], credentialsProblem: '.cinna-plugin/plugin.json is not a readable JSON object' })
  })
})
