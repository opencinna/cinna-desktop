import { describe, expect, it } from 'vitest'
import type { LocalAgentCredentialState, LocalAgentSkill } from '../../../shared/localAgents'
import { autoMatch, slotCandidates } from './slotMatch'
import { collectSkillSlots, judgePluginCredentials, judgeSkillRows, judgeSkillSlot, skillSlotSpec, slotClaimed } from './skillSlots'

const skill = (name: string, credentials: { slot: string; type?: string; description?: string | null }[], over: Partial<LocalAgentSkill> = {}): LocalAgentSkill => ({
  name, description: '', version: null, source: 'authored', path: '', deliverable: true, issues: [],
  credentials: credentials.map((c) => ({ slot: c.slot, type: c.type ?? 'api_token', description: c.description ?? null })), ...over
})
const attached = (id: string, type: string, serviceUri: string | null, state = 'ready') => ({ id, type, serviceUri, state })
type Rec = { id: string; name: string; type: string; serviceUri: string | null; relation: 'owned' | 'shared'; localUseAllowed: boolean; keyStatus: string | null }
const rec = (id: string, over: Partial<Rec> = {}): Rec => ({ id, name: id, type: 'api_token', serviceUri: null, relation: 'shared', localUseAllowed: true, keyStatus: null, ...over })

describe('collecting skill slots', () => {
  it('keys by slot and type, across own and catalog skills, deliverable only, in first-seen order', () => {
    const slots = collectSkillSlots([
      skill('a', [{ slot: 'erp-api', description: 'ERP read key' }, { slot: 'erp-api', type: 'odoo' }]),
      skill('b', [{ slot: 'erp-api' }], { source: 'catalog', packageUuid: 'p1', revisionNumber: 2 }),
      skill('c', [{ slot: 'erp-api' }], { source: 'catalog', packageUuid: 'p1', revisionNumber: 2 }),
      skill('broken', [{ slot: 'never' }], { deliverable: false }),
      skill('unpinned', [{ slot: 'erp-api' }], { source: 'catalog', packageUuid: 'p9', revisionNumber: null })
    ])
    expect(slots).toEqual([
      { slot: 'erp-api', type: 'api_token', skills: ['a', 'b', 'c', 'unpinned'], plugins: [], marketplace: false, authoredOnly: false, description: 'ERP read key', catalog: [{ packageUuid: 'p1', revisionNumber: 2 }] },
      { slot: 'erp-api', type: 'odoo', skills: ['a'], plugins: [], marketplace: false, authoredOnly: true, description: null, catalog: [] }
    ])
    expect(collectSkillSlots(undefined)).toEqual([])
  })

  it('folds the delivered plugins’ slots in after the skills’, naming the plugins', () => {
    const plugins = [
      { plugin: 'erp', entryUuid: 'u1', problem: null, credentials: [
        { slot: 'erp-api', type: 'api_token', description: 'From the plugin' },
        { slot: 'https://erp.example.com', type: 'oauth2_app', description: 'Sign in to the ERP' }
      ] },
      { plugin: 'reports', entryUuid: 'u2', problem: null, credentials: [{ slot: 'https://erp.example.com', type: 'oauth2_app', description: null }] }
    ]
    expect(collectSkillSlots([skill('a', [{ slot: 'erp-api' }])], plugins)).toEqual([
      { slot: 'erp-api', type: 'api_token', skills: ['a'], plugins: ['erp'], marketplace: true, authoredOnly: false, description: 'From the plugin', catalog: [] },
      { slot: 'https://erp.example.com', type: 'oauth2_app', skills: [], plugins: ['erp', 'reports'], marketplace: true, authoredOnly: false, description: 'Sign in to the ERP', catalog: [] }
    ])
    expect(collectSkillSlots(undefined, plugins).map((s) => s.slot)).toEqual(['erp-api', 'https://erp.example.com'])
  })
})

