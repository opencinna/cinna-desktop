import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { LocalJobFormInput } from '../../../../shared/jobs'

/**
 * The New job draft (`job-new`): nothing is written until Create job, which is
 * disabled until the job has a title, a prompt and an agent, and which sends
 * the whole form — ordered agents, connectors, the schedule choice — at once.
 */

const createLocal = vi.hoisted(() => ({ mutateAsync: vi.fn(), isPending: false }))
const createRow = vi.hoisted(() => vi.fn())
vi.hoisted(() => {
  ;(window as unknown as { api: unknown }).api = {
    app: { setTheme: async () => undefined },
    localSchedules: { preview: async () => ({ nextDueAt: Date.UTC(2027, 0, 4, 8) }) },
    jobs: { create: createRow }
  }
})

vi.mock('../../hooks/useJobs', () => ({
  useCreateLocalJob: () => createLocal
}))
vi.mock('../../hooks/useAgents', () => ({
  useAgents: () => ({
    data: [
      { id: 'folder:a', name: 'Ledger', source: 'folder', enabled: true, protocol: 'local-folder' },
      { id: 'folder:b', name: 'Archive', source: 'folder', enabled: true, protocol: 'local-folder' },
      { id: 'remote:r', name: 'Remote Helper', source: 'remote', enabled: true, protocol: 'a2a' }
    ]
  })
}))
vi.mock('../../hooks/useMcp', () => ({
  useMcpProviders: () => ({ data: [{ id: 'p1', name: 'Filesystem' }] })
}))

const { NewJobPage } = await import('./NewJobPage')
const { useUIStore } = await import('../../stores/ui.store')

const createButton = (): HTMLButtonElement => screen.getByRole('button', { name: 'Create job' }) as HTMLButtonElement
const inactive = (button: HTMLElement): boolean => button.getAttribute('aria-disabled') === 'true'
const reasonOf = (button: HTMLElement): string | null => {
  const id = button.getAttribute('aria-describedby')
  return id ? document.getElementById(id)?.textContent ?? null : null
}

function type(placeholder: string, value: string): void {
  fireEvent.change(screen.getByPlaceholderText(placeholder), { target: { value } })
}

function pick(trigger: string, ...names: string[]): void {
  fireEvent.click(screen.getByRole('button', { name: trigger }))
  const dialog = screen.getByRole('dialog', { name: trigger })
  for (const name of names) fireEvent.click(within(dialog).getByText(name))
  fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
}

function fillWhat(): void {
  type('What does this job do?', 'Nightly check')
  type('The message that will be sent at the start of each run', 'Check the invoices')
}

beforeEach(() => {
  createLocal.mutateAsync.mockReset().mockResolvedValue({ id: 'job-new-1' })
  createRow.mockReset()
  useUIStore.setState({ activeJobId: null, activeView: 'job-new' })
})

