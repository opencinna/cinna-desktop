import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react'
import { Bot, ChevronDown } from 'lucide-react'
import type { JobDetailData, JobPatchDto } from '../../../../shared/jobs'
import { useUpdateJob } from '../../hooks/useJobs'
import { useCinnaAgents } from '../../hooks/useCinna'
import { AgentPickerModal, type AgentPickerItem } from '../agents/AgentPickerModal'
import { unwrapIpcError } from '../../utils/ipcError'

/**
 * The Cinna Task job form: title, description, prompt, the Cinna agent and the
 * priority, auto-saved on debounce. A local job has its own form with an
 * explicit Save (`LocalJobForm`).
 */

interface JobEditFormProps {
  job: JobDetailData
}

export type JobEditFormFlushResult =
  | { ok: true }
  | { ok: false; error: string }

export interface JobEditFormHandle {
  /**
   * Apply any pending local changes synchronously (bypassing the debounce) and
   * resolve once the server roundtrip completes. Used by the "Save" button in
   * `JobEditPage` so navigation only happens after the patch is persisted.
   */
  flush: () => Promise<JobEditFormFlushResult>
}

const DEBOUNCE_MS = 600

const inputClass =
  'w-full bg-[var(--color-bg)] text-[var(--color-text)] px-2.5 py-1.5 rounded-md text-xs border border-[var(--color-border)] focus:border-[var(--color-accent)] focus:outline-none'

const CINNA_PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const
type CinnaPriority = (typeof CINNA_PRIORITIES)[number]

function asPriority(value: string | null): CinnaPriority {
  if (value && (CINNA_PRIORITIES as readonly string[]).includes(value)) {
    return value as CinnaPriority
  }
  return 'normal'
}

