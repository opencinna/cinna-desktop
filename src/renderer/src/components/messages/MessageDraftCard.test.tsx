import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../stores/logger.store', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} })
}))

import { MessageDraftCard } from './MessageDraftCard'
import { useAuthStore } from '../../stores/auth.store'
import { useMessagesSupportStore } from '../../hooks/useMessages'
import { inboxWaitingCount } from '../../hooks/useInbox'
import type { MessageDraft, MessageDraftDetail } from '../../../../shared/messages'
import type { InboxSnapshot } from '../../../../shared/inbox'

const ann = { id: 'u-ann', email: 'ann@x.com', fullName: 'Ann Lee' }
const anna = { id: 'u-anna', email: 'anna@x.com', fullName: 'Anna Berg' }

const base: MessageDraftDetail = {
  id: 'd1', status: 'pending', source: 'agent', agent: { id: 'ag1', name: 'Researcher' }, sessionId: 'sess-1',
  sourceLabel: 'Researcher', to: 'Ann', recipient: ann, recipientState: 'resolved', replyTo: null,
  title: 'Weekly numbers', callTitle: 'Weekly numbers', summary: 'Here they are.', body: '## Numbers\nAll up.',
  files: [{ id: 'f1', name: 'report.csv', size: 2048, mimeType: 'text/csv' }, { id: 'f2', name: 'notes.txt', size: 5, mimeType: 'text/plain' }],
  edited: false, messageId: null, agentMessageId: null,
  createdAt: '2026-12-11T10:00:00Z', updatedAt: '2026-12-11T10:00:00Z', expiresAt: '2026-12-18T10:00:00Z', candidates: []
}

const draft = vi.fn()
const sendDraft = vi.fn()
const declineDraft = vi.fn()
const pickDraftRecipient = vi.fn()
const searchUsers = vi.fn()

function mount(props: Partial<React.ComponentProps<typeof MessageDraftCard>> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const view = render(
    <QueryClientProvider client={client}>
      <MessageDraftCard draftId="d1" {...props} />
    </QueryClientProvider>
  )
  return { ...view, client }
}

function level(value: number): void {
  useMessagesSupportStore.setState({ profileId: 'alice', support: { supported: value > 0, level: value } })
}

beforeEach(() => {
  draft.mockReset().mockResolvedValue({ ok: true, draft: base })
  sendDraft.mockReset().mockResolvedValue({ ok: true, draft: { ...base, status: 'sent', messageId: 'm1' } })
  declineDraft.mockReset().mockResolvedValue({ ok: true, draft: { ...base, status: 'declined' } })
  pickDraftRecipient.mockReset()
  searchUsers.mockReset().mockResolvedValue({ ok: true, people: [anna] })
  window.api = { messages: { draft, sendDraft, declineDraft, pickDraftRecipient, searchUsers } } as never
  useAuthStore.setState({ currentUser: { id: 'alice' } as never })
  level(2)
})