describe('the New job draft', () => {
  it('keeps Create job inactive until it has a title, a prompt and an agent, says why, and writes nothing before', () => {
    render(<NewJobPage />)
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('New job')
    // aria-disabled, not disabled: still focusable, with the reason read out and in the tooltip.
    expect(inactive(createButton())).toBe(true)
    expect(createButton().disabled).toBe(false)
    expect(createButton().getAttribute('title')).toBe('Add a title, a prompt and an agent first.')
    expect(reasonOf(createButton())).toBe('Add a title, a prompt and an agent first.')
    fireEvent.click(createButton())
    expect(createLocal.mutateAsync).not.toHaveBeenCalled()
    fillWhat()
    expect(inactive(createButton())).toBe(true)
    expect(reasonOf(createButton())).toBe('Add an agent first.')
    pick('Add agent', 'Ledger')
    expect(inactive(createButton())).toBe(false)
    expect(createButton().getAttribute('title')).toBeNull()
    expect(createButton().getAttribute('aria-describedby')).toBeNull()
    expect(createLocal.mutateAsync).not.toHaveBeenCalled()
    expect(createRow).not.toHaveBeenCalled()
  })

  it('has no Chat Mode control', () => {
    render(<NewJobPage />)
    expect(screen.queryByText(/chat mode/i)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Default' })).toBeNull()
  })

  it('creates the job with its agents in pick order, its connectors and no schedule, then opens it', async () => {
    render(<NewJobPage />)
    fillWhat()
    pick('Add agent', 'Archive', 'Ledger')
    pick('Add connector', 'Filesystem')
    fireEvent.click(createButton())
    await waitFor(() => expect(useUIStore.getState().activeView).toBe('job-detail'))
    expect(createLocal.mutateAsync).toHaveBeenCalledWith({
      title: 'Nightly check',
      description: null,
      prompt: 'Check the invoices',
      agentIds: ['folder:b', 'folder:a'],
      mcpProviderIds: ['p1'],
      schedule: null
    } satisfies LocalJobFormInput)
    expect(useUIStore.getState().activeJobId).toBe('job-new-1')
  })

  it('sends the inline schedule chosen under On a schedule', async () => {
    render(<NewJobPage />)
    fillWhat()
    pick('Add agent', 'Ledger')
    fireEvent.click(screen.getByRole('radio', { name: 'On a schedule' }))
    fireEvent.change(screen.getByRole('combobox', { name: 'Schedule' }), { target: { value: 'workday-hourly' } })
    fireEvent.click(createButton())
    await waitFor(() => expect(createLocal.mutateAsync).toHaveBeenCalledTimes(1))
    const input = createLocal.mutateAsync.mock.calls[0][0] as LocalJobFormInput
    expect(input.schedule).toEqual({
      cron: '0 9,10,11,12,13,14,15,16,17,18 * * 1,2,3,4,5',
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      editorMetadata: { mode: 'template', templateId: 'workday-hourly', templateVersion: 1, weekdays: [1, 2, 3, 4, 5], hours: [9, 10, 11, 12, 13, 14, 15, 16, 17, 18] }
    })
  })

  it('starts on "Only when I run it", and shows the timing only on a schedule', () => {
    render(<NewJobPage />)
    expect((screen.getByRole('radio', { name: 'Only when I run it' }) as HTMLInputElement).checked).toBe(true)
    expect(screen.queryByRole('combobox', { name: 'Schedule' })).toBeNull()
    fireEvent.click(screen.getByRole('radio', { name: 'On a schedule' }))
    expect((screen.getByRole('combobox', { name: 'Schedule' }) as HTMLSelectElement).value).toBe('workday-morning')
  })

  it('keeps everything as typed and says why when main refuses', async () => {
    createLocal.mutateAsync.mockRejectedValueOnce(
      new Error("Error invoking remote method 'job:create-local': JobError: Enter a prompt for this job.")
    )
    render(<NewJobPage />)
    fillWhat()
    pick('Add agent', 'Ledger')
    fireEvent.click(createButton())
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Enter a prompt for this job.'))
    expect(useUIStore.getState().activeView).toBe('job-new')
    expect((screen.getByPlaceholderText('What does this job do?') as HTMLInputElement).value).toBe('Nightly check')
  })
})

describe('agents and connectors in the draft', () => {
  it('offers no connector until an agent is picked, and says so in text', () => {
    render(<NewJobPage />)
    const add = screen.getByRole('button', { name: 'Add connector' }) as HTMLButtonElement
    expect(add.disabled).toBe(true)
    const reason = document.getElementById(add.getAttribute('aria-describedby')!)
    expect(reason?.textContent).toBe('Add an agent to run this job; connectors need one too.')
  })

  it('coordinates one agent with a connector, and blocks Create once the last agent is removed', () => {
    render(<NewJobPage />)
    fillWhat()
    pick('Add agent', 'Ledger')
    expect(screen.getByText('Runs directly with Ledger.')).toBeTruthy()
    pick('Add connector', 'Filesystem')
    expect(screen.getByText('The connectors are its tools.')).toBeTruthy()
    expect(screen.getByText('Ledger routes')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Remove agent Ledger' }))
    // The connector stays; the job cannot be created without an agent.
    expect(screen.getByRole('button', { name: 'Remove connector Filesystem' })).toBeTruthy()
    expect(screen.getByText('Connectors need an agent: add an agent first.')).toBeTruthy()
    expect(inactive(createButton())).toBe(true)
  })

  it('says why the Default runtime conducts when no picked agent can', () => {
    render(<NewJobPage />)
    pick('Add agent', 'Remote Helper')
    pick('Add connector', 'Filesystem')
    expect(screen.getByText('None of these agents can coordinate — only a local agent can.')).toBeTruthy()
    expect(screen.queryByRole('combobox', { name: 'Coordinator' })).toBeNull()
    expect(screen.getByText('Model routes')).toBeTruthy()
  })
})

describe('leaving the draft', () => {
  it('leaves at once when nothing was entered', () => {
    render(<NewJobPage />)
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(screen.queryByRole('dialog', { name: 'Discard changes?' })).toBeNull()
    expect(useUIStore.getState().activeView).toBe('chat')
  })

  it('asks before dropping what was typed; Keep editing stays, Discard leaves', () => {
    useUIStore.setState({ activeJobId: 'job-9' })
    render(<NewJobPage />)
    type('What does this job do?', 'Half a thought')
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    const dialog = screen.getByRole('dialog', { name: 'Discard changes?' })
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Keep editing' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Keep editing' }))
    expect(screen.queryByRole('dialog', { name: 'Discard changes?' })).toBeNull()
    expect(useUIStore.getState().activeView).toBe('job-new')
    expect((screen.getByPlaceholderText('What does this job do?') as HTMLInputElement).value).toBe('Half a thought')
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    act(() => {
      fireEvent.click(within(screen.getByRole('dialog', { name: 'Discard changes?' })).getByRole('button', { name: 'Discard' }))
    })
    // Back to the job the user was on before the draft.
    expect(useUIStore.getState().activeView).toBe('job-detail')
    expect(createLocal.mutateAsync).not.toHaveBeenCalled()
  })

  it('holds a sidebar navigation over a typed draft behind the same question', () => {
    render(<NewJobPage />)
    act(() => useUIStore.getState().setActiveView('chat'))
    expect(useUIStore.getState().activeView).toBe('chat')
    act(() => useUIStore.setState({ activeView: 'job-new' }))
    type('What does this job do?', 'Half a thought')
    act(() => useUIStore.getState().setActiveView('chat'))
    expect(useUIStore.getState().activeView).toBe('job-new')
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Discard changes?' })).getByRole('button', { name: 'Keep editing' }))
    expect(useUIStore.getState().activeView).toBe('job-new')
    act(() => useUIStore.getState().setActiveView('chat'))
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Discard changes?' })).getByRole('button', { name: 'Discard' }))
    expect(useUIStore.getState().activeView).toBe('chat')
  })
})
