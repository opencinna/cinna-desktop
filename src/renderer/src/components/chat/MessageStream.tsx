import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import {
  AlertTriangle,
  ArrowDown,
  CheckCircle,
  ChevronRight,
  ChevronsDownUp,
  Clock,
  Lock,
  RefreshCw
} from 'lucide-react'
import { useShallow } from 'zustand/react/shallow'
import { useChatDetail } from '../../hooks/useChat'
import { isLiveInputRequest, isSettledInputRequest, useChatStore } from '../../stores/chat.store'
import { useUIStore } from '../../stores/ui.store'
import { useAgents } from '../../hooks/useAgents'
import { useVaultUnlock, useVaultUnlocking, useVaultUnlockPercent, vaultErrorText } from '../../hooks/useVault'
import { VaultUnlockLabel } from './VaultUnlockLabel'
import { SettingsButton } from '../settings/SettingsLayout'
import { useAuthStore } from '../../stores/auth.store'
import { useCinnaReauth } from '../../hooks/useAuth'
import { CINNA_REAUTH_REQUIRED_CODE } from '../../../../shared/cinnaErrors'
import { describeProviderError, formatProviderErrorDetail } from '../../../../shared/providerErrors'
import { useOpenExternal } from '../../hooks/useSystem'
import { MessageBubble } from './MessageBubble'
import { CommandScopeContext, TranscriptChatIdContext, FileRefContext, FileRefResolver, MessageIdContext, collectFileRefSources, type CommandScope, type FileRefScope } from './fileRefs'
import { agentRunsCommands } from '../../utils/userCommands'
import { ArtifactCard, ShownArtifactsContext } from '../artifacts/ArtifactCard'
import { ComponentRefScopeContext } from '../dashboards/ComponentCard'
import { ArtifactPublishToolBlock, parsePublishResult } from '../artifacts/ArtifactPublishTool'
import { ArtifactCardsSource, useArtifactsSupport } from '../../hooks/useArtifacts'
import { ARTIFACTS_PROVIDER_NAME, ARTIFACTS_PUBLISH_TOOL, type ArtifactCardDto } from '../../../../shared/artifacts'
import { MESSAGES_PROVIDER_NAME, MESSAGES_SEND_TOOL } from '../../../../shared/messages'
import { MessageSendToolBlock } from '../messages/MessageSendToolBlock'
import { StreamingDots } from './StreamingDots'
import { useMessageContextMenu } from './MessageContextMenu'
import { ToolCallBlock } from './ToolCallBlock'
import { ThinkingBlock } from './ThinkingBlock'
import { ToolNarrationBlock } from './ToolNarrationBlock'
import { ToolResultBlock } from './ToolResultBlock'
import { CommandResultBlock } from './CommandResultBlock'
import { AgentAttachment } from './AgentAttachment'
import { AgentToolSubThread } from './AgentToolSubThread'
import { nestSubagentParts, type SubagentGroup } from './subagentParts'
import { CommandToolFrame } from './CommandToolFrame'
import { CinnaCliBlock } from './CinnaCliBlock'
import { pairCinnaCliTools } from '../../utils/cinnaCli'
import { buildToolStepPreview, pairToolSteps, toolStepPreview } from '../../utils/toolStepPairs'
import { agentNoticeNode } from './NoticeBlock'
import { NoticeWarningAnnouncer } from './NoticeWarningAnnouncer'
import { SystemTurnBlock } from './SystemTurnBlock'
import { AskUserQuestionBlock } from './AskUserQuestionBlock'
import { BuildBriefCard } from './BuildBriefCard'
import { BUILD_BRIEF_PROVIDER_NAME, BUILD_BRIEF_TOOL } from '../../../../shared/buildBrief'
import { CapabilityCard, CapabilitySearchRefusedRow, CapabilityToolErrorRow, parseCapabilitySearchRefusal } from './CapabilityCard'
import { CinnaNoticeLine, CinnaNoticePreview, cinnaNoticeFailed, cinnaNoticeId } from './CinnaNoticeLine'
import { MessageDraftPart } from './MessageDraftPart'
import { CapabilityProposalsContext, CapabilityProposalsSource, type CapabilityProposalsValue } from '../../hooks/useCapabilityProposals'
import {
  CAPABILITIES_PROPOSE_TOOL,
  CAPABILITIES_PROVIDER_NAME,
  CAPABILITIES_SEARCH_TOOL,
  cinnaNoticeOf
} from '../../../../shared/capabilityDiscovery'
import { isAskUserQuestionTool, parseAskQuestions } from '../../utils/askUserQuestion'
import {
  isEngineRequestId,
  isPermissionRequestTool,
  parsePermissionRequest,
  questionCallId
} from '../../../../shared/localAgentRequests'
import { PermissionRequestBlock } from './PermissionRequestBlock'
import { useAgentRequests } from '../../hooks/useAgentRequests'
import { useStickToBottom } from '../../hooks/useStickToBottom'
import { registerTranscriptScroller } from './transcriptScroller'
import { MessageMetaFooter } from './MessageMetaFooter'
import { QueuedMessages, useQueuedMessages } from './QueuedMessages'
import { holdCollapseAnchor, keepAnchor } from './transcriptAnchor'
import { PINNED_FILES_GUTTER_PX, type PinnedFilesReserve } from './PinnedFilesCard'
import { focusChatComposer, useChatSearchStore } from '../../stores/chatSearch.store'
import { ChatSearchInChat } from './search/ChatSearchInChat'
import { jumpToMessage } from './search/jumpToMessage'
import {
  type CollapsibleGroupItem,
  type RenderNode,
  groupConsecutiveCollapsibles
} from './CollapsibleGroup'
import {
  TranscriptExpansionContext,
  createTranscriptExpansionStore,
  type TranscriptExpansionStore
} from './transcriptExpansion'
import type { MessagePart, ToolStream } from '../../../../shared/messageParts'

/** A live block as the nesting helper sees it: a text block's part, or a placeholder. */
type LiveBlockView = MessagePart | { kind: 'tool_call' | 'user'; text: string }

function isLivePart(view: LiveBlockView): view is MessagePart {
  return view.kind !== 'tool_call' && view.kind !== 'user'
}

interface SubagentGroupRender {
  verbose: boolean
  live?: boolean
  /** The transcript's own request block, so a subagent's ask is answerable where it sits. */
  renderRequest: (part: MessagePart, decision?: string) => React.JSX.Element | null
  /** Whether an ask is still waiting on the user (by its `toolId`). */
  isOpenRequest: (toolId?: string) => boolean
}

/** Whether any subagent drawn inside this one, at any depth, is still pending. */
function hasPendingDescendant(group: SubagentGroup<LiveBlockView>): boolean {
  for (const inner of group.nested.groups.values()) {
    if (inner.status === 'pending' || hasPendingDescendant(inner)) return true
  }
  return false
}

/**
 * A subagent's work, nested under the spawn call that launched it
 * (`subagentParts.ts`). One node for all three render paths; plain, never
 * folded into a dots group, and with no Stop — the subagent is the agent's to
 * stop, not a nested turn of the desktop's. A subagent's own subagent is the
 * same node inside it, where its spawn call sits, to any depth.
 */
function renderSubagentGroup(group: SubagentGroup<LiveBlockView>, opts: SubagentGroupRender): React.JSX.Element {
  const { verbose, live = false, renderRequest, isOpenRequest } = opts
  // An ask the subagent — or one of its own subagents — is parked on keeps
  // its thread open until it is answered.
  const holdOpen = group.parts.some(
    (part) =>
      isLivePart(part) &&
      part.kind === 'tool' &&
      (isPermissionRequestTool(part.toolName) || isAskUserQuestionTool(part.toolName)) &&
      isOpenRequest(part.toolId)
  )
  // Live placeholders never run in a lane, so nothing is dropped here; the
  // index map keeps `renderNested` on the right item if one ever did.
  const kept: number[] = []
  group.nested.items.forEach((part, i) => {
    if (isLivePart(part)) kept.push(i)
  })
  const parts = kept.map((i) => group.nested.items[i] as MessagePart)
  // While the turn is live, a thread whose own spawn call has its result but
  // whose subagent still has one of its own running (a background child) is
  // still running: it stays open and says so, until its last descendant ends.
  const status = live && group.status === 'done' && hasPendingDescendant(group) ? 'pending' : group.status
  return (
    <AgentToolSubThread
      agentName={group.agentName}
      parts={parts}
      askMessage={group.askMessage}
      status={status}
      isStreaming={live && status === 'pending'}
      errorText={group.errorText}
      verbose={verbose}
      renderRequest={renderRequest}
      holdOpen={holdOpen}
      renderNested={(index) => {
        const inner = group.nested.groups.get(kept[index])
        return inner ? renderSubagentGroup(inner, opts) : null
      }}
    />
  )
}

/**
 * Pair `tool` parts/blocks (with `cinna.command_invocation`) to their matching
 * `tool_result` (by `toolId`) so the renderer can wrap each pair in a single
 * `CommandToolFrame`. Returns the toolIdx → resultIdx map plus the set of
 * result indices to skip (they're consumed by the wrapper).
 */
function pairCommandTools<
  T extends {
    kind: string
    toolId?: string
    toolName?: string
    toolInput?: Record<string, unknown>
    toolStream?: ToolStream
    commandInvocation?: string
  }
>(items: T[]): { pairResultIdx: Map<number, number>; consumed: Set<number> } {
  const pairResultIdx = new Map<number, number>()
  const consumed = new Set<number>()
  items.forEach((item, idx) => {
    // Two kinds of tool part own their result rather than letting it render as
    // a standalone block: a synthesized `/run:*` pair, and a local agent's
    // permission or question ask, whose result is the decision record folded
    // into the request block.
    if (item.kind !== 'tool' || !item.toolId) return
    if (!item.commandInvocation && !isEngineRequestId(item.toolId)) return
    const ri = items.findIndex(
      (q, j) => j > idx && q.kind === 'tool_result' && q.toolId === item.toolId
    )
    if (ri !== -1) {
      pairResultIdx.set(idx, ri)
      consumed.add(ri)
    }
    // A local agent's question raised from its own `AskUserQuestion` call: that
    // call's result is the tool restating the answer ("Your questions have been
    // answered: …") beside the block that already shows it. Hidden only when the
    // question names the call **and** the call is that tool — an MCP tool that
    // asked mid-call has output of its own — and never when the call failed.
    const callId = isAskUserQuestionTool(item.toolName) ? questionCallId(item.toolInput) : undefined
    if (!callId) return
    const call = items.findIndex(
      (q) => q.kind === 'tool' && q.toolId === callId && isAskUserQuestionTool(q.toolName)
    )
    if (call === -1) return
    // The call itself goes too. It is a question tool by name, so one whose
    // part kept its input would render as a second card — answerable, under a
    // non-engine id — for a question this block already asked.
    consumed.add(call)
    const echo = items.findIndex(
      (q, j) => j > idx && q.kind === 'tool_result' && q.toolId === callId && q.toolStream !== 'stderr'
    )
    if (echo !== -1) consumed.add(echo)
  })
  return { pairResultIdx, consumed }
}

/**
 * Single source of truth for the slash-command-pair JSX. Used by all three
 * MessageStream render paths (verbose persisted, compact persisted, live
 * streaming). The inner block defaults are identical across paths — narration
 * starts collapsed (the parent frame header already shows the invocation),
 * result starts expanded (the command output is what matters). The frame's
 * default-expanded and streaming state vary per path and are forwarded by the
 * caller.
 */
