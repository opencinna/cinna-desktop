import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Loader2, Square, TerminalSquare } from 'lucide-react'
import type { SyncOverview, SyncOverviewGroup, SyncSessionRow } from '../../../../shared/syncOverview'
import { useLocalDev } from '../../hooks/useLocalDev'
import { refreshSyncOverview, useSyncOverview } from '../../hooks/useSyncOverview'
import { useUIStore, navigate as navigateGuarded } from '../../stores/ui.store'
import { useChatStore } from '../../stores/chat.store'
import { useLocalDevStore } from '../../stores/localDev.store'
import { unwrapIpcError } from '../../utils/ipcError'
import { useHoverPopover } from '../ui/useHoverPopover'
import { metaPopoverClass } from '../chat/SessionActivityBadges'

const ICON_SIZE = 14

/**
 * One click opens the build composer, or the setup steps that lead to it.
 *
 * Before setup (`consent`, `declined`) the click opens the consent modal
 * instead. It is the only way into that question: nothing asks it
 * unprompted, so a user who never clicks here is never asked.
 *
 * It also says what syncs on this computer, for every profile: a green dot
 * while a Mutagen session is connected, and on hover or focus a popover of
 * the sessions and running build turns. It shows whenever something is
 * listed, on a local profile too; then, outside setup, a click pins the popover.
 */
export function LocalDevStatusButton(): React.JSX.Element | null {
  const state = useLocalDev()
  const overview = useSyncOverview()
  const popover = useHoverPopover<HTMLButtonElement, HTMLDivElement>('above-left', {
    // A row's refusal line grows the popover: upward, so it never covers its own trigger.
    keepTopWhileOpen: false
  })
  const listing = overview.active

  const { open, setOpen } = popover
  // Read the sessions again whenever the popover opens.
  useEffect(() => {
    if (open) refreshSyncOverview()
  }, [open])
  useEffect(() => {
    if (!listing && open) setOpen(false)
  }, [listing, open, setOpen])

  const offered = state.phase === 'consent' || state.phase === 'declined'
  const navigates =
    offered || state.phase === 'installing' || state.phase === 'attention' || state.phase === 'ready'
  if (!navigates && !listing) return null

  const status = offered
    ? 'Set up local development'
    : state.phase === 'installing'
      ? state.percent === undefined
        ? `Setting up local development — ${state.step}`
        : `Setting up local development — ${state.step} (${Math.round(state.percent)}%)`
      : state.phase === 'attention'
        ? `Local development needs attention — ${state.detail}`
        : state.phase === 'ready'
          ? 'Local development is ready — start building'
          : null

  const label = offered
    ? 'Set up local development'
    : state.phase === 'installing'
      ? 'Setting up local development'
      : state.phase === 'attention'
        ? 'Local development needs attention'
        : state.phase === 'ready'
          ? 'Local development is ready — start building'
          : 'Sync sessions'

  const navigate = (): void => {
    popover.close()
    if (offered) { useLocalDevStore.getState().setConsentOpen(true); return }
    useLocalDevStore.getState().setPageMode('chat')
    useUIStore.getState().setActiveView('local-development')
    useLocalDevStore.getState().requestComposerFocus()
  }

  const { onClick: pin, onKeyDown: popoverKeys, ...hoverProps } = popover.triggerProps
  const triggerProps = listing
    ? {
        ...hoverProps,
        onClick: navigates ? navigate : pin,
        // Enter and Space activate the button (navigate); only ArrowDown goes into the popover.
        onKeyDown: navigates
          ? (event: React.KeyboardEvent) => { if (event.key === 'ArrowDown') popoverKeys(event) }
          : popoverKeys
      }
    : { onClick: navigate }

  return (
    <>
      <button
        ref={popover.triggerRef}
        type="button"
        // The native tooltip only when there is nothing to list: the popover's first line says the same then.
        title={listing ? undefined : status ?? undefined}
        aria-label={label}
        className="relative p-1.5 rounded-md text-[var(--color-text-muted)] hover:text-[var(--color-text)] hover:bg-[var(--color-bg-hover)] transition-colors"
        {...triggerProps}
        aria-haspopup={listing ? 'dialog' : offered ? 'dialog' : undefined}
      >
        {state.phase === 'installing' ? (
          <Loader2 size={ICON_SIZE} className="animate-spin" />
        ) : (
          <TerminalSquare size={ICON_SIZE} />
        )}
        {state.phase === 'attention' ? (
          <span data-dot="warning" className="absolute top-0.5 right-0.5 w-1.5 h-1.5 rounded-full bg-[var(--color-warning)]" />
        ) : overview.connected ? (
          <span data-dot="connected" className="absolute top-0.5 right-0.5 w-1.5 h-1.5 rounded-full bg-[var(--color-success)]" />
        ) : null}
      </button>
      {listing && popover.open &&
        createPortal(
          <div
            ref={popover.popoverRef}
            aria-label="Sync sessions"
            style={popover.style ?? { position: 'fixed', visibility: 'hidden' }}
            className={metaPopoverClass}
            {...popover.popoverProps}
          >
            <SyncOverviewList overview={overview} status={status} onOpened={popover.close} />
          </div>,
          document.body
        )}
    </>
  )
}

