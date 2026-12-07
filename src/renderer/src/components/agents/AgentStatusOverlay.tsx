import { useCallback, useEffect, useMemo, useState } from 'react'
import { X, RefreshCw, AlertTriangle, Bell, BellOff } from 'lucide-react'
import { useUIStore } from '../../stores/ui.store'
import { useAuthStore } from '../../stores/auth.store'
import { useCinnaReauth } from '../../hooks/useAuth'
import { useRelativeNow } from '../../hooks/useRelativeNow'
import {
  useAgentStatus,
  useForceRefreshAgentStatus,
  useForceRefreshAllAgentStatuses,
  useSetAgentStatusMuted,
  type AgentStatusSnapshot
} from '../../hooks/useAgentStatus'
import { SEVERITY_DOT, worstSeverity } from '../../constants/agentSeverity'
import { StatusCard, DetailView, sortByUrgency } from './statusViews'
import { AgentStatusCardMenu } from './AgentStatusCardMenu'

const FADE_MS = 350
/** A muted or unmuted card's fade-out; matches `duration-200` on `StatusCard`. */
const CARD_FADE_MS = 200

function ReauthErrorPanel({ onRetry }: { onRetry: () => void }): React.JSX.Element {
  const currentUser = useAuthStore((s) => s.currentUser)
  const cinnaReauth = useCinnaReauth()
  const [localError, setLocalError] = useState<string | null>(null)

  const handleReauth = async (): Promise<void> => {
    if (!currentUser) return
    setLocalError(null)
    const result = await cinnaReauth.mutateAsync()
    if (result.success) {
      onRetry()
    } else {
      setLocalError(result.error ?? 'Re-authentication failed')
    }
  }

  return (
    <div className="h-full flex flex-col items-center justify-center gap-3 text-center px-6">
      <AlertTriangle size={20} className="text-[var(--color-danger)]" />
      <div className="text-xs text-[var(--color-text-secondary)] max-w-sm">
        Cinna session expired. Re-authenticate to refresh agent status — your chats and settings will be preserved.
      </div>
      <button
        onClick={handleReauth}
        disabled={cinnaReauth.isPending}
        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium
          bg-[var(--color-accent)] hover:bg-[var(--color-accent-hover)] text-white transition-colors
          disabled:opacity-50"
      >
        <RefreshCw size={12} className={cinnaReauth.isPending ? 'animate-spin' : ''} />
        {cinnaReauth.isPending ? 'Re-authenticating…' : 'Re-authenticate'}
      </button>
      {localError && (
        <div className="text-[10px] text-[var(--color-danger)] max-w-sm">{localError}</div>
      )}
    </div>
  )
}

/**
 * The same reauth affordance as {@link ReauthErrorPanel}, laid out as a strip so
 * it can sit below populated content instead of replacing it. Which one renders
 * is decided by whether there is anything to show — see the note on
 * `degradedBanner` below.
 */
function ReauthErrorStrip({ onRetry }: { onRetry: () => void }): React.JSX.Element {
  const currentUser = useAuthStore((s) => s.currentUser)
  const cinnaReauth = useCinnaReauth()
  const [localError, setLocalError] = useState<string | null>(null)

  const handleReauth = async (): Promise<void> => {
    if (!currentUser) return
    setLocalError(null)
    const result = await cinnaReauth.mutateAsync()
    if (result.success) onRetry()
    else setLocalError(result.error ?? 'Re-authentication failed')
  }

  return (
    <div className="mb-3 flex items-center gap-2 rounded-md border border-[color-mix(in_srgb,var(--color-danger)_45%,transparent)] bg-[color-mix(in_srgb,var(--color-danger)_10%,transparent)] px-3 py-2">
      <AlertTriangle size={14} className="shrink-0 text-[var(--color-danger)]" />
      <div className="min-w-0 flex-1 text-xs text-[var(--color-text-secondary)]">
        Cinna session expired — the local agents shown are the ones on this machine.
        Your Cinna agents are not being updated.
        {localError && (
          <span className="block text-[10px] text-[var(--color-danger)]">{localError}</span>
        )}
      </div>
      <button
        onClick={handleReauth}
        disabled={cinnaReauth.isPending}
        className="shrink-0 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[11px] font-medium
          bg-[var(--color-accent)] hover:bg-[var(--color-accent-hover)] text-white transition-colors
          disabled:opacity-50"
      >
        <RefreshCw size={11} className={cinnaReauth.isPending ? 'animate-spin' : ''} />
        {cinnaReauth.isPending ? 'Re-authenticating…' : 'Re-authenticate'}
      </button>
    </div>
  )
}

