import { AlertTriangle, Info } from 'lucide-react'
import type { NoticeTone } from '../../../../shared/messageParts'
import { clipText } from '../../utils/toolStepPairs'
import type { RenderNode } from './CollapsibleGroup'

/** Added to a live warning only: once the turn is over there is nothing to stop. */
export const LIVE_WARNING_HINT = 'Stop ends the turn.'

interface NoticeBlockProps {
  /** The notice text emitted by the agent (e.g. "Starting up the agent environment…"). */
  content: string
  /** `'warning'` (a provider error, a turn gone silent): the warning colour and a triangle. Default `'info'`. */
  tone?: NoticeTone
  /**
   * Adds a warning's " Stop ends the turn." — true only while the turn still
   * runs (the streamed blocks outlive the turn until its saved rows land).
   */
  stoppable?: boolean
}

/**
 * An agent-side `cinna.content_kind: 'notice'` part as one icon+text row, the
 * same live and persisted. It never folds by itself: {@link agentNoticeNode}
 * decides when an info notice is a dot in the dots group instead.
 */
export function NoticeBlock({ content, tone, stoppable }: NoticeBlockProps): React.JSX.Element {
  const warning = tone === 'warning'
  const Icon = warning ? AlertTriangle : Info
  // No role on a warning: the transcript's one live region reads a new one out
  // (`NoticeWarningAnnouncer`), and a saved one is history.
  return (
    <div
      data-notice-tone={warning ? 'warning' : undefined}
      // `px-2`, the dots group's own inset: the icon lines up with its chevron.
      className={`inline-flex items-start gap-1.5 px-2 py-1 rounded-md text-xs max-w-full ${
        warning ? 'text-[var(--color-severity-warning-text)]' : 'text-[var(--color-text-muted)]'
      }`}
    >
      <Icon size={12} className={`shrink-0 mt-0.5 ${warning ? 'text-[var(--color-warning)]' : ''}`} aria-hidden="true" />
      <span className="min-w-0 [overflow-wrap:anywhere]">
        <span data-notice-text>{content}</span>
        {warning && stoppable && <span data-notice-live-hint>{` ${LIVE_WARNING_HINT}`}</span>}
      </span>
    </div>
  )
}

const PREVIEW_MAX_LINES = 12
const PREVIEW_MAX_CHARS = 800

/** An info notice in its dot's hover preview. */
function AgentNoticePreview({ content }: { content: string }): React.JSX.Element {
  return (
    <div className="flex items-start gap-1 text-[var(--color-text)]">
      <Info size={11} aria-hidden="true" className="mt-0.5 shrink-0 text-[var(--color-severity-info)]" />
      <span className="min-w-0 whitespace-pre-wrap break-words">{clipText(content, PREVIEW_MAX_LINES, PREVIEW_MAX_CHARS).text}</span>
    </div>
  )
}

/**
 * The transcript slot of a notice, saved or live. Folded, an info notice is a
 * blue dot in the dots group, so it never splits the steps and `[Cinna]` dots
 * around it into rows of their own. A warning never folds.
 */
export function agentNoticeNode({ key, fold, ...notice }: NoticeBlockProps & { key: string; fold: boolean }): RenderNode {
  const node = <NoticeBlock {...notice} />
  if (!fold || notice.tone === 'warning') return { slot: 'plain', key, node }
  return {
    slot: 'collapsible',
    item: { key, kind: 'agent_notice', groupWhenAlone: true, preview: () => ({ card: <AgentNoticePreview content={notice.content} /> }), node }
  }
}
