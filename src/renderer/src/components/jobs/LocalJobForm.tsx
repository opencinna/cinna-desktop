import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { AlertTriangle, Bot, ChevronLeft, Loader2, Plug, Plus, X } from 'lucide-react'
import type { JobDetailData, LocalJobFormInput } from '../../../../shared/jobs'
import type { LocalScheduleItem } from '../../../../shared/localSchedules'
import { canConduct } from '../../../../shared/chatRouting'
import { jobRouting, type JobRouting } from '../../../../shared/jobRouting'
import { useAgents } from '../../hooks/useAgents'
import { useMcpProviders } from '../../hooks/useMcp'
import { AgentPickerModal, type AgentPickerItem } from '../agents/AgentPickerModal'
import { RouterBadge } from '../chat/RouterBadge'
import { useAgentColor } from '../../utils/agentColors'
import { ScheduleTimingFields, useScheduleTiming } from '../agents/local/ScheduleEditor'
import { navigateUnguarded, setLeaveGuard } from '../../stores/ui.store'

/**
 * The local job form: What (title, description, prompt), Who (ordered agents,
 * connectors, the coordinator) and When (only when run, or one inline
 * schedule). Nothing is written until the page's Create job / Save — the
 * state lives in `useLocalJobForm`, which the page owns, and the whole form is
 * sent in one `job:create-local` / `job:save-local` call.
 */

const inputClass =
  'w-full bg-[var(--color-bg)] text-[var(--color-text)] px-2.5 py-1.5 rounded-md text-xs border border-[var(--color-border)] focus:border-[var(--color-accent)] focus:outline-none'
const labelClass = 'block text-[10px] text-[var(--color-text-muted)] mb-0.5'
const sectionClass = 'rounded-lg border border-[var(--color-border)] bg-[var(--color-bg-secondary)] px-4 py-3 space-y-3'
const sectionTitleClass = 'text-xs font-semibold text-[var(--color-text)]'
const addButtonClass =
  'inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-dashed border-[var(--color-border)] text-[11px] text-[var(--color-text-secondary)] hover:text-[var(--color-text)] hover:border-[var(--color-accent)]/50 transition-colors disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:text-[var(--color-text-secondary)] disabled:hover:border-[var(--color-border)]'

/** Main's refusal for connectors with no agent (`jobFormService`), shown before it is needed. */
const CONNECTORS_NEED_AGENT = 'Connectors need an agent: add an agent first.'
const NO_AGENT_LINE = 'Add an agent to run this job; connectors need one too.'
const DEFAULT_RUNTIME_LINE = 'None of these agents can coordinate — only a local agent can.'
export const RUNS_ON_MOBILE_LINE = 'Runs on mobile as the Assistant.'

export interface LocalJobFormSource {
  /** null: an unsaved draft. */
  job: JobDetailData | null
  /** The job's inline schedule (`inline === true`), on or off. */
  inline: LocalScheduleItem | null
  /** The job's other schedules, kept on its Schedules tab. */
  otherSchedules: number
  /** The schedules could not be read: the When section says so, and Save leaves them alone. */
  schedulesError?: string | null
  /** Read the schedules again after `schedulesError`; the form re-seeds When when they load. */
  onRetrySchedules?: () => void
  retryingSchedules?: boolean
}