function renderCommandToolPair(opts: {
  key: string
  commandInvocation: string
  toolText: string
  toolName?: string
  toolInput?: Record<string, unknown>
  result?: { text: string; toolStream?: ToolStream }
  frameDefaultExpanded?: boolean
  frameIsStreaming?: boolean
  narrationIsStreaming?: boolean
  resultIsStreaming?: boolean
  animate?: boolean
  animateDelay?: number
}): React.ReactNode {
  const {
    key,
    commandInvocation,
    toolText,
    toolName,
    toolInput,
    result,
    frameDefaultExpanded,
    frameIsStreaming,
    narrationIsStreaming,
    resultIsStreaming,
    animate,
    animateDelay
  } = opts
  return (
    <CommandToolFrame
      key={key}
      commandInvocation={commandInvocation}
      defaultExpanded={frameDefaultExpanded}
      isStreaming={frameIsStreaming}
      animate={animate}
      animateDelay={animateDelay}
    >
      <ToolNarrationBlock
        content={toolText}
        toolName={toolName}
        toolInput={toolInput}
        commandInvocation={commandInvocation}
        defaultExpanded={false}
        isStreaming={narrationIsStreaming}
      />
      {result && (
        <ToolResultBlock
          content={result.text}
          toolStream={result.toolStream}
          isStreaming={resultIsStreaming}
          defaultExpanded
        />
      )}
    </CommandToolFrame>
  )
}

const NO_SEARCH_MESSAGES: never[] = []

interface MessageStreamProps {
  chatId: string
  bottomPadding?: number
  /** Where the floating pills sit instead of over the composer's fade band (minimal view: the bottom edge). */
  pillBottom?: number
  /**
   * The chat view's transcript: ⌘F searches this chat, and a result picked in
   * all-chats search scrolls here. Not a dashboard panel's.
   */
  searchable?: boolean
  /**
   * Where chat search's bar sits, in px from the bottom: just above the
   * composer's drawn content, its notice panel included. Else where the pills do.
   */
  searchBottom?: number
  /**
   * Room kept for the chat's Pinned files block where no gutter holds it
   * (`PinnedFilesCard`): `right`, the scroller's right padding widened to the
   * block's gutter, so the column's right edge stays 12 px clear of it; `top`,
   * the block sits in the flow above this scroller, which then needs only its
   * own small top gap, the top bar being above the block.
   */
  reserve?: PinnedFilesReserve
}

const PILL_CLASS = `pointer-events-auto inline-flex items-center gap-1.5
  px-3 py-1 rounded-full text-xs
  text-[var(--color-text-secondary)] hover:text-[var(--color-text)]
  bg-[var(--color-bg-secondary)]/80 hover:bg-[var(--color-bg-secondary)]
  border border-[var(--color-border)] shadow-sm backdrop-blur transition-colors`

/**
 * The transcript's floating actions: "Collapse expanded" while the user has
 * opened any block, "Jump to latest" while the view is not following. Its own
 * component so a block toggling re-renders this row, not the transcript.
 *
 * Sits low enough to straddle the composer's fade band rather than clear of
 * it: centred over undimmed prose the pill hid about twenty characters
 * mid-sentence. Each text node is its button's accessible name, so neither
 * carries an `aria-label` or `title` restating it.
 */
function TranscriptPills({
  store,
  pinned,
  onCollapse,
  onJumpToLatest,
  bottomPadding,
  pillBottom
}: {
  store: TranscriptExpansionStore
  pinned: boolean
  onCollapse: () => void
  onJumpToLatest: () => void
  bottomPadding?: number
  pillBottom?: number
}): React.JSX.Element | null {
  const hasExpanded = useSyncExternalStore(store.subscribe, store.hasExpanded)
  if (pinned && !hasExpanded) return null
  // Three columns so neither pill moves when the other comes or goes: "Jump to
  // latest" keeps the centre it always had, and "Collapse expanded" is pinned
  // to its left. Centring the pair as one row slid the survivor under the
  // pointer the moment its neighbour was clicked away (ux_rules §1). The
  // centre pill is kept in layout but `invisible` while the view is pinned,
  // which also takes it out of the tab order and the accessibility tree.
  return (
    <div
      className="absolute inset-x-0 z-10 grid grid-cols-[1fr_auto_1fr] items-center gap-2 whitespace-nowrap pointer-events-none"
      style={{ bottom: pillBottom ?? Math.max(0, (bottomPadding ?? 0) - 8) }}
    >
      <div className="flex justify-end">
        {hasExpanded && (
          <button type="button" onClick={onCollapse} className={PILL_CLASS}>
            <ChevronsDownUp size={12} className="shrink-0" />
            Collapse expanded
          </button>
        )}
      </div>
      <button
        type="button"
        onClick={onJumpToLatest}
        aria-hidden={pinned || undefined}
        tabIndex={pinned ? -1 : undefined}
        className={`${PILL_CLASS} ${pinned ? 'invisible' : ''}`}
      >
        <ArrowDown size={12} className="shrink-0" />
        Jump to latest
      </button>
      <div />
    </div>
  )
}

/** A provider's error read out of an error row: the headline, and any wait. */
interface ProviderErrorBubbleView {
  title: string
  retryAfterSec?: number
}

function SystemMessage({
  message,
  detail,
  code,
  provider
}: {
  message: string
  detail?: string
  code?: string
  provider?: ProviderErrorBubbleView
}): React.JSX.Element {
  // Reauth-required errors get a dedicated bubble that swaps its entire
  // appearance (danger → success) once the user completes re-auth — leaving
  // the persisted "Cinna session expired" copy in place after the user has
  // already fixed the session would be misleading.
  if (code === CINNA_REAUTH_REQUIRED_CODE) {
    return <ReauthErrorBubble detail={detail} />
  }

  if (provider) return <ProviderErrorBubble view={provider} message={message} detail={detail} />
  return <GenericErrorBubble message={message} detail={detail} />
}

function GenericErrorBubble({
  message,
  detail
}: {
  message: string
  detail?: string
}): React.JSX.Element {
  const [expanded, setExpanded] = useState(false)

  return (
    <div className="flex justify-center">
      <div className="rounded-lg border border-[var(--color-danger)]/30 bg-[var(--color-danger)]/8 px-4 py-2.5 max-w-md text-center">
        <div className="flex items-center justify-center gap-2 text-xs text-[var(--color-danger)]">
          <AlertTriangle size={13} />
          <span>{message}</span>
        </div>
        {detail && (
          <>
            <button
              onClick={() => setExpanded(!expanded)}
              className="mt-1.5 inline-flex items-center gap-0.5 text-[10px] text-[var(--color-text-muted)] hover:text-[var(--color-text-secondary)] transition-colors"
            >
              <ChevronRight size={10} className={`transition-transform duration-150 ${expanded ? 'rotate-90' : ''}`} />
              Details
            </button>
            {expanded && (
              <pre className="mt-1.5 text-[11px] text-left text-[var(--color-text-secondary)] font-mono whitespace-pre-wrap break-words max-h-40 overflow-y-auto">
                {detail}
              </pre>
            )}
          </>
        )}
      </div>
    </div>
  )
}

