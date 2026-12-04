import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { CliCommand } from '../../../../shared/cliCommands'
import { SentCommandCard, resolveSentCommand, sentCommandRows } from './SentCommandCard'

/** A sent `/` command as its card: invocation, where it comes from, its arguments, Run again. */

const BUILD: CliCommand = {
  slug: 'notion:tasks:build', name: 'tasks:build', description: 'Build a task from a Notion page URL', command: '/notion:tasks:build',
  plugin: { name: 'notion', title: 'Notion', argumentHint: null, args: ['task_url', 'priority', 'owner'] }
}
const SEARCH: CliCommand = {
  slug: 'notion:search', name: 'search', description: '', command: '/notion:search',
  plugin: { name: 'notion', title: 'Notion', argumentHint: 'query terms', args: [] }
}
const CHECK: CliCommand = { slug: 'check', name: 'check', description: 'Check invoices.', command: '/run:check' }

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

  it('drops empty trailing fields, and shows no rows for no arguments', () => {
    expect(sentCommandRows('/notion:tasks:build https://notion.so/x', BUILD)).toEqual([{ label: 'Task url', value: 'https://notion.so/x' }])
    expect(sentCommandRows('/notion:tasks:build', BUILD)).toEqual([])
    render(<SentCommandCard content="/run:check" command={CHECK} />)
    expect(within(screen.getByTestId('sent-command-card')).queryAllByRole('term')).toEqual([])
  })

  it('holds arguments that do not fit the fields exactly as sent, in one Arguments row', () => {
    expect(sentCommandRows('/notion:tasks:build a b c d', BUILD)).toEqual([{ label: 'Arguments', value: 'a b c d' }])
    expect(sentCommandRows('/notion:search  Q1 "road map" ', SEARCH)).toEqual([{ label: 'Arguments', value: 'Q1 "road map"' }])
  })

  it('reads an agent’s own /run: command as This agent, its arguments raw', () => {
    render(<SentCommandCard content="/run:check --since 2026-01" command={CHECK} />)
    const card = screen.getByTestId('sent-command-card')
    expect(within(card).getByText('This agent')).toBeTruthy()
    expect(rowsOf(card)).toEqual([['Arguments', '--since 2026-01']])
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
