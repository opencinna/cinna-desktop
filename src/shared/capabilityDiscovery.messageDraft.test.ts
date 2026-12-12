import { describe, expect, it } from 'vitest'
import { cinnaNoticeOf, cinnaNoticeOfSystemNotice } from './capabilityDiscovery'

const part = (notice: unknown): unknown[] => [{ kind: 'cinna_notice', text: '', notice }]

describe('cinnaNoticeOf — message_draft', () => {
  it('reads a decided draft’s notice, with its message id when it has one', () => {
    // Mutation: drop the message_draft branch → null.
    expect(cinnaNoticeOf(part({ kind: 'message_draft', draftId: 'd-1', state: 'sent', title: 'Q3', messageId: 'm-1' })))
      .toEqual({ kind: 'message_draft', draftId: 'd-1', state: 'sent', title: 'Q3', messageId: 'm-1' })
    expect(cinnaNoticeOf(part({ kind: 'message_draft', draftId: 'd-1', state: 'declined', title: 'Q3', messageId: null })))
      .toEqual({ kind: 'message_draft', draftId: 'd-1', state: 'declined', title: 'Q3' })
    expect(cinnaNoticeOf(part({ kind: 'message_draft', draftId: 'd-1', state: 'expired', title: 'Q3' })))
      .toEqual({ kind: 'message_draft', draftId: 'd-1', state: 'expired', title: 'Q3' })
  })

  it.each([
    ['a pending state', { kind: 'message_draft', draftId: 'd-1', state: 'pending', title: 'Q3' }],
    ['no draft id', { kind: 'message_draft', state: 'sent', title: 'Q3' }],
    ['no title', { kind: 'message_draft', draftId: 'd-1', state: 'sent' }]
  ])('refuses %s', (_name, notice) => {
    expect(cinnaNoticeOf(part(notice))).toBeNull()
  })

  it('reads core’s snake_case `cinna.system_notice` into the same notice', () => {
    expect(cinnaNoticeOfSystemNotice({ kind: 'message_draft', draft_id: 'd-1', state: 'sent', title: 'Q3', message_id: 'm-1' }))
      .toEqual({ kind: 'message_draft', draftId: 'd-1', state: 'sent', title: 'Q3', messageId: 'm-1' })
    expect(cinnaNoticeOfSystemNotice({ kind: 'message_draft', draft_id: 'd-1', state: 'expired', title: 'Q3', message_id: null }))
      .toEqual({ kind: 'message_draft', draftId: 'd-1', state: 'expired', title: 'Q3' })
    // A capability proposal's notice is the desktop's own; core's copy of it is not read here.
    expect(cinnaNoticeOfSystemNotice({ kind: 'capability_proposal', proposal_id: 'p', state: 'ready', title: 'X' })).toBeNull()
    expect(cinnaNoticeOfSystemNotice('message_draft')).toBeNull()
  })
})
