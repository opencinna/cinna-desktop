import { beforeEach, describe, expect, it } from 'vitest'
import { skillsLackingCredentials, useSkillCredentialPromptStore } from './skillCredentialPrompt.store'
import { pluginSettleKey } from '../../../shared/serviceCredentials'

describe('skillCredentialPrompt.store', () => {
  beforeEach(() => useSkillCredentialPromptStore.setState({ prompts: {}, settled: {} }))

  it('raises skills per agent, keeping the first order and each name once', () => {
    const { raise } = useSkillCredentialPromptStore.getState()
    raise('folder:a', ['erp'])
    raise('folder:a', ['crm', 'erp'])
    raise('folder:b', ['mail'])
    raise('folder:c', [])
    expect(useSkillCredentialPromptStore.getState().prompts).toEqual({ 'folder:a': ['erp', 'crm'], 'folder:b': ['mail'] })
  })

  it('dismisses one agent’s prompt only, and a dismissal of nothing changes nothing', () => {
    const { raise, dismiss } = useSkillCredentialPromptStore.getState()
    raise('folder:a', ['erp'])
    raise('folder:b', ['mail'])
    dismiss('folder:a')
    expect(useSkillCredentialPromptStore.getState().prompts).toEqual({ 'folder:b': ['mail'] })
    const before = useSkillCredentialPromptStore.getState().prompts
    dismiss('folder:none')
    expect(useSkillCredentialPromptStore.getState().prompts).toBe(before)
    // Raised again after a dismissal (another Add), it comes back.
    raise('folder:a', ['erp'])
    expect(useSkillCredentialPromptStore.getState().prompts['folder:a']).toEqual(['erp'])
  })

  it('counts every settled fill per agent, raising what it names in the same update', () => {
    const { settle } = useSkillCredentialPromptStore.getState()
    settle('folder:a', [])
    expect(useSkillCredentialPromptStore.getState()).toMatchObject({ prompts: {}, settled: { 'folder:a': 1 } })
    settle('folder:a', ['erp'])
    settle('folder:b', ['mail'])
    expect(useSkillCredentialPromptStore.getState()).toMatchObject({
      prompts: { 'folder:a': ['erp'], 'folder:b': ['mail'] },
      settled: { 'folder:a': 2, 'folder:b': 1 }
    })
  })

  it('drops named skills only, and the agent once none is left', () => {
    const { raise, drop } = useSkillCredentialPromptStore.getState()
    raise('folder:a', ['erp', 'crm'])
    const before = useSkillCredentialPromptStore.getState().prompts
    drop('folder:a', ['other'])
    drop('folder:none', ['erp'])
    expect(useSkillCredentialPromptStore.getState().prompts).toBe(before)
    drop('folder:a', ['erp'])
    expect(useSkillCredentialPromptStore.getState().prompts).toEqual({ 'folder:a': ['crm'] })
    drop('folder:a', ['crm'])
    expect(useSkillCredentialPromptStore.getState().prompts).toEqual({})
  })
})

describe('skillsLackingCredentials', () => {
  const cred = (slot: string, filled: boolean | undefined, attachment: { credentialId: string; state: string } | null = null) =>
    ({ slot, type: 'oauth2_app', description: null, ...(filled === undefined ? {} : { filled }), attachment })
  const folder = {
    skills: [{ name: 'erp-orders', description: '', version: null, source: 'catalog', path: '', deliverable: true, issues: [], credentials: [cred('erp.example.com', false)] }],
    pluginCredentials: [
      { plugin: 'erp-suite', entryUuid: 'e-1', problem: null, credentials: [cred('erp.example.com', false), cred('mail.example.com', true), cred('held.example.com', false, { credentialId: 'c', state: 'account_unavailable' })] },
      { plugin: 'done', entryUuid: 'e-2', problem: null, credentials: [cred('a.example.com', true), cred('b.example.com', undefined)] }
    ]
  } as never

  it('resolves a plugin:<name> key from the agent’s plugin credentials, beside skill names, in the order named', () => {
    expect(skillsLackingCredentials(folder, [pluginSettleKey('erp-suite'), 'erp-orders'])).toEqual([
      { key: 'plugin:erp-suite', name: 'erp-suite', kind: 'plugin', missing: [cred('erp.example.com', false)] },
      { key: 'erp-orders', name: 'erp-orders', kind: 'skill', missing: [cred('erp.example.com', false)] }
    ])
  })

  it('drops a plugin whose slots are filled or not judged, one not delivered, and never reads a skill named like the key', () => {
    expect(skillsLackingCredentials(folder, [pluginSettleKey('done'), pluginSettleKey('gone'), 'erp-suite'])).toEqual([])
    expect(skillsLackingCredentials({ skills: [] } as never, [pluginSettleKey('erp-suite')])).toEqual([])
  })
})