/** `http(s)://…` up to whitespace; trailing sentence punctuation is not the URL. */
const URL_RE = /https?:\/\/[^\s<>"')\]]+/g

/** The provider's message with its URLs as links; a click hands the URL to `onOpen`. */
function LinkifiedText({ text, onOpen }: { text: string; onOpen: (url: string) => void }): React.JSX.Element {
  const nodes: React.ReactNode[] = []
  let last = 0
  for (const m of text.matchAll(URL_RE)) {
    const url = m[0].replace(/[.,;:!?]+$/, '')
    const start = m.index ?? 0
    if (start > last) nodes.push(text.slice(last, start))
    nodes.push(
      <a
        key={start}
        href={url}
        onClick={(e) => {
          e.preventDefault()
          onOpen(url)
        }}
        className="text-[var(--color-accent)] hover:text-[var(--color-accent-hover)] underline underline-offset-2 [overflow-wrap:anywhere]"
      >
        {url}
      </a>
    )
    last = start + url.length
  }
  if (last < text.length) nodes.push(text.slice(last))
  return <>{nodes}</>
}

/**
 * A provider's refusal (a 429, a rejected key): the title as the headline, in
 * the generic bubble's danger style, and the provider's whole message under it
 * — left-aligned, its line breaks kept and its links live — with the wait it
 * asked for as a static line when the message does not already say it.
 * Details holds the body, indented. A link that fails to open says so.
 */
function ProviderErrorBubble({
  view,
  message,
  detail
}: {
  view: ProviderErrorBubbleView
  message: string
  detail?: string
}): React.JSX.Element {
  const [expanded, setExpanded] = useState(false)
  const [openError, setOpenError] = useState<string | null>(null)
  const openExternal = useOpenExternal()
  const onOpen = useCallback((url: string) => {
    setOpenError(null)
    void openExternal(url).then((result) => {
      if (!result.success) setOpenError(result.error)
    })
  }, [openExternal])
  // A message that already says "retry in …" would otherwise say it twice.
  const showWait = view.retryAfterSec !== undefined && !/retry in/i.test(message)

  return (
    <div className="flex justify-center">
      <div className="rounded-lg border border-[var(--color-danger)]/30 bg-[var(--color-danger)]/8 px-4 py-2.5 max-w-xl w-full">
        <div className="flex items-center justify-start gap-2 text-xs font-medium text-left text-[var(--color-danger)]">
          <AlertTriangle size={13} className="shrink-0" />
          <span>{view.title}</span>
        </div>
        <p className="mt-1.5 text-xs text-left text-[var(--color-text-secondary)] whitespace-pre-wrap break-words">
          <LinkifiedText text={message} onOpen={onOpen} />
        </p>
        {openError && (
          <p className="mt-1 text-[10px] text-left text-[var(--color-danger)]">
            Couldn&apos;t open the link: {openError}
          </p>
        )}
        {showWait && (
          <p className="mt-1 flex items-center gap-1 text-[10px] text-left text-[var(--color-text-secondary)]">
            <Clock size={10} className="shrink-0" />
            Provider asked to wait {view.retryAfterSec}s
          </p>
        )}
        {detail && (
          <div className="text-left">
            <button
              onClick={() => setExpanded(!expanded)}
              className="mt-1.5 inline-flex items-center gap-0.5 text-[10px] text-[var(--color-text-muted)] hover:text-[var(--color-text-secondary)] transition-colors"
            >
              <ChevronRight size={10} className={`transition-transform duration-150 ${expanded ? 'rotate-90' : ''}`} />
              Details
            </button>
            {expanded && (
              <pre className="mt-1.5 text-[11px] text-left text-[var(--color-text-secondary)] font-mono whitespace-pre max-h-80 overflow-auto">
                {detail}
              </pre>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

interface ErrorRowContent {
  short: string
  detail?: string
  code?: string
  provider?: ProviderErrorBubbleView
}

/** An `error` row's JSON, with a provider's error read out of it. */
function parseErrorRow(content: string): ErrorRowContent | null {
  let err: { short: string; detail?: string; code?: string; title?: string; retryAfterSec?: number }
  try {
    err = JSON.parse(content)
  } catch {
    return null
  }
  if (!err || typeof err !== 'object') return null
  // Main saves a provider's error as its title and message. A row saved before
  // it did still holds the raw blob in `short`, and is read the same way here —
  // only when it has no code: a coded row (sign-in, cut-off) is Cinna's own.
  if (err.title) {
    return { short: err.short, detail: err.detail, code: err.code, provider: { title: err.title, retryAfterSec: err.retryAfterSec } }
  }
  if (!err.code) {
    const view = describeProviderError(err.short)
    if (view) {
      return {
        short: view.message,
        detail: formatProviderErrorDetail(err.detail ?? err.short) ?? err.detail,
        provider: { title: view.title, retryAfterSec: view.retryAfterSec }
      }
    }
  }
  return { short: err.short, detail: err.detail, code: err.code }
}

/** One `error` row; its parsing runs once per content, not on every render. */
function ErrorRow({ content }: { content: string }): React.JSX.Element {
  const row = useMemo(() => parseErrorRow(content), [content])
  if (!row) return <SystemMessage message={content} />
  return <SystemMessage message={row.short} detail={row.detail} code={row.code} provider={row.provider} />
}

/**
 * Bubble dedicated to the "Cinna session expired" error. Owns two states:
 *  - Pre-reauth: danger-styled, with the original error copy + "Re-authenticate" button
 *  - Post-reauth: success-styled, replacing the now-stale "expired" message
 *    with a friendly "session restored" note so the user isn't staring at a
 *    red bubble after fixing the problem.
 *
 * The Cinna-user gate is on the button only, not the bubble itself — a non-
 * Cinna user (somehow) seeing this error would still see the danger copy
 * but no action button, matching the generic-error layout.
 */
function ReauthErrorBubble({ detail }: { detail?: string }): React.JSX.Element {
  const currentUser = useAuthStore((s) => s.currentUser)
  const cinnaReauth = useCinnaReauth()
  const [done, setDone] = useState(false)
  const [reauthError, setReauthError] = useState<string | null>(null)
  const [expanded, setExpanded] = useState(false)
  const canReauth = currentUser?.type === 'cinna_user'

  const handleReauth = async (): Promise<void> => {
    if (!currentUser) return
    setReauthError(null)
    const result = await cinnaReauth.mutateAsync()
    if (result.success) {
      setDone(true)
    } else {
      setReauthError(result.error ?? 'Re-authentication failed')
    }
  }

  if (done) {
    return (
      <div className="flex justify-center">
        <div className="rounded-lg border border-[var(--color-success)]/30 bg-[var(--color-success)]/8 px-4 py-2.5 max-w-md text-center">
          <div className="flex items-center justify-center gap-2 text-xs text-[var(--color-success)]">
            <CheckCircle size={13} />
            <span>Authenticated — you can resend your message now.</span>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="flex justify-center">
      <div className="rounded-lg border border-[var(--color-danger)]/30 bg-[var(--color-danger)]/8 px-4 py-2.5 max-w-md text-center">
        <div className="flex items-center justify-center gap-2 text-xs text-[var(--color-danger)]">
          <AlertTriangle size={13} />
          <span>Cinna session expired — please re-authenticate.</span>
        </div>
        {canReauth && (
          <div className="mt-2 flex flex-col items-center gap-1">
            <button
              onClick={handleReauth}
              disabled={cinnaReauth.isPending}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[10px] font-medium
                bg-[var(--color-accent)] hover:bg-[var(--color-accent-hover)] text-white transition-colors
                disabled:opacity-50"
            >
              <RefreshCw size={10} className={cinnaReauth.isPending ? 'animate-spin' : ''} />
              {cinnaReauth.isPending ? 'Re-authenticating…' : 'Re-authenticate'}
            </button>
            {reauthError && (
              <div className="text-[10px] text-[var(--color-danger)] max-w-xs break-words">{reauthError}</div>
            )}
          </div>
        )}
        {detail && (
          <>
            <button
              onClick={() => setExpanded(!expanded)}
              className="mt-1.5 inline-flex items-center gap-0.5 text-[10px] text-[var(--color-text-muted)] hover:text-[var(--color-text-secondary)] transition-colors"
            >
              <ChevronRight size={10} className={`transition-transform duration-150 ${expanded ? 'rotate-90' : ''}`} />
              Details
            </button>
            {expanded && (
              <pre className="mt-1.5 text-[11px] text-left text-[var(--color-text-secondary)] font-mono whitespace-pre-wrap break-words max-h-40 overflow-y-auto">
                {detail}
              </pre>
            )}
          </>
        )}
      </div>
    </div>
  )
}

const NO_FILE_REF_SCOPES: ReadonlyMap<string, FileRefScope> = new Map()
const NO_ARTIFACT_CARDS: ArtifactCardDto[] = []

export function MessageStream({ chatId, bottomPadding, pillBottom, searchable = false, searchBottom, reserve = null }: MessageStreamProps): React.JSX.Element {
  const messageContextMenu = useMessageContextMenu(chatId)
  const chatQuery = useChatDetail(chatId)
  const { data: chatData } = chatQuery
  const { data: agents } = useAgents()
  // A vault chat (`vaultId` set) keeps its transcript inside the vault (D5):
  // while the vault is locked — its agent's readiness says `vault_locked`, the
  // same answer that puts Unlock in the composer — there is nothing to show
  // but that row. A chat from before the agent moved in has no `vaultId`: its
  // history stays on this computer and shows locked or not. The unlock that
  // lands refetches the chat.
  // A tampered vault (`vault_tampered`) can't be read either: its chat shows the same row.
  const vaultReadiness = chatData?.agentId ? agents?.find((agent) => agent.id === chatData.agentId)?.readiness : undefined
  const vaultReadinessState = vaultReadiness?.state
  const vaultLocked =
    !!chatData?.vaultId && !!chatData.agentId &&
    (vaultReadinessState === 'vault_locked' || vaultReadinessState === 'vault_tampered')
  const wasVaultLocked = useRef(vaultLocked)
  useEffect(() => {
    if (wasVaultLocked.current && !vaultLocked) void chatQuery.refetch?.()
    wasVaultLocked.current = vaultLocked
    // `refetch` is stable for the query's life; only the flip matters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vaultLocked])
  // Artifact cards, anchored after the message each was published from.
  // Read by `ArtifactCardsSource`, a sibling mounted only while supported.
  const artifactsSupport = useArtifactsSupport()
  const [artifactCards, setArtifactCards] = useState<ArtifactCardDto[]>(NO_ARTIFACT_CARDS)
  const artifactCardsByMessage = useMemo(() => {
    const map = new Map<string, ArtifactCardDto[]>()
    if (!artifactsSupport.supported) return map
    for (const card of artifactCards) {
      if (card.chatId !== chatId) continue
      map.set(card.messageId, [...(map.get(card.messageId) ?? []), card])
    }
    return map
  }, [artifactCards, artifactsSupport.supported, chatId])
  // Each field on its own: a whole-store subscription re-rendered on every
  // store write, not only on the ones this transcript draws.
  const { streamingBlocks, isStreaming, liveBaselineMessageIds, pendingUserMessage, streamedIncrementallyChatId, inputRequests, settledInputRequestIds, sentVersion } = useChatStore(
    useShallow((state) => ({
      streamingBlocks: state.streamingBlocks,
      isStreaming: state.isStreaming,
      liveBaselineMessageIds: state.liveBaselineMessageIds,
      pendingUserMessage: state.pendingUserMessage,
      streamedIncrementallyChatId: state.streamedIncrementallyChatId,
      inputRequests: state.inputRequests,
      settledInputRequestIds: state.settledInputRequestIds,
      sentVersion: state.sentVersion
    }))
  )
  const verboseMode = useUIStore((s) => s.verboseMode)
  const stickyTableHeaders = useUIStore((s) => s.stickyTableHeaders)
  // With no sidebar docked, the top bar's buttons float over the transcript,
  // so a stuck table header sits below them rather than at the top.
  const sidebarDocked = useUIStore((s) => s.sidebarDocking === 'fixed' && s.sidebarOpen)
  // **While a request block is answerable, new content must not move it.** A
  // second ask arriving under a pinned view scrolled the first block's buttons
  // away and put the second's exactly where the pointer was, so a click aimed at
  // one permission answered another (ux_rules §1). The view stops following and
  // the jump-to-latest pill says there is more below. Only top-level `reply`
  // asks count: a nested agent's has no block on screen to protect.
  const holdForAnswer = inputRequests.some(
    (r) => r.resume === 'reply' && !r.toolCallId && !settledInputRequestIds.includes(r.requestId)
  )
  const { containerRef, contentRef, pinned, scrollToBottom } = useStickToBottom(chatId, {
    hold: holdForAnswer
  })
  // Lets code outside the transcript (the external controller) find what scrolls it.
  useEffect(() => {
    const el = containerRef.current
    return el ? registerTranscriptScroller(chatId, el) : undefined
  }, [chatId, containerRef])
  // Which blocks the user opened, for "Collapse expanded". One per chat: this
  // component is not remounted when the active chat changes, and a new chat
  // must not inherit the last one's registrations.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const expansionStore = useMemo(() => createTranscriptExpansionStore(), [chatId])
  // Collapsing must not move what the reader is looking at (ux_rules §1). A
  // pinned transcript simply stays at the bottom; an unpinned one holds its
  // anchor through the groups' height transition — see `transcriptAnchor.ts`.
  const releaseAnchorRef = useRef<(() => void) | null>(null)
  useEffect(() => () => {
    releaseAnchorRef.current?.()
    releaseAnchorRef.current = null
  }, [chatId])
  const collapseExpanded = useCallback(() => {
    releaseAnchorRef.current?.()
    releaseAnchorRef.current = null
    const container = containerRef.current
    const content = contentRef.current
    // A group header lands below the top padding, clear of the top bar.
    if (!pinned && container && content) releaseAnchorRef.current = holdCollapseAnchor(container, content)
    expansionStore.collapseAll()
  }, [pinned, containerRef, contentRef, expansionStore])
  // The Pinned files reserve, applied here rather than through the style
  // prop: the reader's place is read before the column narrows or widens and
  // put back after, in the same frame, so the rewrap moves nothing they are
  // reading. Pinned to the bottom, the stick model keeps the view there.
  const appliedReserveRef = useRef<PinnedFilesReserve>(null)
  useLayoutEffect(() => {
    const container = containerRef.current
    const content = contentRef.current
    if (!container || !content || appliedReserveRef.current === reserve) return
    appliedReserveRef.current = reserve
    const restore = pinned ? null : keepAnchor(container, content)
    container.style.paddingRight = reserve === 'right' ? `${PINNED_FILES_GUTTER_PX}px` : ''
    if (reserve === 'top') container.style.setProperty('--transcript-pt', '12px')
    else container.style.removeProperty('--transcript-pt')
    restore?.()
  }, [reserve, pinned, containerRef, contentRef])
  const agentNameById = useMemo(() => {
    const map = new Map<string, string>()
    for (const a of agents ?? []) map.set(a.id, a.name)
    return map
  }, [agents])
  const rootAgentId = chatData?.agentId ?? null

  // Chat search. This transcript says which chat is on screen (another one
  // closes a chat search), and takes a result picked in all-chats search once
  // its message is drawn.
  const searchOpen = useChatSearchStore((s) => searchable && s.scope === 'chat')
  const searchJump = useChatSearchStore((s) => (searchable && s.jump?.chatId === chatId ? s.jump : null))
  useEffect(() => {
    if (!searchable) return
    useChatSearchStore.getState().setSearchableChatId(chatId)
    return () => {
      if (useChatSearchStore.getState().searchableChatId === chatId) useChatSearchStore.getState().setSearchableChatId(null)
    }
  }, [searchable, chatId])
  const searchMessagesLoaded = !!chatData?.messages
  useEffect(() => {
    if (!searchJump || !searchMessagesLoaded) return
    const search = useChatSearchStore.getState()
    if (searchJump.messageId === null) {
      search.clearJump(searchJump.nonce)
      search.setQuery(searchJump.query)
      search.open('chat')
      return
    }
    const { messageId, query, nonce } = searchJump
    // After the frame that opened the chat at its bottom has laid out.
    let inner = 0
    const outer = requestAnimationFrame(() => {
      inner = requestAnimationFrame(() => {
        const container = containerRef.current
        const content = contentRef.current
        if (container && content) jumpToMessage(container, content, messageId, query)
        useChatSearchStore.getState().clearJump(nonce)
        // A pick closed the search without giving focus back: the opened chat's composer takes it.
        focusChatComposer(chatId)
      })
    })
    return () => {
      cancelAnimationFrame(outer)
      cancelAnimationFrame(inner)
    }
  }, [searchJump, searchMessagesLoaded, containerRef, contentRef, chatId])
  const searchAuthor = useCallback(
    (message: { sourceAgentId?: string | null }): string =>
      agentNameById.get(message.sourceAgentId ?? rootAgentId ?? '') ?? 'Assistant',
    [agentNameById, rootAgentId]
  )
  // Component references in this transcript resolve for the chat's agent; Ask to fix fills this chat's composer.
  const componentRefScope = useMemo(() => ({ chatId, agentId: rootAgentId }), [chatId, rootAgentId])
  // Inline file references in folder agents' bubbles, resolved per agent over
  // the persisted transcript. The resolver is a sibling of the transcript (see
  // `FileRefResolver`) and reports the scopes here.
  const fileRefSources = useMemo(
    () => collectFileRefSources(chatData?.messages, agents, rootAgentId),
    [chatData?.messages, agents, rootAgentId]
  )
  const [fileRefScopes, setFileRefScopes] = useState<ReadonlyMap<string, FileRefScope>>(NO_FILE_REF_SCOPES)
  // The replies whose commands are clickable: persisted assistant messages of
  // an agent that runs commands on this computer (main checks again on Run).
  const commandScope = useMemo((): CommandScope | null => {
    const runners = new Map((agents ?? []).filter((agent) => agentRunsCommands(agent)).map((agent) => [agent.id, agent]))
    if (runners.size === 0) return null
    const messages = new Map<string, { agentId: string; folder: string | null }>()
    for (const message of chatData?.messages ?? []) {
      if (message.role !== 'assistant') continue
      const agent = runners.get(message.sourceAgentId ?? rootAgentId ?? '')
      if (agent) messages.set(message.id, { agentId: agent.id, folder: agent.localPath ?? null })
    }
    return messages.size > 0 ? { chatId, messages } : null
  }, [agents, chatData?.messages, rootAgentId, chatId])
  const fileRefScopeFor = useCallback(
    (agentId: string | null): FileRefScope | null => (agentId ? fileRefScopes.get(agentId) ?? null : null),
    [fileRefScopes]
  )
  const prevRef = useRef<{ chatId: string | null; messageIds: string[] }>({
    chatId: null,
    messageIds: []
  })

  // Sending re-engages following: the user just acted, and the thing they
  // acted on is at the bottom. Nothing else re-pins on the transcript's
  // behalf — an arriving chunk never does.
  useEffect(() => {
    if (pendingUserMessage) scrollToBottom()
  }, [pendingUserMessage, scrollToBottom])
  // The same for a send that shows no optimistic bubble — one taken into the
  // running turn or queued behind it.
  const mountedSentVersion = useRef(sentVersion)
  useEffect(() => {
    if (sentVersion !== mountedSentVersion.current) scrollToBottom()
  }, [sentVersion, scrollToBottom])

  // A model can persist completed tool rounds while its turn is still live.
  // Replay represents those same rows until the terminal transcript refetch.
  // One array per saved transcript, not per render: the saved messages' nodes
  // are built from it once (`persisted` below), and a streamed chunk must not
  // rebuild them.
  const messages = useMemo(() => {
    const baselineIds = liveBaselineMessageIds && new Set(liveBaselineMessageIds)
    return (vaultLocked ? [] : chatData?.messages ?? []).filter((message) =>
      !baselineIds || message.role === 'user' || message.role === 'system' || baselineIds.has(message.id))
  }, [vaultLocked, chatData?.messages, liveBaselineMessageIds])
  const hasStreamingContent = streamingBlocks.length > 0
  // Nothing to show but the locked card (the transcript is inside the vault).
  const lockedEmpty = vaultLocked && messages.length === 0 && !isStreaming && !hasStreamingContent
  const queuedView = useQueuedMessages(
    chatId,
    messages.filter((message) => message.role === 'user').map((message) => message.content),
    // Messages the turn took in are saved only when it ends: rows on their way.
    streamingBlocks.flatMap((block) => (block.type === 'user' ? [block.content] : []))
  )

  // The agent's `AskUserQuestion` tool is answerable only while the chat is
  // waiting on it: it's the final turn (no user reply after it) and nothing is
  // streaming. Once the user answers, a new user row lands after it (or a
  // stream starts), so the prompt reverts to a muted, read-only record.
  // What a **local** agent is parked on right now. A local request is
  // answerable while the turn is still streaming, which is precisely the state
  // `activeQuestionMsgId` below excludes — the two live side by side rather
  // than one replacing the other.
  const { isPending, answerPermission, answerQuestion } = useAgentRequests(chatId, isStreaming || !!chatData?.activeRunId)


  /**
   * One interactive block for a `tool` part that is a permission ask or a
   * question.
   *
   * Shared by all four render sites — persisted single-agent, persisted
   * grouped, and the two live-stream paths — because the decision "is this
   * request still open" has exactly one right answer and four copies of it
   * would drift.
   */
  const isOpenRequest = useCallback(
    (toolId?: string): boolean =>
      !!toolId &&
      !isSettledInputRequest({ settledInputRequestIds }, toolId) &&
      (isPending(toolId) || isLiveInputRequest({ inputRequests }, toolId)),
    [settledInputRequestIds, isPending, inputRequests]
  )
  const renderRequestBlock = useCallback((
    key: string,
    part: { toolName?: string; toolId?: string; toolInput?: Record<string, unknown> },
    questionInteractive: boolean,
    decision?: string
  ): React.JSX.Element | null => {
    // `toolId` carries the engine's own request id (`per_*` / `que_*`), which
    // is also the address an answer is posted to. Either source can say it is
    // open: the stream's `needs_input` arrives with the ask, the registry poll
    // up to a tick later but also across a reload. The stream's word that it is
    // settled wins over both, because the poll can lag it by the same tick.
    const live = isOpenRequest(part.toolId) ? part.toolId : undefined
    // **A block replayed from history must never be live.** These parts are
    // persisted and re-rendered when the chat is reopened, and by then the
    // `per_*` behind them is long dead — the registry that owns it is
    // in-memory and died with the turn. `activeQuestionMsgId` cannot be
    // trusted here: it was written for a *cloud* question, which stays
    // answerable after its turn because the answer is simply the next user
    // turn. A local request has a live address instead, so only the registry
    // and the current stream's `reply` asks can say it is still open.
    const questionLive = isEngineRequestId(part.toolId) ? !!live : questionInteractive
    if (isPermissionRequestTool(part.toolName)) {
      const request = parsePermissionRequest(part.toolInput)
      if (!request) return null
      return (
        <PermissionRequestBlock
          key={key}
          request={request}
          // The id even when not live: the block holds its buttons while its
          // own answer is in flight, and the stream can settle the ask first.
          requestId={part.toolId}
          interactive={!!live}
          decision={decision}
          // The stream settled it (expired, or answered in another window) and
          // the outcome line is the next port message: hold the block's height
          // until it arrives. Only while streaming — a replayed block that
          // recorded no outcome must not hold forever.
          awaitingDecision={
            !live &&
            !decision &&
            isStreaming &&
            isSettledInputRequest({ settledInputRequestIds }, part.toolId)
          }
          onAnswer={answerPermission}
        />
      )
    }
    if (isAskUserQuestionTool(part.toolName)) {
      return (
        <AskUserQuestionBlock
          key={key}
          questions={parseAskQuestions(part.toolInput)}
          interactive={questionLive}
          chatId={chatId}
          liveRequestId={live}
          // The runner's `Answered: …` line, which `pairCommandTools` has
          // already consumed so it does not render standalone. It was computed
          // at all three call sites and handed only to the permission block, so
          // a replayed question said "A question asked" and never what the user
          // chose — the gap `run-events.spec.ts`'s `test.fail()` was written
          // against, and the one the inbox would otherwise have closed on its
          // own surface while the transcript stayed silent.
          decision={decision}
          onAnswerLocal={answerQuestion}
        />
      )
    }
    return null
  }, [isOpenRequest, isStreaming, settledInputRequestIds, answerPermission, answerQuestion, chatId])
  /**
   * An allowed permission ask in a finished turn, as a dot among the steps
   * around it.
   *
   * Codex asks before most commands, so a turn read call dot, permission card,
   * output dot, card, dot… — the card split every step's dots apart. An ask
   * that was allowed is routine once its turn is over: it folds into the group
   * like the call it belongs to, and its hover preview is the card.
   *
   * - **Never on the live stream.** A card the user just answered stays where
   *   it is for the rest of the turn: folding it as "Allowed…" landed pulled
   *   the transcript up under the pointer, and Codex's next ask could slide its
   *   Allow button under a click (ux_rules §1). Only persisted turns fold.
   * - **Only an allow.** A denial, an expiry or an ask nobody answered is why
   *   a command did not run, and stays a card that says so.
   * - Verbose mode keeps every card.
   */
  const allowedPermissionItem = useCallback((
    key: string,
    part: { toolName?: string; toolId?: string; toolInput?: Record<string, unknown> },
    decision: string | undefined
  ): CollapsibleGroupItem | null => {
    if (verboseMode || !decision?.startsWith('Allowed') || !isPermissionRequestTool(part.toolName) || isOpenRequest(part.toolId)) return null
    const node = renderRequestBlock(key, part, false, decision)
    if (!node) return null
    return { key, kind: 'permission', status: 'done', preview: () => ({ card: node }), node }
  }, [verboseMode, isOpenRequest, renderRequestBlock])
  /** What a subagent group needs from the transcript to show its asks answerable. */
  const subagentRender = useCallback((verbose: boolean, live = false): SubagentGroupRender => ({
    verbose,
    live,
    renderRequest: (part, decision) => renderRequestBlock(`nested-${part.toolId}`, part, false, decision),
    isOpenRequest
  }), [renderRequestBlock, isOpenRequest])

  const lastMsg = messages[messages.length - 1]
  const activeQuestionMsgId =
    !isStreaming &&
    !pendingUserMessage &&
    lastMsg &&
    lastMsg.role === 'assistant' &&
    Array.isArray(lastMsg.parts) &&
    lastMsg.parts.some((p) => p.kind === 'tool' && isAskUserQuestionTool(p.toolName))
      ? lastMsg.id
      : null

  // Animate only when exactly one message was appended since the previous render
  // for the same chat — this matches the "user sent a message" pattern and skips
  // initial loads and bulk re-fetches.
  const prev = prevRef.current
  const newMessageId =
    prev.chatId === chatId &&
    messages.length === prev.messageIds.length + 1 &&
    !prev.messageIds.includes(messages[messages.length - 1].id)
      ? messages[messages.length - 1].id
      : null

  useEffect(() => {
    prevRef.current = { chatId, messageIds: messages.map((m) => m.id) }
  }, [chatId, messages])
  // The one message that pops in, if any. Not an assistant row whose turn was
  // just drawn live: the streamed text is already on screen. Not a user row
  // taking over from the optimistic bubble mid-handoff (same content, pending
  // not yet retired) or from a queued bubble that was sent: that bubble
  // already played its expand animation, and the swap must be silent.
  const newMessage = newMessageId ? messages[messages.length - 1] : null
  const animateMessageId =
    newMessage &&
    !(newMessage.role === 'assistant' && streamedIncrementallyChatId === chatId) &&
    !(newMessage.role === 'user' &&
      (pendingUserMessage?.content === newMessage.content || queuedView.handsOver(newMessage.content)))
      ? newMessage.id
      : null

  // A guided build's brief card: only the latest brief, with nothing the user
  // said after it, has controls. A live brief is the latest; a persisted one
  // only while no live one follows it.
  const activeBriefKey = useMemo((): string | null => {
    const isBrief = (name?: string | null, provider?: string | null): boolean =>
      name === BUILD_BRIEF_TOOL && provider === BUILD_BRIEF_PROVIDER_NAME
    if (pendingUserMessage) return null
    for (let i = streamingBlocks.length - 1; i >= 0; i--) {
      const block = streamingBlocks[i]
      if (block.type === 'tool_call' && isBrief(block.name, block.provider)) return block.status === 'error' ? null : `stream:${block.id}`
    }
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i]
      if (message.role === 'user') return null
      if (message.role === 'tool_call' && isBrief(message.toolName, message.toolProvider)) return message.toolError ? null : message.id
    }
    return null
  }, [messages, streamingBlocks, pendingUserMessage])

  // Capability proposals: read (and pushed) only while the transcript holds a
  // `capabilities_*` call, by `CapabilityProposalsSource`. Owned here, not by
  // a card, so a write's answer lands even when the card remounted meanwhile.
  const hasCapabilityCalls = useMemo(() => {
    const isCapability = (name?: string | null, provider?: string | null): boolean =>
      provider === CAPABILITIES_PROVIDER_NAME && (name === CAPABILITIES_PROPOSE_TOOL || name === CAPABILITIES_SEARCH_TOOL)
    return messages.some((message) => message.role === 'tool_call' && isCapability(message.toolName, message.toolProvider))
      || streamingBlocks.some((block) => block.type === 'tool_call' && isCapability(block.name, block.provider))
  }, [messages, streamingBlocks])
  const [capabilityProposals, setCapabilityProposals] = useState<CapabilityProposalsValue | null>(null)

  // One card per artifact: what the transcript already draws as a card. The
  // same set while its ids are the same: it is a context, and a new value on
  // every streamed chunk re-rendered every card under it.
  const shownArtifactIdsRef = useRef<Set<string>>(new Set())
  const shownArtifactIds = useMemo(() => {
    const ids = new Set<string>()
    for (const card of artifactCards) ids.add(card.artifact.id)
    for (const message of messages) {
      if (message.toolName !== ARTIFACTS_PUBLISH_TOOL || message.toolProvider !== ARTIFACTS_PROVIDER_NAME) continue
      const result = parsePublishResult(message.content)
      if (result) ids.add(result.artifact_id)
    }
    for (const block of streamingBlocks) {
      if (block.type !== 'tool_call' || block.name !== ARTIFACTS_PUBLISH_TOOL || block.provider !== ARTIFACTS_PROVIDER_NAME) continue
      const result = parsePublishResult(block.result)
      if (result) ids.add(result.artifact_id)
    }
    const previous = shownArtifactIdsRef.current
    if (previous.size === ids.size && [...ids].every((id) => previous.has(id))) return previous
    shownArtifactIdsRef.current = ids
    return ids
  }, [artifactCards, messages, streamingBlocks])

  // The saved messages' nodes, built once per saved transcript and kept while
  // the turn streams: the same elements on every render, so React skips all
  // of them and a streamed chunk redraws only the live turn. Nothing here may
  // read the live blocks; what a saved message needs from the live state
  // (an open ask, the streaming flag) comes in through the deps below, which
  // change when a turn starts, ends or asks — not per chunk. A trailing run
  // of dot steps is left ungrouped (`tail`): the live turn's first steps may
  // join its group, as they always have.
  const persisted = useMemo(() => {
    const renderNodes: RenderNode[] = []
    // Artifact cards go right after the message they were published
    // from: pushed when the next message starts, and after the last.
    const pushArtifactCards = (messageId: string | null): void => {
      for (const card of (messageId ? artifactCardsByMessage.get(messageId) : undefined) ?? []) {
        renderNodes.push({
          slot: 'plain',
          key: `artifact-card-${card.id}`,
          node: <ArtifactCard artifact={card.artifact} instanceName={artifactsSupport.instanceName} />
        })
      }
    }
    let cardAnchor: string | null = null

    for (const msg of messages) {
      pushArtifactCards(cardAnchor)
      cardAnchor = msg.id
      const align: 'left' | 'right' = msg.role === 'user' ? 'right' : 'left'
      const footer = verboseMode ? <MessageMetaFooter msg={msg} align={align} /> : null

      if (msg.role === 'error') {
        const node = <ErrorRow content={msg.content} />
        renderNodes.push({
          slot: 'plain',
          key: msg.id,
          node: <>{node}{footer}</>
        })
        continue
      }
      // `agent_transition` rows are agent-side system messages — the
      // streaming pipeline persists `cinna.content_kind: 'notice'` parts
      // here (e.g. "Starting up the agent environment, this may take a
      // moment..."). In compact mode the persisted row is a blue dot in
      // the dots group, joining the steps around it; in verbose mode it
      // stays inline alongside the rest of the surfaced meta. Excluded from catch-up replay + LLM history rebuilds by role.
      // A warning notice (its tone kept as a one-part `parts` list) never
      // folds; a row without that part — every older row — reads as info.
      if (msg.role === 'agent_transition') {
        const tone = Array.isArray(msg.parts) && msg.parts.some((part) => part.kind === 'notice' && part.tone === 'warning') ? 'warning' : undefined
        renderNodes.push(agentNoticeNode({ key: msg.id, content: msg.content, tone, fold: !verboseMode }))
        continue
      }
      if (msg.role === 'tool_call') {
        // An agent's `capabilities_propose`: the proposal's card, found by the call's id. An invalid
        // call keeps a one-line row that shows none of the input (the agent's reason is never Markdown).
        if (msg.toolName === CAPABILITIES_PROPOSE_TOOL && msg.toolProvider === CAPABILITIES_PROVIDER_NAME) {
          renderNodes.push({
            slot: 'plain',
            key: msg.id,
            node: <>{msg.toolError || !msg.toolCallId ? <CapabilityToolErrorRow /> : <CapabilityCard toolCallId={msg.toolCallId} />}{footer}</>
          })
          continue
        }
        // A `capabilities_search` the chat's mode refused: the line with Switch to building.
        if (msg.toolName === CAPABILITIES_SEARCH_TOOL && msg.toolProvider === CAPABILITIES_PROVIDER_NAME && !msg.toolError
          && parseCapabilitySearchRefusal(msg.content)?.code === 'conversation_mode') {
          renderNodes.push({ slot: 'plain', key: msg.id, node: <><CapabilitySearchRefusedRow />{footer}</> })
          continue
        }
        // A guided build's `build_brief_propose`: the brief card. A refused call keeps its plain row.
        if (msg.toolName === BUILD_BRIEF_TOOL && msg.toolProvider === BUILD_BRIEF_PROVIDER_NAME && !msg.toolError) {
          renderNodes.push({
            slot: 'plain',
            key: msg.id,
            node: (
              <>
                <BuildBriefCard chatId={chatId} agentId={rootAgentId} input={msg.toolInput as Record<string, unknown> | undefined}
                  active={activeBriefKey === msg.id} />
                {footer}
              </>
            )
          })
          continue
        }
        // An agent's `artifacts_publish`: the artifact's card, or what became of the request.
        if (msg.toolName === ARTIFACTS_PUBLISH_TOOL && msg.toolProvider === ARTIFACTS_PROVIDER_NAME) {
          renderNodes.push({
            slot: 'plain',
            key: msg.id,
            node: (
              <>
                <ArtifactPublishToolBlock chatId={chatId} toolCallId={msg.toolCallId ?? msg.id} input={msg.toolInput as Record<string, unknown> | undefined}
                  status={msg.toolError ? 'error' : 'done'} result={msg.content} parts={msg.parts} />
                {footer}
              </>
            )
          })
          continue
        }
        // An agent's `messages_send`: its approval card, or what became of the request.
        if (msg.toolName === MESSAGES_SEND_TOOL && msg.toolProvider === MESSAGES_PROVIDER_NAME) {
          renderNodes.push({
            slot: 'plain',
            key: msg.id,
            node: (
              <>
                <MessageSendToolBlock chatId={chatId} toolCallId={msg.toolCallId ?? msg.id} input={msg.toolInput as Record<string, unknown> | undefined}
                  status={msg.toolError ? 'error' : 'done'} result={msg.content} />
                {footer}
              </>
            )
          })
          continue
        }
        // Agent-backed tool call (orchestrated mode): the rich agent
        // `parts[]` were persisted on the row — render the nested,
        // expandable sub-thread instead of the bare tool block. Plain
        // slot (not collapsible-grouped) since it's a substantial thread.
        if (Array.isArray(msg.parts) && msg.parts.length > 0) {
          // The delegated agent's own subagents nest inside its thread.
          const subNested = nestSubagentParts(msg.parts)
          const askMessage =
            msg.toolInput && typeof (msg.toolInput as Record<string, unknown>).message === 'string'
              ? ((msg.toolInput as Record<string, unknown>).message as string)
              : undefined
          renderNodes.push({
            slot: 'plain',
            key: msg.id,
            node: (
              <>
                <AgentToolSubThread
                  agentName={msg.toolProvider ?? msg.toolName ?? 'Agent'}
                  agentId={msg.toolAgentId}
                  parts={subNested.items}
                  renderRequest={(part, decision) => renderRequestBlock(`nested-${part.toolId}`, part, false, decision)}
                  renderNested={(index) => {
                    const group = subNested.groups.get(index)
                    return group ? renderSubagentGroup(group, subagentRender(verboseMode)) : null
                  }}
                  askMessage={askMessage}
                  status={msg.toolError ? 'error' : 'done'}
                  errorText={msg.toolError ? msg.content : undefined}
                  verbose={verboseMode}
                />
                {footer}
              </>
            )
          })
          continue
        }
        const toolBlock = (
          <ToolCallBlock
            name={msg.toolName ?? 'unknown'}
            input={msg.toolInput as Record<string, unknown>}
            result={msg.content}
            error={msg.toolError ? msg.content : undefined}
            status={msg.toolError ? 'error' : 'done'}
            provider={msg.toolProvider}
          />
        )
        // In verbose mode the per-message footer must stay attached, so
        // skip grouping (push as plain) — otherwise circles can be grouped
        // across consecutive tool_call blocks.
        if (verboseMode) {
          renderNodes.push({
            slot: 'plain',
            key: msg.id,
            node: <>{toolBlock}{footer}</>
          })
        } else {
          renderNodes.push({
            slot: 'collapsible',
            item: {
              key: msg.id,
              kind: 'tool_call',
              status: msg.toolError ? 'error' : 'done',
              preview: () => buildToolStepPreview({
                call: { toolName: msg.toolName ?? undefined, toolInput: msg.toolInput as Record<string, unknown> | undefined },
                outputs: [{ text: msg.content, toolStream: msg.toolError ? 'stderr' : 'stdout' }]
              }),
              node: toolBlock
            }
          })
        }
        continue
      }
      // A subagent's parts come out of the flat list, into its Agent call's
      // group; every index below refers to this filtered list.
      const nested = Array.isArray(msg.parts) ? nestSubagentParts(msg.parts) : null
      const parts = nested ? nested.items : msg.parts
      // Skip empty assistant rows — but NOT when they carry structured
      // parts (e.g. an agent turn that only attached a file has no text
      // content yet still renders a download badge from `parts[]`).
      if (
        msg.role === 'assistant' &&
        !msg.content &&
        !(Array.isArray(parts) && parts.length > 0)
      ) {
        continue
      }
      const shouldAnimate = msg.id === animateMessageId
      const sourceAgentId = msg.role === 'assistant' ? msg.sourceAgentId ?? null : null
      const sourceAgentName =
        sourceAgentId && sourceAgentId !== rootAgentId
          ? agentNameById.get(sourceAgentId) ?? null
          : null
      // A system row carries the agent it was addressed to as well — a
      // handover's report is addressed to the agent that asked for it —
      // and that is the scope its file references resolve in.
      const addressedAgentId =
        msg.role === 'user' || msg.role === 'system' ? msg.addressedAgentId ?? null : null
      const addressedAgentName =
        addressedAgentId && addressedAgentId !== rootAgentId
          ? agentNameById.get(addressedAgentId) ?? null
          : null
      if (msg.role === 'assistant' && Array.isArray(parts) && parts.length > 0) {
        const { pairResultIdx, consumed } = pairCommandTools(parts)
        const cli = pairCinnaCliTools(parts)
        cli.consumed.forEach((index) => consumed.add(index))
        if (verboseMode) {
          renderNodes.push({
            slot: 'plain',
            key: msg.id,
            node: (
              <div className="space-y-2">
                {parts.map((p, idx) => {
                  const k = `${msg.id}-${idx}`
                  const group = nested?.groups.get(idx)
                  if (group) return <div key={k}>{renderSubagentGroup(group, subagentRender(verboseMode))}</div>
                  // tool_result already absorbed into a CommandToolFrame
                  // alongside its paired tool — skip the standalone render.
                  if (consumed.has(idx)) return null
                  const cliCall = cli.calls.get(idx)
                  if (cliCall) return <CinnaCliBlock key={k} command={cliCall.command} narration={p.text} results={cliCall.resultIndices.map((index) => parts[index])} animate={shouldAnimate} animateDelay={idx * 80} />
                  if (p.kind === 'tool' && p.commandInvocation) {
                    const ri = pairResultIdx.get(idx)
                    const result = ri !== undefined ? parts[ri] : undefined
                    return renderCommandToolPair({
                      key: k,
                      commandInvocation: p.commandInvocation,
                      toolText: p.text,
                      toolName: p.toolName,
                      toolInput: p.toolInput,
                      result: result ? { text: result.text, toolStream: result.toolStream } : undefined,
                      frameDefaultExpanded: true,
                      animate: shouldAnimate,
                      animateDelay: idx * 80
                    })
                  }
                  if (p.kind === 'thinking') {
                    return <ThinkingBlock key={k} content={p.text} defaultExpanded animate={shouldAnimate} animateDelay={idx * 80} />
                  }
                  if (
                    p.kind === 'tool' &&
                    (isAskUserQuestionTool(p.toolName) || isPermissionRequestTool(p.toolName))
                  ) {
                    const dri = pairResultIdx.get(idx)
                    const block = renderRequestBlock(
                      k,
                      p,
                      msg.id === activeQuestionMsgId,
                      dri !== undefined ? parts[dri].text : undefined
                    )
                    if (block) return block
                  }
                  if (p.kind === 'tool') {
                    return (
                      <ToolNarrationBlock key={k} content={p.text} toolName={p.toolName} toolInput={p.toolInput} animate={shouldAnimate} animateDelay={idx * 80} />
                    )
                  }
                  if (p.kind === 'tool_result') {
                    return (
                      <ToolResultBlock key={k} content={p.text} toolStream={p.toolStream} animate={shouldAnimate} animateDelay={idx * 80} />
                    )
                  }
                  if (p.kind === 'command_result') {
                    return (
                      <CommandResultBlock
                        key={k}
                        content={p.text}
                        commandInvocation={p.commandInvocation}
                        animate={shouldAnimate}
                        animateDelay={idx * 80}
                      />
                    )
                  }
                  if (p.kind === 'file' && p.file) {
                    return <AgentAttachment key={k} file={p.file} align="left" />
                  }
                  if (p.kind === 'message_draft') {
                    return <MessageDraftPart key={k} part={p} />
                  }
                  return (
                    <FileRefContext.Provider key={k} value={fileRefScopeFor(sourceAgentId ?? rootAgentId)}>
                      <MessageIdContext.Provider value={msg.id}>
                        <MessageBubble
                          role="assistant"
                          content={p.text}
                          animate={shouldAnimate}
                          animateDelay={idx * 80}
                          agentName={idx === 0 ? sourceAgentName : null}
                          agentId={sourceAgentId}
                        />
                      </MessageIdContext.Provider>
                    </FileRefContext.Provider>
                  )
                })}
                {footer}
              </div>
            )
          })
        } else {
          // Each call's dot and its output's dot preview the whole step.
          const steps = pairToolSteps(parts)
          parts.forEach((p, idx) => {
            const k = `${msg.id}-${idx}`
            const group = nested?.groups.get(idx)
            if (group) {
              renderNodes.push({ slot: 'plain', key: k, node: renderSubagentGroup(group, subagentRender(verboseMode)) })
              return
            }
            if (consumed.has(idx)) return
            const cliCall = cli.calls.get(idx)
            if (cliCall) {
              const results = cliCall.resultIndices.map((index) => parts[index])
              renderNodes.push({
                slot: 'collapsible',
                item: {
                  key: k, kind: 'tool_narration', groupWhenAlone: true,
                  status: results.some((result) => result.toolStream === 'stderr') ? 'error' : 'done',
                  preview: () => buildToolStepPreview({ call: { toolName: p.toolName, input: cliCall.command, narration: p.text }, outputs: results }),
                  node: <CinnaCliBlock command={cliCall.command} narration={p.text} results={results} animate={shouldAnimate} animateDelay={idx * 80} />
                }
              })
              return
            }
            if (p.kind === 'tool' && p.commandInvocation) {
              const ri = pairResultIdx.get(idx)
              const result = ri !== undefined ? parts[ri] : undefined
              // `/run:*` pair — frame as a slash-command UI, not as bare
              // tool plumbing. Plain slot (same as command_result) since
              // this IS the assistant turn, not auxiliary narration.
              renderNodes.push({
                slot: 'plain',
                key: k,
                node: renderCommandToolPair({
                  key: k,
                  commandInvocation: p.commandInvocation,
                  toolText: p.text,
                  toolName: p.toolName,
                  toolInput: p.toolInput,
                  result: result ? { text: result.text, toolStream: result.toolStream } : undefined,
                  animate: shouldAnimate,
                  animateDelay: idx * 80
                })
              })
            } else if (p.kind === 'thinking') {
              // Never folded into a dots group: open, on its own, so it
              // breaks a long run of tool dots into readable steps.
              renderNodes.push({
                slot: 'plain',
                key: k,
                node: <ThinkingBlock content={p.text} defaultExpanded animate={shouldAnimate} animateDelay={idx * 80} />
              })
            } else if (
              p.kind === 'tool' &&
              (isAskUserQuestionTool(p.toolName) || isPermissionRequestTool(p.toolName))
            ) {
              // Interactive prompt — never collapse it into a dots group
              // while open; the user must be able to act on it directly.
              const decision = pairResultIdx.get(idx) !== undefined
                ? parts[pairResultIdx.get(idx) as number].text
                : undefined
              const folded = allowedPermissionItem(k, p, decision)
              if (folded) {
                renderNodes.push({ slot: 'collapsible', item: folded })
                return
              }
              renderNodes.push({
                slot: 'plain',
                key: k,
                node: renderRequestBlock(
                  k,
                  p,
                  msg.id === activeQuestionMsgId,
                  pairResultIdx.get(idx) !== undefined
                    ? parts[pairResultIdx.get(idx) as number].text
                    : undefined
                )
              })
            } else if (p.kind === 'tool') {
              renderNodes.push({
                slot: 'collapsible',
                item: {
                  key: k,
                  kind: 'tool_narration',
                  status: 'done',
                  ...toolStepPreview(parts, idx, steps, { keyPrefix: msg.id }),
                  node: <ToolNarrationBlock content={p.text} toolName={p.toolName} toolInput={p.toolInput} animate={shouldAnimate} animateDelay={idx * 80} />
                }
              })
            } else if (p.kind === 'tool_result') {
              renderNodes.push({
                slot: 'collapsible',
                item: {
                  key: k,
                  kind: 'tool_result',
                  status: p.toolStream === 'stderr' ? 'error' : 'done',
                  ...toolStepPreview(parts, idx, steps, { keyPrefix: msg.id }),
                  node: <ToolResultBlock content={p.text} toolStream={p.toolStream} animate={shouldAnimate} animateDelay={idx * 80} />
                }
              })
            } else if (p.kind === 'command_result') {
              // Slash-command output — render inline as the assistant
              // turn, default-expanded. Not collapsible-grouped because
              // it IS the answer, not auxiliary narration.
              renderNodes.push({
                slot: 'plain',
                key: k,
                node: (
                  <CommandResultBlock
                    content={p.text}
                    commandInvocation={p.commandInvocation}
                    animate={shouldAnimate}
                    animateDelay={idx * 80}
                  />
                )
              })
            } else if (p.kind === 'message_draft') {
              // A message the agent prepared for approval: its card (or, on a
              // core without drafts, the part's line). Plain slot, not folded.
              renderNodes.push({ slot: 'plain', key: k, node: <MessageDraftPart part={p} /> })
            } else if (p.kind === 'file' && p.file) {
              // Agent-attached file — downloadable badge inline at the
              // position the agent declared it. Plain slot, left-aligned
              // like the rest of the assistant turn.
              renderNodes.push({
                slot: 'plain',
                key: k,
                node: <AgentAttachment file={p.file} align="left" />
              })
            } else {
              renderNodes.push({
                slot: 'plain',
                key: k,
                node: (
                  <FileRefContext.Provider value={fileRefScopeFor(sourceAgentId ?? rootAgentId)}>
                    <MessageIdContext.Provider value={msg.id}>
                      <MessageBubble
                        role="assistant"
                        content={p.text}
                        animate={shouldAnimate}
                        animateDelay={idx * 80}
                        agentName={idx === 0 ? sourceAgentName : null}
                        agentId={sourceAgentId}
                      />
                    </MessageIdContext.Provider>
                  </FileRefContext.Provider>
                )
              })
            }
          })
        }
        continue
      }
      // A `system` row is the desktop's own turn in the conversation — a
      // task runner's prompt, a handover's returned report. Without this
      // branch it reaches the tail below and is drawn as an assistant
      // bubble, which puts words in the agent's mouth.
      if (msg.role === 'system') {
        // A capability continuation, drawn from its notice, never from the content:
        // a blue dot (red for a failure) among the steps around it, or a line of its own in verbose mode.
        const notice = cinnaNoticeOf(msg.parts)
        if (notice) {
          const line = <CinnaNoticeLine notice={notice} content={msg.content} />
          renderNodes.push(verboseMode ? { slot: 'plain', key: msg.id, node: <>{line}{footer}</> } : {
            slot: 'collapsible',
            item: {
              key: msg.id,
              kind: 'cinna_notice',
              status: cinnaNoticeFailed(notice) ? 'error' : undefined,
              groupWhenAlone: true,
              noticeId: cinnaNoticeId(notice),
              preview: () => ({ card: <CinnaNoticePreview notice={notice} content={msg.content} /> }),
              node: line
            }
          })
          continue
        }
        renderNodes.push({
          slot: 'plain',
          key: msg.id,
          node: (
            <>
              <FileRefContext.Provider value={fileRefScopeFor(addressedAgentId ?? rootAgentId)}>
                <MessageIdContext.Provider value={msg.id}>
                  <SystemTurnBlock content={msg.content} animate={shouldAnimate} />
                </MessageIdContext.Provider>
              </FileRefContext.Provider>
              {footer}
            </>
          )
        })
        continue
      }
      renderNodes.push({
        slot: 'plain',
        key: msg.id,
        node: (
          <>
            <FileRefContext.Provider
              value={fileRefScopeFor(
                msg.role === 'user' ? addressedAgentId ?? rootAgentId : sourceAgentId ?? rootAgentId
              )}
            >
              <MessageIdContext.Provider value={msg.id}>
                <MessageBubble
                  role={msg.role as 'user' | 'assistant'}
                  content={msg.content}
                  animate={shouldAnimate}
                  agentName={sourceAgentName}
                  agentId={sourceAgentId}
                  addressedAgentName={addressedAgentName}
                  addressedAgentId={addressedAgentId}
                  attachments={msg.role === 'user' ? msg.attachments ?? null : null}
                  command={msg.role === 'user' ? msg.command ?? null : null}
                />
              </MessageIdContext.Provider>
            </FileRefContext.Provider>
            {footer}
          </>
        )
      })
    }

    pushArtifactCards(cardAnchor)
    let tailStart = renderNodes.length
    while (tailStart > 0 && renderNodes[tailStart - 1].slot === 'collapsible') tailStart--
    return {
      head: groupConsecutiveCollapsibles(renderNodes.slice(0, tailStart)),
      tail: renderNodes.slice(tailStart)
    }
  }, [messages, verboseMode, chatId, rootAgentId, agentNameById, artifactCardsByMessage, artifactsSupport.instanceName,
    activeBriefKey, activeQuestionMsgId, animateMessageId, fileRefScopeFor, renderRequestBlock, allowedPermissionItem, subagentRender])
  const persistedUserCount = useMemo(
    () => messages.reduce((n, m) => (m.role === 'user' ? n + 1 : n), 0),
    [messages]
  )

  return (
    <CapabilityProposalsContext.Provider value={capabilityProposals}>
    <ShownArtifactsContext.Provider value={shownArtifactIds}>
    <ComponentRefScopeContext.Provider value={componentRefScope}>
    {/* No wrapper element (the provider renders no DOM): the pills are
        absolutely positioned against MainArea's `relative` chat container (the
        same one the composer overlay anchors to), so they need no layout box of
        their own and the scroll element stays the direct flex child it has
        always been. */}
    <TranscriptExpansionContext.Provider value={expansionStore}>
    <CommandScopeContext.Provider value={commandScope}>
    <TranscriptChatIdContext.Provider value={chatId ?? null}>
    {/* Keyed by chat: the resolver remembers each agent's last answer, which
        belongs to this transcript only. */}
    {fileRefSources.size > 0 && <FileRefResolver key={`files-${chatId}`} sources={fileRefSources} onChange={setFileRefScopes} />}
    {artifactsSupport.supported && <ArtifactCardsSource key={`artifacts-${chatId}`} chatId={chatId} onChange={setArtifactCards} />}
    {hasCapabilityCalls && <CapabilityProposalsSource key={`capabilities-${chatId}`} chatId={chatId} onChange={setCapabilityProposals} />}
    {/* Screen-reader only (absolutely positioned): a live warning notice, read out once. */}
    <NoticeWarningAnnouncer chatId={chatId} />
    <div
      ref={containerRef}
      onContextMenu={messageContextMenu.onContextMenu}
      // Tables in this transcript keep their header row in view (main.css,
      // against `--transcript-pt` and `--sticky-table-top`).
      data-sticky-tables={stickyTableHeaders || undefined}
      // Minimal view's double overscroll reads this box's geometry (useOverscrollExit).
      data-transcript-scroll
      className="flex-1 overflow-y-auto px-4 pb-4 [--transcript-pt:calc(var(--topbar-h)+12px)] [--transcript-fade:10px] pt-[var(--transcript-pt)]"
      style={{
        paddingBottom: bottomPadding ? bottomPadding + 41 : undefined,
        // Under the Pinned files block (`reserve` top) the top bar is above the scroller, not over it.
        ['--sticky-table-top' as string]: sidebarDocked || reserve === 'top' ? 'var(--transcript-fade)' : 'var(--topbar-h)',
        // Fade the transcript itself so no text survives at the clipped edge.
        // Sticky table headers stop just below this fade (main.css).
        WebkitMaskImage: 'linear-gradient(to bottom, transparent 0, black var(--transcript-fade))',
        maskImage: 'linear-gradient(to bottom, transparent 0, black var(--transcript-fade))'
      }}
    >
      <div
        data-sidebar-band-limit
        ref={contentRef}
        // The locked card alone: the column takes the visible height (between the
        // top bar and the composer, the scroller's padding) and centres it.
        className={`max-w-3xl mx-auto space-y-3 ${lockedEmpty ? 'min-h-full flex flex-col justify-center' : ''}`}
      >
        {messages.length === 0 && !isStreaming && !hasStreamingContent && (
          // Locked, the transcript is not on this Mac: "Start a conversation" would say the chat is empty.
          lockedEmpty && chatData?.agentId ? (
            <LockedVaultChatCard
              agentId={chatData.agentId}
              // A tampered vault (another build's, or a failed check) can't be unlocked: the reason, no Unlock.
              unopenable={vaultReadinessState === 'vault_tampered' ? (vaultReadiness?.reason ?? null) : null}
            />
          ) : (
            <div className="text-center text-[var(--color-text-muted)] py-16">
              <p className="text-sm">Start a conversation</p>
            </div>
          )
        )}

        {(() => {
          const renderNodes: RenderNode[] = [...persisted.tail]

          // Optimistic user bubble — shown immediately while the DB round-trip
          // is in flight so the dots always appear BELOW the user message.
          // Retired the instant a *new* user row lands: the persisted count
          // growing past the send-time baseline means this message's own row is
          // now in `messages`. Count- (not content-) keyed so repeating the
          // previous turn's exact text still shows the optimistic bubble.
          if (pendingUserMessage && persistedUserCount <= pendingUserMessage.baselineUserCount) {
            renderNodes.push({
              slot: 'plain',
              key: 'pending-user',
              // Keep this prop set in lockstep with the persisted user bubble
              // above — any new user-turn prop must be added in both places.
              // `addressedAgent*` is intentionally null: the optimistic turn has
              // no persisted addressed-agent yet; it fills in on refetch.
              node: (
                <MessageBubble
                  role="user"
                  content={pendingUserMessage.content}
                  attachments={pendingUserMessage.attachments ?? null}
                  command={pendingUserMessage.command ?? null}
                  addressedAgentName={null}
                  addressedAgentId={null}
                  animate
                />
              )
            })
          }

          // While a sent queued bubble stands in for its row, the dots go below
          // it — where they will be once the row takes its place.
          if (isStreaming && !hasStreamingContent && !queuedView.holdsSent) {
            renderNodes.push({
              slot: 'plain',
              key: 'stream-dots-pre',
              node: <StreamingDots />
            })
          }

          // Pair streaming `tool` + `tool_result` blocks the same way as
          // persisted parts so live `/run:*` turns render in a CommandToolFrame
          // even before the stream finishes.
          // A subagent's live blocks are nested under its Agent call first, as
          // on the persisted path; every index below is into `visibleBlocks`.
          const streamingViews: LiveBlockView[] = streamingBlocks.map((b) =>
            b.type === 'text'
              ? { kind: b.kind, text: b.content, toolId: b.toolId, commandInvocation: b.commandInvocation, toolName: b.toolName, toolInput: b.toolInput, toolStream: b.toolStream, parentToolId: b.parentToolId }
              : { kind: b.type, text: '' }
          )
          const liveNested = nestSubagentParts(streamingViews, { live: isStreaming })
          const visibleBlocks = liveNested.origin.map((index) => streamingBlocks[index])
          const streamingTextBlocks = liveNested.items
          const { pairResultIdx: streamPairResultIdx, consumed: streamConsumed } =
            pairCommandTools(streamingTextBlocks)
          const streamingCli = pairCinnaCliTools(streamingTextBlocks)
          const streamSteps = pairToolSteps(streamingTextBlocks)
          streamingCli.consumed.forEach((index) => streamConsumed.add(index))
          // "Last" is the last block of the whole stream, nested ones included:
          // while a subagent streams, the agent's own last words are not the
          // live ones and keep no cursor. -1 when the last block is nested.
          const lastVisible =
            liveNested.origin[liveNested.origin.length - 1] === streamingBlocks.length - 1 ? visibleBlocks.length - 1 : -1
          visibleBlocks.forEach((block, i) => {
            const isLastBlock = i === lastVisible
            const group = liveNested.groups.get(i)
            if (group) {
              renderNodes.push({
                slot: 'plain',
                // A lane split by a steer is two groups: keyed by where each starts.
                key: `stream-subagent-${group.parentToolId}-${liveNested.origin[i]}`,
                node: renderSubagentGroup(group, subagentRender(verboseMode, isStreaming))
              })
              return
            }
            if (streamConsumed.has(i)) return
            if (block.type === 'user') {
              // Sent while the turn ran and taken into it, where it landed. A
              // plain node, so it also splits a run of tool dots in two. One
              // taking over from a queued bubble main handed to the turn does
              // not pop in again: the bubble it replaces already did.
              renderNodes.push({
                slot: 'plain',
                key: `stream-user-${i}`,
                node: <LiveUserBubble content={block.content} animate={!queuedView.handsOver(block.content)} />
              })
              return
            }
            const cliCall = streamingCli.calls.get(i)
            if (cliCall && block.type === 'text') {
              const results = cliCall.resultIndices.flatMap((index) => {
                const result = visibleBlocks[index]
                return result.type === 'text' ? [{ text: result.content, toolStream: result.toolStream }] : []
              })
              const live = isStreaming && (!results.length || isLastBlock || cliCall.resultIndices.includes(lastVisible))
              const key = `stream-cli-${i}`
              const node = <CinnaCliBlock command={cliCall.command} narration={block.content} results={results} isStreaming={live} />
              renderNodes.push(verboseMode ? { slot: 'plain', key, node } : {
                slot: 'collapsible',
                item: {
                  key, kind: 'tool_narration', groupWhenAlone: true, isLive: live,
                  status: results.some((result) => result.toolStream === 'stderr') ? 'error' : isStreaming && !results.length ? 'pending' : 'done',
                  preview: () => buildToolStepPreview({
                    call: { toolName: block.toolName, input: cliCall.command, narration: block.content },
                    outputs: results,
                    running: isStreaming
                  }),
                  node
                }
              })
              return
            }
            if (block.type === 'text' && block.kind === 'tool' && block.commandInvocation) {
              const ri = streamPairResultIdx.get(i)
              const resultBlock =
                ri !== undefined && visibleBlocks[ri].type === 'text'
                  ? (visibleBlocks[ri] as Extract<typeof visibleBlocks[number], { type: 'text' }>)
                  : undefined
              // Live: streaming flag rides the whole frame so the header shows
              // a pulse while either the tool or its paired result is still
              // arriving (last block in the stream).
              const live = isStreaming && (isLastBlock || (ri !== undefined && ri === lastVisible))
              const key = `stream-cmd-tool-${i}`
              renderNodes.push({
                slot: 'plain',
                key,
                node: renderCommandToolPair({
                  key,
                  commandInvocation: block.commandInvocation,
                  toolText: block.content,
                  toolName: block.toolName,
                  toolInput: block.toolInput,
                  result: resultBlock
                    ? { text: resultBlock.content, toolStream: resultBlock.toolStream }
                    : undefined,
                  frameDefaultExpanded: true,
                  frameIsStreaming: live,
                  narrationIsStreaming: live && !resultBlock,
                  resultIsStreaming: live && ri === lastVisible
                })
              })
              return
            }
            if (block.type === 'text') {
              if (block.kind === 'thinking') {
                const live = isStreaming && isLastBlock
                // Plain in both modes; compact opens it, as on the persisted
                // path, so the live → persisted swap does not close it.
                renderNodes.push({
                  slot: 'plain',
                  key: `stream-think-${i}`,
                  node: (
                    <ThinkingBlock
                      content={block.content}
                      isStreaming={live}
                      defaultExpanded
                    />
                  )
                })
                return
              }
              if (
                block.kind === 'tool' &&
                (isAskUserQuestionTool(block.toolName) || isPermissionRequestTool(block.toolName))
              ) {
                // A **cloud** agent's question arriving mid-stream is passive:
                // it becomes answerable only once the turn finishes and
                // persists, because the answer is the next user turn. A
                // **local** agent's is the opposite — the agent loop is parked
                // right now and the answer has to arrive while the turn is
                // still open — and `renderRequestBlock` tells them apart by
                // whether the registry still lists the request as pending or
                // the stream has announced it as a `reply` ask.
                // The outcome the runner recorded, paired above, goes in as
                // `decision` exactly as on the persisted path. Without it a
                // live ask settled by expiry or by another window lost its
                // buttons and said nothing about what happened, and collapsed
                // by the height of the button row.
                const dri = streamPairResultIdx.get(i)
                const decisionBlock = dri !== undefined ? visibleBlocks[dri] : undefined
                renderNodes.push({
                  slot: 'plain',
                  key: `stream-askq-${i}`,
                  node: renderRequestBlock(
                    `stream-askq-${i}`,
                    block,
                    false,
                    decisionBlock?.type === 'text' ? decisionBlock.content : undefined
                  )
                })
                return
              }
              if (block.kind === 'tool') {
                const live = isStreaming && isLastBlock
                const node = (
                  <ToolNarrationBlock
                    content={block.content}
                    toolName={block.toolName}
                    toolInput={block.toolInput}
                    isStreaming={live}
                    defaultExpanded={verboseMode ? undefined : false}
                  />
                )
                if (verboseMode) {
                  renderNodes.push({ slot: 'plain', key: `stream-tool-${i}`, node })
                } else {
                  renderNodes.push({
                    slot: 'collapsible',
                    item: {
                      key: `stream-tool-${i}`, kind: 'tool_narration', status: 'done', isLive: live,
                      // Running until its output arrives, whether or not it is the last block
                      // (parallel calls return out of order).
                      ...toolStepPreview(streamingTextBlocks, i, streamSteps, { keyPrefix: 'stream', running: isStreaming }),
                      node
                    }
                  })
                }
                return
              }
              if (block.kind === 'notice') {
                // Live streaming agent-side system message (startup ping etc.).
                // Readable text while it is the newest thing in the turn; once
                // anything follows (nested blocks included), compact mode folds
                // it into the dots, as the saved row will be. Waiting for the
                // turn's end instead would pull the finished answer up.
                renderNodes.push(agentNoticeNode({
                  key: `stream-notice-${i}`,
                  content: block.content,
                  tone: block.tone,
                  stoppable: isStreaming,
                  fold: !verboseMode && liveNested.origin[i] < streamingBlocks.length - 1
                }))
                return
              }
              if (block.kind === 'command_result') {
                const live = isStreaming && isLastBlock
                renderNodes.push({
                  slot: 'plain',
                  key: `stream-cmd-${i}`,
                  node: (
                    <CommandResultBlock
                      content={block.content}
                      commandInvocation={block.commandInvocation}
                      isStreaming={live}
                    />
                  )
                })
                return
              }
              if (block.kind === 'message_draft') {
                // A draft arrives once, at the end of the turn: its card live,
                // replaced by the saved part's identical card after `done`.
                renderNodes.push({
                  slot: 'plain',
                  key: `stream-draft-${i}`,
                  node: <MessageDraftPart part={{ text: block.content, draft: block.draft }} />
                })
                return
              }
              if (block.kind === 'file' && block.file) {
                // Agent-attached file streamed in at finalize — render the
                // download badge live; the post-`done` refetch replaces it with
                // the persisted `file` part (same badge, no visual change).
                renderNodes.push({
                  slot: 'plain',
                  key: `stream-file-${i}`,
                  node: <AgentAttachment file={block.file} align="left" />
                })
                return
              }
              if (block.kind === 'tool_result') {
                const live = isStreaming && isLastBlock
                // Tool output is the payload the user is actually waiting on
                // (especially for `/run:*` CLI commands), so leave it expanded
                // by default during streaming — unlike tool narration blocks
                // which default collapsed because their content is auxiliary
                // narration. Persisted reload uses the default collapsed
                // behavior from ToolResultBlock to keep long outputs from
                // crowding scrollback.
                const node = (
                  <ToolResultBlock
                    content={block.content}
                    toolStream={block.toolStream}
                    isStreaming={live}
                    defaultExpanded={verboseMode ? undefined : true}
                  />
                )
                if (verboseMode) {
                  renderNodes.push({ slot: 'plain', key: `stream-result-${i}`, node })
                } else {
                  renderNodes.push({
                    slot: 'collapsible',
                    item: {
                      key: `stream-result-${i}`,
                      kind: 'tool_result',
                      status: block.toolStream === 'stderr' ? 'error' : 'done',
                      isLive: live,
                      ...toolStepPreview(streamingTextBlocks, i, streamSteps, { keyPrefix: 'stream' }),
                      node
                    }
                  })
                }
                return
              }
              // Render the live assistant text through the same MessageBubble /
              // react-markdown path as the persisted message so markdown (bold,
              // lists, tables) renders progressively while streaming — not as
              // raw `**…**` that only snaps to formatted once the stream ends.
              // (Trade-off: drops the per-chunk fade since markdown re-parses the
              // whole string each chunk; the cursor is owned by MessageBubble.)
              renderNodes.push({
                slot: 'plain',
                key: `stream-text-${i}`,
                node: (
                  <MessageBubble
                    role="assistant"
                    content={block.content}
                    isStreaming={isStreaming && isLastBlock}
                  />
                )
              })
              return
            }
            // An agent's `capabilities_propose`, live: its card as soon as main records the proposal.
            if (block.name === CAPABILITIES_PROPOSE_TOOL && block.provider === CAPABILITIES_PROVIDER_NAME) {
              renderNodes.push({
                slot: 'plain',
                key: `stream-capability-${block.id}`,
                node: block.status === 'error' ? <CapabilityToolErrorRow /> : <CapabilityCard toolCallId={block.id} />
              })
              return
            }
            if (block.name === CAPABILITIES_SEARCH_TOOL && block.provider === CAPABILITIES_PROVIDER_NAME && block.status === 'done'
              && parseCapabilitySearchRefusal(block.result)?.code === 'conversation_mode') {
              renderNodes.push({ slot: 'plain', key: `stream-capability-search-${block.id}`, node: <CapabilitySearchRefusedRow /> })
              return
            }
            // A guided build's brief, live.
            if (block.name === BUILD_BRIEF_TOOL && block.provider === BUILD_BRIEF_PROVIDER_NAME && block.status !== 'error') {
              renderNodes.push({
                slot: 'plain',
                key: `stream-brief-${block.id}`,
                node: <BuildBriefCard chatId={chatId} agentId={rootAgentId} input={block.input} active={activeBriefKey === `stream:${block.id}`} />
              })
              return
            }
            // An agent's `artifacts_publish`: its approval card while it waits.
            if (block.name === ARTIFACTS_PUBLISH_TOOL && block.provider === ARTIFACTS_PROVIDER_NAME) {
              renderNodes.push({
                slot: 'plain',
                key: `stream-artifact-${block.id}`,
                node: <ArtifactPublishToolBlock chatId={chatId} toolCallId={block.id} input={block.input} status={block.status}
                  result={block.result} error={block.error} />
              })
              return
            }
            // An agent's `messages_send`: its approval card while it waits.
            if (block.name === MESSAGES_SEND_TOOL && block.provider === MESSAGES_PROVIDER_NAME) {
              renderNodes.push({
                slot: 'plain',
                key: `stream-message-${block.id}`,
                node: <MessageSendToolBlock chatId={chatId} toolCallId={block.id} input={block.input} status={block.status}
                  result={block.result} error={block.error} />
              })
              return
            }
            // Agent-backed tool call: render the live sub-thread, streaming the
            // agent's parts into an expandable block keyed by this tool call.
            if (block.providerType === 'agent') {
              const askMessage =
                typeof block.input.message === 'string' ? block.input.message : undefined
              // The delegated agent's own subagents nest inside its thread, as saved.
              const subLive = block.status === 'pending'
              const subNested = nestSubagentParts(block.subParts ?? [], { live: subLive })
              renderNodes.push({
                slot: 'plain',
                key: `stream-agent-${block.id}`,
                node: (
                  <AgentToolSubThread
                    agentName={block.provider ?? block.name}
                    agentId={block.agentId}
                    parts={subNested.items}
                    renderRequest={(part, decision) => renderRequestBlock(`nested-${part.toolId}`, part, false, decision)}
                    renderNested={(index) => {
                      const group = subNested.groups.get(index)
                      return group ? renderSubagentGroup(group, subagentRender(verboseMode, subLive)) : null
                    }}
                    onStop={() => window.api.agents.cancelMessage(`nested:${JSON.stringify([chatId, block.id])}`)}
                    askMessage={askMessage}
                    status={block.status}
                    isStreaming={block.status === 'pending'}
                    errorText={block.error}
                    verbose={verboseMode}
                  />
                )
              })
              return
            }
            const toolNode = (
              <ToolCallBlock
                name={block.name}
                input={block.input}
                result={block.result != null ? (typeof block.result === 'string' ? block.result : JSON.stringify(block.result)) : undefined}
                error={block.error}
                status={block.status}
                provider={block.provider}
              />
            )
            if (verboseMode) {
              renderNodes.push({ slot: 'plain', key: `stream-tc-${block.id}`, node: toolNode })
            } else {
              renderNodes.push({
                slot: 'collapsible',
                item: {
                  key: `stream-tc-${block.id}`, kind: 'tool_call', status: block.status,
                  preview: () => buildToolStepPreview({
                    call: { toolName: block.name, toolInput: block.input },
                    outputs: block.error
                      ? [{ text: block.error, toolStream: 'stderr' }]
                      : block.result != null
                        ? [{ text: typeof block.result === 'string' ? block.result : JSON.stringify(block.result), toolStream: 'stdout' }]
                        : [],
                    running: block.status === 'pending'
                  }),
                  node: toolNode
                }
              })
            }
          })

          return [...persisted.head, ...groupConsecutiveCollapsibles(renderNodes)]
        })()}

        {/* Persistent streaming indicator — stays at the bottom of all blocks
            while the stream is active so the user always sees progress. */}
        {isStreaming && hasStreamingContent && <StreamingDots small />}

        {/* Sent while the turn runs, waiting for it to end. Inside the content
            box, so following the bottom keeps them in view. */}
        <QueuedMessages view={queuedView} />
        {isStreaming && !hasStreamingContent && queuedView.holdsSent && <StreamingDots />}
      </div>
    </div>
      {/* A sibling of the scroll container, never inside it: useStickToBottom
          observes those boxes, and a pill mounting inside them would resize
          → settle → re-render → resize. */}
      {/* Chat search takes the pills' place while it is open. */}
      {searchOpen ? (
        <ChatSearchInChat
          messages={chatData?.messages ?? NO_SEARCH_MESSAGES}
          containerRef={containerRef}
          contentRef={contentRef}
          bottom={pillBottom ?? searchBottom ?? Math.max(12, (bottomPadding ?? 0) - 8)}
          authorOf={searchAuthor}
        />
      ) : (
        <TranscriptPills
          store={expansionStore}
          pinned={pinned}
          onCollapse={collapseExpanded}
          onJumpToLatest={scrollToBottom}
          bottomPadding={bottomPadding}
          pillBottom={pillBottom}
        />
      )}
      {messageContextMenu.menu}
    </TranscriptChatIdContext.Provider>
    </CommandScopeContext.Provider>
    </TranscriptExpansionContext.Provider>
    </ComponentRefScopeContext.Provider>
    </ShownArtifactsContext.Provider>
    </CapabilityProposalsContext.Provider>
  )
}

/**
 * A user message the running turn took in. Whether it pops in is decided when
 * it mounts: the hand-over from a queued bubble is a single render, and an
 * animation class added on the render after would play the pop anyway.
 */
function LiveUserBubble({ content, animate }: { content: string; animate: boolean }): React.JSX.Element {
  const [animateOnMount] = useState(animate)
  return <MessageBubble role="user" content={content} animate={animateOnMount} />
}

/**
 * A vault chat while its vault is locked: the transcript is inside the vault,
 * so the empty transcript says so and offers Unlock (the vault helper's own
 * prompt). A refusal stays in the card; the unlock that lands refetches the chat.
 */
function LockedVaultChatCard({ agentId, unopenable = null }: {
  agentId: string
  /** The vault can't be opened at all (`vault_tampered`): why, in place of Unlock. */
  unopenable?: string | null
}): React.JSX.Element {
  const unlock = useVaultUnlock()
  // In flight from any surface (the row menu, the composer): one Unlock, not two.
  const unlocking = useVaultUnlocking(agentId)
  // The first unlock after an update downloads the pinned guest image first.
  const unlockPercent = useVaultUnlockPercent(agentId)
  return (
    <div>
      <div
        data-testid="vault-locked-chat"
        className="mx-auto flex max-w-sm flex-col items-center gap-2 rounded-xl border border-[var(--color-border)]
          bg-[var(--color-bg-secondary)] px-6 py-5 text-center"
      >
        <span className="flex h-9 w-9 items-center justify-center rounded-full bg-[var(--color-bg-tertiary)] text-[var(--color-text-secondary)]">
          <Lock size={16} aria-hidden="true" />
        </span>
        <p className="text-sm font-semibold text-[var(--color-text)]">
          {unopenable ? "This chat is in a vault that can't be opened" : 'This chat is in a locked vault'}
        </p>
        <p className="text-[13px] text-[var(--color-text-muted)]">{unopenable ?? 'Unlock it to see the conversation.'}</p>
        {!unopenable && <div className="mt-1">
          <SettingsButton
            aria-busy={unlocking}
            aria-disabled={unlocking || undefined}
            onClick={() => {
              if (unlocking) return
              unlock.reset()
              unlock.mutate(agentId)
            }}
          >
            {/* Fixed width: Unlock, Unlocking… and the download percent swap in place. */}
            <VaultUnlockLabel pending={unlocking} percent={unlockPercent} />
          </SettingsButton>
        </div>}
        {!unopenable && unlock.error && (
          <p role="alert" className="text-[13px] text-[var(--color-danger)]">
            {vaultErrorText(unlock.error, 'Unlock was cancelled at the prompt.')}
          </p>
        )}
      </div>
    </div>
  )
}