describe('the strict match', () => {
  const slot = { slot: 'erp-api', type: 'api_token' }

  it('offers and auto-attaches only records of the type whose Service URI is the slot', () => {
    const records = [rec('named', { name: 'erp-api' }), rec('other-type', { serviceUri: 'erp-api', type: 'odoo' }), rec('ok', { serviceUri: 'erp-api' })]
    expect(autoMatch(skillSlotSpec(slot), records)?.id).toBe('ok')
    expect(slotCandidates(skillSlotSpec(slot), records).map((r) => r.id)).toEqual(['ok'])
    expect(autoMatch(skillSlotSpec(slot), records.slice(0, 2))).toBeNull()
  })

  it('fills a slot only with a ready attachment of its type and Service URI, and names a wrong-typed one', () => {
    expect(judgeSkillSlot(slot, [attached('x', 'api_token', 'erp-api')])).toMatchObject({ filled: true, attachment: { id: 'x' }, typeMismatch: null })
    expect(judgeSkillSlot(slot, [attached('x', 'api_token', 'erp-api', 'expired'), attached('y', 'api_token', 'erp-api')])).toMatchObject({ filled: true, attachment: { id: 'y' } })
    expect(judgeSkillSlot(slot, [attached('x', 'api_token', 'erp-api', 'incomplete')])).toMatchObject({ filled: false, attachment: { id: 'x' } })
    expect(judgeSkillSlot(slot, [attached('m', 'odoo', 'erp-api')])).toMatchObject({ filled: false, attachment: null, typeMismatch: { id: 'm' } })
    expect(judgeSkillSlot(slot, [attached('n', 'api_token', null)])).toMatchObject({ filled: false, attachment: null, typeMismatch: null })
  })

  it('holds a slot an unavailable account fills: never filled, judged after a live record, never a type mismatch', () => {
    expect(judgeSkillSlot(slot, [attached('h', 'api_token', 'erp-api', 'account_unavailable')])).toMatchObject({ filled: false, attachment: { id: 'h', state: 'account_unavailable' } })
    expect(judgeSkillSlot(slot, [attached('h', 'api_token', 'erp-api', 'account_unavailable'), attached('x', 'api_token', 'erp-api', 'expired')])).toMatchObject({ filled: false, attachment: { id: 'x' } })
    expect(judgeSkillSlot(slot, [attached('h', 'odoo', 'erp-api', 'account_unavailable')])).toMatchObject({ attachment: null, typeMismatch: null })
  })

  it('treats any attachment with the slot as the user’s choice', () => {
    expect(slotClaimed(slot, [{ serviceUri: 'erp-api' }])).toBe(true)
    expect(slotClaimed(slot, [{ serviceUri: 'erp' }, { serviceUri: null }])).toBe(false)
  })

  it('marks each declared slot of the scanned rows filled or not', () => {
    const rows = judgeSkillRows([skill('a', [{ slot: 'erp-api' }, { slot: 'crm', type: 'odoo' }])], [attached('x', 'api_token', 'erp-api'), attached('y', 'api_token', 'crm')])
    expect(rows[0].credentials).toEqual([
      { slot: 'erp-api', type: 'api_token', description: null, filled: true, attachment: { credentialId: 'x', state: 'ready' } },
      { slot: 'crm', type: 'odoo', description: null, filled: false, attachment: null }
    ])
  })
})

describe('an authored skill’s slot the agent declares too', () => {
  const own = (over: Partial<LocalAgentCredentialState> = {}): LocalAgentCredentialState => ({
    name: 'erp-api', type: 'api_token', optional: false, envPrefix: 'ERP_API_', serviceUri: null,
    expectedKeys: ['ERP_API_API_TOKEN'], presentKeys: ['ERP_API_API_TOKEN'], attachment: null, satisfied: true, ...over
  })
  const judged = (slots: LocalAgentCredentialState[], over: Partial<LocalAgentSkill> = {}, type = 'api_token') =>
    judgeSkillRows([skill('a', [{ slot: 'erp-api', type }], over)], [], slots)[0].credentials[0]

  it('is filled by credentials/.env, by name or by Service URI', () => {
    expect(judged([own()])).toMatchObject({ filled: true, attachment: null })
    expect(judged([own({ name: 'ERP', serviceUri: 'erp-api' })])).toMatchObject({ filled: true })
    // A declared Service URI decides over the name.
    expect(judged([own({ serviceUri: 'other' })])).toMatchObject({ filled: false })
  })
  it('is filled by the record attached for the agent’s slot, and follows its state', () => {
    expect(judged([own({ presentKeys: [], attachment: { credentialId: 'x', state: 'ready' } })])).toMatchObject({ filled: true, attachment: { credentialId: 'x' } })
    expect(judged([own({ attachment: { credentialId: 'x', state: 'incomplete' } })])).toMatchObject({ filled: false, attachment: { credentialId: 'x', state: 'incomplete' } })
  })
  it('stays unfilled with values missing, optional or not, with another type, and for a type .env cannot hold', () => {
    expect(judged([own({ presentKeys: [], optional: true })])).toMatchObject({ filled: false, attachment: null })
    expect(judged([own({ expectedKeys: ['ERP_API_EMAIL', 'ERP_API_API_TOKEN'] })])).toMatchObject({ filled: false })
    expect(judged([own({ type: 'odoo' })])).toMatchObject({ filled: false })
    expect(judged([own({ type: 'gmail_oauth' })], {}, 'gmail_oauth')).toMatchObject({ filled: false })
  })
  it('never fills a catalog or marketplace skill’s slot, nor one they declare too', () => {
    expect(judged([own()], { source: 'catalog' })).toMatchObject({ filled: false })
    expect(judged([own()], { source: 'marketplace' })).toMatchObject({ filled: false })
    expect(collectSkillSlots([skill('a', [{ slot: 'erp-api' }])])[0].authoredOnly).toBe(true)
    expect(collectSkillSlots([skill('a', [{ slot: 'erp-api' }]), skill('b', [{ slot: 'erp-api' }], { source: 'catalog' })])[0].authoredOnly).toBe(false)
  })
})

describe('judging plugin slots', () => {
  it('marks each plugin slot filled or not, with the attachment it was judged by', () => {
    const plugins = [{ plugin: 'erp', entryUuid: 'u1', problem: null, credentials: [
      { slot: 'https://erp.example.com', type: 'oauth2_app', description: null },
      { slot: 'erp-api', type: 'api_token', description: null }
    ] }]
    expect(judgePluginCredentials(plugins, [attached('r', 'oauth2_app', 'https://erp.example.com'), attached('w', 'odoo', 'erp-api')])[0].credentials).toEqual([
      { slot: 'https://erp.example.com', type: 'oauth2_app', description: null, filled: true, attachment: { credentialId: 'r', state: 'ready' } },
      { slot: 'erp-api', type: 'api_token', description: null, filled: false, attachment: null }
    ])
  })
})