/** A failure that keeps the last available snapshots visible. */
function FailureStrip({ message }: { message: string }): React.JSX.Element {
  return (
    <div className="mb-3 flex items-start gap-2 rounded-md border border-[color-mix(in_srgb,var(--color-danger)_45%,transparent)] bg-[color-mix(in_srgb,var(--color-danger)_10%,transparent)] px-3 py-2">
      <AlertTriangle size={14} className="mt-0.5 shrink-0 text-[var(--color-danger)]" />
      <div className="min-w-0 text-xs text-[var(--color-danger)] break-words">{message}</div>
    </div>
  )
}

/** Shared failure footer for the grid and detail. It sits below their controls
 * so refresh failures preserve both the snapshot and the position of actions.
 */
function FailureStrips({
  reauthNeeded,
  error,
  perAgentError,
  muteError,
  onReauthRetry
}: {
  reauthNeeded: boolean
  error: { message: string } | null
  perAgentError: string | null
  muteError: string | null
  onReauthRetry: () => void
}): React.JSX.Element | null {
  if (!reauthNeeded && !error && !perAgentError && !muteError) return null
  return (
    <>
      {reauthNeeded && <ReauthErrorStrip onRetry={onReauthRetry} />}
      {error && !reauthNeeded && <FailureStrip message={error.message} />}
      {perAgentError && <FailureStrip message={perAgentError} />}
      {muteError && <FailureStrip message={muteError} />}
    </>
  )
}

