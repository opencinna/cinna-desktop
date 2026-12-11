import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../stores/logger.store', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} })
}))

import { MessageSendToolBlock } from './MessageSendToolBlock'
import { useAuthStore } from '../../stores/auth.store'
import type { MessageApprovalSummary } from '../../../../shared/messages'

const ann = { id: 'u-ann', email: 'ann@x.com', fullName: 'Ann Lee' }
const anna = { id: 'u-anna', email: 'anna@x.com', fullName: 'Anna Berg' }
const summary: MessageApprovalSummary = {
  requestId: 'msg_tc1', chatId: 'chat-1', toolCallId: 'tc1', agentId: 'folder:a', agentName: 'Analyst',
  to: 'Ann', recipient: ann, candidates: [], recipientNote: null,
  title: 'Q3 handover', summary: 'Please take over.', body: '## Goal\nFinish Q3.',
  files: [{ path: 'reports/q3.md', size: 2048 }, { path: 'notes.txt', size: 5 }], replyTo: null, busy: false, error: null
}

const approvals = vi.fn()
const answerApproval = vi.fn()
const searchUsers = vi.fn()

function mount(props: Partial<React.ComponentProps<typeof MessageSendToolBlock>> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <MessageSendToolBlock chatId="chat-1" toolCallId="tc1" input={{ title: 'Q3 handover' }} status="pending" {...props} />
    </QueryClientProvider>
  )
}

beforeEach(() => {
  approvals.mockReset().mockResolvedValue([summary])
  answerApproval.mockReset().mockResolvedValue({ ok: true, status: 'sent', message: 'Sent to Ann Lee (ann@x.com).' })
  searchUsers.mockReset().mockResolvedValue({ ok: true, people: [anna] })
  window.api = { messages: { approvals, answerApproval, searchUsers } } as never
  useAuthStore.setState({ currentUser: { id: 'alice' } as never })
})

describe('an agent’s messages_send in the transcript', () => {
  it('waits on a card showing who, what, the brief in full and the files; Send answers it as is', async () => {
    mount()
    expect(await screen.findByTestId('message-approval-card')).toBeTruthy()
    expect(screen.getByTestId('message-recipient').textContent).toBe('Ann Lee (ann@x.com)')
    expect(screen.getByTestId('message-body').textContent).toBe('## Goal\nFinish Q3.')
    expect(screen.getAllByTestId('message-file').map((row) => row.textContent)).toEqual(['reports/q3.md2 KB', 'notes.txt5 B'])
    await act(async () => fireEvent.click(screen.getByTestId('message-send')))
    expect(answerApproval).toHaveBeenCalledWith({ requestId: 'msg_tc1', action: 'send', edits: undefined })
  })

  it('sends Edit’s changes and the files kept', async () => {
    mount()
    await screen.findByTestId('message-approval-card')
    fireEvent.click(screen.getByTestId('message-edit'))
    fireEvent.change(screen.getByTestId('message-edit-title'), { target: { value: 'Q3, edited' } })
    expect(screen.getByTestId(`msg_tc1-title-count`).textContent).toBe('10/200')
    fireEvent.click(screen.getAllByTestId('message-file-remove')[0])
    await act(async () => fireEvent.click(screen.getByTestId('message-send')))
    expect(answerApproval).toHaveBeenCalledWith({ requestId: 'msg_tc1', action: 'send', edits: { title: 'Q3, edited', files: ['notes.txt'] } })
  })

  it('Edit names the decline Don’t send, adds Revert, and hides the picker behind Change for a resolved recipient', async () => {
    mount()
    await screen.findByTestId('message-approval-card')
    expect(screen.getByTestId('message-cancel').textContent).toMatch(/^Don't send/)
    expect(screen.queryByTestId('message-revert')).toBeNull()
    fireEvent.click(screen.getByTestId('message-edit'))
    expect(screen.getByTestId('message-cancel').textContent).toMatch(/^Don't send/)
    expect(screen.queryByTestId('message-recipient-search')).toBeNull()
    fireEvent.change(screen.getByTestId('message-edit-title'), { target: { value: 'Changed' } })
    fireEvent.click(screen.getByTestId('message-recipient-change'))
    expect(screen.getByTestId('message-recipient-search')).toBeTruthy()
    fireEvent.click(screen.getByTestId('message-revert'))
    expect(screen.queryByTestId('message-edit-title')).toBeNull()
    expect(screen.queryByTestId('message-recipient-search')).toBeNull()
    expect(screen.getByTestId('message-title').textContent).toBe('Q3 handover')
  })

  it('holds Send until someone is picked, and sends to the one picked', async () => {
    approvals.mockResolvedValue([{ ...summary, recipient: null, candidates: [ann, anna], recipientNote: 'More than one person matches “Ann”; pick one.' }])
    mount()
    await screen.findByTestId('message-approval-card')
    expect(screen.getByTestId('message-send').getAttribute('aria-disabled')).toBe('true')
    await act(async () => fireEvent.click(screen.getByTestId('message-send')))
    expect(answerApproval).not.toHaveBeenCalled()
    fireEvent.click(screen.getAllByTestId('message-recipient-option')[1])
    expect(screen.getByTestId('message-recipient').textContent).toBe('Anna Berg (anna@x.com)')
    await act(async () => fireEvent.click(screen.getByTestId('message-send')))
    expect(answerApproval).toHaveBeenCalledWith({ requestId: 'msg_tc1', action: 'send', edits: { recipient: anna } })
  })

  it('keeps the card open with the reason when the send is refused', async () => {
    answerApproval.mockResolvedValue({ ok: false, code: 'send_failed', message: 'Too many messages this hour; try again in 10 minutes.' })
    mount()
    await screen.findByTestId('message-approval-card')
    await act(async () => fireEvent.click(screen.getByTestId('message-send')))
    expect(screen.getByTestId('message-error').textContent).toBe('Too many messages this hour; try again in 10 minutes.')
    expect(screen.getByTestId('message-approval-card')).toBeTruthy()
  })

  it('shows one line once settled: sent, cancelled or failed', () => {
    const { rerender, container } = mount({ status: 'done', result: JSON.stringify({ status: 'sent', message: 'Sent to Ann Lee (ann@x.com).' }) })
    expect(container.querySelector('[data-message-tool="sent"]')?.textContent).toBe('Sent to Ann Lee (ann@x.com).')
    const client = new QueryClient()
    rerender(<QueryClientProvider client={client}><MessageSendToolBlock chatId="chat-1" toolCallId="tc1" input={{}} status="done" result={{ status: 'declined', message: 'x' }} /></QueryClientProvider>)
    expect(container.querySelector('[data-message-tool="declined"]')?.textContent).toBe('Not sent — you cancelled')
    rerender(<QueryClientProvider client={client}><MessageSendToolBlock chatId="chat-1" toolCallId="tc1" input={{}} status="done" result={{ status: 'failed', message: 'Nobody approved the message in time; nothing was sent.' }} /></QueryClientProvider>)
    expect(container.querySelector('[data-message-tool="failed"]')?.textContent).toBe('Not sent — Nobody approved the message in time; nothing was sent.')
  })
})
