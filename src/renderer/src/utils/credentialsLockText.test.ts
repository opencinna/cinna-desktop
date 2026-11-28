import { describe, expect, it } from 'vitest'
import {
  agentCanFix,
  namesList,
  needsHelperUpdate,
  outsideCountNoun,
  outsideCountText,
  outsideItemText,
  outsideNoticeSentence,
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
    expect(outsideCountText([{ where: 'env' }])).toBe('1 value stays in credentials/.env outside the lock')
    expect(outsideCountText([{ where: 'env' }, { where: 'env' }, { where: 'env' }])).toBe('3 values stay in credentials/.env outside the lock')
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

  describe('Secret files (R2-D2)', () => {
    const file = (name: string, reason: Parameters<typeof outsideItemText>[0]['reason']) => ({ name, where: 'file' as const, reason })

    it('says why a file stays in credentials/', () => {
      expect(outsideItemText(file('signing.bin', 'too_large'))).toBe('`signing.bin` stays in credentials/: it is over 1 MiB')
      expect(outsideItemText(file('key.pem', 'symlink'))).toBe('`key.pem` stays in credentials/: it is a link, which Cinna never follows')
      expect(outsideItemText(file('big.p12', 'total_too_large'))).toBe('`big.p12` stays in credentials/: this agent’s secret files would pass 10 MB')
      expect(outsideItemText(file('my key.pem', 'invalid_filename'))).toBe('`my key.pem` stays in credentials/: Cinna can’t keep a file with this name')
      expect(outsideItemText(file('signing.pem', 'helper_outdated'))).toBe('`signing.pem` stays in credentials/: the credential helper is too old to serve files')
    })

    it('counts items once a file is among them; values alone keep their wording', () => {
      expect(outsideCountText([{ where: 'env' }, { where: 'file' }])).toBe('2 items stay outside the lock')
      expect(outsideCountText([{ where: 'file' }])).toBe('1 item stays outside the lock')
      expect(outsideCountNoun([{ where: 'env' }])).toBe('1 value')
      expect(outsideCountNoun([{ where: 'env' }, { where: 'env' }])).toBe('2 values')
      expect(outsideCountNoun([{ where: 'env' }, { where: 'file' }])).toBe('2 items')
      expect(outsideCountNoun([{ where: 'file' }])).toBe('1 item')
    })

    it('Tell the agent for a file it can fix; the old helper is the user’s to update', () => {
      for (const reason of ['too_large', 'total_too_large', 'invalid_filename', 'symlink'] as const) expect(agentCanFix(file('a.pem', reason))).toBe(true)
      expect(agentCanFix(file('a.pem', 'helper_outdated'))).toBe(false)
      expect(needsHelperUpdate([{ name: 'A', where: 'env', reason: 'undeclared' }, file('a.pem', 'helper_outdated')])).toBe(true)
      expect(needsHelperUpdate([file('a.pem', 'too_large')])).toBe(false)
    })

    it('each file message asks for what would let Cinna protect it, plainly and never for the content', () => {
      expect(tellAgentOutsideMessage(file('signing.bin', 'too_large'))).toBe(
        'Cinna could not protect signing.bin in credentials/: it is over 1 MiB, the most a secret file can hold. Please use a smaller file, and Cinna will move it under the Credentials Lock on its own. Never print or log its content.'
      )
      expect(tellAgentOutsideMessage(file('big.p12', 'total_too_large'))).toContain('Please use a smaller file or fewer files')
      expect(tellAgentOutsideMessage(file('my key.pem', 'invalid_filename'))).toContain('Please rename it to 1 to 128 letters, digits, dots, dashes or underscores')
      expect(tellAgentOutsideMessage(file('key.pem', 'symlink'))).toContain('Please put the file itself in credentials/ instead of a link')
      const mixed = tellAgentOutsideItemsMessage([{ name: 'FOO', where: 'env', reason: 'undeclared' }, file('signing.bin', 'too_large')])
      expect(mixed).toContain('Cinna could not protect these items in credentials/:\n- FOO: no credential slot declares it\n- signing.bin: it is over 1 MiB\n')
      for (const message of [mixed, tellAgentOutsideMessage(file('signing.bin', 'too_large'))]) expect(message).not.toContain('`')
    })

    it('the protected message names each file with credential_file_path', () => {
      expect(tellAgentProtectedMessage({ names: ['signing.pem'], files: ['signing.pem'] })).toBe(
        'Cinna moved signing.pem out of credentials/ into the Credentials Lock. Read signing.pem with credential_file_path("signing.pem"), never by a path in credentials/; do not write it back into files. When a value or a file is needed, ask me to enter it in Cinna.'
      )
      const mixed = tellAgentProtectedMessage({ names: ['VENDOR_API_TOKEN', 'signing.pem'], files: ['signing.pem'] })
      expect(mixed).toContain('Keep reading VENDOR_API_TOKEN through cinna_credentials.py, and read signing.pem with credential_file_path("signing.pem")')
      expect(mixed).not.toContain('`')
      // A service-account key moved from a file (no Secret file among them): credentials/, not credentials/.env.
      expect(tellAgentProtectedMessage({ names: ['sa.json'], files: [] })).toBe(
        'Cinna moved sa.json out of credentials/ into the Credentials Lock. Keep reading it through cinna_credentials.py, never by a path in credentials/; do not write it back into files. When a value or a file is needed, ask me to enter it in Cinna.'
      )
      expect(tellAgentProtectedMessage({ names: ['MAIL_PASSWORD', 'sa.json'], files: [] })).toMatch(/^Cinna moved MAIL_PASSWORD and sa\.json out of credentials\/ into/)
      // No files: the R2-D1 message, word for word.
      expect(tellAgentProtectedMessage({ names: ['A'], files: [] })).toBe(tellAgentProtectedMessage({ names: ['A'] }))
    })
  })

  it('the composer’s warning, as its tooltip: what is outside the lock and why, plainly, every item in the row’s words', () => {
    expect(outsideNoticeSentence([{ name: 'huge.bin', where: 'file', reason: 'too_large' }]))
      .toBe('huge.bin is outside the Credentials Lock: it is over 1 MiB, so it stays a plain file in credentials/.')
    expect(outsideNoticeSentence([{ name: 'FOO', where: 'env', reason: 'undeclared' }]))
      .toBe('FOO is outside the Credentials Lock: no credential slot declares it, so it stays in credentials/.env.')
    expect(outsideNoticeSentence([{ name: 'A', where: 'env', reason: 'undeclared' }, { name: 'B', where: 'env', reason: 'incomplete', slot: 'Mail' }]))
      .toBe('2 values are outside the Credentials Lock:\nA because no credential slot declares it, so it stays in credentials/.env\nB because its slot Mail is incomplete, so it stays in credentials/.env')
    expect(outsideNoticeSentence([{ name: 'a.pem', where: 'file', reason: 'symlink' }, { name: 'B', where: 'env', reason: 'undeclared' }])).not.toContain('`')
  })
})
