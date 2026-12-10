vi.hoisted(() => { Object.assign(window, { api: { app: { setTheme: async () => {} } } }) })
import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { MessagePart } from '../../../../shared/messageParts'
import { useChatStore } from '../../stores/chat.store'
import { useUIStore } from '../../stores/ui.store'
import { MessageStream } from './MessageStream'

const data = vi.hoisted(() => ({ messages: [] as unknown[] }))
vi.mock('../../hooks/useChat', () => ({ useChatDetail: () => ({ data: { messages: data.messages } }) }))
vi.mock('../../hooks/useAgents', () => ({ useAgents: () => ({ data: [] }) }))
vi.mock('../../hooks/useAgentRequests', () => ({ useAgentRequests: () => ({ isPending: () => false }) }))
vi.mock('../../hooks/useStickToBottom', () => ({ useStickToBottom: () => ({ containerRef: { current: null }, contentRef: { current: null }, pinned: true, scrollToBottom: () => {} }) }))
vi.mock('./MessageMetaFooter', () => ({ MessageMetaFooter: () => null }))
vi.mock('./transcriptAnchor', () => ({ holdCollapseAnchor: () => () => {}, keepAnchor: () => () => {} }))
vi.mock('./QueuedMessages', () => ({
  QueuedMessages: () => null,
  useQueuedMessages: () => ({ chatId: 'chat', bubbles: [], holdsSent: false, handsOver: () => false, cancel: () => {} })
}))

const command = 'uv run scripts/check_gmail.py'
const cwd = '/work/mcp-connector-tester'

/** A Codex command as the ACP driver stores it: call, ask, decision, output. */
function codexTurn(decision?: string): MessagePart[] {
  return [
    { kind: 'tool', toolId: 'exec-1', toolName: command, toolInput: { command, cwd }, text: `${command}: ${command}` },
    {
      kind: 'tool',
      toolId: 'per_acp_1',
      toolName: 'cinna_permission_request',
      toolInput: {
        action: 'codex:execute',
        resources: [JSON.stringify({ rawInput: { command, cwd }, title: 'Run command' })],
        savable: [],
        callId: 'exec-1'
      },
      text: 'Permission needed to run a command'
    },
    ...(decision ? [{ kind: 'tool_result' as const, toolId: 'per_acp_1', toolStream: 'stdout' as const, text: decision }] : []),
    { kind: 'tool_result', toolId: 'exec-1', toolStream: 'stdout', text: 'OK: HTTP 200' }
  ]
}

function groups(): string[] {
  return screen.queryAllByRole('button', { name: /^(Expand|Collapse) \d+ steps?$/ }).map((b) => b.getAttribute('aria-label') ?? '')
}

beforeEach(() => {
  data.messages = []
  useUIStore.setState({ verboseMode: false })
  useChatStore.setState({ streamingBlocks: [], isStreaming: false, liveBaselineMessageIds: null, inputRequests: [], settledInputRequestIds: [], pendingUserMessage: null })
})

describe('an allowed permission ask is a dot among its command’s steps once its turn is over', () => {
  it('persisted: call, ask and output read as one group of three dots', () => {
    data.messages = [{ id: 'm', role: 'assistant', content: '', parts: codexTurn('Allowed, and remembered for this agent.') }]
    const { container } = render(<MessageStream chatId="chat" />)
    expect(groups()).toEqual(['Expand 3 steps'])
    expect(screen.queryByText(/Permission to run a command/)).toBeNull()
    expect(container.querySelector('[data-dot-kind="permission"]')).toBeTruthy()
  })

  it('a denial stays a card: it is why the command did not run', () => {
    data.messages = [{ id: 'm', role: 'assistant', content: '', parts: codexTurn('Denied.') }]
    render(<MessageStream chatId="chat" />)
    expect(screen.getByText('Permission to run a command')).toBeTruthy()
    expect(screen.getByText('Denied.')).toBeTruthy()
  })

  it('live stream: an answered card stays where the user clicked it', () => {
    useChatStore.setState({
      isStreaming: true,
      settledInputRequestIds: ['per_acp_1'],
      streamingBlocks: codexTurn('Allowed once.').map(({ text, ...part }) => ({ type: 'text' as const, content: text, ...part }))
    })
    render(<MessageStream chatId="chat" />)
    expect(screen.getByText('Allowed once.')).toBeTruthy()
    expect(screen.getByText('Permission to run a command')).toBeTruthy()
  })

  it('verbose mode keeps the card, showing the command and its folder rather than the grant key', () => {
    useUIStore.setState({ verboseMode: true })
    data.messages = [{ id: 'm', role: 'assistant', content: '', parts: codexTurn('Allowed once.') }]
    render(<MessageStream chatId="chat" />)
    expect(screen.getByText('Permission to run a command')).toBeTruthy()
    expect(screen.getByText(command)).toBeTruthy()
    expect(screen.getByText(`in ${cwd}`)).toBeTruthy()
    expect(screen.queryByText(/rawInput/)).toBeNull()
  })
})
