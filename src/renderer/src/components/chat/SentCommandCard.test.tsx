import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { CliCommand } from '../../../../shared/cliCommands'
import { SentCommandCard, resolveSentCommand, sentCommandBody } from './SentCommandCard'

/** A sent `/` command as its card: invocation, where it comes from, its arguments, Run again. */

const BUILD: CliCommand = {
  slug: 'notion:tasks:build', name: 'tasks:build', description: 'Build a task from a Notion page URL', command: '/notion:tasks:build',
  plugin: { name: 'notion', title: 'Notion', argumentHint: null, args: ['task_url', 'priority', 'owner'] }
}
const SEARCH: CliCommand = {
  slug: 'notion:search', name: 'search', description: '', command: '/notion:search',
  plugin: { name: 'notion', title: 'Notion', argumentHint: 'query terms', args: [] }
}
const SEND: CliCommand = {
  slug: 'slack:send', name: 'send', description: '', command: '/slack:send',
  plugin: { name: 'slack', title: 'Slack', argumentHint: null, args: ['message'] }
}
const ASK: CliCommand = {
  slug: 'team:ask', name: 'ask', description: '', command: '/team:ask',
  plugin: { name: 'team', title: 'Team', argumentHint: '[question]', args: [] }
}
const CHECK: CliCommand = { slug: 'check', name: 'check', description: 'Check invoices.', command: '/run:check' }

function textOf(card: HTMLElement): string | null {
  return within(card).queryByTestId('sent-command-text')?.textContent ?? null
}

function rowsOf(card: HTMLElement): string[][] {
  const terms = within(card).queryAllByRole('term')
  return terms.map((term) => [term.textContent ?? '', term.nextElementSibling?.textContent ?? ''])
}

describe('SentCommandCard', () => {
  it('shows the invocation, its plugin and a row per filled field', () => {
    render(<SentCommandCard content='/notion:tasks:build https://notion.so/x "" ann' command={BUILD} />)
    const card = screen.getByTestId('sent-command-card')
    expect(within(card).getByText('/notion:tasks:build')).toBeTruthy()
    expect(within(card).getByText('Notion plugin')).toBeTruthy()
    expect(rowsOf(card)).toEqual([['Task url', 'https://notion.so/x'], ['Priority', ''], ['Owner', 'ann']])
    // Copy text takes the message verbatim.
    expect(card.getAttribute('data-message-markdown')).toBe('/notion:tasks:build https://notion.so/x "" ann')
  })

  it('drops empty trailing fields, and shows no body for no arguments', () => {
    expect(sentCommandBody('/notion:tasks:build https://notion.so/x', BUILD)).toEqual({ kind: 'rows', rows: [{ label: 'Task url', value: 'https://notion.so/x' }] })
    expect(sentCommandBody('/notion:tasks:build', BUILD)).toEqual({ kind: 'none' })
    render(<SentCommandCard content="/run:check" command={CHECK} />)
    const card = screen.getByTestId('sent-command-card')
    expect(within(card).queryAllByRole('term')).toEqual([])
    expect(textOf(card)).toBeNull()
  })

  it('shows a one-argument command’s value as text alone, no label, its line breaks kept', () => {
    expect(sentCommandBody('/slack:send hello', SEND)).toEqual({ kind: 'text', value: 'hello' })
    expect(sentCommandBody('/team:ask why is the build red', ASK)).toEqual({ kind: 'text', value: 'why is the build red' })
    render(<SentCommandCard content={'/notion:search ship it\nthen tell #release'} command={SEARCH} />)
    const card = screen.getByTestId('sent-command-card')
    expect(textOf(card)).toBe('ship it\nthen tell #release')
    expect(within(card).queryAllByRole('term')).toEqual([])
    expect(within(card).queryByText('Arguments')).toBeNull()
    expect(within(card).getByTestId('sent-command-text').className).toMatch(/\bwhitespace-pre-wrap\b/)
  })

  it('holds arguments that do not fit the fields exactly as sent, as text alone', () => {
    expect(sentCommandBody('/notion:tasks:build a b c d', BUILD)).toEqual({ kind: 'text', value: 'a b c d' })
    expect(sentCommandBody('/notion:search  Q1 "road map" ', SEARCH)).toEqual({ kind: 'text', value: 'Q1 "road map"' })
    render(<SentCommandCard content="/notion:tasks:build a b c d" command={BUILD} />)
    const card = screen.getByTestId('sent-command-card')
    expect(textOf(card)).toBe('a b c d')
    expect(within(card).queryAllByRole('term')).toEqual([])
  })

  it('reads an agent’s own /run: command as This agent, its arguments raw as text', () => {
    render(<SentCommandCard content="/run:check --since 2026-01" command={CHECK} />)
    const card = screen.getByTestId('sent-command-card')
    expect(within(card).getByText('This agent')).toBeTruthy()
    expect(textOf(card)).toBe('--since 2026-01')
    expect(rowsOf(card)).toEqual([])
    expect(within(card).queryByRole('button', { name: 'Run again' })).toBeNull()
  })

  it('offers Run again only when given one', () => {
    const onRunAgain = vi.fn()
    render(<SentCommandCard content="/notion:search Q1" command={SEARCH} onRunAgain={onRunAgain} />)
    fireEvent.click(screen.getByRole('button', { name: 'Run again' }))
    expect(onRunAgain).toHaveBeenCalledTimes(1)
  })

  it('shows the description behind (i) on keyboard focus, and has no (i) without one', () => {
    render(<SentCommandCard content="/run:check" command={CHECK} />)
    const about = screen.getByRole('button', { name: 'About /run:check' })
    expect(screen.queryByText('Check invoices.')).toBeNull()
    act(() => about.focus())
    const popover = screen.getByRole('dialog', { name: 'About /run:check' })
    expect(popover.textContent).toBe('Check invoices.')
    // Sized to its text, not the fixed 20rem.
    expect(popover.className).toMatch(/\bw-max\b/)
    expect(popover.className).not.toMatch(/(^|\s)w-80(\s|$)/)
    render(<SentCommandCard content="/notion:search Q1" command={SEARCH} />)
    expect(screen.queryByRole('button', { name: 'About /notion:search' })).toBeNull()
  })
})

describe('resolveSentCommand', () => {
  it('takes the stored command while it opens the text, else one offered now, else none', () => {
    expect(resolveSentCommand('/run:check', CHECK, [])).toBe(CHECK)
    expect(resolveSentCommand('/notion:search Q1', CHECK, [SEARCH])).toBe(SEARCH)
    expect(resolveSentCommand('/notion:search Q1', null, [CHECK, SEARCH])).toBe(SEARCH)
    expect(resolveSentCommand('/notion:find Q1', null, [CHECK, SEARCH])).toBeNull()
    expect(resolveSentCommand('please /run:check', null, [CHECK])).toBeNull()
  })
})
