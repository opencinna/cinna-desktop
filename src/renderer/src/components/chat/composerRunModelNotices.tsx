import { useEffect } from 'react'
import { createPortal } from 'react-dom'
import { ArrowUpRight, CircleHelp, CircleStop, Cpu, Hourglass } from 'lucide-react'
import { NOTICE_DISMISS_BUTTON, NoticeButton, type ComposerNotice } from './ComposerNoticePanel'
import { useHoverPopover } from '../ui/useHoverPopover'
import { useAgentActiveSessions } from '../../hooks/useAgentSessions'
import { useChatLastRun } from '../../hooks/useChatLastRun'
import { useStopsBackgroundWork } from '../../hooks/useStopsBackgroundWork'
import { useSessionTelemetry } from '../../hooks/useSessionTelemetry'
import { useOpenChat } from '../agents/AgentActiveSessionNotice'
import { formatTokens } from '../../utils/telemetryFormat'
import { RUNTIME_MODE_NAMES } from '../../../../shared/chatModeRuntime'
import type { AgentSessionWait, ChatLastRun } from '../../../../shared/agentSessions'
import type { AgentEngine } from '../../../../shared/engine'

const USES_MORE = 'so your next message uses more of your plan or budget.'

/**
 * What an engine does with a conversation whose model changed, where it is not
 * simply re-read. Codex may have the model being left summarise it first
 * (contract `codex.provider.auxiliary-request`), so nothing is said about who
 * reads it.
 */
const SAME_ENGINE_COST: Readonly<Partial<Record<AgentEngine, (tokens: string) => string>>> = {
  codex: (tokens) => `Codex has to re-read or summarise the whole conversation${tokens} for the new model, ${USES_MORE}`
}

/**
 * Why the next message uses more. No price: the one `sessionTelemetryDerived`
 * works out is for the model the session ran on, not the new one.
 */
export function modelChangeHint(run: ChatLastRun, contextTokens: number | null): string {
  const { last, current } = run
  if (last.engine !== current.engine) {
    return `${RUNTIME_MODE_NAMES[current.engine]} starts a new session and is sent this chat’s transcript, ${USES_MORE}`
  }
  // Rounded to the thousand, as the prompt-cache strip rounds it.
  const rounded = contextTokens === null ? 0 : Math.round(contextTokens / 1000) * 1000
  const tokens = rounded > 0 ? ` (~${formatTokens(rounded)} tokens)` : ''
  return SAME_ENGINE_COST[current.engine]?.(tokens)
    ?? `The new model has to re-read the whole conversation${tokens}, ${USES_MORE}`
}

/** The row's (?): the hint on hover, focus or click, portaled so the panel cannot clip it. */
function NoticeHelp({ label, children }: { label: string; children: string }): React.JSX.Element {
  const popover = useHoverPopover<HTMLButtonElement, HTMLDivElement>('above-right')
  const { open, triggerRef, remeasure } = popover
  // Opened while the panel still rises (or its row unfolds), the popover was
  // anchored to where the button was then.
  useEffect(() => {
    const panel = open ? triggerRef.current?.closest('.composer-notice-panel') : null
    panel?.addEventListener('animationend', remeasure)
    return () => panel?.removeEventListener('animationend', remeasure)
  }, [open, triggerRef, remeasure])
  return (
    <>
      <button ref={popover.triggerRef} type="button" aria-label={label} aria-description={children}
        className={`${NOTICE_DISMISS_BUTTON} [&:not(:hover)]:text-[var(--color-text-secondary)]`} {...popover.triggerProps}>
        <CircleHelp size={13} aria-hidden="true" />
      </button>
      {popover.open && createPortal(
        <div ref={popover.popoverRef} aria-label={label}
          style={popover.style ?? { position: 'fixed', visibility: 'hidden' }}
          className="app-popover-surface z-50 w-72 max-w-[calc(100vw-2rem)] rounded-lg border border-[var(--color-border)] px-3 py-2 text-xs leading-snug text-[var(--color-text-secondary)] shadow-xl"
          {...popover.popoverProps}>
          {children}
        </div>,
        document.body
      )}
    </>
  )
}

/** "The last run used X. This agent now uses Y…": nothing to press, nothing to dismiss; it never blocks Send. */
export function modelChangeNotice(run: ChatLastRun | null, contextTokens: number | null): ComposerNotice | null {
  if (!run) return null
  const text = `The last run used ${run.last.name}. This agent now uses ${run.current.name}, so your next message will too.`
  return {
    key: 'model-change',
    tone: 'warning',
    icon: Cpu,
    text,
    title: text,
    action: <NoticeHelp label="What the model change means">{modelChangeHint(run, contextTokens)}</NoticeHelp>
  }
}

/** {@link modelChangeNotice} for an open chat's own agent; `busy` is a send under way or a turn running. */
export function useModelChangeNotice(chatId: string | null, agentId: string | null, busy: boolean): ComposerNotice | null {
  const run = useChatLastRun(chatId, agentId, busy)
  const { query } = useSessionTelemetry(chatId)
  return modelChangeNotice(run, query.data?.context.used ?? null)
}

const STOPS_WORK = 'Sending stops this agent’s background work.'

/** The next message restarts the agent under work it still runs; it never blocks Send. `quiet`: see `useStopsBackgroundWork`. */
export function useBackgroundWorkNotice(chatId: string | null, agentId: string | null, quiet: boolean): ComposerNotice | null {
  if (!useStopsBackgroundWork(chatId, agentId, quiet)) return null
  return {
    key: 'background-work',
    tone: 'warning',
    icon: CircleStop,
    text: STOPS_WORK,
    title: STOPS_WORK,
    action: <NoticeHelp label="Why the background work stops">This agent’s settings changed, so it restarts for your next message. Anything it still runs in the background, in any of its chats, stops then.</NoticeHelp>
  }
}

/** The other chat's title on the waiting row, so the sentence fits its two lines at 800px. */
const WAIT_TITLE_SHOWN = 28

/** Why this chat's turn has not started, with the chat it waits for where there is one. */
export function processWaitNotice(wait: AgentSessionWait | undefined, openChat: (chatId: string) => void): ComposerNotice | null {
  if (!wait) return null
  const { on } = wait
  const why = wait.reason === 'changed' ? 'This agent’s settings changed' : 'This agent has to restart'
  const sentence = (title: string | null | undefined): string =>
    `${why}, so your message waits for ${on ? title ? `“${title}”` : 'another chat' : 'its other work'} to finish.`
  const shown = on?.title && on.title.length > WAIT_TITLE_SHOWN ? `${on.title.slice(0, WAIT_TITLE_SHOWN - 1).trimEnd()}…` : on?.title
  return {
    key: 'process-wait',
    tone: 'warning',
    icon: Hourglass,
    text: sentence(shown),
    title: sentence(on?.title),
    ...(on ? {
      action: <NoticeButton title={on.title ? `Open “${on.title}”` : 'Open the running chat'} onClick={() => openChat(on.chatId)}><ArrowUpRight size={12} aria-hidden="true" />Open</NoticeButton>
    } : {})
  }
}

/** {@link processWaitNotice} for an open chat; nothing is read unless a turn runs in it. */
export function useProcessWaitNotice(chatId: string | null, turnRunning: boolean): ComposerNotice | null {
  const enabled = chatId !== null && turnRunning
  const { data } = useAgentActiveSessions({ enabled })
  const openChat = useOpenChat()
  return enabled ? processWaitNotice(data?.find((session) => session.chatId === chatId)?.waiting, openChat) : null
}
