import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { JobDetailData, LocalJobFormInput } from '../../../../shared/jobs'
import type { LocalScheduleItem } from '../../../../shared/localSchedules'

/**
 * Editing a local job: the coordinator is the first agent that can conduct and
 * choosing another moves it to the front; When starts on the job's inline
 * schedule when it is on, prefilled from it either way; Save sends the form.
 */

const saveLocal = vi.hoisted(() => ({ mutateAsync: vi.fn(), isPending: false }))
const schedules = vi.hoisted(() => ({ items: [] as unknown[], failures: 0 }))
vi.hoisted(() => {
  ;(window as unknown as { api: unknown }).api = {
    app: { setTheme: async () => undefined },
    localSchedules: { preview: async () => ({ nextDueAt: Date.UTC(2027, 0, 4, 8) }) },
    jobSchedules: { list: async (jobId: string) => schedules.failures-- > 0 ? Promise.reject(new Error('offline')) : ({ profileUserId: 'u1', jobId, jobRevision: 'r1', items: schedules.items }) }
  }
})

const jobState = vi.hoisted(() => ({ current: null as unknown }))
vi.mock('../../hooks/useJobs', () => ({
  useJob: () => ({ data: jobState.current, isLoading: false }),
  useDeleteJob: () => ({ mutate: vi.fn(), isPending: false }),
  useSaveLocalJob: () => saveLocal
}))
vi.mock('../../hooks/useAgents', () => ({
  useAgents: () => ({
    data: [
      { id: 'folder:a', name: 'Ledger', source: 'folder', enabled: true },
      { id: 'folder:b', name: 'Archive', source: 'folder', enabled: true },
      { id: 'remote:r', name: 'Remote Helper', source: 'remote', enabled: true }
    ]
  })
}))
vi.mock('../../hooks/useMcp', () => ({ useMcpProviders: () => ({ data: [] }) }))

const { JobEditPage } = await import('./JobEditPage')
const { useUIStore } = await import('../../stores/ui.store')

function job(over: Partial<JobDetailData> = {}): JobDetailData {
  return {
    id: 'job-1', title: 'Nightly check', description: null, prompt: 'Check the invoices', type: 'local',
    modeId: null, runsOnMobile: false, needsSetup: false, incompleteSetup: false, noAgent: false,
    agentIds: ['folder:a', 'folder:b'], mcpProviderIds: [], recentRuns: [],
    ...over
  } as unknown as JobDetailData
}

const MORNING = { mode: 'template', templateId: 'workday-morning', templateVersion: 1, weekdays: [1, 2, 3, 4, 5], hours: [8] }

function schedule(over: Partial<LocalScheduleItem> & { enabled?: boolean } = {}): LocalScheduleItem {
  const { enabled = true, ...rest } = over
  return {
    profileUserId: 'u1', name: 'Workday morning', cron: '0 8 * * 1,2,3,4,5', timezone: 'Europe/Berlin', prompt: '',
    editorMetadata: MORNING, inline: true, revision: 'rev', problem: null,
    binding: { id: 'b1', enabled, reason: null, jobId: 'job-1', last: null },
    ...rest
  } as LocalScheduleItem
}

async function renderPage(timeout = 1000): Promise<void> {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <JobEditPage />
    </QueryClientProvider>
  )
  await screen.findByRole('heading', { name: 'Edit job' }, { timeout })
}

async function save(): Promise<LocalJobFormInput> {
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(saveLocal.mutateAsync).toHaveBeenCalledTimes(1))
  return saveLocal.mutateAsync.mock.calls[0][0].input
}

const radio = (name: string): HTMLInputElement => screen.getByRole('radio', { name }) as HTMLInputElement

beforeEach(() => {
  saveLocal.mutateAsync.mockReset().mockResolvedValue(job())
  schedules.items = []
  schedules.failures = 0
  jobState.current = job()
  useUIStore.setState({ activeJobId: 'job-1', activeView: 'job-edit' })
})

