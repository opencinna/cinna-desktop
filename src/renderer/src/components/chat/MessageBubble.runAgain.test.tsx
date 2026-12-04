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

function bubble(content: string, messageId: string | null = 'm1'): void {
  render(
    createElement(TranscriptChatIdContext.Provider, { value: 'chat-1' },
      createElement(MessageIdContext.Provider, { value: messageId },
        createElement(MessageBubble, { role: 'user', content } as never)))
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
