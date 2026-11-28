import { describe, expect, it } from 'vitest'
import { countEnvValues, movedLine, planEnvImport, pyInt, rewriteEnvImport } from './envImport'
import { parseEnvKeysText } from '../localAgents/agentFolderText'
import { pySplitLines, pySplitLinesKeepEnds } from '../localAgents/envFile'
import type { CinnaAgentManifest } from '../../../shared/kit/manifest'

/**
 * Credentials Lock L8, the pure half: which `.env` names fill which declared slot
 * (as the kit's `_local_payload` reads them), and the rewrite that leaves every
 * other byte of the file as it was.
 */

const manifest = (credentials: unknown[]): CinnaAgentManifest => ({ credentials } as unknown as CinnaAgentManifest)
const SLOTS = manifest([
  { name: 'Vendor API', type: 'api_token' },
  { name: 'Work mail', type: 'email_imap', env_prefix: 'MAIL_', service_uri: 'work-mail' },
  { name: 'Gmail', type: 'gmail_oauth' }
])

describe('planEnvImport', () => {
  it('maps names under each slot prefix to its fields, coerced as the kit reads them', () => {
    const text = [
      '# Vendor', 'export VENDOR_API_API_TOKEN="tok-123"',
      'MAIL_HOST=imap.example.com', "MAIL_PORT='993'", 'MAIL_LOGIN=me', 'MAIL_PASSWORD=pw', 'MAIL_IS_SSL=yes',
      'GMAIL_TOKEN=x', 'STRAY=1', 'EMPTY_ONE='
    ].join('\n')
    const plan = planEnvImport(SLOTS, text)
    expect(plan.slots).toEqual([
      { name: 'Vendor API', type: 'api_token', serviceUri: null, envNames: ['VENDOR_API_API_TOKEN'], values: { api_token: 'tok-123' } },
      { name: 'Work mail', type: 'email_imap', serviceUri: 'work-mail', envNames: ['MAIL_HOST', 'MAIL_IS_SSL', 'MAIL_LOGIN', 'MAIL_PASSWORD', 'MAIL_PORT'],
        values: { host: 'imap.example.com', port: 993, login: 'me', password: 'pw', is_ssl: true } }
    ])
    expect(plan.unmapped).toEqual([
      { name: 'GMAIL_TOKEN', reason: 'unsupported_type', slot: 'Gmail' },
      { name: 'STRAY', reason: 'undeclared' }
    ])
  })

  it('does not import a slot that reads a name its type cannot keep, naming those names', () => {
    const plan = planEnvImport(SLOTS, 'VENDOR_API_API_TOKEN=tok\nVENDOR_API_EXTRA=2\nVENDOR_API_BASE_URL=u\n')
    expect(plan.slots).toEqual([])
    const detail = { reason: 'unknown_field', slot: 'Vendor API', unknownFields: ['VENDOR_API_BASE_URL', 'VENDOR_API_EXTRA'] }
    expect(plan.unmapped).toEqual([
      { name: 'VENDOR_API_API_TOKEN', ...detail }, { name: 'VENDOR_API_BASE_URL', ...detail }, { name: 'VENDOR_API_EXTRA', ...detail }
    ])
  })

  it('api_token: a non-bearer type with a template becomes custom; without one the slot is incomplete', () => {
    const withTemplate = planEnvImport(SLOTS, 'VENDOR_API_API_TOKEN=tok\nVENDOR_API_API_TOKEN_TYPE=header\nVENDOR_API_API_TOKEN_TEMPLATE=X-Key: {TOKEN}\n')
    expect(withTemplate.slots[0].values).toEqual({ api_token: 'tok', api_token_type: 'custom', api_token_template: 'X-Key: {TOKEN}' })
    const bearer = planEnvImport(SLOTS, 'VENDOR_API_API_TOKEN=tok\nVENDOR_API_API_TOKEN_TYPE=bearer\n')
    expect(bearer.slots[0].values).toEqual({ api_token: 'tok', api_token_type: 'bearer' })
    const without = planEnvImport(SLOTS, 'VENDOR_API_API_TOKEN=tok\nVENDOR_API_API_TOKEN_TYPE=header\n')
    expect(without.slots).toEqual([])
    expect(without.unmapped.map((u) => [u.reason, u.slot])).toEqual([['incomplete', 'Vendor API'], ['incomplete', 'Vendor API']])
  })

  it('leaves a slot whose values would make an incomplete record in the file', () => {
    const plan = planEnvImport(SLOTS, 'MAIL_HOST=imap.example.com\nMAIL_LOGIN=me\n')
    expect(plan.slots).toEqual([])
    expect(plan.unmapped).toEqual([{ name: 'MAIL_HOST', reason: 'incomplete', slot: 'Work mail' }, { name: 'MAIL_LOGIN', reason: 'incomplete', slot: 'Work mail' }])
  })

  it('a slot that already has a credential attached imports nothing; its names stay', () => {
    const text = 'VENDOR_API_API_TOKEN=tok\nMAIL_HOST=h\nMAIL_PORT=993\nMAIL_LOGIN=me\nMAIL_PASSWORD=pw\n'
    const plan = planEnvImport(SLOTS, text, new Set(['Vendor API']))
    expect(plan.slots.map((s) => s.name)).toEqual(['Work mail'])
    expect(plan.unmapped).toEqual([{ name: 'VENDOR_API_API_TOKEN', reason: 'already_attached', slot: 'Vendor API' }])
  })

  it('reads the last assignment of a name, and an emptied name is not a value', () => {
    const plan = planEnvImport(SLOTS, 'VENDOR_API_API_TOKEN=old\nVENDOR_API_API_TOKEN=new\nSTRAY=x\nSTRAY=""\n')
    expect(plan.slots[0].values).toEqual({ api_token: 'new' })
    expect(plan.unmapped).toEqual([])
  })
})