describe('the coordinator of a local job', () => {
  it('is the first agent that can conduct, and choosing another puts it first in the save', async () => {
    await renderPage()
    const coordinator = screen.getByRole('combobox', { name: 'Coordinator' }) as HTMLSelectElement
    expect(coordinator.value).toBe('folder:a')
    expect(screen.getByText('The other agents are its tools.')).toBeTruthy()
    expect(screen.getByText('Ledger routes')).toBeTruthy()
    fireEvent.change(coordinator, { target: { value: 'folder:b' } })
    expect(screen.getByText('Archive routes')).toBeTruthy()
    const input = await save()
    expect(input.agentIds).toEqual(['folder:b', 'folder:a'])
    expect(input.schedule).toBeNull()
    await waitFor(() => expect(useUIStore.getState().activeView).toBe('job-detail'))
  })

  it('shows a lone candidate as plain text, in a row of the same height', async () => {
    jobState.current = job({ agentIds: ['remote:r', 'folder:a'] })
    await renderPage()
    expect(screen.queryByRole('combobox', { name: 'Coordinator' })).toBeNull()
    const name = screen.getByText('Ledger', { selector: 'p' })
    expect(name.className).toContain('h-7')
    expect(screen.getByText('Coordinator')).toBeTruthy()
  })

  it('lists only the agents that can conduct', async () => {
    jobState.current = job({ agentIds: ['remote:r', 'folder:a', 'folder:b'] })
    await renderPage()
    const options = Array.from((screen.getByRole('combobox', { name: 'Coordinator' }) as HTMLSelectElement).options)
    expect(options.map((o) => o.textContent)).toEqual(['Ledger', 'Archive'])
  })
})

describe('When, for a job with an inline schedule', () => {
  it('starts on the schedule when it is on, and a save keeps its timing', async () => {
    schedules.items = [schedule()]
    await renderPage()
    expect(radio('On a schedule').checked).toBe(true)
    expect((screen.getByRole('combobox', { name: 'Schedule' }) as HTMLSelectElement).value).toBe('workday-morning')
    const input = await save()
    expect(input.schedule).toEqual({ cron: '0 8 * * 1,2,3,4,5', timezone: 'Europe/Berlin', editorMetadata: MORNING })
  }, 30000)

  it('sends null when switched to "Only when I run it"', async () => {
    schedules.items = [schedule()]
    await renderPage()
    fireEvent.click(radio('Only when I run it'))
    expect(screen.queryByRole('combobox', { name: 'Schedule' })).toBeNull()
    expect((await save()).schedule).toBeNull()
  })

  it('starts on "Only when I run it" when the schedule is off, with its timing ready', async () => {
    schedules.items = [
      schedule({ enabled: false, cron: '0 9,10,11,12,13,14,15,16,17,18 * * 1,2,3,4,5', editorMetadata: { mode: 'template', templateId: 'workday-hourly', templateVersion: 1, weekdays: [1, 2, 3, 4, 5], hours: [9, 10, 11, 12, 13, 14, 15, 16, 17, 18] } }),
      schedule({ inline: false, name: 'Weekly' }),
      schedule({ inline: undefined, name: 'Monthly' })
    ]
    await renderPage()
    expect(radio('Only when I run it').checked).toBe(true)
    expect(screen.getByText('2 more schedules on the Schedules tab.')).toBeTruthy()
    fireEvent.click(radio('On a schedule'))
    expect((screen.getByRole('combobox', { name: 'Schedule' }) as HTMLSelectElement).value).toBe('workday-hourly')
  })

  it('leaves at once when nothing changed', async () => {
    schedules.items = [schedule()]
    await renderPage()
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(screen.queryByRole('dialog', { name: 'Discard changes?' })).toBeNull()
    expect(useUIStore.getState().activeView).toBe('job-detail')
  })

  it('asks before Back drops a changed timing', async () => {
    schedules.items = [schedule()]
    await renderPage()
    fireEvent.change(screen.getByRole('combobox', { name: 'Schedule' }), { target: { value: 'workday-hourly' } })
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(screen.getByRole('dialog', { name: 'Discard changes?' })).toBeTruthy()
    expect(useUIStore.getState().activeView).toBe('job-edit')
  })
})

