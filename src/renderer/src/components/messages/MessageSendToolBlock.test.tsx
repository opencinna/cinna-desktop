import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../stores/logger.store', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} })
}))

const openAgentFile = vi.fn()
vi.mock('../../stores/filePreview.store', async (actual) => ({
  ...(await actual<typeof import('../../stores/filePreview.store')>()),
  useFilePreviewStore: { getState: () => ({ openAgentFile }) }
}))

import { MessageSendToolBlock } from './MessageSendToolBlock'
import { useAuthStore } from '../../stores/auth.store'
import { SPLIT_PRIMARY_CHEVRON, SPLIT_PRIMARY_MAIN } from '../ui/buttonClasses'
import type { MessageApprovalSummary } from '../../../../shared/messages'

const ann = { id: 'u-ann', email: 'ann@x.com', fullName: 'Ann Lee' }
const anna = { id: 'u-anna', email: 'anna@x.com', fullName: 'Anna Berg' }
const summary: MessageApprovalSummary = {
  requestId: 'msg_tc1', chatId: 'chat-1', toolCallId: 'tc1', agentId: 'folder:a', agentName: 'Analyst',
  to: 'Ann', recipient: ann, candidates: [], recipientNote: null,
  title: 'Q3 handover', summary: 'Please take over.', body: '## Goal\nFinish Q3.',
  files: [{ path: 'reports/q3.md', size: 2048, absPath: '/agents/analyst/reports/q3.md' }, { path: 'notes.txt', size: 5, absPath: '/agents/analyst/notes.txt' }, { path: 'out/bundle.zip', size: 9, absPath: '/agents/analyst/out/bundle.zip' }], replyTo: null, busy: false, error: null
}

const approvals = vi.fn()
const answerApproval = vi.fn()
const searchUsers = vi.fn()
const authorize = vi.fn()
const download = vi.fn()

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
  openAgentFile.mockReset().mockResolvedValue(undefined)
  authorize.mockReset().mockResolvedValue({ success: true, approved: true })
  download.mockReset().mockResolvedValue({ success: true })
  window.api = { messages: { approvals, answerApproval, searchUsers }, agentFiles: { authorize, download } } as never
  useAuthStore.setState({ currentUser: { id: 'alice' } as never })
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

