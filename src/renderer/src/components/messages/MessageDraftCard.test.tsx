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

/** Files the app has no preview for: a row click saves them. */
const BINARY_FILES = [{ id: 'f1', name: 'bundle.zip', size: 2048, mimeType: 'application/zip' }, { id: 'f2', name: 'data.bin', size: 5, mimeType: 'application/octet-stream' }]

const openMessageFilePreview = vi.fn()
vi.mock('../../stores/filePreview.store', () => ({
  useFilePreviewStore: { getState: () => ({ openMessageFilePreview }) }
}))

const draft = vi.fn()
const sendDraft = vi.fn()
const declineDraft = vi.fn()
const pickDraftRecipient = vi.fn()
const searchUsers = vi.fn()
const saveDraftFile = vi.fn()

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
  saveDraftFile.mockReset().mockResolvedValue({ ok: true, saved: true })
  openMessageFilePreview.mockReset().mockResolvedValue(undefined)
  window.api = { messages: { draft, sendDraft, declineDraft, pickDraftRecipient, searchUsers, saveDraftFile } } as never
  useAuthStore.setState({ currentUser: { id: 'alice' } as never })
  level(2)
})


/** A step behind Send's chevron (Edit, Revert, Don't send): its menu opened first when it is closed. */
function menuItem(id: string): HTMLElement {
  if (!screen.queryByTestId(id)) fireEvent.click(screen.getByTestId('message-more-actions'))
  return screen.getByTestId(id)
}

/** Click a menu step and let what it starts settle (the menu is opened outside `act`, which would defer its render). */
async function clickMenuItem(id: string): Promise<void> {
  const item = menuItem(id)
  await act(async () => fireEvent.click(item))
}

