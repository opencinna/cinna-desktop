import { render, screen } from '@testing-library/react'
import { createElement } from 'react'
import { describe, expect, it, vi } from 'vitest'
import type { JobDetailData } from '../../../../shared/jobs'
import type { LocalJobFormState } from './LocalJobForm'

/**
 * The local job form for a job mobile runs as the Assistant. Jobs run on their
 * agents and there is no chat mode to pick, so the desktop cannot turn such a
 * job into a desktop one (D9): the form edits its title, description and
 * prompt, says where it runs instead of offering agents, connectors or a
 * schedule, and its save leaves the schedules alone.
 */

vi.hoisted(() => {
  ;(window as unknown as { api: unknown }).api = {
    app: { setTheme: async () => undefined },
    localSchedules: { preview: async () => ({ nextDueAt: Date.UTC(2027, 0, 4, 8) }) }
  }
})
vi.mock('../../hooks/useAgents', () => ({
  useAgents: () => ({ data: [{ id: 'folder:a', name: 'Ledger', source: 'folder', enabled: true }] })
}))
vi.mock('../../hooks/useMcp', () => ({ useMcpProviders: () => ({ data: [] }) }))

const { LocalJobForm, useLocalJobForm } = await import('./LocalJobForm')

function job(over: Partial<JobDetailData> = {}): JobDetailData {
  return {
    id: 'job-1',
    title: 'Morning brief',
    description: null,
    prompt: 'Summarise my day',
    type: 'local',
    modeId: null,
    runsOnMobile: true,
    needsSetup: false,
    incompleteSetup: false,
    noAgent: false,
    agentIds: [],
    mcpProviderIds: [],
    recentRuns: [],
    ...over
  } as unknown as JobDetailData
}

const state = { current: null as LocalJobFormState | null }

function Harness({ value }: { value: JobDetailData }): React.JSX.Element {
  const form = useLocalJobForm({ job: value, inline: null, otherSchedules: 0 })
  state.current = form
  return createElement(LocalJobForm, { form })
}

describe('the form of a job mobile runs as the Assistant', () => {
  it('offers no chat mode, says where it runs, and hides the agent, connector and schedule pickers', () => {
    render(createElement(Harness, { value: job() }))
    expect(screen.queryByText(/chat mode/i)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Default' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Assistant (runs on mobile)' })).toBeNull()
    expect(screen.getByText('Runs on mobile as the Assistant.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Add agent' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Add connector' })).toBeNull()
    expect(screen.queryByRole('radiogroup', { name: 'When' })).toBeNull()
  })

  it('can be saved with no agent, and its save leaves the schedules alone', () => {
    render(createElement(Harness, { value: job() }))
    expect(state.current!.canSave).toBe(true)
    const input = state.current!.toInput()
    expect('schedule' in input).toBe(false)
    expect(input).toMatchObject({ title: 'Morning brief', description: null, prompt: 'Summarise my day' })
  })

  it('still needs a title and a prompt', () => {
    render(createElement(Harness, { value: job({ title: '', prompt: ' ' }) }))
    expect(state.current!.canSave).toBe(false)
    expect(state.current!.blocked).toBe('Add a title and a prompt first.')
  })
})

describe('the form of an ordinary local job', () => {
  it('offers agents, connectors and When, and no chat mode either', () => {
    render(createElement(Harness, { value: job({ runsOnMobile: false, agentIds: ['folder:a'] }) }))
    expect(screen.queryByText(/chat mode/i)).toBeNull()
    expect(screen.queryByText('Runs on mobile as the Assistant.')).toBeNull()
    expect(screen.getByRole('button', { name: 'Add agent' })).toBeTruthy()
    expect(screen.getByRole('radiogroup', { name: 'When' })).toBeTruthy()
    expect(state.current!.toInput().schedule).toBeNull()
  })
})