describe('removing a chip', () => {
  it('ignores the second click of a double click and moves focus to the next ×', async () => {
    jobState.current = job({ agentIds: ['folder:a', 'folder:b', 'remote:r'] })
    await renderPage()
    const remove = (name: string) => screen.getByRole('button', { name: `Remove agent ${name}` })
    fireEvent.click(remove('Ledger'), { detail: 1 })
    expect(screen.queryByRole('button', { name: 'Remove agent Ledger' })).toBeNull()
    expect(document.activeElement).toBe(remove('Archive'))
    fireEvent.click(remove('Archive'), { detail: 2 })
    expect(remove('Archive')).toBeTruthy()
    fireEvent.click(remove('Remote Helper'), { detail: 1 })
    expect(document.activeElement).toBe(remove('Archive'))
    fireEvent.click(remove('Archive'), { detail: 1 })
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Add agent' }))
  })
})

describe('leaving a form with unsaved work', () => {
  it('lets the app navigate when nothing changed', async () => {
    await renderPage()
    act(() => useUIStore.getState().setActiveView('chat'))
    expect(useUIStore.getState().activeView).toBe('chat')
  })

  it('holds every part of the navigation behind the discard question: Keep editing drops it, Discard replays it', async () => {
    await renderPage()
    fireEvent.change(screen.getByPlaceholderText('What does this job do?'), { target: { value: 'Edited' } })
    act(() => {
      useUIStore.getState().setActiveJobId('job-2')
      useUIStore.getState().setActiveView('job-detail')
    })
    expect(useUIStore.getState()).toMatchObject({ activeJobId: 'job-1', activeView: 'job-edit' })
    const dialog = screen.getByRole('dialog', { name: 'Discard changes?' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Keep editing' }))
    expect(useUIStore.getState()).toMatchObject({ activeJobId: 'job-1', activeView: 'job-edit' })
    expect((screen.getByPlaceholderText('What does this job do?') as HTMLInputElement).value).toBe('Edited')

    act(() => useUIStore.getState().setActiveView('chat'))
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Discard changes?' })).getByRole('button', { name: 'Discard' }))
    expect(useUIStore.getState().activeView).toBe('chat')
  })

  it('does not ask again once saved', async () => {
    await renderPage()
    fireEvent.change(screen.getByPlaceholderText('What does this job do?'), { target: { value: 'Edited' } })
    await save()
    await waitFor(() => expect(useUIStore.getState().activeView).toBe('job-detail'))
    expect(screen.queryByRole('dialog', { name: 'Discard changes?' })).toBeNull()
  })
})

describe('schedules that fail to load', () => {
  it('offers Retry, and a successful retry shows the schedule without touching what was typed', async () => {
    schedules.items = [schedule()]
    // The page's query retries once (after a second) before it reports the error.
    schedules.failures = 2
    await renderPage(10000)
    expect(screen.getByRole('alert').textContent).toContain('offline')
    fireEvent.change(screen.getByPlaceholderText('What does this job do?'), { target: { value: 'Typed meanwhile' } })
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(radio('On a schedule').checked).toBe(true), { timeout: 10000 })
    expect((screen.getByRole('combobox', { name: 'Schedule' }) as HTMLSelectElement).value).toBe('workday-morning')
    expect((screen.getByPlaceholderText('What does this job do?') as HTMLInputElement).value).toBe('Typed meanwhile')
    const input = await save()
    expect(input.title).toBe('Typed meanwhile')
    expect(input.schedule).toEqual({ cron: '0 8 * * 1,2,3,4,5', timezone: 'Europe/Berlin', editorMetadata: MORNING })
  })

  it('is not dirty from the retry alone', async () => {
    schedules.items = [schedule()]
    // The page's query retries once (after a second) before it reports the error.
    schedules.failures = 2
    // The retry waits a real second, so the timeouts leave room for a loaded full-suite run.
    await renderPage(10000)
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }, { timeout: 10000 }))
    await waitFor(() => expect(radio('On a schedule').checked).toBe(true), { timeout: 10000 })
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(screen.queryByRole('dialog', { name: 'Discard changes?' })).toBeNull()
    expect(useUIStore.getState().activeView).toBe('job-detail')
  }, 30000)
})
