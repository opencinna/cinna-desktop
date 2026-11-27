import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { BookOpenText, Loader2, RefreshCw, X } from 'lucide-react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import {
  AGENT_DETAILS_FRAME_SANDBOX,
  agentDetailsTargetKey,
  type AgentDetailsResult,
  type AgentDetailsTarget,
  type AgentDetailsTheme
} from '../../../../shared/agentDetails'
import { useAgentDetails } from '../../hooks/useAgentDetails'
import { useUIStore } from '../../stores/ui.store'
import { documentMarkdownComponents, remarkStripHtml } from '../../utils/markdownComponents'
import { unwrapIpcError } from '../../utils/ipcError'
import { MODAL_HEADER_ACTION, MODAL_HEADER_ICON, MODAL_HEADER_SEGMENT, MODAL_HEADER_SEGMENTS } from '../ui/modalHeader'

/** core's P4 labels for the two views of a custom page. */
export const AGENT_DETAILS_TEXT = {
  button: 'Details',
  buttonLabel: (name: string) => `Details of ${name}`,
  versionButtonLabel: (version: string) => `Details of ${version}`,
  title: 'Details',
  publisher: 'Publisher’s page',
  summary: 'Platform summary',
  loading: 'Loading Details…',
  failed: 'Details could not be loaded.',
  retry: 'Retry',
  close: 'Close Details',
  frameTitle: (name: string) => `Details of ${name}`
} as const

/** Whether a Details answer earns a button: an answer, or a failure worth retrying. */
export function agentDetailsShown(result: AgentDetailsResult | undefined): boolean {
  return !!result && (result.ok || result.code === 'unavailable')
}

/** A press outside the card this soon after the open is the second half of a double-click. */
const OPEN_PRESS_GUARD_MS = 500

const HEADER_ACTION_CLASS = MODAL_HEADER_ACTION + ' text-[var(--color-text)] hover:bg-[var(--color-bg-hover)]'

type View = 'publisher' | 'summary'

/**
 * An agent's Details page in a modal: core's answer for a catalog item or a
 * Cinna agent, or a folder agent's own file. Markdown is rendered as a
 * document (raw HTML dropped, images as their alt text, `http(s)` links out);
 * the publisher's HTML is shown in a `cinna-preview://det-…/` frame with no
 * scripts and no same origin, at a fixed height that scrolls inside. A custom
 * page from core also offers the Platform summary. Loading and errors stay in
 * the body with Retry; nothing closes on an error. Escape is taken in the
 * capture phase, so opened inside the catalog dialog it closes only this.
 */
