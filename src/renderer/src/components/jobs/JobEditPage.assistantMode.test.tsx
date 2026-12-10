import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { JobDetailData } from '../../../../shared/jobs'

/**
 * The edit page of a job mobile runs as the Assistant. Save applies its title,
 * description and prompt only — no schedule key, so main leaves its schedules
 * alone — and Back over an edit asks before dropping it.
 */

const saveLocal = vi.hoisted(() => ({ mutateAsync: vi.fn(), isPending: false }))
const list = vi.hoisted(() => vi.fn())
vi.hoisted(() => {
  ;(window as unknown as { api: unknown }).api = {
    app: { setTheme: async () => undefined },
    jobSchedules: { list }
  }
})

const job = {
  id: 'job-1', title: 'Morning brief', description: null, prompt: 'Summarise my day', type: 'local',
  modeId: null, runsOnMobile: true, needsSetup: false, incompleteSetup: false, noAgent: false,
  agentIds: [], mcpProviderIds: [], recentRuns: []
} as unknown as JobDetailData

vi.mock('../../hooks/useJobs', () => ({
  useJob: () => ({ data: job, isLoading: false }),
  useDeleteJob: () => ({ mutate: vi.fn(), isPending: false }),
  useSaveLocalJob: () => saveLocal
}))
vi.mock('../../hooks/useAgents', () => ({ useAgents: () => ({ data: [] }) }))
vi.mock('../../hooks/useMcp', () => ({ useMcpProviders: () => ({ data: [] }) }))

const { JobEditPage } = await import('./JobEditPage')
const { useUIStore } = await import('../../stores/ui.store')

function renderPage(): void {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <JobEditPage />
    </QueryClientProvider>
  )
}

beforeEach(() => {
  saveLocal.mutateAsync.mockReset().mockResolvedValue(job)
  list.mockReset()
  useUIStore.setState({ activeJobId: 'job-1', activeView: 'job-edit' })
})

describe('editing a job mobile runs as the Assistant', () => {
  it('saves only what it runs, with no schedule, and goes back to the job', async () => {
    renderPage()
    expect(screen.getByText('Runs on mobile as the Assistant.')).toBeTruthy()
    fireEvent.change(screen.getByPlaceholderText('The message that will be sent at the start of each run'), {
      target: { value: 'Summarise my day and the weather' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(useUIStore.getState().activeView).toBe('job-detail'))
    const [{ jobId, input }] = saveLocal.mutateAsync.mock.calls[0]
    expect(jobId).toBe('job-1')
    expect(input).toMatchObject({ title: 'Morning brief', prompt: 'Summarise my day and the weather', description: null })
    expect('schedule' in input).toBe(false)
    // No When section, so its schedules are not even read.
    expect(list).not.toHaveBeenCalled()
  })

  it('leaves at once with nothing changed', () => {
    renderPage()
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(screen.queryByRole('dialog', { name: 'Discard changes?' })).toBeNull()
    expect(useUIStore.getState().activeView).toBe('job-detail')
    expect(saveLocal.mutateAsync).not.toHaveBeenCalled()
  })

  it('asks before Back drops an edit, and Discard leaves without saving', () => {
    renderPage()
    fireEvent.change(screen.getByPlaceholderText('What does this job do?'), { target: { value: 'Evening brief' } })
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    const dialog = screen.getByRole('dialog', { name: 'Discard changes?' })
    expect(useUIStore.getState().activeView).toBe('job-edit')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Discard' }))
    expect(useUIStore.getState().activeView).toBe('job-detail')
    expect(saveLocal.mutateAsync).not.toHaveBeenCalled()
  })

  it('keeps the edit and says why when the save is refused', async () => {
    saveLocal.mutateAsync.mockRejectedValueOnce(
      new Error("Error invoking remote method 'job:save-local': JobError: This job is no longer available.")
    )
    renderPage()
    fireEvent.change(screen.getByPlaceholderText('What does this job do?'), { target: { value: 'Evening brief' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('This job is no longer available.'))
    expect(useUIStore.getState().activeView).toBe('job-edit')
    expect((screen.getByPlaceholderText('What does this job do?') as HTMLInputElement).value).toBe('Evening brief')
  })
})