describe('an agent’s messages_send in the transcript', () => {
  it('waits on a card showing who, what, the brief in full and the files; Send answers it as is', async () => {
    mount()
    expect(await screen.findByTestId('message-approval-card')).toBeTruthy()
    expect(screen.getByTestId('message-recipient').textContent).toBe('Ann Lee (ann@x.com)')
    expect(screen.getByTestId('message-body').textContent).toBe('## Goal\nFinish Q3.')
    expect(screen.getAllByTestId('message-file').map((row) => row.textContent)).toEqual(['reports/q3.md2 KB', 'notes.txt5 B', 'out/bundle.zip9 B'])
    await act(async () => fireEvent.click(screen.getByTestId('message-send')))
    expect(answerApproval).toHaveBeenCalledWith({ requestId: 'msg_tc1', action: 'send', edits: undefined })
  })

  it('sends Edit’s changes and the files kept', async () => {
    mount()
    await screen.findByTestId('message-approval-card')
    fireEvent.click(menuItem('message-edit'))
    fireEvent.change(screen.getByTestId('message-edit-title'), { target: { value: 'Q3, edited' } })
    expect(screen.getByTestId(`msg_tc1-title-count`).textContent).toBe('10/200')
    fireEvent.click(screen.getAllByTestId('message-file-remove')[0])
    await act(async () => fireEvent.click(screen.getByTestId('message-send')))
    expect(answerApproval).toHaveBeenCalledWith({ requestId: 'msg_tc1', action: 'send', edits: { title: 'Q3, edited', files: ['notes.txt', 'out/bundle.zip'] } })
  })

  it('Edit names the decline Don’t send, adds Revert, and hides the picker behind Change for a resolved recipient', async () => {
    mount()
    await screen.findByTestId('message-approval-card')
    expect(menuItem('message-cancel').textContent).toBe("Don't send")
    // Revert is offered only while editing.
    expect(screen.queryByTestId('message-revert')).toBeNull()
    fireEvent.click(menuItem('message-edit'))
    expect(screen.queryByTestId('message-edit')).toBeNull()
    expect(menuItem('message-cancel').textContent).toBe("Don't send")
    expect(screen.getByTestId('message-revert')).toBeTruthy()
    expect(screen.getByTestId('message-edit').getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(screen.getByTestId('message-more-actions'))
    expect(screen.queryByTestId('message-cancel')).toBeNull()
    expect(screen.queryByTestId('message-recipient-search')).toBeNull()
    fireEvent.change(screen.getByTestId('message-edit-title'), { target: { value: 'Changed' } })
    fireEvent.click(screen.getByTestId('message-recipient-change'))
    expect(screen.getByTestId('message-recipient-search')).toBeTruthy()
    fireEvent.click(menuItem('message-revert'))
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

  it('previews a file the app can show from the agent’s folder, by the absolute path main resolved', async () => {
    mount()
    await screen.findByTestId('message-approval-card')
    const [q3] = screen.getAllByTestId('message-draft-file-open')
    expect(q3.getAttribute('aria-label')).toBe('Preview reports/q3.md')
    await act(async () => fireEvent.click(q3))
    expect(openAgentFile).toHaveBeenCalledWith('folder:a', { text: 'reports/q3.md', path: '/agents/analyst/reports/q3.md', displayPath: 'reports/q3.md', kind: 'file', inside: true })
    expect(download).not.toHaveBeenCalled()
  })

  it('saves a file with no preview from its row, through the agent-file download', async () => {
    mount()
    await screen.findByTestId('message-approval-card')
    const zip = screen.getAllByTestId('message-draft-file-open')[2]
    expect(zip.getAttribute('aria-label')).toBe('Save out/bundle.zip')
    await act(async () => fireEvent.click(zip))
    expect(authorize).toHaveBeenCalledWith({ agentId: 'folder:a', path: '/agents/analyst/out/bundle.zip', purpose: 'read' })
    expect(download).toHaveBeenCalledWith({ agentId: 'folder:a', path: '/agents/analyst/out/bundle.zip' })
    expect(openAgentFile).not.toHaveBeenCalled()
  })

  it('downloads a previewable file from its right-click menu, and a refused download is a line under the buttons', async () => {
    download.mockResolvedValue({ success: false, code: 'not_found', error: 'The file is gone.' })
    mount()
    await screen.findByTestId('message-approval-card')
    fireEvent.contextMenu(screen.getAllByTestId('message-draft-file-open')[0])
    await act(async () => fireEvent.click(await screen.findByTestId('message-file-download')))
    expect(download).toHaveBeenCalledWith({ agentId: 'folder:a', path: '/agents/analyst/reports/q3.md' })
    expect(openAgentFile).not.toHaveBeenCalled()
    expect(screen.getByTestId('message-file-error').textContent).toBe('reports/q3.md: The file is gone.')
    expect(screen.getByTestId('message-approval-card')).toBeTruthy()
  })

  it('draws one primary split button: Send, and a chevron whose menu holds Edit, Revert, then Don’t send', async () => {
    mount()
    await screen.findByTestId('message-approval-card')
    expect(screen.getByTestId('message-send').className).toBe(SPLIT_PRIMARY_MAIN)
    const chevron = screen.getByTestId('message-more-actions')
    expect(chevron.className).toBe(SPLIT_PRIMARY_CHEVRON)
    expect(chevron.getAttribute('aria-label')).toBe('More actions')
    expect(chevron.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(menuItem('message-edit'))
    fireEvent.click(chevron)
    expect(chevron.getAttribute('aria-expanded')).toBe('true')
    const menu = screen.getByRole('menu', { name: 'Message actions' })
    expect([...menu.children].map((child) => child.getAttribute('data-testid') ?? child.getAttribute('role'))).toEqual(['message-edit', 'message-revert', 'separator', 'message-cancel'])
    expect(screen.getByTestId('message-edit').getAttribute('aria-pressed')).toBe('true')
  })

  it('refuses the menu’s steps while a send runs, and spins the chevron while Don’t send runs', async () => {
    let finish: (value: unknown) => void = () => {}
    answerApproval.mockReturnValue(new Promise((resolve) => { finish = resolve }))
    mount()
    await screen.findByTestId('message-approval-card')
    await clickMenuItem('message-cancel')
    expect(screen.getByTestId('message-more-actions').getAttribute('aria-busy')).toBe('true')
    expect(screen.getByTestId('message-send').getAttribute('aria-disabled')).toBe('true')
    for (const id of ['message-edit', 'message-cancel']) expect(menuItem(id).getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(screen.getByTestId('message-edit'))
    expect(screen.queryByTestId('message-edit-title')).toBeNull()
    expect(answerApproval).toHaveBeenCalledTimes(1)
    await act(async () => finish({ ok: false, code: 'send_failed', message: 'Not now.' }))
    expect(screen.getByTestId('message-more-actions').getAttribute('aria-busy')).toBeNull()
  })
})
