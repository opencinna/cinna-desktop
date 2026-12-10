import { useEffect, useRef, useState } from 'react'
import { useUIStore, navigateUnguarded } from '../../stores/ui.store'
import { useCreateLocalJob } from '../../hooks/useJobs'
import { unwrapIpcError } from '../../utils/ipcError'
import { LocalJobFormPage, useLocalJobForm } from './LocalJobForm'

/**
 * An unsaved local job (`activeView === 'job-new'`). No row exists until
 * Create job: Back over anything typed asks to discard it, and leaving
 * otherwise drops the draft with the page.
 */
export function NewJobPage(): React.JSX.Element {
  const setActiveView = useUIStore((s) => s.setActiveView)
  const setActiveJobId = useUIStore((s) => s.setActiveJobId)
  const createLocal = useCreateLocalJob()
  const form = useLocalJobForm({ job: null, inline: null, otherSchedules: 0 })
  const [error, setError] = useState<string | null>(null)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  const create = async (): Promise<void> => {
    if (createLocal.isPending || !form.canSave) return
    setError(null)
    try {
      const job = await createLocal.mutateAsync(form.toInput())
      // Navigated from here, not a mutate callback: the user may have left the
      // page meanwhile, and then they stay where they went.
      if (!mounted.current) return
      navigateUnguarded(() => {
        setActiveJobId(job.id)
        setActiveView('job-detail')
      })
    } catch (err) {
      if (mounted.current) setError(unwrapIpcError(err, 'The job could not be created.'))
    }
  }

  const leave = (): void => {
    // Back to the job the user was on before the draft, if any.
    setActiveView(useUIStore.getState().activeJobId ? 'job-detail' : 'chat')
  }

  return (
    <LocalJobFormPage
      form={form}
      heading="New job"
      actionLabel="Create job"
      pending={createLocal.isPending}
      error={error}
      onSubmit={() => void create()}
      onLeave={leave}
    />
  )
}