describe('a draft on core waiting for its owner', () => {
  it('shows who, what, the brief and the files with only the storage line; Send sends it as is and settles to one line', async () => {
    const onActed = vi.fn()
    mount({ onActed })
    const card = await screen.findByTestId('message-draft-card')
    expect(card.getAttribute('data-message-draft')).toBe('d1')
    expect(card.textContent).toContain('Researcher wants to send a message')
    expect(screen.getByTestId('message-recipient').textContent).toBe('Ann Lee ann@x.com')
    expect(screen.getByTestId('message-body').textContent).toBe('## Numbers\nAll up.')
    expect(screen.getAllByTestId('message-file').map((row) => row.textContent)).toEqual(['report.csv2 KB', 'notes.txt5 B'])
    expect(screen.getByTestId('message-storage-note')).toBeTruthy()
    expect(screen.queryByTestId('message-recipient-search')).toBeNull()
    await act(async () => fireEvent.click(screen.getByTestId('message-send')))
    expect(sendDraft).toHaveBeenCalledWith('d1', undefined)
    expect(onActed).toHaveBeenCalledTimes(1)
    expect((await screen.findByTestId('message-draft-status')).textContent).toBe('Sent to Ann Lee <ann@x.com>: Weekly numbers')
    expect(screen.queryByTestId('message-draft-card')).toBeNull()
  })

  it('saves a file with no preview from its row, one at a time, while the card stays answerable; a failure names the file under the buttons', async () => {
    draft.mockResolvedValue({ ok: true, draft: { ...base, files: BINARY_FILES } })
    let finish: (value: unknown) => void = () => {}
    saveDraftFile.mockReturnValue(new Promise((resolve) => { finish = resolve }))
    mount({ compact: true })
    await screen.findByTestId('message-draft-card')
    const [open, other] = screen.getAllByTestId('message-draft-file-open')
    expect(open.getAttribute('title')).toBe('Save bundle.zip')
    expect(open.getAttribute('aria-label')).toBe('Save bundle.zip')
    const width = open.innerHTML.length
    fireEvent.click(open)
    fireEvent.click(other)
    fireEvent.click(open)
    expect(saveDraftFile).toHaveBeenCalledTimes(1)
    expect(open.contains(screen.getByTestId('message-file-busy'))).toBe(true)
    expect(saveDraftFile).toHaveBeenCalledWith({ draftId: 'd1', fileId: 'f1', name: 'bundle.zip' })
    expect(openMessageFilePreview).not.toHaveBeenCalled()
    for (const id of ['message-send', 'message-cancel', 'message-edit']) expect((id === 'message-send' ? screen.getByTestId(id) : menuItem(id)).getAttribute('aria-disabled')).toBeNull()
    await act(async () => finish({ ok: false, message: 'That file is larger than Cinna allows.' }))
    expect(screen.queryByTestId('message-file-busy')).toBeNull()
    expect(open.innerHTML.length).toBe(width)
    const failed = screen.getByTestId('message-file-error')
    expect(failed.textContent).toBe('bundle.zip: That file is larger than Cinna allows.')
    expect(screen.getByTestId('message-send').compareDocumentPosition(failed) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.queryByTestId('message-error')).toBeNull()
    expect(screen.getByTestId('message-draft-card')).toBeTruthy()
  })

  it('previews a file the app can show from its row, through the draft’s file preview', async () => {
    mount()
    await screen.findByTestId('message-draft-card')
    const [csv] = screen.getAllByTestId('message-draft-file-open')
    expect(csv.getAttribute('aria-label')).toBe('Preview report.csv')
    expect(csv.getAttribute('title')).toBe('Preview report.csv')
    await act(async () => fireEvent.click(csv))
    expect(openMessageFilePreview).toHaveBeenCalledWith({ holder: 'draft', id: 'd1', fileId: 'f1', filename: 'report.csv', mimeType: 'text/csv' }, 'csv')
    expect(saveDraftFile).not.toHaveBeenCalled()
  })

  it('downloads any file from its right-click menu', async () => {
    mount()
    await screen.findByTestId('message-draft-card')
    const [csv] = screen.getAllByTestId('message-draft-file-open')
    fireEvent.contextMenu(csv)
    const item = await screen.findByTestId('message-file-download')
    expect(item.textContent).toBe('Download')
    await act(async () => fireEvent.click(item))
    expect(saveDraftFile).toHaveBeenCalledWith({ draftId: 'd1', fileId: 'f1', name: 'report.csv' })
    expect(openMessageFilePreview).not.toHaveBeenCalled()
    expect(screen.queryByTestId('message-file-download')).toBeNull()
  })

  it.each([
    ['Send', ['message-send']],
    ['Don’t send', ['message-cancel']],
    ['Revert', ['message-edit', 'message-revert']],
    ['removing a file', ['message-edit', 'message-file-remove']]
  ])('drops the file’s error on %s', async (_name, clicks) => {
    draft.mockResolvedValue({ ok: true, draft: { ...base, files: BINARY_FILES } })
    saveDraftFile.mockResolvedValue({ ok: false, message: 'No.' })
    // A refused answer keeps the card on screen, so the error would still be there to see.
    sendDraft.mockResolvedValue({ ok: false, code: 'unreachable', message: 'Not now.' })
    declineDraft.mockResolvedValue({ ok: false, code: 'unreachable', message: 'Not now.' })
    mount()
    await screen.findByTestId('message-draft-card')
    await act(async () => fireEvent.click(screen.getAllByTestId('message-draft-file-open')[0]))
    expect(screen.getByTestId('message-file-error')).toBeTruthy()
    for (const id of clicks) {
      if (id === 'message-send' || id === 'message-file-remove') await act(async () => fireEvent.click(screen.getAllByTestId(id)[0]))
      else await clickMenuItem(id)
    }
    expect(screen.getByTestId('message-draft-card')).toBeTruthy()
    expect(screen.queryByTestId('message-file-error')).toBeNull()
  })

  it('sends Edit’s changes with the files removed by id', async () => {
    mount()
    await screen.findByTestId('message-draft-card')
    fireEvent.click(menuItem('message-edit'))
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
    expect(screen.getAllByTestId('message-recipient-option').map((o) => o.textContent)).toEqual(['Ann Lee ann@x.com', 'Anna Berg anna@x.com'])
    await act(async () => fireEvent.click(screen.getAllByTestId('message-recipient-option')[1]))
    expect(pickDraftRecipient).toHaveBeenCalledWith('d1', 'u-anna')
    expect(screen.getByTestId('message-recipient').textContent).toBe('Anna Berg anna@x.com')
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
    expect(menuItem('message-cancel').getAttribute('aria-disabled')).toBe('true')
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
    fireEvent.click(menuItem('message-edit'))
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
    await clickMenuItem('message-cancel')
    expect((await screen.findByTestId('message-draft-status')).textContent).toBe('Sent to Ann Lee <ann@x.com>: Weekly numbers')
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
