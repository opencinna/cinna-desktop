import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pluginCredentialsOf, type CachedPlugin } from './pluginSkills'
import { readPluginTree } from './pluginTree'
import { collectSkillSlots } from './serviceCredentials/skillSlots'
import type { MarketplacePluginPin } from '../../shared/kit/manifest'

/**
 * The credential slots of a kit agent's delivered plugins: `.cinna-plugin/plugin.json` first, then
 * the plugin's delivered skills' SKILL.md `credentials:`, deduped on `(type, slot)`.
 */

let root: string
const write = (rel: string, body: string): void => {
  mkdirSync(join(root, rel, '..'), { recursive: true })
  writeFileSync(join(root, rel), body)
}
const skill = (plugin: string, name: string, credentials: string): void =>
  write(`${plugin}/skills/${name}/SKILL.md`, `---\nname: ${name}\ndescription: The ${name} skill.\ncredentials:\n${credentials}---\n\nBody.\n`)
const cinna = (plugin: string, credentials: unknown[]): void => write(`${plugin}/.cinna-plugin/plugin.json`, JSON.stringify({ schema: 1, credentials }))
const pin = (name: string, disabled?: MarketplacePluginPin['disabled']): MarketplacePluginPin =>
  ({ name, entry_uuid: `uuid-${name}`, archive_sha256: 'a'.repeat(64), ...(disabled ? { disabled } : {}) }) as MarketplacePluginPin
const cached = (name: string, disabled?: MarketplacePluginPin['disabled']): CachedPlugin => {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  return { pin: pin(name, disabled), dir, tree: readPluginTree(dir) }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cinna-plugin-creds-'))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('pluginCredentialsOf', () => {
  it('puts the file’s slots first, then the skills’, one per (type, slot), the file’s description winning', () => {
    cinna('erp', [{ slot: 'https://erp.example.com', type: 'oauth2_app', description: 'From the plugin' }])
    skill('erp', 'invoices', '  - slot: https://erp.example.com\n    type: oauth2_app\n    description: From the skill\n  - slot: https://api.example.com\n    type: api_token\n')
    skill('erp', 'orders', '  - slot: https://api.example.com\n    type: api_token\n    description: Fills the missing description\n  - slot: https://erp.example.com\n    type: api_token\n')
    expect(pluginCredentialsOf([cached('erp')], new Set())).toEqual([{
      plugin: 'erp', entryUuid: 'uuid-erp', problem: null,
      credentials: [
        { slot: 'https://erp.example.com', type: 'oauth2_app', description: 'From the plugin' },
        { slot: 'https://api.example.com', type: 'api_token', description: 'Fills the missing description' },
        // Same Service URI, another type: its own slot.
        { slot: 'https://erp.example.com', type: 'api_token', description: null }
      ]
    }])
  })

  it('leaves out a skill turned off on the pin and one skipped for a name clash', () => {
    skill('erp', 'invoices', '  - slot: https://a.example.com\n    type: api_token\n')
    skill('erp', 'mine', '  - slot: https://b.example.com\n    type: api_token\n')
    skill('erp', 'kept', '  - slot: https://c.example.com\n    type: api_token\n')
    const [plugin] = pluginCredentialsOf([cached('erp', { skills: ['invoices'] })], new Set(['mine']))
    expect(plugin.credentials.map((c) => c.slot)).toEqual(['https://c.example.com'])
  })

  it('lists a delivered plugin with no slots, carries the file’s problem, and leaves out one not on this computer', () => {
    write('broken/.cinna-plugin/plugin.json', '{nope')
    skill('broken', 'x', '  - slot: https://x.example.com\n    type: api_token\n')
    const missing: CachedPlugin = { pin: pin('missing'), dir: null, tree: null }
    expect(pluginCredentialsOf([cached('plain'), cached('broken'), missing], new Set())).toEqual([
      { plugin: 'plain', entryUuid: 'uuid-plain', credentials: [], problem: null },
      // An invalid file declares nothing; the skills still do.
      { plugin: 'broken', entryUuid: 'uuid-broken', credentials: [{ slot: 'https://x.example.com', type: 'api_token', description: null }],
        problem: '.cinna-plugin/plugin.json is not a readable JSON object' }
    ])
  })

  it('carries an api_token slot’s auth and fields from plugin.json, normalised; plugins declaring the same slot merge as core does', () => {
    cinna('jira', [
      { slot: 'https://org.example.net', type: 'api_token', auth: { scheme: 'basic', username: '{param.email}' },
        fields: [{ key: 'email', label: 'Account email', placeholder: 'name@company.com' }, { key: 'BAD' }] },
      { slot: 'https://plain.example.com', type: 'api_token', auth: { scheme: 'digest' } },
      { slot: 'https://erp.example.com', type: 'oauth2_app', auth: { scheme: 'basic' }, fields: [{ key: 'x' }] }
    ])
    cinna('wiki', [{ slot: 'https://org.example.net', type: 'api_token', auth: { scheme: 'bearer' }, fields: [{ key: 'email', label: 'Other label' }, { key: 'site', required: false, secret: true }] }])
    skill('jira', 'search', '  - slot: https://org.example.net\n    type: api_token\n    description: From the skill\n')
    const plugins = pluginCredentialsOf([cached('jira'), cached('wiki')], new Set())
    const email = { key: 'email', label: 'Account email', required: true, secret: false, placeholder: 'name@company.com' }
    expect(plugins[0].credentials).toEqual([
      { slot: 'https://org.example.net', type: 'api_token', description: 'From the skill', apiToken: { auth: { scheme: 'basic', username: '{param.email}' }, declaredFields: [email] } },
      // An unknown scheme is no auth; another type never carries them.
      { slot: 'https://plain.example.com', type: 'api_token', description: null },
      { slot: 'https://erp.example.com', type: 'oauth2_app', description: null }
    ])
    // The first declaration's auth wins; fields are unioned by key, the first occurrence winning.
    const [jira] = collectSkillSlots([], plugins)
    expect(jira).toMatchObject({ slot: 'https://org.example.net', plugins: ['jira', 'wiki'], apiToken: { auth: { scheme: 'basic', username: '{param.email}' },
      declaredFields: [email, { key: 'site', label: 'site', required: false, secret: true }] } })
  })
})