export const JobEditForm = forwardRef<JobEditFormHandle, JobEditFormProps>(function JobEditForm(
  { job },
  ref
): React.JSX.Element {
  const { data: cinnaAgents } = useCinnaAgents()
  const updateJob = useUpdateJob()

  const [title, setTitle] = useState(job.title)
  const [description, setDescription] = useState(job.description ?? '')
  const [prompt, setPrompt] = useState(job.prompt)
  const [cinnaAgentId, setCinnaAgentId] = useState<string>(job.cinnaAgentId ?? '')
  const [cinnaPriority, setCinnaPriority] = useState<CinnaPriority>(asPriority(job.cinnaPriority))

  // Reset local state when switching jobs
  const lastJobIdRef = useRef(job.id)
  useEffect(() => {
    if (lastJobIdRef.current === job.id) return
    lastJobIdRef.current = job.id
    setTitle(job.title)
    setDescription(job.description ?? '')
    setPrompt(job.prompt)
    setCinnaAgentId(job.cinnaAgentId ?? '')
    setCinnaPriority(asPriority(job.cinnaPriority))
  }, [job.id, job])

  // Snapshot of last-persisted values so we only PATCH what changed.
  const snapshotRef = useRef({
    title: job.title,
    description: job.description ?? '',
    prompt: job.prompt,
    cinnaAgentId: job.cinnaAgentId ?? '',
    cinnaPriority: asPriority(job.cinnaPriority)
  })

  useEffect(() => {
    snapshotRef.current = {
      title: job.title,
      description: job.description ?? '',
      prompt: job.prompt,
      cinnaAgentId: job.cinnaAgentId ?? '',
      cinnaPriority: asPriority(job.cinnaPriority)
    }
  }, [job])

  const buildPatch = (): JobPatchDto => {
    const snap = snapshotRef.current
    const patch: JobPatchDto = {}
    if (title !== snap.title) patch.title = title
    if (description !== snap.description) patch.description = description || null
    if (prompt !== snap.prompt) patch.prompt = prompt
    if (cinnaAgentId !== snap.cinnaAgentId) patch.cinnaAgentId = cinnaAgentId || null
    if (cinnaPriority !== snap.cinnaPriority) patch.cinnaPriority = cinnaPriority
    return patch
  }

  useEffect(() => {
    const patch = buildPatch()
    if (Object.keys(patch).length === 0) return

    const handle = setTimeout(() => {
      if (!title.trim() || !prompt.trim()) return
      updateJob.mutate({ jobId: job.id, patch })
    }, DEBOUNCE_MS)
    return () => clearTimeout(handle)
  }, [title, description, prompt, cinnaAgentId, cinnaPriority, job.id])

  useImperativeHandle(
    ref,
    () => ({
      flush: async () => {
        if (!title.trim()) return { ok: false, error: 'Title is required' }
        if (!prompt.trim()) return { ok: false, error: 'Prompt is required' }
        const patch = buildPatch()
        if (Object.keys(patch).length === 0) return { ok: true }
        try {
          await updateJob.mutateAsync({ jobId: job.id, patch })
          return { ok: true }
        } catch (err) {
          // Unwrapped at the catch, rendered one level up: `JobEditPage`
          // does `setError(result.error)`. `job:update` throws, so without
          // this a failed save shows the user the channel name first.
          return { ok: false, error: unwrapIpcError(err, 'Could not save the job.') }
        }
      }
    }),
    [title, description, prompt, cinnaAgentId, cinnaPriority, job.id, updateJob]
  )

  const [cinnaAgentPickerOpen, setCinnaAgentPickerOpen] = useState(false)

  const cinnaAgentItems = useMemo<AgentPickerItem[]>(
    () =>
      (cinnaAgents ?? []).map((a) => ({
        id: a.id,
        name: a.name,
        description: a.description,
        meta: 'Cinna',
        group: null
      })),
    [cinnaAgents]
  )

  const selectedCinnaAgent = (cinnaAgents ?? []).find((a) => a.id === cinnaAgentId)

  return (
    <div className="space-y-3">
      {/* Title */}
      <div>
        <label className="block text-[10px] text-[var(--color-text-muted)] mb-0.5">Title</label>
        <input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          className={inputClass}
          placeholder="What does this job do?"
        />
      </div>

      {/* Description */}
      <div>
        <label className="block text-[10px] text-[var(--color-text-muted)] mb-0.5">
          Description <span className="text-[var(--color-text-muted)]">(optional)</span>
        </label>
        <input
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          className={inputClass}
          placeholder="Short summary shown next to the job title"
        />
      </div>

      {/* Prompt */}
      <div>
        <label className="block text-[10px] text-[var(--color-text-muted)] mb-0.5">Prompt</label>
        <textarea
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          rows={6}
          className={`${inputClass} font-mono`}
          placeholder="The message that will be sent at the start of each run"
        />
      </div>

      {/* Cinna agent */}
      <div>
        <label className="block text-[10px] text-[var(--color-text-muted)] mb-0.5">
          Cinna Agent
        </label>
        <button
          type="button"
          onClick={() => setCinnaAgentPickerOpen(true)}
          className={`${inputClass} cursor-pointer flex items-center gap-2 text-left`}
        >
          <Bot
            size={13}
            className={
              selectedCinnaAgent
                ? 'text-[var(--color-accent)]'
                : 'text-[var(--color-text-muted)]'
            }
          />
          <span
            className={`flex-1 truncate ${
              selectedCinnaAgent
                ? 'text-[var(--color-text)]'
                : 'text-[var(--color-text-muted)]'
            }`}
          >
            {selectedCinnaAgent ? selectedCinnaAgent.name : 'Select an agent…'}
          </span>
          <ChevronDown size={13} className="text-[var(--color-text-muted)] shrink-0" />
        </button>
        <AgentPickerModal
          open={cinnaAgentPickerOpen}
          title="Select Cinna Agent"
          items={cinnaAgentItems}
          selectedId={cinnaAgentId || null}
          onSelect={(id) => setCinnaAgentId(id ?? '')}
          onClose={() => setCinnaAgentPickerOpen(false)}
          searchPlaceholder="Search Cinna agents…"
          emptyLabel="No Cinna agents available"
        />
      </div>

      {/* Priority */}
      <div>
        <label className="block text-[10px] text-[var(--color-text-muted)] mb-0.5">
          Priority
        </label>
        <select
          value={cinnaPriority}
          onChange={(e) => setCinnaPriority(asPriority(e.target.value))}
          className={`${inputClass} cursor-pointer`}
        >
          {CINNA_PRIORITIES.map((p) => (
            <option key={p} value={p}>
              {p.charAt(0).toUpperCase() + p.slice(1)}
            </option>
          ))}
        </select>
      </div>
    </div>
  )
})