function joinList(items: string[]): string {
  if (items.length <= 1) return items.join('')
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`
}

export function useLocalJobForm(source: LocalJobFormSource) {
  const { job, inline, otherSchedules, schedulesError = null, onRetrySchedules, retryingSchedules = false } = source
  const { data: agents } = useAgents()
  const runsOnMobile = !!job?.runsOnMobile
  const [title, setTitle] = useState(job?.title ?? '')
  const [description, setDescription] = useState(job?.description ?? '')
  const [prompt, setPrompt] = useState(job?.prompt ?? '')
  const [agentIds, setAgentIds] = useState<string[]>(job?.agentIds ?? [])
  const [mcpIds, setMcpIds] = useState<string[]>(job?.mcpProviderIds ?? [])
  // "On a schedule" iff the inline schedule exists and is on; its timings
  // prefill the fields either way.
  const [scheduled, setScheduled] = useState(!!inline?.binding?.enabled)
  const timing = useScheduleTiming(inline ?? undefined)
  const timingKey = JSON.stringify([timing.cron, timing.timezone, timing.editorMetadata])
  const [initial, setInitial] = useState(() => ({
    title, description, prompt, agents: agentIds.join('\n'), mcps: [...mcpIds].sort().join('\n'), scheduled, timingKey
  }))

  // Schedules that failed to load and then did (Retry): When takes the job's
  // inline schedule as if the form had opened with it, without touching the
  // text the user already typed. The rebase runs a render later, once the
  // timing state has settled, so the new baseline is not stale.
  // State, not a ref: the render that first shows the reseeded schedule must
  // already leave When out of `dirty`, or a Back in that render asks to discard.
  const [rebasing, setRebasing] = useState(false)
  const hadError = useRef(!!schedulesError)
  useEffect(() => {
    if (!rebasing) return
    setRebasing(false)
    setInitial((prev) => ({ ...prev, scheduled, timingKey }))
  })
  useEffect(() => {
    if (hadError.current && !schedulesError) {
      timing.reseed(inline ?? undefined)
      setScheduled(!!inline?.binding?.enabled)
      setRebasing(true)
    }
    hadError.current = !!schedulesError
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [schedulesError])

  const agentById = useMemo(() => new Map((agents ?? []).map((a) => [a.id, a])), [agents])
  const nameOf = (id: string): string => agentById.get(id)?.name ?? 'Unknown agent'
  const routing: JobRouting = jobRouting({
    agentIds,
    mcpIds,
    canConduct: (id) => {
      const agent = agentById.get(id)
      return !!agent && canConduct(agent)
    }
  })
  const conductors = agentIds.filter((id) => {
    const agent = agentById.get(id)
    return !!agent && canConduct(agent)
  })

  const schedulable = !runsOnMobile && !schedulesError
  const dirty =
    title !== initial.title ||
    description !== initial.description ||
    prompt !== initial.prompt ||
    agentIds.join('\n') !== initial.agents ||
    [...mcpIds].sort().join('\n') !== initial.mcps ||
    (!rebasing && (scheduled !== initial.scheduled || (scheduled && timingKey !== initial.timingKey)))

  const missing: string[] = []
  if (!title.trim()) missing.push('a title')
  if (!prompt.trim()) missing.push('a prompt')
  if (!runsOnMobile && agentIds.length === 0) missing.push('an agent')
  let blocked: string | null = missing.length > 0 ? `Add ${joinList(missing)} first.` : null
  if (!blocked && schedulable && scheduled) {
    if (timing.replacement) blocked = 'Replace the advanced timing or keep it first.'
    else if (timing.selectionError) blocked = timing.selectionError
    else if (!timing.cron.trim()) blocked = 'Enter a cron rule first.'
    else if (!timing.timezone.trim()) blocked = 'Choose a timezone first.'
  }

  const toInput = (): LocalJobFormInput => ({
    title,
    description: description.trim() ? description : null,
    prompt,
    agentIds,
    mcpProviderIds: mcpIds,
    // Omitted: the schedules are left as they are (mobile job, or unreadable).
    ...(schedulable
      ? { schedule: scheduled ? { cron: timing.cron, timezone: timing.timezone, editorMetadata: timing.editorMetadata } : null }
      : {})
  })

  /** Choosing a coordinator puts it first: main conducts with the first agent that can. */
  const chooseCoordinator = (id: string): void => {
    setAgentIds((prev) => [id, ...prev.filter((other) => other !== id)])
  }
  const toggleAgent = (id: string): void => {
    setAgentIds((prev) => (prev.includes(id) ? prev.filter((other) => other !== id) : [...prev, id]))
  }
  const toggleMcp = (id: string): void => {
    setMcpIds((prev) => (prev.includes(id) ? prev.filter((other) => other !== id) : [...prev, id]))
  }

  return {
    job, runsOnMobile, otherSchedules, schedulesError, onRetrySchedules, retryingSchedules,
    title, setTitle, description, setDescription, prompt, setPrompt,
    agentIds, toggleAgent, mcpIds, toggleMcp, chooseCoordinator,
    scheduled, setScheduled, timing, routing, conductors, nameOf, agentById,
    dirty, blocked, canSave: blocked === null, toInput
  }
}

export type LocalJobFormState = ReturnType<typeof useLocalJobForm>

/**
 * What the badge beside it does not say: the badge names who routes, this adds
 * who runs directly, what the coordinator uses as tools, or why the Default
 * runtime conducts.
 */
function routingLine(form: LocalJobFormState): string {
  const { routing, mcpIds, agentIds, nameOf } = form
  if (routing.router === 'none') return mcpIds.length > 0 ? CONNECTORS_NEED_AGENT : NO_AGENT_LINE
  if (routing.router === 'direct') return `Runs directly with ${nameOf(routing.rootAgentId)}.`
  if (routing.rootAgentId === null) return DEFAULT_RUNTIME_LINE
  const others = agentIds.length > 1
  if (others && mcpIds.length > 0) return 'The other agents and the connectors are its tools.'
  return others ? 'The other agents are its tools.' : 'The connectors are its tools.'
}

/** Focus after a chip's × is pressed: the × now at its place, the one before, or the Add button. Never <body>. */
function useRemoveFocus() {
  const box = useRef<HTMLDivElement>(null)
  const focusAt = useRef<number | null>(null)
  useLayoutEffect(() => {
    if (focusAt.current === null || !box.current) return
    const index = focusAt.current
    focusAt.current = null
    const removes = box.current.querySelectorAll<HTMLElement>('button[data-remove]')
    ;(removes[index] ?? removes[index - 1] ?? box.current.querySelector<HTMLElement>('button[data-add]'))?.focus()
  })
  /** The × handler: the second click of a double click lands on the next chip's ×, so it is ignored. */
  const remove = (index: number, go: () => void) => (event: React.MouseEvent): void => {
    if (event.detail > 1) return
    focusAt.current = index
    go()
  }
  return { box, remove }
}

export function LocalJobForm({ form, disabled = false }: { form: LocalJobFormState; disabled?: boolean }): React.JSX.Element {
  const { data: agents } = useAgents()
  const { data: mcpProviders } = useMcpProviders()
  const colorOf = useAgentColor()
  const [agentPickerOpen, setAgentPickerOpen] = useState(false)
  const [connectorPickerOpen, setConnectorPickerOpen] = useState(false)
  const routingId = useId()
  const whenName = useId()
  const coordinatorId = useId()
  const agentChips = useRemoveFocus()
  const connectorChips = useRemoveFocus()

  const agentItems = useMemo<AgentPickerItem[]>(() => {
    // `enabled` is the user's own toggle; a chat's conductor is not a job's
    // agent, and an agent in an Agent Vault runs no jobs (main refuses both).
    const sectionOrder: Record<string, { label: string; rank: number }> = {
      agent: { label: 'My Agents', rank: 0 },
      app_mcp_route: { label: 'Shared with Me', rank: 1 },
      identity: { label: 'People', rank: 2 },
      local: { label: 'Local', rank: 3 }
    }
    const withGroup = (agents ?? [])
      .filter((a) => a.enabled && !a.conductor && a.source !== 'vault')
      .map((a) => {
        const key = a.source === 'remote' ? (a.remoteTargetType ?? 'agent') : 'local'
        const group = sectionOrder[key] ?? { label: 'Other', rank: 99 }
        return {
          item: { id: a.id, name: a.name, description: a.description, meta: a.protocol ? a.protocol.toUpperCase() : null, group: group.label } as AgentPickerItem,
          rank: group.rank
        }
      })
    withGroup.sort((a, b) => a.rank - b.rank)
    return withGroup.map((g) => g.item)
  }, [agents])

  const connectorItems = useMemo<AgentPickerItem[]>(
    () => (mcpProviders ?? []).map((m) => ({ id: m.id, name: m.name, description: null, meta: 'MCP', group: null, iconKind: 'connector' as const })),
    [mcpProviders]
  )

  const { routing, nameOf } = form
  const noAgent = form.agentIds.length === 0
  const rootAgent = routing.router === 'none' ? null : routing.rootAgentId ? form.agentById.get(routing.rootAgentId) ?? null : null

  return (
    <fieldset disabled={disabled} className="min-w-0 space-y-4">
      <section aria-label="What" className={sectionClass}>
        <h2 className={sectionTitleClass}>What</h2>
        <label className="block">
          <span className={labelClass}>Title</span>
          <input value={form.title} onChange={(e) => form.setTitle(e.target.value)} className={inputClass} placeholder="What does this job do?" />
        </label>
        <label className="block">
          <span className={labelClass}>
            Description <span className="text-[var(--color-text-muted)]">(optional)</span>
          </span>
          <input value={form.description} onChange={(e) => form.setDescription(e.target.value)} className={inputClass} placeholder="Short summary shown next to the job title" />
        </label>
        <label className="block">
          <span className={labelClass}>Prompt</span>
          <textarea
            value={form.prompt}
            onChange={(e) => form.setPrompt(e.target.value)}
            rows={6}
            className={`${inputClass} font-mono`}
            placeholder="The message that will be sent at the start of each run"
          />
        </label>
      </section>

      <section aria-label="Who" className={sectionClass}>
        <h2 className={sectionTitleClass}>Who</h2>
        {form.runsOnMobile ? (
          <p className="text-xs text-[var(--color-text-secondary)]">{RUNS_ON_MOBILE_LINE}</p>
        ) : (
          <>
            <div>
              <span className={labelClass}>Agents</span>
              <div ref={agentChips.box} className="flex flex-wrap items-center gap-1.5">
                {form.agentIds.map((id, index) => {
                  const name = nameOf(id)
                  const color = colorOf(id)
                  return (
                    <div
                      key={id}
                      className="flex items-center gap-1 pl-1.5 pr-1 py-1 rounded-lg border"
                      style={{ color: color.border, borderColor: color.border, backgroundColor: color.bg }}
                    >
                      <Bot size={12} className="shrink-0" />
                      <span className="text-[11px] font-medium whitespace-nowrap">{name}</span>
                      <button
                        type="button"
                        data-remove
                        onClick={agentChips.remove(index, () => form.toggleAgent(id))}
                        className="ml-0.5 p-0.5 rounded hover:bg-black/10 [[data-theme=light]_&]:hover:bg-black/5 transition-colors"
                        aria-label={`Remove agent ${name}`}
                      >
                        <X size={11} />
                      </button>
                    </div>
                  )
                })}
                <button type="button" data-add onClick={() => setAgentPickerOpen(true)} className={addButtonClass}>
                  <Plus size={12} /> Add agent
                </button>
              </div>
            </div>
            <div>
              <span className={labelClass}>Connectors</span>
              <div ref={connectorChips.box} className="flex flex-wrap items-center gap-1.5">
                {form.mcpIds.map((id, index) => {
                  const name = (mcpProviders ?? []).find((m) => m.id === id)?.name ?? 'Unknown connector'
                  return (
                    <div
                      key={id}
                      className="flex items-center gap-1 pl-1.5 pr-1 py-1 rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)] text-[var(--color-text-secondary)]"
                    >
                      <Plug size={12} className="shrink-0" />
                      <span className="text-[11px] font-medium whitespace-nowrap">{name}</span>
                      <button
                        type="button"
                        data-remove
                        onClick={connectorChips.remove(index, () => form.toggleMcp(id))}
                        className="ml-0.5 p-0.5 rounded hover:bg-[var(--color-bg-hover)] transition-colors"
                        aria-label={`Remove connector ${name}`}
                      >
                        <X size={11} />
                      </button>
                    </div>
                  )
                })}
                {/* A disabled button swallows its own hover, so the tooltip hangs on a wrapper. */}
                <span className="inline-flex" title={noAgent ? CONNECTORS_NEED_AGENT : undefined}>
                  <button
                    type="button"
                    data-add
                    onClick={() => setConnectorPickerOpen(true)}
                    disabled={noAgent}
                    aria-describedby={noAgent ? routingId : undefined}
                    className={addButtonClass}
                  >
                    <Plus size={12} /> Add connector
                  </button>
                </span>
              </div>
            </div>
            {routing.router === 'coordinator' && form.conductors.length > 0 && (
              <div>
                <label htmlFor={coordinatorId} className={labelClass}>Coordinator</label>
                {form.conductors.length > 1 ? (
                  <select
                    id={coordinatorId}
                    value={routing.rootAgentId ?? ''}
                    onChange={(e) => form.chooseCoordinator(e.target.value)}
                    className={`${inputClass} h-7 py-0 cursor-pointer`}
                  >
                    {form.conductors.map((id) => (
                      <option key={id} value={id}>{nameOf(id)}</option>
                    ))}
                  </select>
                ) : (
                  // One candidate, nothing to choose: plain text in a box of the select's height.
                  <p id={coordinatorId} className="flex h-7 items-center text-xs text-[var(--color-text)] truncate">
                    {nameOf(form.conductors[0])}
                  </p>
                )}
              </div>
            )}
            {/* One line, whatever the routing, and as tall as the badge: it never appears, wraps or grows under the pointer. */}
            <div className="flex min-h-[26px] items-center justify-between gap-3">
              <p id={routingId} className="min-w-0 truncate text-[10px] text-[var(--color-text-muted)]" title={routingLine(form)}>{routingLine(form)}</p>
              {routing.router !== 'none' && (
                <div className="shrink-0">
                  <RouterBadge
                    router={routing.router}
                    connectionAgent={routing.router === 'direct' ? rootAgent : null}
                    agentName={routing.router === 'direct' ? nameOf(routing.rootAgentId) : undefined}
                    conductorName={routing.router === 'coordinator' && rootAgent ? rootAgent.name : undefined}
                  />
                </div>
              )}
            </div>
            <AgentPickerModal
              open={agentPickerOpen}
              title="Add agent"
              multiSelect
              items={agentItems}
              selectedIds={new Set(form.agentIds)}
              onToggle={form.toggleAgent}
              onClose={() => setAgentPickerOpen(false)}
              searchPlaceholder="Search agents…"
              emptyLabel="Nothing to add"
            />
            <AgentPickerModal
              open={connectorPickerOpen}
              title="Add connector"
              multiSelect
              items={connectorItems}
              selectedIds={new Set(form.mcpIds)}
              onToggle={form.toggleMcp}
              onClose={() => setConnectorPickerOpen(false)}
              searchPlaceholder="Search connectors…"
              emptyLabel="No connectors"
            />
          </>
        )}
      </section>

      {!form.runsOnMobile && (
        <section aria-label="When" className={sectionClass}>
          <h2 className={sectionTitleClass}>When</h2>
          {form.schedulesError ? (
            <div role="alert" className="flex items-center justify-between gap-3 text-xs text-[var(--color-danger)]">
              <span className="min-w-0">{form.schedulesError}</span>
              {form.onRetrySchedules && (
                <button
                  type="button"
                  onClick={form.onRetrySchedules}
                  disabled={form.retryingSchedules}
                  className="shrink-0 rounded-md border border-[var(--color-border)] px-3 py-1 text-xs font-medium text-[var(--color-text)] hover:bg-[var(--color-bg-hover)] disabled:opacity-50"
                >
                  {form.retryingSchedules ? 'Retrying…' : 'Retry'}
                </button>
              )}
            </div>
          ) : (
            <>
              <div role="radiogroup" aria-label="When" className="flex flex-wrap gap-4">
                <label className="inline-flex items-center gap-1.5 text-xs text-[var(--color-text)] cursor-pointer">
                  <input type="radio" name={whenName} checked={!form.scheduled} onChange={() => form.setScheduled(false)} className="accent-[var(--color-accent)]" />
                  Only when I run it
                </label>
                <label className="inline-flex items-center gap-1.5 text-xs text-[var(--color-text)] cursor-pointer">
                  <input type="radio" name={whenName} checked={form.scheduled} onChange={() => form.setScheduled(true)} className="accent-[var(--color-accent)]" />
                  On a schedule
                </label>
              </div>
              {form.scheduled && <ScheduleTimingFields timing={form.timing} scale="chrome" />}
            </>
          )}
          {form.otherSchedules > 0 && (
            <p className="text-[10px] text-[var(--color-text-muted)]">
              {form.otherSchedules} more schedule{form.otherSchedules === 1 ? '' : 's'} on the Schedules tab.
            </p>
          )}
        </section>
      )}
    </fieldset>
  )
}

/**
 * The page around the form: Back, the heading, the primary action, and the
 * error slot under the header. Create job / Save stays disabled until the form
 * is complete, with what is missing in its tooltip (no per-keystroke hint).
 * A failed save keeps everything as typed and says why (ux_rules §6).
 */
export function LocalJobFormPage({
  form,
  heading,
  actionLabel,
  pending,
  error,
  onSubmit,
  onLeave,
  headerExtra
}: {
  form: LocalJobFormState
  heading: string
  actionLabel: string
  pending: boolean
  error: string | null
  onSubmit: () => void
  onLeave: () => void
  headerExtra?: React.ReactNode
}): React.JSX.Element {
  // The discard question: from Back, or from a click elsewhere in the app that
  // the leave guard held. `proceed` is what Discard does; `cancel` what
  // Keep editing does besides closing the question.
  const [discard, setDiscard] = useState<{ proceed: () => void; cancel: () => void } | null>(null)
  const blockedId = useId()
  // While there is unsaved work, any way out of the page asks first. The page
  // itself leaves through `navigateUnguarded` (saved, deleted, discarded).
  useEffect(() => {
    if (!form.dirty) return
    setLeaveGuard((decision) => setDiscard(decision))
    return () => setLeaveGuard(null)
  }, [form.dirty])
  const back = (): void => {
    if (form.dirty) setDiscard({ proceed: () => navigateUnguarded(onLeave), cancel: () => undefined })
    else onLeave()
  }
  const inactive = pending || !form.canSave
  return (
    <div className="flex-1 overflow-y-auto pt-[var(--topbar-h)]">
      <div data-sidebar-band-limit className="max-w-2xl mx-auto px-6 py-6 space-y-6">
        <header className="flex items-center justify-between gap-4">
          <button
            type="button"
            onClick={back}
            className="inline-flex items-center gap-1 text-xs text-[var(--color-text-muted)] hover:text-[var(--color-text)] transition-colors"
          >
            <ChevronLeft size={14} />
            Back
          </button>
          <h1 className="flex-1 text-base font-semibold text-[var(--color-text)] truncate">{heading}</h1>
          {headerExtra}
          {/* aria-disabled, not disabled: it stays focusable and hoverable, so the
              reason is read out and shown; the click does nothing meanwhile. */}
          <button
            type="button"
            onClick={() => { if (!inactive) onSubmit() }}
            aria-disabled={inactive}
            aria-describedby={!pending && form.blocked ? blockedId : undefined}
            title={form.blocked ?? undefined}
            className="shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium
              bg-[var(--color-accent)] text-white transition-colors
              aria-disabled:opacity-30 aria-disabled:cursor-not-allowed [&:not([aria-disabled=true])]:hover:bg-[var(--color-accent-hover)]"
          >
            {pending && <Loader2 size={12} className="animate-spin" />}
            {actionLabel}
          </button>
          {form.blocked && <span id={blockedId} className="sr-only">{form.blocked}</span>}
        </header>

        {error && (
          <div
            role="alert"
            className="text-xs text-[var(--color-danger)] bg-[var(--color-danger)]/10 border border-[var(--color-danger)]/30 rounded-md px-3 py-2"
          >
            {error}
          </div>
        )}

        <LocalJobForm form={form} disabled={pending} />
      </div>
      {discard && (
        <DiscardChangesConfirm
          draft={!form.job}
          onCancel={() => {
            discard.cancel()
            setDiscard(null)
          }}
          onConfirm={() => {
            const { proceed } = discard
            setDiscard(null)
            proceed()
          }}
        />
      )}
    </div>
  )
}

/** Back over unsaved changes. Built like `DeleteJobConfirm`; Keep editing takes focus. */
export function DiscardChangesConfirm({
  draft,
  onCancel,
  onConfirm
}: {
  draft: boolean
  onCancel: () => void
  onConfirm: () => void
}): React.JSX.Element {
  const modalRef = useRef<HTMLDivElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  useEffect(() => cancelRef.current?.focus(), [])
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onCancel()
    }
    const onClick = (e: MouseEvent): void => {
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
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/25 pt-[20vh]">
      <div
        ref={modalRef}
        role="dialog"
        aria-label="Discard changes?"
        className="app-popover-surface w-96 rounded-lg border border-[var(--color-border)] shadow-xl p-5 space-y-4"
      >
        <div className="flex items-center gap-2 text-sm font-medium text-[var(--color-danger)]">
          <AlertTriangle size={16} />
          Discard changes?
        </div>
        <p className="text-xs text-[var(--color-text-secondary)] leading-relaxed">
          {draft
            ? 'This job has not been created. What you entered will be lost.'
            : 'Your changes to this job have not been saved. The job stays as it was.'}
        </p>
        <div className="flex justify-end gap-2">
          <button
            ref={cancelRef}
            type="button"
            onClick={onCancel}
            className="px-3 py-1.5 rounded-md text-xs font-medium border border-[var(--color-border)] text-[var(--color-text-muted)] hover:text-[var(--color-text)] transition-colors"
          >
            Keep editing
          </button>
          <button
            type="button"
            onClick={onConfirm}
            className="px-3 py-1.5 rounded-md text-xs font-medium bg-[var(--color-danger)] hover:brightness-110 text-white transition-colors"
          >
            Discard
          </button>
        </div>
      </div>
    </div>,
    document.body
  )
}

