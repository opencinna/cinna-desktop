import { AlertTriangle, Loader2, Play } from 'lucide-react'
import { useState, useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { useUIStore } from '../../stores/ui.store'
import { useExecuteJob } from '../../hooks/useJobs'
import type { JobData } from '../../../../shared/jobs'
import { useJobsDrag } from './dragContext'
import { unreadResultIndicator } from '../ui/runResultIndicators'
import { ASSISTANT_JOB_RUN_HINT } from '../../../../shared/jobMode'
import { JOB_NO_AGENT_MESSAGE } from '../../../../shared/jobRouting'

interface JobItemProps {
  job: JobData
  /**
   * Called when another job is dropped on top of THIS row. The parent (folder
   * or root container) is responsible for translating that into a reorder
   * within its own group — see JobsList / JobFolderRow.
   */
  onDropJob?: (draggedJobId: string, beforeJobId: string) => void
}

export function JobItem({ job, onDropJob }: JobItemProps): React.JSX.Element {
  const activeJobId = useUIStore((s) => s.activeJobId)
  const activeView = useUIStore((s) => s.activeView)
  const setActiveJobId = useUIStore((s) => s.setActiveJobId)
  const setActiveView = useUIStore((s) => s.setActiveView)
  const executeJob = useExecuteJob()
  const [hovering, setHovering] = useState(false)
  const [dropTarget, setDropTarget] = useState(false)
  const { drag, setDrag } = useJobsDrag()
  // Highlight while the user is anywhere in this job's context — its detail
  // view, edit page, OR the chat view spawned/opened from one of its runs
  // (activeJobId is preserved across that handoff so the sidebar reflects
  // "you're still working inside this job").
  const isActive =
    activeJobId === job.id &&
    (activeView === 'job-detail' || activeView === 'job-edit' || activeView === 'chat')

  // The mutation's `isPending` covers the click-through latency (server
  // create + stream-start); `inProgressRunsCount` covers the rest of the
  // run lifecycle until the stream's `done` event invalidates `['jobs']`.
  // OR-ing them avoids a flicker between the two windows.
  const isRunning = executeJob.isPending || job.inProgressRunsCount > 0
  // The latest run's result the user has not opened — the chat rows' icon.
  const result = unreadResultIndicator(job.lastRunResult, isRunning)
  const ResultIcon = result?.icon

  const handleRunNow = (e: React.MouseEvent): void => {
    e.stopPropagation()
    if (isRunning || job.runsOnMobile || job.noAgent) return
    // navigate=false: fire-and-forget from the sidebar so the user can kick
    // off multiple jobs without losing their place in the list.
    executeJob.mutate({ jobId: job.id, navigate: false })
  }

  // Only accept a `job` drag from a different job — folder drags don't drop
  // onto job rows, and re-dropping onto self is a no-op.
  const canAcceptDrop =
    !!onDropJob && drag?.kind === 'job' && drag.id !== job.id

  // Row is the currently-dragged source — dim it so the user sees what's
  // moving even though the browser-native drag preview is suppressed.
  const isDraggingSelf = drag?.kind === 'job' && drag.id === job.id

  const handleDragStart = (e: React.DragEvent): void => {
    e.dataTransfer.effectAllowed = 'move'
    e.dataTransfer.setData('application/x-cinna-job', job.id)
    // Chromium rasterizes the row's bounding box for the drag preview, so any
    // pixels OUTSIDE the rounded-radius come out as the row's background. The
    // idle row is transparent, which paints white in the light theme and
    // makes the preview look like a square with rounded inset. Force the
    // sidebar surface color (matches what's behind the row anyway) for the
    // duration of the drag so the preview blends in and looks rounded.
    ;(e.currentTarget as HTMLElement).style.backgroundColor =
      'var(--color-bg-secondary)'
    setDrag({ kind: 'job', id: job.id })
  }

  const handleDragEnd = (e: React.DragEvent): void => {
    setDrag(null)
    setDropTarget(false)
    ;(e.currentTarget as HTMLElement).style.backgroundColor = ''
  }

  const handleDragOver = (e: React.DragEvent): void => {
    if (!canAcceptDrop) return
    e.preventDefault()
    e.stopPropagation()
    e.dataTransfer.dropEffect = 'move'
    if (!dropTarget) setDropTarget(true)
  }

  const handleDragLeave = (): void => {
    if (dropTarget) setDropTarget(false)
  }

  const handleDrop = (e: React.DragEvent): void => {
    if (!canAcceptDrop || !onDropJob) return
    e.preventDefault()
    e.stopPropagation()
    const draggedId = e.dataTransfer.getData('application/x-cinna-job')
    if (draggedId && draggedId !== job.id) {
      onDropJob(draggedId, job.id)
    }
    setDropTarget(false)
    setDrag(null)
  }

  return (
    <div
      draggable
      onDragStart={handleDragStart}
      onDragEnd={handleDragEnd}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      className={`group flex items-center gap-1.5 px-2.5 py-1.5 rounded-md cursor-pointer text-xs transition-colors ${
        isActive
          ? 'app-nav-active text-[var(--color-text)]'
          : 'text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)]'
      } ${dropTarget ? 'ring-1 ring-inset ring-[var(--color-accent)]' : ''} ${
        isDraggingSelf ? 'opacity-40' : ''
      }`}
      onClick={() => {
        setActiveJobId(job.id)
        setActiveView('job-detail')
      }}
      onMouseEnter={() => setHovering(true)}
      onMouseLeave={() => setHovering(false)}
    >
      <span className="flex-1 truncate">{job.title}</span>
      {/*
        Two different warnings share this slot, and only one of them may be
        hidden by a hover.

        "Finish setup" (amber, `needsSetup`) is advisory — a dependency that
        still resolves, or an MCP shell to configure — so it keeps its original
        behaviour: suppressed while running (the spinner takes the trailing
        slot) and while hovering an idle row (the run-now button does), which
        is what keeps resting rows clean.

        "Incomplete setup" (red, `incompleteSetup`) is not advisory: the job
        *cannot run here*, and the run-now button is the thing it is warning
        about. Suppressing it on hover hid it at the one moment the user was
        reaching for that button — so it is shown unconditionally, and the
        button is not rendered at all on such a row (below). The row therefore
        still shows exactly one 16px trailing element in every state; the
        cleanliness the hover rule protects is untouched, because a blocked job
        is not a resting one.

        An unread result of the latest run sits between the two: under the
        run-now button on hover (like the amber marker), above the amber marker
        at rest — what the last run said is news, the setup hint is not.
        A job with no agent (`noAgent`) cannot run either, but nothing is
        broken — it needs an agent added in its form — so it wears the amber
        marker, unconditionally like the red one, and has no run-now button.

        Precedence: spinner > red marker > amber no-agent marker > run-now
        (hover) > result > amber needs-setup marker.
      */}
      {(job.incompleteSetup || job.noAgent || (job.needsSetup && !hovering && !result)) && !isRunning && (
        <span
          className={`inline-flex items-center justify-center w-4 h-4 shrink-0 ${
            job.incompleteSetup
              ? 'text-[var(--color-danger)]'
              : 'text-[var(--color-warning)]'
          }`}
          title={
            job.incompleteSetup
              ? "Incomplete setup — this job can't run on this device"
              : job.noAgent
                ? JOB_NO_AGENT_MESSAGE
                : 'A dependency needs setup on this device'
          }
          aria-label={job.incompleteSetup ? 'Incomplete setup' : job.noAgent ? 'No agent' : 'Needs setup'}
        >
          <AlertTriangle size={11} />
        </span>
      )}
      {result && ResultIcon && !job.incompleteSetup && !job.noAgent && !hovering && (
        <span
          className={`inline-flex items-center justify-center w-4 h-4 shrink-0 ${result.color}`}
        >
          <ResultIcon size={12} role="img" aria-label={result.label} />
        </span>
      )}
      {/*
        Running state takes precedence and is shown UNCONDITIONALLY (not gated
        on hover) so the user can scan the sidebar at a glance for in-progress
        jobs. Idle state only shows the run-now button on hover so resting
        rows stay clean.
      */}
      {/*
        Fixed 16x16 trailing slot so the row height never changes between
        idle (empty), hover (play button), and running (spinner) states. The
        Play button itself is the same 16x16 box (no extra padding), with
        the Play glyph centered inside via flex.
      */}
      {isRunning ? (
        <span
          className="inline-flex items-center justify-center w-4 h-4 shrink-0 text-[var(--color-success)]"
          title="A run of this job is in progress"
          aria-label="Running"
        >
          <Loader2 size={12} className="animate-spin" />
        </span>
      ) : (
        // No run-now button on a job this device cannot run: main refuses it,
        // so the button would only ever produce an error the sidebar has no
        // room to show. The red marker above holds the slot and says why.
        hovering &&
        !job.incompleteSetup &&
        !job.noAgent &&
        (job.runsOnMobile ? (
          /*
            Disabled rather than absent: a job mobile runs as the Assistant is
            not broken, and the hover says where it runs. The title hangs on a
            wrapper because a disabled button swallows its own mouse events.
          */
          <span className="inline-flex shrink-0" title={ASSISTANT_JOB_RUN_HINT} onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              disabled
              className="inline-flex items-center justify-center w-4 h-4 rounded
                bg-[var(--color-success)] text-white opacity-30 cursor-not-allowed shrink-0"
              aria-label="Run this job"
              title={ASSISTANT_JOB_RUN_HINT}
            >
              <Play size={10} />
            </button>
          </span>
        ) : (
          <button
            type="button"
            onClick={handleRunNow}
            className="inline-flex items-center justify-center w-4 h-4 rounded
              bg-[var(--color-success)] hover:brightness-110 text-white
              transition-all shrink-0"
            // The result icon gives way to this button on hover, so its label
            // travels here — the chat row folds it into its action the same way.
            title={result ? `${result.label} · Run this job` : 'Run this job'}
            aria-label="Run this job"
          >
            <Play size={10} />
          </button>
        ))
      )}
    </div>
  )
}

interface DeleteJobConfirmProps {
  jobTitle: string
  pending: boolean
  onCancel: () => void
  onConfirm: () => void
  /** Why the last attempt failed. Shown last, so it moves nothing above it. */
  error?: string | null
}

/**
 * Standard delete-job confirmation modal. Exported so other surfaces (e.g.
 * the JobDetail header's delete button) can reuse the same dialog.
 */
export function DeleteJobConfirm({
  jobTitle,
  pending,
  onCancel,
  onConfirm,
  error
}: DeleteJobConfirmProps): React.JSX.Element {
  const modalRef = useRef<HTMLDivElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  // Cancel takes focus, so Enter does not delete (ux_rules §5).
  useEffect(() => cancelRef.current?.focus(), [])
  // Undismissable while the delete runs (`ux_rules.md` §5): closing would
  // cancel nothing and only hide what is happening.
  const pendingRef = useRef(pending)
  pendingRef.current = pending

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !pendingRef.current) onCancel()
    }
    const onClick = (e: MouseEvent): void => {
      if (pendingRef.current) return
      if (modalRef.current && !modalRef.current.contains(e.target as Node)) onCancel()
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('mousedown', onClick)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('mousedown', onClick)
    }
  }, [onCancel])

  return createPortal(
    // Anchored at a fixed top, like the task delete dialog: a line appearing
    // under the buttons lengthens the card downwards and moves neither (§1).
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/25 pt-[20vh]">
      <div
        ref={modalRef}
        role="dialog"
        aria-label="Delete job"
        className="app-popover-surface w-96 rounded-lg border border-[var(--color-border)] shadow-xl p-5 space-y-4"
      >
        <div className="flex items-center gap-2 text-sm font-medium text-red-400">
          <AlertTriangle size={16} />
          Delete job
        </div>
        <p className="text-xs text-[var(--color-text-secondary)] leading-relaxed">
          Delete <strong className="text-[var(--color-text)]">{jobTitle}</strong>? The job's
          run history is kept on disk but the job itself will be removed from the sidebar.
        </p>
        <div className="flex justify-end gap-2">
          <button
            ref={cancelRef}
            type="button"
            onClick={onCancel}
            disabled={pending}
            className="px-3 py-1.5 rounded-md text-xs font-medium border border-[var(--color-border)] text-[var(--color-text-muted)] hover:text-[var(--color-text)] transition-colors disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={pending}
            className="px-3 py-1.5 rounded-md text-xs font-medium bg-red-500 hover:bg-red-600 text-white transition-colors disabled:opacity-50"
          >
            {pending ? 'Deleting…' : 'Delete'}
          </button>
        </div>
        {error && (
          <div role="alert" className="text-[11px] leading-relaxed text-[var(--color-danger)]">
            {error}
          </div>
        )}
      </div>
    </div>,
    document.body
  )
}