describe('a draft on core waiting for its owner', () => {
  it('shows who, what, the brief and the files with only the storage line; Send sends it as is and settles to one line', async () => {
    const onActed = vi.fn()
    mount({ onActed })
    const card = await screen.findByTestId('message-draft-card')
    expect(card.getAttribute('data-message-draft')).toBe('d1')
    expect(card.textContent).toContain('Researcher wants to send a message')
    expect(screen.getByTestId('message-recipient').textContent).toBe('Ann Lee (ann@x.com)')
    expect(screen.getByTestId('message-body').textContent).toBe('## Numbers\nAll up.')
    expect(screen.getAllByTestId('message-file').map((row) => row.textContent)).toEqual(['report.csv2 KB', 'notes.txt5 B'])
    expect(screen.getByTestId('message-storage-note')).toBeTruthy()
    expect(screen.queryByTestId('message-recipient-search')).toBeNull()
    await act(async () => fireEvent.click(screen.getByTestId('message-send')))
    expect(sendDraft).toHaveBeenCalledWith('d1', undefined)
    expect(onActed).toHaveBeenCalledTimes(1)
    expect((await screen.findByTestId('message-draft-status')).textContent).toBe('Sent to Ann Lee: Weekly numbers')
    expect(screen.queryByTestId('message-draft-card')).toBeNull()
  })

  it('sends Edit’s changes with the files removed by id', async () => {
    mount()
    await screen.findByTestId('message-draft-card')
    fireEvent.click(screen.getByTestId('message-edit'))
    fireEvent.change(screen.getByTestId('message-edit-title'), { target: { value: 'Numbers, edited' } })
    fireEvent.click(screen.getAllByTestId('message-file-remove')[0])
    await act(async () => fireEvent.click(screen.getByTestId('message-send')))
    expect(sendDraft).toHaveBeenCalledWith('d1', { title: 'Numbers, edited', removeFileIds: ['f1'] })
  })

  it('an ambiguous recipient: a picker with the candidates, the pick saved on core, Send held until then, and the picker kept', async () => {
    draft.mockResolvedValue({ ok: true, draft: { ...base, recipient: null, recipientState: 'ambiguous', candidates: [ann, anna] } })
    pickDraftRecipient.mockResolvedValue({ ok: true, draft: { ...base, recipient: anna, recipientState: 'resolved', updatedAt: '2026-12-11T11:00:00Z' } })
    mount()
    await screen.findByTestId('message-draft-card')
    expect(screen.getByTestId('message-recipient-note').textContent).toBe('More than one person matches “Ann”; pick one.')
    expect(screen.getByTestId('message-send').getAttribute('aria-disabled')).toBe('true')
    expect(screen.getAllByTestId('message-recipient-option').map((o) => o.textContent)).toEqual(['Ann Lee (ann@x.com)', 'Anna Berg (anna@x.com)'])
    await act(async () => fireEvent.click(screen.getAllByTestId('message-recipient-option')[1]))
    expect(pickDraftRecipient).toHaveBeenCalledWith('d1', 'u-anna')
    expect(screen.getByTestId('message-recipient').textContent).toBe('Anna Berg (anna@x.com)')
    // Nothing below moves after the pick: the note and the picker stay.
    expect(screen.getByTestId('message-recipient-note')).toBeTruthy()
    expect(screen.getByTestId('message-recipient-search')).toBeTruthy()
    await act(async () => fireEvent.click(screen.getByTestId('message-send')))
    expect(sendDraft).toHaveBeenCalledWith('d1', { recipientId: 'u-anna' })
  })

  it('holds Send and Don’t send, in place, while a recipient pick is being saved', async () => {
    draft.mockResolvedValue({ ok: true, draft: { ...base, recipient: null, recipientState: 'ambiguous', candidates: [ann, anna] } })
    let finish: (value: unknown) => void = () => {}
    pickDraftRecipient.mockReturnValue(new Promise((resolve) => { finish = resolve }))
    mount()
    await screen.findByTestId('message-draft-card')
    await act(async () => fireEvent.click(screen.getAllByTestId('message-recipient-option')[1]))
    expect(screen.getByTestId('message-send').getAttribute('aria-disabled')).toBe('true')
    expect(screen.getByTestId('message-cancel').getAttribute('aria-disabled')).toBe('true')
    expect(screen.getByTestId('message-send').getAttribute('aria-busy')).toBeNull()
    await act(async () => fireEvent.click(screen.getByTestId('message-send')))
    expect(sendDraft).not.toHaveBeenCalled()
    await act(async () => finish({ ok: true, draft: { ...base, recipient: anna, recipientState: 'resolved', updatedAt: '2026-12-11T11:00:00Z' } }))
    expect(screen.getByTestId('message-send').getAttribute('aria-disabled')).toBeNull()
    await act(async () => fireEvent.click(screen.getByTestId('message-send')))
    expect(sendDraft).toHaveBeenCalledWith('d1', { recipientId: 'u-anna' })
  })

  it('changed somewhere else: the sentence, the card and the edits stay, the base is core’s version now', async () => {
    sendDraft.mockResolvedValue({ ok: false, code: 'draft_changed', message: 'It was changed somewhere else. Your edits are kept; check them and send again.', draft: { ...base, title: 'Retitled on the web', summary: 'Summary from core' } })
    mount()
    await screen.findByTestId('message-draft-card')
    fireEvent.click(screen.getByTestId('message-edit'))
    fireEvent.change(screen.getByTestId('message-edit-title'), { target: { value: 'Mine' } })
    await act(async () => fireEvent.click(screen.getByTestId('message-send')))
    expect(screen.getByTestId('message-draft-card')).toBeTruthy()
    expect(screen.getByTestId('message-error').textContent).toBe('It was changed somewhere else. Your edits are kept; check them and send again.')
    // Edit stays open with what was typed; untouched fields show core's version.
    expect((screen.getByTestId('message-edit-title') as HTMLInputElement).value).toBe('Mine')
    expect((screen.getByTestId('message-edit-summary') as HTMLTextAreaElement).value).toBe('Summary from core')
    sendDraft.mockClear()
    sendDraft.mockResolvedValue({ ok: true, draft: { ...base, title: 'Mine', status: 'sent' } })
    await act(async () => fireEvent.click(screen.getByTestId('message-send')))
    expect(sendDraft).toHaveBeenCalledWith('d1', { title: 'Mine' })
  })

  it('answered elsewhere or expired: the settled line from the draft read again (with the sentence when expired)', async () => {
    declineDraft.mockResolvedValue({ ok: false, code: 'draft_not_pending', message: 'It was already answered somewhere else.', draft: { ...base, status: 'sent' } })
    const first = mount()
    await screen.findByTestId('message-draft-card')
    await act(async () => fireEvent.click(screen.getByTestId('message-cancel')))
    expect((await screen.findByTestId('message-draft-status')).textContent).toBe('Sent to Ann Lee: Weekly numbers')
    first.unmount()

    sendDraft.mockResolvedValue({ ok: false, code: 'draft_expired', message: 'This message expired after 7 days; nothing was sent.', draft: { ...base, status: 'expired' } })
    mount()
    await screen.findByTestId('message-draft-card')
    await act(async () => fireEvent.click(screen.getByTestId('message-send')))
    expect((await screen.findByTestId('message-draft-status')).textContent).toBe('Expired unsent: Weekly numbers')
    expect(screen.getByTestId('message-draft-note').textContent).toBe('This message expired after 7 days; nothing was sent.')
  })

  it('a refused or failed send keeps the card with the reason', async () => {
    sendDraft.mockResolvedValue({ ok: false, code: 'unreachable', message: 'Couldn’t reach Cinna; check the connection and send again.' })
    mount()
    await screen.findByTestId('message-draft-card')
    await act(async () => fireEvent.click(screen.getByTestId('message-send')))
    expect(screen.getByTestId('message-error').textContent).toBe('Couldn’t reach Cinna; check the connection and send again.')
    expect(screen.getByTestId('message-draft-card')).toBeTruthy()
  })

  it('a settled draft is one line, not the card', async () => {
    draft.mockResolvedValue({ ok: true, draft: { ...base, status: 'declined' } })
    mount()
    expect((await screen.findByTestId('message-draft-status')).textContent).toBe('Not sent: Weekly numbers')
    expect(screen.queryByTestId('message-draft-card')).toBeNull()
  })

  it('asks nothing and shows only the fallback on a step-1 core', async () => {
    level(1)
    mount({ fallback: <span data-testid="plain">Draft</span> })
    expect(screen.getByTestId('plain')).toBeTruthy()
    await act(async () => {})
    expect(draft).not.toHaveBeenCalled()
    expect(screen.queryByTestId('message-draft-card')).toBeNull()
  })
})

describe('inboxWaitingCount with drafts', () => {
  it('counts the pending drafts beside asks and messages', () => {
    const item = (id: string): MessageDraft => ({ ...base, id })
    const snapshot = { entries: [], unreadable: [], dispatch: [], userMessages: [], drafts: [item('a'), item('b')] } as unknown as InboxSnapshot
    expect(inboxWaitingCount(snapshot)).toBe(2)
    expect(inboxWaitingCount({ ...snapshot, drafts: undefined })).toBe(0)
  })
})
