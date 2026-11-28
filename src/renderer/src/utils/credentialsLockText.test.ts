import { describe, expect, it } from 'vitest'
import {
  agentCanFix,
  namesList,
  outsideCountText,
  outsideItemText,
  tellAgentOutsideItemsMessage,
  tellAgentOutsideMessage,
  tellAgentProtectedMessage
} from './credentialsLockText'

/** Credentials Lock round 2's sentences and Tell agent's messages: names only, never a value. */
describe('credentialsLockText', () => {
  it('lists names plainly (a chat title shows backticks raw)', () => {
    expect(namesList(['A'])).toBe('A')
    expect(namesList(['A', 'B'])).toBe('A and B')
    expect(namesList(['A', 'B', 'C'])).toBe('A, B and C')
  })

  it('says why each item stays outside the lock', () => {
    expect(outsideItemText({ name: 'FOO', where: 'env', reason: 'undeclared' })).toBe('`FOO` stays in credentials/.env: no credential slot declares it')
    expect(outsideItemText({ name: 'MAIL_HOST', where: 'env', reason: 'incomplete', slot: 'Mail' })).toBe('`MAIL_HOST` stays in credentials/.env: its slot Mail is incomplete')
    expect(outsideItemText({ name: 'MAIL_HOST', where: 'env', reason: 'incomplete' })).toBe('`MAIL_HOST` stays in credentials/.env: its credential slot is incomplete')
    expect(outsideItemText({ name: 'V_EXTRA', where: 'env', reason: 'unknown_field', slot: 'Vendor', unknownFields: ['V_EXTRA', 'V_MORE'] }))
      .toBe('`V_EXTRA` stays in credentials/.env: Vendor cannot keep V_EXTRA, V_MORE')
    expect(outsideItemText({ name: 'GH_TOKEN', where: 'env', reason: 'already_attached', slot: 'GitHub' })).toBe('`GH_TOKEN` stays in credentials/.env: GitHub already has a credential in Cinna')
    expect(outsideItemText({ name: 'G_TOKEN', where: 'env', reason: 'unsupported_type' })).toBe('`G_TOKEN` stays in credentials/.env: this credential type is not stored locally')
    expect(outsideItemText({ name: 'FOO', where: 'env', reason: 'protect_failed', slot: 'Vendor' })).toBe('`FOO` stays in credentials/.env: Cinna could not move it into the lock')
    expect(outsideCountText(1)).toBe('1 value stays in credentials/.env outside the lock')
    expect(outsideCountText(3)).toBe('3 values stay in credentials/.env outside the lock')
  })

  it('offers Tell the agent only for what the agent can fix', () => {
    expect(agentCanFix({ name: 'A', where: 'env', reason: 'undeclared' })).toBe(true)
    expect(agentCanFix({ name: 'A', where: 'env', reason: 'incomplete' })).toBe(true)
    expect(agentCanFix({ name: 'A', where: 'env', reason: 'unknown_field' })).toBe(true)
    expect(agentCanFix({ name: 'A', where: 'env', reason: 'already_attached' })).toBe(false)
    expect(agentCanFix({ name: 'A', where: 'env', reason: 'unsupported_type' })).toBe(false)
    expect(agentCanFix({ name: 'A', where: 'env', reason: 'protect_failed' })).toBe(false)
  })

  it('the undeclared message asks for a slot, and never for the value', () => {
    expect(tellAgentOutsideMessage({ name: 'FOO', where: 'env', reason: 'undeclared' })).toBe(
      'Cinna could not protect FOO in credentials/.env: no credential slot in cinna-agent.json declares it. Please declare a credential slot for it, and Cinna will move it under the Credentials Lock on its own. Never print or log the value.'
    )
  })

  it('the incomplete and unknown-field messages name the slot and what is wrong', () => {
    const incomplete = tellAgentOutsideMessage({ name: 'MAIL_HOST', where: 'env', reason: 'incomplete' })
    expect(incomplete).toContain('Cinna could not protect MAIL_HOST in credentials/.env')
    expect(incomplete).toContain('is incomplete')
    expect(incomplete).toContain('Finish setup')
    expect(incomplete).toMatch(/Never print or log the value\.$/)
    const unknown = tellAgentOutsideMessage({ name: 'V_EXTRA', where: 'env', reason: 'unknown_field', slot: 'Vendor', unknownFields: ['V_EXTRA'] })
    expect(unknown).toContain('its credential slot Vendor')
    expect(unknown).toContain('cannot keep V_EXTRA.')
    expect(unknown).not.toContain('`')
  })

  it('several items: one message listing the ones the agent can fix', () => {
    const message = tellAgentOutsideItemsMessage([
      { name: 'FOO', where: 'env', reason: 'undeclared' },
      { name: 'GH_TOKEN', where: 'env', reason: 'already_attached', slot: 'GitHub' },
      { name: 'BAR', where: 'env', reason: 'undeclared' }
    ])
    expect(message).toContain('- FOO: no credential slot declares it\n- BAR: no credential slot declares it')
    expect(message).not.toContain('`')
    expect(message).not.toContain('GH_TOKEN')
    // One fixable among others: its own message.
    expect(tellAgentOutsideItemsMessage([{ name: 'FOO', where: 'env', reason: 'undeclared' }, { name: 'G', where: 'env', reason: 'unsupported_type' }]))
      .toBe(tellAgentOutsideMessage({ name: 'FOO', where: 'env', reason: 'undeclared' }))
  })

  it('the protected message says where they went and how to read them', () => {
    expect(tellAgentProtectedMessage({ names: ['A', 'B'] })).toBe(
      'Cinna moved A and B out of credentials/.env into the Credentials Lock. Keep reading them through cinna_credentials.py; do not write them back into files. When a value is needed, ask me to enter it in Cinna (Finish setup).'
    )
    expect(tellAgentProtectedMessage({ names: ['A'] })).toContain('Keep reading it through')
  })
})
