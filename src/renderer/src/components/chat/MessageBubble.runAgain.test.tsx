import { act, fireEvent, render, screen } from '@testing-library/react'
import { createElement } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../stores/logger.store', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} })
}))
vi.stubGlobal('ResizeObserver', class { observe(): void {} disconnect(): void {} })

const { MessageBubble } = await import('./MessageBubble')
const { MessageIdContext, TranscriptChatIdContext } = await import('./fileRefs')
const { usePluginCommandRunStore } = await import('../../stores/pluginCommandRun.store')

/** Run again: a persisted user message that starts with a plugin command its chat's composer still offers. */

const SEARCH = {
  slug: 'notion:search', name: 'search', description: '', command: '/notion:search',
  plugin: { name: 'notion', title: 'Notion', argumentHint: 'query terms', args: [] }
}

const CHECK = { slug: 'check', name: 'check', description: 'Check invoices.', command: '/run:check' }

function bubble(content: string, messageId: string | null = 'm1', command: unknown = null): void {
  render(
    createElement(TranscriptChatIdContext.Provider, { value: 'chat-1' },
      createElement(MessageIdContext.Provider, { value: messageId },
        createElement(MessageBubble, { role: 'user', content, command } as never)))
  )
}

beforeEach(() => {
  usePluginCommandRunStore.setState({ commandsByChat: {}, request: null })
})

describe('Run again on a sent plugin command', () => {
  it('links a command the composer offers, and files a request for this chat', () => {
    act(() => usePluginCommandRunStore.getState().publish('chat-1', [SEARCH]))
    bubble('/notion:search Q1 roadmap')
    fireEvent.click(screen.getByRole('button', { name: 'Run again' }))
    expect(usePluginCommandRunStore.getState().request).toMatchObject({ chatId: 'chat-1', text: '/notion:search Q1 roadmap' })
  })

  it('shows nothing for a command the agent no longer has, plain text, or an unsaved message', () => {
    act(() => usePluginCommandRunStore.getState().publish('chat-1', [SEARCH]))
    bubble('/notion:find x')
    bubble('please /notion:search x')
    bubble('/notion:search x', null)
    expect(screen.queryByRole('button', { name: 'Run again' })).toBeNull()
  })

  it('shows nothing when no composer published commands for the chat', () => {
    bubble('/notion:search Q1')
    expect(screen.queryByRole('button', { name: 'Run again' })).toBeNull()
  })
})

describe('a sent command as its card', () => {
  it('renders the stored command as a card with its plugin and arguments, Run again while offered', () => {
    act(() => usePluginCommandRunStore.getState().publish('chat-1', [SEARCH]))
    bubble('/notion:search Q1 roadmap', 'm1', SEARCH)
    const card = screen.getByTestId('sent-command-card')
    expect(card.textContent).toContain('Notion plugin')
    expect(card.textContent).toContain('Q1 roadmap')
    expect(screen.getByRole('button', { name: 'Run again' })).toBeTruthy()
    // The composer no longer offers it (plugin removed, chat closed): the card stays, Run again goes.
    act(() => usePluginCommandRunStore.getState().unpublish('chat-1'))
    expect(screen.getByTestId('sent-command-card')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Run again' })).toBeNull()
  })

  it('renders a stored /run: command as This agent, with no Run again', () => {
    act(() => usePluginCommandRunStore.getState().publish('chat-1', [CHECK, SEARCH]))
    bubble('/run:check', 'm1', CHECK)
    expect(screen.getByTestId('sent-command-card').textContent).toContain('This agent')
    expect(screen.queryByRole('button', { name: 'Run again' })).toBeNull()
  })

  it('reads an older message without a stored command as a card only when the composer offers its command', () => {
    act(() => usePluginCommandRunStore.getState().publish('chat-1', [CHECK]))
    bubble('/run:check now')
    expect(screen.getByTestId('sent-command-card').textContent).toContain('This agent')
    bubble('/notion:search Q1')
    expect(screen.getAllByTestId('sent-command-card')).toHaveLength(1)
    expect(screen.getByText('/notion:search Q1')).toBeTruthy()
  })

  it('is plain text with no stored command and nothing offered', () => {
    bubble('/run:check')
    expect(screen.queryByTestId('sent-command-card')).toBeNull()
  })
})