/**
 * The groups, in the order they had when the popover opened: a poll that
 * reorders them would otherwise slide a different row under the pointer
 * (`ux_rules.md` §1). New rows join at the end of their group. A session the
 * user stopped stays in its place, reading "Stopped", until the popover
 * closes: the row below must not slide under the pointer.
 */
function SyncOverviewList({ overview, status, onOpened }: {
  overview: SyncOverview
  status: string | null
  onOpened: () => void
}): React.JSX.Element {
  const order = useRef<{ groups: string[]; rows: Map<string, string[]> } | null>(null)
  /** The last overview each group and session was seen in, for the stopped ones that have left it. */
  const seen = useRef<{ groups: Map<string, SyncOverviewGroup>; sessions: Map<string, SyncSessionRow> }>({ groups: new Map(), sessions: new Map() })
  /** Sessions being stopped or stopped: kept in place even after the overview stops listing them. */
  const [retained, setRetained] = useState<ReadonlySet<string>>(new Set())
  const [stoppedIds, setStoppedIds] = useState<ReadonlySet<string>>(new Set())
  const retain = (id: string, on: boolean): void => setRetained((ids) => {
    const next = new Set(ids)
    if (on) next.add(id)
    else next.delete(id)
    return next
  })
  const groups = useMemo(() => {
    const held = order.current ?? { groups: [], rows: new Map<string, string[]>() }
    for (const group of overview.groups) {
      seen.current.groups.set(group.key, group)
      for (const session of group.sessions) seen.current.sessions.set(session.identifier, session)
    }
    const known = new Set(held.groups)
    const groupOrder = [...held.groups, ...overview.groups.map((g) => g.key).filter((key) => !known.has(key))]
    const current = new Map(overview.groups.map((g) => [g.key, g]))
    const rows = new Map<string, string[]>()
    const result: SyncOverviewGroup[] = []
    for (const key of groupOrder) {
      const group = current.get(key)
      const before = held.rows.get(key) ?? []
      const listed = new Map((group?.sessions ?? []).map((s) => [s.identifier, s]))
      // Every row ever listed keeps its place, gone or not: the overview that follows a
      // Stop can arrive before the Stop's own answer says the row was stopped.
      const ids = [...before, ...[...listed.keys()].filter((id) => !before.includes(id))]
      rows.set(key, ids)
      const base = group ?? seen.current.groups.get(key)
      if (!base) continue
      const kept = ids.flatMap((id) => listed.get(id) ?? (retained.has(id) ? seen.current.sessions.get(id) : undefined) ?? [])
      // A group with nothing left to show is omitted; one with only stopped rows stays for them.
      if (kept.length === 0 && (group?.builds.length ?? 0) === 0) continue
      result.push({ ...base, builds: group ? base.builds : [], sessions: kept })
    }
    order.current = { groups: groupOrder, rows }
    return result
  }, [overview, retained])

  return (
    <>
      {status && <p className="px-3 pb-1.5 text-[var(--color-text)]">{status}</p>}
      <div className="max-h-80 overflow-y-auto">
        {groups.map((group) => (
          <section key={group.key} aria-label={group.label}>
            <p className="px-3 pt-1 truncate text-[10px] font-semibold uppercase tracking-wider text-[var(--color-text-muted)]" title={group.label}>
              {group.label}
            </p>
            <ul className="list-none m-0 p-0">
              {group.builds.map((build) => (
                <li key={`build:${build.chatId}`}>
                  <BuildRow title={build.title ?? 'Build session'} opens={group.active ? build.chatId : null} onOpened={onOpened} />
                </li>
              ))}
              {group.sessions.map((session) => (
                <li key={session.identifier}>
                  <SessionRow
                    session={session}
                    showWhere={group.profileId === null && session.kind === 'cinna'}
                    stopped={stoppedIds.has(session.identifier)}
                    onRetain={(on) => retain(session.identifier, on)}
                    onStopped={() => setStoppedIds((ids) => new Set(ids).add(session.identifier))}
                  />
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </>
  )
}

function BuildRow({ title, opens, onOpened }: { title: string; opens: string | null; onOpened: () => void }): React.JSX.Element {
  const body = (
    <>
      <span className="min-w-0 flex-1 truncate font-medium text-[var(--color-text)]" title={title}>{title}</span>
      <span className="shrink-0 text-[var(--color-text-muted)]">Running</span>
    </>
  )
  if (!opens) return <div className="px-3 py-1.5 flex items-center gap-2">{body}</div>
  return (
    <button
      type="button"
      onClick={() => {
        onOpened()
        navigateGuarded(() => {
          useChatStore.getState().setActiveChatId(opens)
          useUIStore.getState().setActiveView('chat')
        })
      }}
      className="w-full px-3 py-1.5 flex items-center gap-2 text-left hover:bg-[var(--color-bg-hover)] focus-visible:outline-none focus-visible:bg-[var(--color-bg-hover)] transition-colors"
    >
      {body}
    </button>
  )
}

function SessionRow({ session, showWhere, stopped, onRetain, onStopped }: {
  session: SyncSessionRow
  showWhere: boolean
  stopped: boolean
  /** Keep this row in place while its Stop runs (the overview may stop listing it before the answer arrives). */
  onRetain: (on: boolean) => void
  onStopped: () => void
}): React.JSX.Element {
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const stop = async (): Promise<void> => {
    if (pending) return
    setPending(true)
    setError(null)
    onRetain(true)
    try {
      const result = await window.api.localDev.stopSyncSession(session.identifier)
      // A refused stop stays retained too: the overview read after it may no
      // longer list the session (a timeout whose pause did land), and the
      // row would leave with its error.
      if (result.ok) onStopped()
      else setError(`Could not stop syncing ${session.label}: ${result.error}`)
    } catch (err) {
      setError(`Could not stop syncing ${session.label}: ${unwrapIpcError(err, 'Try again.')}`)
    } finally {
      setPending(false)
    }
  }
  // A healthy session says nothing about its state (rule 2); only what needs a look.
  const facts: { text: string; className: string }[] = []
  if (session.state === 'connecting') facts.push({ text: 'Connecting', className: 'text-[var(--color-text-muted)]' })
  if (session.state === 'error') facts.push({ text: 'Error', className: 'text-[var(--color-danger)]' })
  if (session.mode === 'foreground') facts.push({ text: 'cinna dev', className: 'text-[var(--color-text-muted)]' })
  if (session.conflictCount > 0) {
    facts.push({ text: `${session.conflictCount} ${session.conflictCount === 1 ? 'conflict' : 'conflicts'}`, className: 'text-[var(--color-warning)]' })
  }
  const where = showWhere ? [session.folder, session.server].filter((part): part is string => !!part).join(' · ') : ''
  return (
    <div className="group px-3 py-1.5 space-y-0.5">
      <div className="flex items-center gap-2">
        <div className="min-w-0 flex-1">
          <p className="truncate font-medium text-[var(--color-text)]" title={session.label}>{session.label}</p>
          {stopped ? (
            <p className="text-[var(--color-text-muted)]">Stopped</p>
          ) : (
            <>
              {facts.length > 0 && (
                <p className="truncate">
                  {facts.map((fact, index) => (
                    <span key={fact.text} className={fact.className}>
                      {index > 0 && <span className="text-[var(--color-text-muted)]"> · </span>}
                      {fact.text}
                    </span>
                  ))}
                </p>
              )}
              {where && <p className="break-words text-[var(--color-text-muted)]">{where}</p>}
            </>
          )}
        </div>
        {/* Always in the layout, shown on row hover and keyboard focus, so nothing moves when it appears (§1). */}
        {!stopped && (
          <button
            type="button"
            title="Stop syncing"
            aria-label={`Stop syncing ${session.label}`}
            aria-disabled={pending || undefined}
            onClick={() => void stop()}
            className={`shrink-0 grid h-6 w-6 place-items-center rounded-[7px] text-[var(--color-text-secondary)] transition-colors hover:text-[var(--color-text)] hover:bg-[color-mix(in_srgb,var(--color-text)_9%,transparent)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-accent)] ${
              pending ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100'
            }`}
          >
            {/* One slot for the square and the spinner, the same size. */}
            {pending
              ? <Loader2 size={13} aria-hidden className="animate-spin motion-reduce:animate-none" />
              : <Square size={13} aria-hidden />}
          </button>
        )}
      </div>
      {/* Only when a stop was refused, last in the row (§1, §6). */}
      {error && <p role="alert" className="text-[var(--color-danger)]">{error}</p>}
    </div>
  )
}
