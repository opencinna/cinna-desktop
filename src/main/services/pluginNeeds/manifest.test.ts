import { describe, expect, it } from 'vitest'
import { parseMcpNeeds, parseRepositories } from './manifest'

/** The rules core reads `.cinna-plugin/plugin.json` by (`plugin_needs.py`, contract § 1.1), row by row. */

const R = (problem: string, n = 1): string => `The repository entry ${n} in .cinna-plugin/plugin.json was ignored: ${problem}`
const M = (problem: string, n = 1): string => `The MCP entry ${n} in .cinna-plugin/plugin.json was ignored: ${problem}`
const URL_SHAPE = 'the url must look like https://<host>/<owner>/<repo>'
const ok = { role: 'specs', url: 'https://github.com/acme/specs' }
const read = { role: 'specs', url: 'https://github.com/acme/specs', owner: null, access: 'read', description: null }

describe('repositories', () => {
  it.each([null, {}, 'x', 5])('is no list: %j', (raw) => {
    expect(parseRepositories(raw)).toEqual({ entries: [], messages: ['The repositories in .cinna-plugin/plugin.json were ignored: it must be a list of entries, each with a role and a url'] })
  })

  it('reads the first 10', () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ ...ok, role: `r${i}` }))
    const parsed = parseRepositories(many)
    expect(parsed.entries.map((need) => need.role)).toEqual(many.slice(0, 10).map((need) => need.role))
    expect(parsed.messages).toEqual(['Only the first 10 repositories in .cinna-plugin/plugin.json are used'])
  })

  const role = R("it needs a role of lower case letters, digits, '_' or '-', starting with a letter, at most 40 characters")
  it.each<[unknown, string]>([
    ['x', R('it must be an object with a role and a url')],
    [[], R('it must be an object with a role and a url')],
    [{ url: ok.url }, role],
    [{ ...ok, role: 'Specs' }, role],
    [{ ...ok, role: ' specs' }, role],
    [{ ...ok, role: '1st' }, role],
    [{ ...ok, role: `a${'b'.repeat(40)}` }, role],
    [{ ...ok, role: 'specs\n' }, role],
    [{ role: 'specs' }, R('it needs a url (null when the user chooses the repository)')],
    [{ ...ok, url: 5 }, R('the url must be text or null')],
    [{ ...ok, url: `https://github.com/a/${'b'.repeat(300)}` }, R('the url is longer than 300 characters')],
    ...['http://github.com/a/b', 'git@github.com:a/b.git', 'ssh://git@github.com/a/b', 'github.com/a/b', ''].map((url): [unknown, string] => [{ ...ok, url }, R('the url must start with https://')]),
    [{ ...ok, url: 'https://me:secret@github.com/a/b' }, R('the url must not contain a user name or password')],
    ...['https://github.com:443/a/b', 'https://github.com/a/b?x=1', 'https://github.com/a/b#x', 'https://github.com/a', 'https://github.com/a/b/tree', 'https://github.com/a b/c', 'https://github.com/ä/b', 'https://github.com/a/..', 'https://github.com/./b', 'https://github.com//a/b']
      .map((url): [unknown, string] => [{ ...ok, url }, R(URL_SHAPE)]),
    [{ ...ok, url: null, owner: 5 }, R('the owner must be an account name')],
    [{ ...ok, url: null, owner: '-acme' }, R('the owner must be an account name')],
    [{ ...ok, access: 'admin' }, R('access must be read or write')],
    [{ ...ok, access: '' }, R('access must be read or write')],
    [{ ...ok, description: 5 }, R('the description must be text')],
    [{ ...ok, description: 'a\ud800' }, R('the description must be text')],
    [{ ...ok, description: 'x'.repeat(301) }, R('the description is longer than 300 characters')]
  ])('drops %j', (entry, message) => {
    expect(parseRepositories([entry])).toEqual({ entries: [], messages: [message] })
    if (entry && typeof entry === 'object' && typeof (entry as { url?: unknown }).url === 'string') expect(message).not.toContain('secret')
  })

  it('keeps the rest, in order, and drops a role declared twice but not one an earlier bad entry had', () => {
    const parsed = parseRepositories([{ ...ok, access: 'x' }, ok, { ...ok, url: null }, { role: 'product', url: null, owner: 'acme', access: 'write', description: '  Pick it \n', later: 1 }])
    expect(parsed.entries).toEqual([read, { role: 'product', url: null, owner: 'acme', access: 'write', description: 'Pick it' }])
    expect(parsed.messages).toEqual([R('access must be read or write'), R("the role 'specs' is declared twice", 3)])
  })

  it('normalises a url, reads null as absent, and ignores an owner beside a url', () => {
    expect(parseRepositories([{ ...ok, url: 'HTTPS://GitHub.COM/Acme/Specs.git/', owner: null, access: null, description: ' ' }]).entries).toEqual([{ ...read, url: 'https://github.com/Acme/Specs' }])
    expect(parseRepositories([{ ...ok, owner: 'acme' }])).toEqual({ entries: [read], messages: ['The repository entry 1 in .cinna-plugin/plugin.json has both a url and an owner: the owner is ignored'] })
    expect(parseRepositories([{ ...ok, description: `${'é'.repeat(299)}\u{1f600}` }]).entries).toHaveLength(1)
  })
})

describe('mcp', () => {
  const servers = new Set(['jira', 'wiki'])
  it.each<[unknown, string]>([
    [5, M('it must be an object with a server')],
    [{}, M('it needs a server name')],
    [{ server: '  ' }, M('it needs a server name')],
    [{ server: 'toString' }, M("the plugin defines no MCP server named 'toString'")],
    [{ server: 'x'.repeat(70) }, M(`the plugin defines no MCP server named '${'x'.repeat(64)}…'`)],
    [{ server: 'jira', description: 5 }, M('the description must be text')]
  ])('drops %j', (entry, message) => {
    expect(parseMcpNeeds([entry], servers)).toEqual({ entries: [], messages: [message] })
  })

  it('keeps a server the plugin defines once', () => {
    expect(parseMcpNeeds([{ server: 'wiki', description: 'Docs' }, { server: 'jira' }, { server: 'wiki' }], servers)).toEqual({
      entries: [{ server: 'wiki', description: 'Docs' }, { server: 'jira', description: null }],
      messages: [M("the server 'wiki' is listed twice", 3)]
    })
    expect(parseMcpNeeds(null, servers).messages).toEqual(['The MCP servers in .cinna-plugin/plugin.json were ignored: it must be a list of entries, each with a server'])
    expect(parseMcpNeeds(Array.from({ length: 11 }, () => ({ server: 'jira' })), servers).messages[0]).toBe('Only the first 10 MCP servers in .cinna-plugin/plugin.json are used')
  })
})
