import { useEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ChevronLeft, Loader2, Trash2 } from 'lucide-react'
import { useUIStore, navigate, navigateUnguarded } from '../../stores/ui.store'
import { useAuthStore } from '../../stores/auth.store'
import { useJob, useDeleteJob, useSaveLocalJob } from '../../hooks/useJobs'
import type { JobDetailData } from '../../../../shared/jobs'
import { JobEditForm, type JobEditFormHandle } from './JobEditForm'
import { LocalJobFormPage, useLocalJobForm } from './LocalJobForm'
import { unwrapIpcError } from '../../utils/ipcError'

/**
 * Full-page edit screen for a job. A local job gets the local job form with an
 * explicit Save; a Cinna Task job keeps `JobEditForm`, which auto-saves on
 * debounce, with a Save that flushes the pending change before navigating
 * back to the read-only job view.
 */
export function JobEditPage(): React.JSX.Element {
  const activeJobId = useUIStore((s) => s.activeJobId)
  const { data: job, isLoading } = useJob(activeJobId)

  if (!activeJobId) {
    return (
      <div className="flex-1 flex items-center justify-center text-sm text-[var(--color-text-muted)]">
        Select a job from the sidebar.
      </div>
    )
  }

  if (isLoading || !job) return <Loading />

  return job.type === 'cinna_task' ? <CinnaJobEditPage job={job} /> : <LocalJobEditPage key={job.id} job={job} />
}

function Loading(): React.JSX.Element {
  return (
    <div className="flex-1 flex items-center justify-center text-sm text-[var(--color-text-muted)]">
      Loading…
    </div>
  )
}

/**
 * The trash button in the edit header: deletes at once, Undo on the toast
 * (`useDeleteJob`). Through `navigate`, so unsaved edits ask "Discard changes?"
 * first — Undo brings the job back, not what was typed into it.
 */
function DeleteJobControl({ job }: { job: JobDetailData }): React.JSX.Element {
  const deleteJob = useDeleteJob()
  return (
    <button
      type="button"
      aria-disabled={deleteJob.isPending || undefined}
      onClick={() => {
        if (!deleteJob.isPending) navigate(() => deleteJob.mutate({ id: job.id, title: job.title }))
      }}
      className="shrink-0 inline-flex items-center justify-center p-1.5 rounded-md
        border border-[var(--color-border)] text-[var(--color-text-muted)]
        hover:text-[var(--color-danger)] hover:bg-[var(--color-danger)]/10 transition-colors aria-disabled:cursor-wait"
      title="Delete job"
      aria-label="Delete job"
    >
      <Trash2 size={12} />
    </button>
  )
}

/**
 * A local job's edit page. The form waits for the job's schedules, so the
 * inline one prefills When; the query is the Schedules tab's own cache entry.
 */
function LocalJobEditPage({ job }: { job: JobDetailData }): React.JSX.Element {
  const profileUserId = useAuthStore((state) => state.currentUser?.id ?? null)
  const schedules = useQuery({
    queryKey: ['job-schedules', profileUserId, job.id],
    queryFn: () => window.api.jobSchedules.list(job.id),
    refetchOnMount: 'always',
    retry: 1,
    // A job mobile runs as the Assistant has no When section.
    enabled: !job.runsOnMobile
  })
  // Fresh, not the cached list: the form reads it once, as it mounts.
  if (!job.runsOnMobile && !schedules.isFetchedAfterMount) return <Loading />
  const items = schedules.data?.items ?? []
  const inline = items.find((item) => item.inline === true) ?? null
  return (
    <LocalJobEditForm
      job={job}
      inline={inline}
      otherSchedules={items.filter((item) => item.inline !== true).length}
      schedulesError={schedules.error ? unwrapIpcError(schedules.error, 'Schedules could not be loaded.') : null}
      onRetrySchedules={() => void schedules.refetch()}
      retryingSchedules={schedules.isFetching}
    />
  )
}

function LocalJobEditForm({ job, inline, otherSchedules, schedulesError, onRetrySchedules, retryingSchedules }: {
  job: JobDetailData
  inline: import('../../../../shared/localSchedules').LocalScheduleItem | null
  otherSchedules: number
  schedulesError: string | null
  onRetrySchedules: () => void
  retryingSchedules: boolean
}): React.JSX.Element {
  const setActiveView = useUIStore((s) => s.setActiveView)
  const saveLocal = useSaveLocalJob()
  const form = useLocalJobForm({ job, inline, otherSchedules, schedulesError, onRetrySchedules, retryingSchedules })
  const [error, setError] = useState<string | null>(null)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  const save = async (): Promise<void> => {
    if (saveLocal.isPending || !form.canSave) return
    setError(null)
    try {
      await saveLocal.mutateAsync({ jobId: job.id, input: form.toInput() })
      // Navigated from here, not a mutate callback, and only if still here.
      if (mounted.current) navigateUnguarded(() => setActiveView('job-detail'))
    } catch (err) {
      if (mounted.current) setError(unwrapIpcError(err, 'Could not save the job.'))
    }
  }

  return (
    <LocalJobFormPage
      form={form}
      heading="Edit job"
      actionLabel="Save"
      pending={saveLocal.isPending}
      error={error}
      onSubmit={() => void save()}
      onLeave={() => setActiveView('job-detail')}
      headerExtra={<DeleteJobControl job={job} />}
    />
  )
}

/** A Cinna Task job: `JobEditForm` auto-saves; Save and Back flush it first. */
function CinnaJobEditPage({ job }: { job: JobDetailData }): React.JSX.Element {
  const setActiveView = useUIStore((s) => s.setActiveView)
  const formRef = useRef<JobEditFormHandle>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const saveThenLeave = async (): Promise<void> => {
    if (!formRef.current || saving) return
    setSaving(true)
    setError(null)
    const result = await formRef.current.flush()
    setSaving(false)
    if (result.ok) {
      setActiveView('job-detail')
    } else {
      setError(result.error)
    }
  }

  return (
    <div className="flex-1 overflow-y-auto pt-[var(--topbar-h)]">
      <div data-sidebar-band-limit className="max-w-2xl mx-auto px-6 py-6 space-y-6">
        <header className="flex items-center justify-between gap-4">
          <button
            type="button"
            onClick={() => void saveThenLeave()}
            className="inline-flex items-center gap-1 text-xs text-[var(--color-text-muted)]
              hover:text-[var(--color-text)] transition-colors"
          >
            <ChevronLeft size={14} />
            Back
          </button>
          <h1 className="flex-1 text-base font-semibold text-[var(--color-text)] truncate">
            Edit job
          </h1>
          <DeleteJobControl job={job} />
          <button
            type="button"
            onClick={() => void saveThenLeave()}
            disabled={saving}
            className="shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium
              bg-[var(--color-accent)] hover:bg-[var(--color-accent-hover)] text-white
              disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
          >
            {saving && <Loader2 size={12} className="animate-spin" />}
            Save
          </button>
        </header>

        {error && (
          <div
            role="alert"
            className="text-xs text-[var(--color-danger)] bg-[var(--color-danger)]/10
              border border-[var(--color-danger)]/30 rounded-md px-3 py-2"
          >
            {error}
          </div>
        )}

        <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-bg-secondary)] px-4 py-3">
          <JobEditForm ref={formRef} job={job} />
        </div>
      </div>
    </div>
  )
}