export function AgentDetailsModal({
  target,
  agentName,
  versionLabel,
  onClose,
  overlayAttrs
}: {
  target: AgentDetailsTarget
  agentName: string
  /** The version shown, when one was chosen (a catalog version row). */
  versionLabel?: string
  onClose: () => void
  /** Marks the overlay as part of a surface that closes on an outside press (the catalog dialog). */
  overlayAttrs?: Record<string, string>
}): React.JSX.Element {
  const details = useAgentDetails(target)
  const [view, setView] = useState<View>('publisher')
  const cardRef = useRef<HTMLDivElement>(null)
  const openedAt = useRef(Date.now())
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    cardRef.current?.focus({ preventScroll: true })
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.stopImmediatePropagation()
      event.preventDefault()
      onCloseRef.current()
    }
    window.addEventListener('keydown', onKey, true)
    // Escape pressed inside the HTML frame, which this document never hears: main forwards it.
    const offFrameEscape = window.api.agentDetails.onEscape(() => onCloseRef.current())
    return () => {
      offFrameEscape()
      window.removeEventListener('keydown', onKey, true)
      if (previous?.isConnected) previous.focus({ preventScroll: true })
    }
  }, [])

  const result = details.data
  const answer = result?.ok ? result.details : null
  const offersSummary = answer?.source === 'custom' && answer.generated !== null
  const shown: View = offersSummary ? view : 'publisher'
  const failure = details.isError
    ? unwrapIpcError(details.error, AGENT_DETAILS_TEXT.failed)
    : result && !result.ok
      ? result.message
      : null

  return createPortal(
    <div {...overlayAttrs} data-agent-details-modal className="fixed inset-0 z-50 flex items-start justify-center px-4 pt-[10vh]">
      <div
        aria-hidden
        className="app-modal-scrim absolute inset-0"
        onMouseDown={(event) => {
          event.preventDefault()
          if (Date.now() - openedAt.current < OPEN_PRESS_GUARD_MS) return
          onClose()
        }}
      />
      <div
        ref={cardRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={`${AGENT_DETAILS_TEXT.title}: ${agentName}`}
        className="relative flex h-[80vh] w-full max-w-4xl flex-col rounded-xl border app-modal-panel focus:outline-none"
      >
        <div className="flex items-center justify-between gap-2 border-b border-[var(--color-border)] py-3 pl-5 pr-5">
          <div className="flex min-w-0 items-center gap-2">
            <BookOpenText size={16} className="shrink-0 text-[var(--color-text-muted)]" aria-hidden />
            <span className="shrink-0 text-sm font-semibold text-[var(--color-text)]">{AGENT_DETAILS_TEXT.title}</span>
            <span title={agentName} className="min-w-0 truncate text-sm text-[var(--color-text-secondary)]">
              {agentName}
            </span>
            {versionLabel && (
              <span data-agent-details-version className="shrink-0 text-xs text-[var(--color-text-muted)]">
                {versionLabel}
              </span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {offersSummary && (
              <div role="group" aria-label="Show" className={MODAL_HEADER_SEGMENTS}>
                {(['publisher', 'summary'] as const).map((option) => (
                  <button
                    key={option}
                    type="button"
                    aria-pressed={shown === option}
                    onClick={() => setView(option)}
                    className={
                      MODAL_HEADER_SEGMENT +
                      ' px-2 text-xs font-medium ' +
                      (shown === option
                        ? 'bg-[var(--color-accent)]/15 text-[var(--color-accent)]'
                        : 'text-[var(--color-text-muted)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text)]')
                    }
                  >
                    {option === 'publisher' ? AGENT_DETAILS_TEXT.publisher : AGENT_DETAILS_TEXT.summary}
                  </button>
                ))}
              </div>
            )}
            <button
              type="button"
              onClick={onClose}
              className={MODAL_HEADER_ICON + ' text-[var(--color-text-muted)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text)]'}
              title="Close"
              aria-label={AGENT_DETAILS_TEXT.close}
            >
              <X size={14} />
            </button>
          </div>
        </div>
        <div className="flex min-h-0 flex-1 flex-col">
          {answer ? (
            shown === 'summary' && answer.generated !== null ? (
              <DetailsMarkdown text={answer.generated} />
            ) : answer.format === 'markdown' && answer.markdown !== null ? (
              <DetailsMarkdown text={answer.markdown} />
            ) : (
              <DetailsFrame target={target} title={AGENT_DETAILS_TEXT.frameTitle(agentName)} />
            )
          ) : failure !== null ? (
            <BodyError
              message={failure}
              retrying={details.isFetching}
              // Nothing to retry for a page that is not there (an older version without Details).
              onRetry={result && !result.ok && result.code === 'not_found' ? null : () => void details.refetch()}
            />
          ) : (
            <BodyLoading />
          )}
        </div>
      </div>
    </div>,
    document.body
  )
}

function BodyLoading(): React.JSX.Element {
  return (
    <div role="status" className="flex items-center gap-2 px-5 py-4 text-xs text-[var(--color-text-muted)]">
      <Loader2 size={12} className="animate-spin motion-reduce:animate-none" aria-hidden />
      <span>{AGENT_DETAILS_TEXT.loading}</span>
    </div>
  )
}

function BodyError({ message, retrying, onRetry }: { message: string; retrying: boolean; onRetry: (() => void) | null }): React.JSX.Element {
  if (onRetry === null) return <p className="px-5 py-4 text-xs text-[var(--color-text-muted)]">{message}</p>
  return (
    <div className="space-y-2 px-5 py-4 text-xs">
      <p role="alert" className="text-[var(--color-danger)]">{message}</p>
      <button type="button" onClick={onRetry} disabled={retrying} className={HEADER_ACTION_CLASS}>
        <RefreshCw size={12} className={retrying ? 'animate-spin motion-reduce:animate-none' : ''} aria-hidden />
        {AGENT_DETAILS_TEXT.retry}
      </button>
    </div>
  )
}

function DetailsMarkdown({ text }: { text: string }): React.JSX.Element {
  return (
    <div data-agent-details-markdown tabIndex={0} className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
      <div className="markdown-body mx-auto max-w-3xl break-words text-sm leading-relaxed text-[var(--color-text)]">
        <Markdown remarkPlugins={[remarkGfm, remarkStripHtml]} components={documentMarkdownComponents}>
          {text}
        </Markdown>
      </div>
    </div>
  )
}

interface ShownFrame {
  url: string
  colorScheme: AgentDetailsTheme
}

type FrameState =
  | { status: 'loading' }
  /**
   * `pending`: the frame for a new theme, on top of `shown`: drawn faintly while
   * it loads (so Chromium renders it, which it does not for `opacity: 0`), fully
   * once `loaded`, and promoted two animation frames later.
   */
  | { status: 'ready'; shown: ShownFrame; pending: (ShownFrame & { loaded: boolean }) | null }
  | { status: 'failed'; message: string }

/**
 * What the frame element paints under the page (C6 step 5): the white page
 * surface for a light page, the app's dark background for a dark one. The
 * element also carries `color-scheme: <scheme>`, so Chromium paints no opaque
 * canvas of its own over it.
 */
export const DETAILS_FRAME_BACKGROUND: Record<AgentDetailsTheme, string> = {
  light: 'bg-[var(--color-html-page)]',
  dark: 'bg-[var(--color-bg)]'
}

/** A pending frame whose load event never comes is shown after this anyway. */
export const DETAILS_FRAME_SWAP_FALLBACK_MS = 2000

/**
 * The publisher's HTML: main registers the copy it holds with the `det-`
 * frame server, in the app's resolved theme (C6), and answers a token,
 * released when this unmounts, the reader switches to the summary, or the
 * theme changes. A theme change asks for a new frame and loads it out of sight
 * over the current one, which is removed only after the new one is drawn, so
 * the body never drops to a spinner or an empty panel; a theme change that fails keeps
 * the page shown. Frames are keyed by URL, so a new page is a new frame and
 * never an in-frame navigation (main blocks those).
 */
function DetailsFrame({ target, title }: { target: AgentDetailsTarget; title: string }): React.JSX.Element {
  const [state, setState] = useState<FrameState>({ status: 'loading' })
  const [attempt, setAttempt] = useState(0)
  const theme = useUIStore((s) => s.theme)
  const targetKey = agentDetailsTargetKey(target)
  const targetRef = useRef(target)
  targetRef.current = target
  const shownKey = useRef<string | null>(null)

  useEffect(() => {
    let cancelled = false
    let token: string | null = null
    const requestKey = `${targetKey}:${attempt}`
    // Only a new target or a retry blanks the body; a theme change swaps frames in place.
    const themeSwap = shownKey.current === requestKey
    // A pending frame from an earlier theme loses its token in the cleanup below: never show it.
    setState((prev) => (!themeSwap ? { status: 'loading' } : prev.status === 'ready' && prev.pending ? { ...prev, pending: null } : prev))
    window.api.agentDetails
      .openFrame(targetRef.current, theme)
      .then((result) => {
        if (cancelled) {
          if (result.ok) void window.api.agentDetails.releaseFrame(result.token).catch(() => {})
          return
        }
        shownKey.current = requestKey
        if (!result.ok) {
          setState((prev) => (themeSwap && prev.status === 'ready' ? prev : { status: 'failed', message: result.message }))
          return
        }
        token = result.token
        const next = { url: result.url, colorScheme: result.colorScheme }
        setState((prev) =>
          themeSwap && prev.status === 'ready' ? { ...prev, pending: { ...next, loaded: false } } : { status: 'ready', shown: next, pending: null }
        )
      })
      .catch((err) => {
        if (cancelled) return
        shownKey.current = requestKey
        const message = unwrapIpcError(err, AGENT_DETAILS_TEXT.failed)
        setState((prev) => (themeSwap && prev.status === 'ready' ? prev : { status: 'failed', message }))
      })
    return () => {
      cancelled = true
      if (token) void window.api.agentDetails.releaseFrame(token).catch(() => {})
    }
  }, [targetKey, attempt, theme])

  const pending = state.status === 'ready' ? state.pending : null
  const pendingUrl = pending?.url ?? null
  const pendingLoaded = pending?.loaded ?? false
  const markLoaded = (url: string): void =>
    setState((prev) =>
      prev.status === 'ready' && prev.pending?.url === url && !prev.pending.loaded ? { ...prev, pending: { ...prev.pending, loaded: true } } : prev
    )
  // A pending frame whose load event never comes is shown anyway.
  useEffect(() => {
    if (pendingUrl === null || pendingLoaded) return
    const timer = setTimeout(() => markLoaded(pendingUrl), DETAILS_FRAME_SWAP_FALLBACK_MS)
    return () => clearTimeout(timer)
  }, [pendingUrl, pendingLoaded])
  // Loaded and drawn on top: drop the old frame two animation frames later, once the new one has painted.
  useEffect(() => {
    if (pendingUrl === null || !pendingLoaded) return
    let second = 0
    const first = requestAnimationFrame(() => {
      second = requestAnimationFrame(() =>
        setState((prev) =>
          prev.status === 'ready' && prev.pending?.url === pendingUrl
            ? { status: 'ready', shown: { url: prev.pending.url, colorScheme: prev.pending.colorScheme }, pending: null }
            : prev
        )
      )
    })
    return () => {
      cancelAnimationFrame(first)
      cancelAnimationFrame(second)
    }
  }, [pendingUrl, pendingLoaded])

  if (state.status === 'loading') return <BodyLoading />
  if (state.status === 'failed') {
    return <BodyError message={state.message} retrying={false} onRetry={() => setAttempt((n) => n + 1)} />
  }
  // Shown first, pending after it: promoting removes the first, so the loaded pending frame is never moved (a move reloads it).
  const frames: Array<{ frame: ShownFrame; pending: boolean; loaded?: boolean }> = [
    { frame: state.shown, pending: false },
    ...(state.pending ? [{ frame: state.pending, pending: true, loaded: state.pending.loaded }] : [])
  ]
  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {frames.map(({ frame, pending, loaded }) => (
        <iframe
          key={frame.url}
          src={frame.url}
          sandbox={AGENT_DETAILS_FRAME_SANDBOX}
          title={pending ? undefined : title}
          aria-hidden={pending || undefined}
          tabIndex={pending ? -1 : undefined}
          inert={pending || undefined}
          referrerPolicy="no-referrer"
          data-color-scheme={frame.colorScheme}
          // C6 step 5: without it Chromium paints the frame's own canvas (#121212 for a dark page) over the background.
          style={{ colorScheme: frame.colorScheme }}
          data-pending={pending || undefined}
          onLoad={pending ? () => markLoaded(frame.url) : undefined}
          // Every frame is absolutely placed from mount to removal: promotion only removes the old sibling, and a
          // position change on the promoted frame re-embedded its surface for one blank compositor frame.
          className={
            `absolute inset-0 h-full w-full rounded-b-xl border-0 ${DETAILS_FRAME_BACKGROUND[frame.colorScheme]}` +
            (pending ? ` pointer-events-none${loaded ? '' : ' opacity-[0.01]'}` : '')
          }
        />
      ))}
    </div>
  )
}