export function AgentStatusOverlay(): React.JSX.Element | null {
  const {
    agentStatusOpen,
    setAgentStatusOpen,
    setActiveView,
    setPendingAgentId,
    agentStatusDetailId: detailAgentId,
    setAgentStatusDetailId: setDetailAgentId
  } = useUIStore()
  const { data: statuses, active, muted, isLoading, error, refetch } = useAgentStatus()
  const setMuted = useSetAgentStatusMuted()
  // Its own instance: a failed pick in the card menu is said there, not in the detail.
  const detailMute = useSetAgentStatusMuted()
  const [mutedView, setMutedView] = useState(false)
  const [menu, setMenu] = useState<{ x: number; y: number; anchor: HTMLElement; snapshot: AgentStatusSnapshot; muted: boolean } | null>(null)
  /**
   * Cards being muted or unmuted out of `view`, still drawn there: held while
   * main answers, so the new list does not drop the card, then fading.
   */
  const [leaving, setLeaving] = useState<ReadonlyMap<string, { view: 'active' | 'muted'; fading: boolean }>>(new Map())
  const setLeavingCard = (agentId: string, state: { view: 'active' | 'muted'; fading: boolean } | null): void =>
    setLeaving((prev) => {
      const next = new Map(prev)
      if (state) next.set(agentId, state)
      else next.delete(agentId)
      return next
    })
  const closeMenu = useCallback(() => setMenu(null), [])
  const forceRefresh = useForceRefreshAgentStatus()
  const refreshAll = useForceRefreshAllAgentStatuses()
  /**
   * Which agents are refreshing, tracked **per agent** rather than read off the
   * one shared mutation.
   *
   * `forceRefresh.isPending && forceRefresh.variables` names only the *most
   * recent* call, so clicking card B while A was still running stopped A's
   * spinner and re-enabled A's button mid-flight — which then invites a second
   * click on A, and for a folder agent that second run is refused by the turn
   * lock, swallowed as `busy`, and comes back `{success: true}` with the
   * on-disk snapshot. It looks like it worked and it did nothing, which is this
   * phase's own theme wearing a different hat.
   *
   * A set keyed by agent id makes each button tell the truth about its own
   * agent and makes a second click on an already-running one a no-op.
   */
  const [refreshingIds, setRefreshingIds] = useState<ReadonlySet<string>>(new Set())
  const refreshAgent = (agentId: string): void => {
    // Deliberately untested, and shielded: `disabled={refreshing}` on both
    // cards' buttons already swallows a second click, so deleting this line
    // fails nothing — a mutation confirmed it. It stays because the shield is
    // the *caller's* choice: any future call site that renders its own control
    // and forgets `refreshing` would otherwise start a concurrent run whose
    // turn-lock refusal comes back as `{success: true}`. Cheap belt to a brace
    // that lives somewhere else.
    if (refreshingIds.has(agentId)) return
    setRefreshingIds((prev) => new Set(prev).add(agentId))
    // `mutateAsync`, not `mutate` with a per-call `onSettled`. A `useMutation`
    // observer keeps only the *latest* call's callbacks, so with two refreshes
    // in flight the first one's `onSettled` never fires and its card stays
    // spinning for the life of the overlay — the same concurrency assumption
    // that produced the bug this is fixing, one layer down. The returned
    // promise is per call and settles for the call that made it. Rejections are
    // swallowed here because the failure is already rendered from the
    // mutation's own state; this handler exists only to clear the spinner.
    void forceRefresh
      .mutateAsync(agentId)
      .catch(() => undefined)
      .finally(() =>
        setRefreshingIds((prev) => {
          const next = new Set(prev)
          next.delete(agentId)
          return next
        })
      )
  }
  // Reauth can surface from the background poll (query error) or from a bulk
  // "Refresh all" where one agent reported the session expired.
  const reauthNeeded = error?.code === 'reauth_required' || refreshAll.data?.reauthRequired === true
  const handleReauthRetry = (): void => {
    refreshAll.reset()
    refetch()
  }
  const now = useRelativeNow()
  // Keep the overlay mounted long enough to fade out after the store flips to
  // closed. `visible` drives the opacity; `mounted` gates the DOM.
  const [mounted, setMounted] = useState(agentStatusOpen)
  const [visible, setVisible] = useState(agentStatusOpen)

  useEffect(() => {
    if (agentStatusOpen) {
      setMounted(true)
      // Wait a frame so the browser paints opacity:0 before transitioning to 1.
      const id = requestAnimationFrame(() => setVisible(true))
      return () => cancelAnimationFrame(id)
    }
    setVisible(false)
    const t = setTimeout(() => setMounted(false), FADE_MS)
    return () => clearTimeout(t)
  }, [agentStatusOpen])

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && agentStatusOpen) {
        e.preventDefault()
        if (detailAgentId) setDetailAgentId(null)
        else if (mutedView) setMutedView(false)
        else setAgentStatusOpen(false)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [agentStatusOpen, detailAgentId, mutedView, setAgentStatusOpen])

  // Reset to the main list when the overlay closes
  useEffect(() => {
    if (agentStatusOpen) return
    setDetailAgentId(null)
    setMutedView(false)
    setMenu(null)
  }, [agentStatusOpen])

  useEffect(() => detailMute.reset(), [detailAgentId])

  // With no muted agent left the main list comes back. Not during a failure: a
  // failed Cinna leg drops its rows, muted ones too, and one bad poll must not
  // move the user out of the view; the error takes its place there.
  const noneMuted = muted.length === 0
  // Nor before the last card has faded out.
  const mutedGone = noneMuted && !error && ![...leaving.values()].some((l) => l.view === 'muted')
  useEffect(() => {
    if (mutedGone) setMutedView(false)
  }, [mutedGone])
  const showMuted = mutedView && !mutedGone
  /** Unmuting the last one leads back even during a failure. */
  const leaveIfLast = (nextMuted: boolean): void => {
    if (!nextMuted && muted.length <= 1) setMutedView(false)
  }

  const view = showMuted ? 'muted' : 'active'
  const inView = showMuted ? muted : active
  const sorted = useMemo(
    () => statuses.filter((s) => inView.includes(s) || leaving.get(s.agentId)?.view === view).sort(sortByUrgency),
    [statuses, inView, leaving, view]
  )

  /** Change a card's mute from the grid: the card fades out, then goes. */
  const setCardMuted = async (agentId: string, next: boolean): Promise<void> => {
    const from = next ? 'active' : 'muted'
    setLeavingCard(agentId, { view: from, fading: false })
    try {
      await setMuted.mutateAsync({ agentId, muted: next })
    } catch (err) {
      setLeavingCard(agentId, null)
      throw err
    }
    setLeavingCard(agentId, { view: from, fading: true })
    // Not awaited: the menu closes as the fade starts.
    setTimeout(() => {
      setLeavingCard(agentId, null)
      leaveIfLast(next)
    }, CARD_FADE_MS)
  }
  const otherView = showMuted ? active : muted
  const worstOther = worstSeverity(otherView)

  // From every status, not the view's: muting from the detail keeps it open.
  const detail = detailAgentId ? statuses.find((s) => s.agentId === detailAgentId) : null
  const detailMuted = !!detail && muted.includes(detail)

  // A per-agent Refresh that failed. `useForceRefreshAgentStatus` resolves to
  // `{success:false}` rather than rejecting (IPC error codes do not survive a
  // thrown invoke), and until now the only consumer was an `onSuccess` that
  // early-returned on it — so a card's Refresh button spun, stopped, and said
  // nothing. That is the surface a folder agent's broken `status_refresh_command`
  // lands on, so it had to stop being silent for this phase to mean anything;
  // it repairs the remote path on the way past.
  // Still one shared strip, and deliberately un-attributed: with two refreshes
  // in flight `forceRefresh.variables` names the latest *call* while `.data`
  // holds the latest *settled result*, and the two can disagree — so naming an
  // agent here would sometimes name the wrong one, which is worse than naming
  // none. See the doc's limitations list.
  const refreshResult = forceRefresh.data
  const perAgentError = forceRefresh.isPending
    ? null
    : forceRefresh.isError
      ? 'Could not refresh that agent.'
      : refreshResult && !refreshResult.success
        ? refreshResult.error ?? 'Could not refresh that agent.'
        : null

  // The detail's Mute button has no menu to keep open with the reason.
  const muteError = detail && detailMute.isError ? detailMute.error.message : null

  // Which shape the failure takes is decided by whether there is anything left
  // to look at, and *only* by that. With rows on screen a full-panel error would
  // hide good data — a folder agent's status is read from local disk and is
  // unaffected by anything the Cinna leg does, and even for a remote-only user a
  // single transient poll failure used to blank a panel full of valid cached
  // snapshots. With nothing on screen the error is the whole answer and stays
  // full-panel, exactly as before. Nothing is softened either way: the same
  // message, the same colour, the same reauth button.
  const degraded = sorted.length > 0 || !!detail

  // Status list is derived server-side from agents the user owns (and
  // client-side filtered through `agentRepo.listRemote`), so any agentId we
  // receive is already in the local DB — no existence check needed.
  const handleStartChat = (agentId: string): void => {
    setAgentStatusOpen(false)
    setDetailAgentId(null)
    setActiveView('chat')
    setPendingAgentId(agentId)
  }

  if (!mounted) return null

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Agent status"
      className={`fixed inset-0 z-50 flex items-stretch justify-stretch bg-[var(--color-overlay-backdrop)] backdrop-blur-sm transition-opacity ease-out ${
        visible ? 'opacity-100' : 'opacity-0'
      }`}
      style={{ padding: '5vmin', transitionDuration: `${FADE_MS}ms` }}
      onClick={() => setAgentStatusOpen(false)}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="relative flex-1 flex flex-col rounded-xl overflow-hidden border border-[var(--color-border)] bg-[var(--color-overlay-panel)] backdrop-blur-md shadow-2xl"
      >
        <button
          onClick={() => setAgentStatusOpen(false)}
          className="absolute top-2 right-2 z-10 p-1.5 rounded-md text-[var(--color-text-muted)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text)] transition-colors"
          title="Close"
        >
          <X size={14} />
        </button>
        {detail ? (
          <div className="flex-1 flex flex-col overflow-hidden">
            <DetailView
              snapshot={detail}
              now={now}
              refreshing={refreshingIds.has(detail.agentId)}
              onRefresh={() => refreshAgent(detail.agentId)}
              onBack={() => setDetailAgentId(null)}
              onStartChat={() => handleStartChat(detail.agentId)}
              muted={detailMuted}
              onToggleMute={() =>
                detailMute.mutate(
                  { agentId: detail.agentId, muted: !detailMuted },
                  { onSuccess: () => leaveIfLast(!detailMuted) }
                )
              }
            />
          </div>
        ) : (
          <>
            {/* A fixed minimum height: the Muted button comes and goes in it. */}
            <div className="flex min-h-10 items-center gap-2 px-4 py-2 pr-12">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-[var(--color-text-muted)]">
                Agents
              </span>
              {inView.length > 0 && (
                <span className="text-[10px] text-[var(--color-text-muted)]/70">{inView.length}</span>
              )}
              <div className="flex-1" />
              {/* One button, one place: it names the list it switches to. */}
              {(showMuted || !noneMuted) && (
                <button
                  type="button"
                  onClick={() => setMutedView(!showMuted)}
                  className="flex h-6 items-center gap-1.5 rounded-md border border-[var(--color-border)] px-2 text-[11px] text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text)] transition-colors"
                  title={`Show ${showMuted ? 'unmuted' : 'muted'} agents${worstOther ? ` · worst: ${worstOther}` : ''}`}
                >
                  {showMuted ? <Bell size={11} aria-hidden="true" /> : <BellOff size={11} aria-hidden="true" />}
                  {showMuted ? 'Unmuted' : 'Muted'} {otherView.length}
                  {worstOther && (
                    <span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full ${SEVERITY_DOT[worstOther]}`} />
                  )}
                </button>
              )}
              <button
                onClick={() => refreshAll.mutate(showMuted ? 'muted' : 'active')}
                disabled={refreshAll.isPending}
                className="p-1 rounded text-[var(--color-text-muted)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text)] transition-colors disabled:opacity-50"
                title="Refresh all — wakes Cinna environments; re-reads local agents' STATUS.md"
              >
                <RefreshCw
                  size={12}
                  className={isLoading || refreshAll.isPending ? 'animate-spin' : ''}
                />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto px-4 pb-4">
              {reauthNeeded && !degraded ? (
                <ReauthErrorPanel onRetry={handleReauthRetry} />
              ) : error && !degraded ? (
                <div className="h-full flex items-center justify-center text-xs text-[var(--color-danger)]">
                  {error.message}
                </div>
              ) : isLoading && sorted.length === 0 ? (
                <div className="h-full flex items-center justify-center text-xs text-[var(--color-text-muted)]">
                  Loading…
                </div>
              ) : sorted.length === 0 ? (
                <div className="h-full flex items-center justify-center text-xs text-[var(--color-text-muted)]">
                  {noneMuted ? 'No agents have reported status yet.' : 'All agents are muted.'}
                </div>
              ) : (
                <>
                <div className="grid gap-3 grid-cols-[repeat(auto-fill,minmax(260px,1fr))]">
                  {sorted.map((s) => (
                    <StatusCard
                      key={s.agentId}
                      snapshot={s}
                      now={now}
                      refreshing={refreshingIds.has(s.agentId)}
                      onRefresh={() => refreshAgent(s.agentId)}
                      onViewDetails={() => setDetailAgentId(s.agentId)}
                      onStartChat={() => handleStartChat(s.agentId)}
                      leaving={leaving.get(s.agentId)?.view === view && leaving.get(s.agentId)?.fading === true}
                      onContextMenu={(e) => {
                        e.preventDefault()
                        setMenu({ x: e.clientX, y: e.clientY, anchor: e.currentTarget, snapshot: s, muted: showMuted })
                      }}
                    />
                  ))}
                </div>
                </>
              )}
            </div>
          </>
        )}
        {/* Inside the panel: a click in the portaled menu still bubbles through React, and the backdrop closes on one. */}
        {menu && (
          <AgentStatusCardMenu
            key={`${menu.snapshot.agentId}:${menu.x}:${menu.y}`}
            x={menu.x}
            y={menu.y}
            anchor={menu.anchor}
            name={menu.snapshot.name}
            refreshDescription={menu.snapshot.refreshDescription}
            muted={menu.muted}
            refreshing={refreshingIds.has(menu.snapshot.agentId)}
            onStartChat={() => handleStartChat(menu.snapshot.agentId)}
            onRefresh={() => refreshAgent(menu.snapshot.agentId)}
            onSetMuted={(next) => setCardMuted(menu.snapshot.agentId, next)}
            onClose={closeMenu}
          />
        )}
        {degraded && (reauthNeeded || error || perAgentError || muteError) && (
          <div className="shrink-0 max-h-[40%] overflow-y-auto px-4 pt-3" role="status">
            <FailureStrips
              reauthNeeded={reauthNeeded}
              error={error}
              perAgentError={perAgentError}
              muteError={muteError}
              onReauthRetry={handleReauthRetry}
            />
          </div>
        )}
      </div>
    </div>
  )
}
