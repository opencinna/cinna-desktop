import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The edit page's Delete job: one click, no dialog — `useDeleteJob` puts Undo
 * on a toast, and a refusal on an error toast (`useJobs.deleteUndo.test.tsx`).
 */

const deleteMutate = vi.hoisted(() => vi.fn())
vi.hoisted(() => { (window as unknown as { api: unknown }).api = { app: { setTheme: async () => undefined } } })

vi.mock('../../hooks/useJobs', () => ({
  // A Cinna Task job: its page is the plainest host of the shared delete control.
  useJob: () => ({ data: { id: 'job-1', title: 'Nightly check', type: 'cinna_task' }, isLoading: false }),
  useDeleteJob: () => ({ mutate: deleteMutate, isPending: false })
}))
vi.mock('./JobEditForm', () => ({ JobEditForm: () => null }))

const { JobEditPage } = await import('./JobEditPage')
const { useUIStore, setLeaveGuard } = await import('../../stores/ui.store')

beforeEach(() => {
  deleteMutate.mockReset()
  useUIStore.setState({ activeJobId: 'job-1', activeView: 'job-edit' })
})

describe('JobEditPage delete', () => {
  it('deletes at once, with the title for the toast', () => {
    render(<JobEditPage />)
    fireEvent.click(screen.getByTitle('Delete job'))
    expect(deleteMutate).toHaveBeenCalledWith({ id: 'job-1', title: 'Nightly check' })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('asks the page’s leave guard first, so unsaved edits are not thrown away by one click', () => {
    let decide: { proceed: () => void; cancel: () => void } | null = null
    setLeaveGuard((d) => { decide = d })
    try {
      render(<JobEditPage />)
      fireEvent.click(screen.getByTitle('Delete job'))
      expect(deleteMutate).not.toHaveBeenCalled()
      decide!.cancel()
      expect(deleteMutate).not.toHaveBeenCalled()
      fireEvent.click(screen.getByTitle('Delete job'))
      decide!.proceed()
      expect(deleteMutate).toHaveBeenCalledWith({ id: 'job-1', title: 'Nightly check' })
    } finally { setLeaveGuard(null) }
  })
})
