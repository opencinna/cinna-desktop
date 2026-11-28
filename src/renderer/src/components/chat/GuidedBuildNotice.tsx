import { Compass, SkipForward } from 'lucide-react'
import { useMarkGuidedBuildDone } from '../../hooks/useLocalAgents'
import { unwrapIpcError } from '../../utils/ipcError'
import { NoticeButton, StableLabel, type ComposerNotice } from './ComposerNoticePanel'

/** The New chat screen's heading while a blank agent's guided first build is offered. */
export const GUIDED_BUILD_HEADING = 'What kind of agent will this be?'

/** The composer row's sentence. */
export const GUIDED_BUILD_NOTICE_TEXT =
  'New agent — this chat starts with guidance, then builds it with you.'

/** The info panel's lead line, in the prompt slot above the composer. */
export const GUIDED_BUILD_INTRO_LEAD =
  'Say in your own words what you want this agent to do — for example, “Sort my receipts and total them each month.”'

/** The info panel's second line: what happens next, and that nothing is final. */
export const GUIDED_BUILD_INTRO_NEXT =
  'It asks a few questions and proposes a plan first. You can change or rename it later.'

/**
 * What the guided first build is, for someone who has just made their first
 * agent: say what it is for, what happens next, and that nothing is final.
 * Informational only — the composer's row holds the one action (Skip
 * guidance) — so nothing here can be clicked.
 */
export function GuidedBuildIntro(): React.JSX.Element {
  return (
    <div
      role="note"
      aria-label="How the first chat works"
      className="w-full max-w-xl rounded-lg border border-[var(--color-border)] px-3 py-2 text-center"
    >
      <p className="text-xs leading-4 text-[var(--color-text)]">{GUIDED_BUILD_INTRO_LEAD}</p>
      <p className="mt-1 text-[11px] leading-4 text-[var(--color-text-muted)]">{GUIDED_BUILD_INTRO_NEXT}</p>
    </div>
  )
}

/** The composer's placeholder while the guided first build is offered. */
export function guidedBuildPlaceholder(name: string): string {
  return `Describe what ${name} should do for you…`
}

/**
 * The composer's row for one blank kit agent whose next chat starts the
 * guided first build: an offer (accent), one line like every other row, with
 * Skip guidance on its right (ux_rules rule 19). The caller passes the agent
 * only while the screen offers the guidance; null, there is no row.
 *
 * Skip guidance is the only thing here that writes: it marks the agent's
 * guided build dismissed, the agent then reads as built everywhere, and the
 * caller stops passing it. A failure takes the sentence's place, beside the
 * button, as the skill-link row's does. The mutation's own state is read,
 * never `mutate` callbacks, and only while it is about this agent.
 */
export function useGuidedBuildNotice(agentId: string | null): ComposerNotice | null {
  const skip = useMarkGuidedBuildDone()
  if (!agentId) return null
  const mine = skip.variables?.agentId === agentId
  // Done counts as pending too: the row goes when the folder list refetches
  // and the agent reads as built, and until then Skip guidance must not re-arm.
  const pending = mine && (skip.isPending || skip.isSuccess)
  const error = mine && skip.isError ? unwrapIpcError(skip.error, 'Could not skip the guidance.') : null
  return {
    key: 'guided-build',
    tone: 'accent',
    icon: Compass,
    panelLabel: 'Guidance',
    singleLine: true,
    text: error ? <span role="alert" className="text-[var(--color-danger)]">{error}</span> : GUIDED_BUILD_NOTICE_TEXT,
    title: error ? `${error} ${GUIDED_BUILD_NOTICE_TEXT}` : GUIDED_BUILD_NOTICE_TEXT,
    action: (
      <NoticeButton aria-disabled={pending || undefined}
        onClick={() => { if (!pending) skip.mutate({ agentId }) }}>
        <StableLabel label={<><SkipForward size={12} aria-hidden="true" />Skip guidance</>} pending={pending} pendingLabel="Skipping…" />
      </NoticeButton>
    )
  }
}