describe('pyInt', () => {
  it('reads what Python int() reads, and nothing else', () => {
    expect(['993', ' 993 ', '+993', '-1', '0993', '9_93', '1_000_0'].map(pyInt)).toEqual([993, 993, 993, -1, 993, 993, 10000])
    expect(['', '1e3', '0x10', '9.0', '1__0', '_1', '1_', '99 3'].map(pyInt)).toEqual(Array(8).fill(null))
  })
})

describe('countEnvValues', () => {
  it('counts what the readiness parser counts as filled', () => {
    const text = '# A=1\nA=1\nB=\nC=""\nexport D=4\nD=\'\'\nE = 5 \n\nnot an assignment\n'
    expect(countEnvValues(text)).toBe(parseEnvKeysText(text).size)
    expect(countEnvValues(text)).toBe(2)
  })
})

describe('rewriteEnvImport', () => {
  it('comments each imported assignment, keeping the name, and changes no other byte', () => {
    const text = [
      '# Credentials for this agent\r\n',
      'export VENDOR_API_API_TOKEN="tok #1"\r\n',
      '\r\n',
      '   MAIL_HOST = imap.example.com   \n',
      "MAIL_PASSWORD='p=w'\n",
      '# MAIL_HOST=commented-old\n',
      'STRAY=keep me\n',
      'VENDOR_API_API_TOKEN=earlier-duplicate\n',
      'MAIL_LOGIN='
    ].join('')
    const out = rewriteEnvImport(text, new Set(['VENDOR_API_API_TOKEN', 'MAIL_HOST', 'MAIL_PASSWORD']))
    expect(out).toBe([
      '# Credentials for this agent\r\n',
      `${movedLine('VENDOR_API_API_TOKEN')}\r\n`,
      '\r\n',
      `${movedLine('MAIL_HOST')}\n`,
      `${movedLine('MAIL_PASSWORD')}\n`,
      '# MAIL_HOST=commented-old\n',
      'STRAY=keep me\n',
      `${movedLine('VENDOR_API_API_TOKEN')}\n`,
      'MAIL_LOGIN='
    ].join(''))
    expect(movedLine('MAIL_HOST')).toBe('# MAIL_HOST=  # moved into Cinna (Credentials Lock)')
    // The kit reader sees none of the moved names any more, and the rest as before.
    expect([...parseEnvKeysText(out)]).toEqual(['STRAY'])
    expect(out).not.toMatch(/tok #1|imap\.example\.com  |p=w|earlier-duplicate/)
  })

  it('splits lines as Python does and puts the text back exactly', () => {
    const text = 'A=1\rB=2\r\nC=3\u2028D=4\x0bE=5\n\nF=6'
    expect(pySplitLinesKeepEnds(text).map((l) => l.line)).toEqual(pySplitLines(text))
    expect(pySplitLinesKeepEnds(text).map((l) => l.line + l.end).join('')).toBe(text)
    expect(rewriteEnvImport(text, new Set())).toBe(text)
    expect(rewriteEnvImport(text, new Set(['D']))).toBe(`A=1\rB=2\r\nC=3\u2028${movedLine('D')}\x0bE=5\n\nF=6`)
  })
})
