import { PendingHandoffControl } from '../tasks/PendingHandoffControl'
import { AmbientGrid } from '../ui/AmbientGrid'
import { AutonomousTaskDialog } from '../tasks/AutonomousTaskDialog'
import { ImprovementRequestDialog } from './ImprovementRequestDialog'
import { useCreateImprovementRequest, useImprovementTargets } from '../../hooks/useImprovementRequests'
import { useState, useRef, useEffect, useLayoutEffect, useCallback, useMemo, useImperativeHandle, useId, forwardRef, type CSSProperties } from 'react'
import { SendHorizontal, Square, Check } from 'lucide-react'
import { useQueryClient } from '@tanstack/react-query'
import type { RunQueueView } from '../../../../shared/ipcPayloads'
import { useChatDetail, useSetChatCoordinator, useSetChatRouter } from '../../hooks/useChat'
import { useModels } from '../../hooks/useModels'
import { useChatStream } from '../../hooks/useChatStream'
import { useChatStore } from '../../stores/chat.store'
import { useAuthStore } from '../../stores/auth.store'
import { useHintsStore } from '../../stores/hints.store'
import { AgentMentionPopup } from './AgentMentionPopup'
import { AgentMcpMentionPopup, type AgentMcpItem } from './AgentMcpMentionPopup'
import { ExamplePromptPopup } from './ExamplePromptPopup'
import { CliCommandPopup } from './CliCommandPopup'
import { PluginCommandDialog } from './PluginCommandDialog'
import { NoteMentionPopup } from './NoteMentionPopup'
import { useAgents, useAttachAgentToChat, useChatOnDemandAgents } from '../../hooks/useAgents'
import { useHasAttachDestination } from '../../hooks/useAttachDestination'
import { useCliCommands, type CliCommand } from '../../hooks/useCliCommands'
import { commandArgFields, parseCommandInvocation, runAgainForm, sentCommandFor, type CliCommandPlugin, type CommandArgField } from '../../../../shared/cliCommands'
import { usePluginCommandRunStore } from '../../stores/pluginCommandRun.store'
import { useMcpProviders, useAddOnDemandMcp, useChatMcpProviders, useAgentMcpProviders } from '../../hooks/useMcp'
import { useCapabilityPicker } from '../../hooks/useCapabilityPicker'
import { useCatalogPicker } from '../../hooks/useCatalogPicker'
import { useChatAttachments } from '../../hooks/useChatAttachments'
import { useModelCapability } from '../../hooks/useModelCapability'
import { useNoteCollections, useAttachNotesAsFiles, useFetchNote } from '../../hooks/useNotes'
import { useCapabilities } from '../../hooks/useCapabilities'
import { useChatNotes } from '../../hooks/useChatNotes'
import { extractExamplePrompts, type ExamplePrompt } from '../../utils/examplePrompts'
import type { ColorPreset, ChatModeData } from '../../constants/chatModeColors'
import { composerModeGroup } from '../../utils/composerModes'
import { MentionPopup } from './MentionPopup'
import { useChatComposer } from '../../hooks/useChatComposer'
import { ActiveMcpChips } from './ActiveMcpChips'
import { useAgentAddonOff } from '../../hooks/useAddonDirectory'
import { mcpOffKey } from '../../../../shared/addons/agentOff'
import { CANNOT_CONDUCT_REASON, OnDemandAgentChips, type ChipCoordinatorMenu } from './OnDemandAgentChips'
import { ACCENT_CHIP, AgentChip, AgentChipMenuHost } from './AgentChip'
import { useAgentColor } from '../../utils/agentColors'
import { RouterBadge, type RouterBadgeInfo } from './RouterBadge'
import { SessionMetaBadges } from './SessionMetaBadges'
import { canConduct, routingOf } from '../../../../shared/chatRouting'
import { unwrapIpcError } from '../../utils/ipcError'
import { AttachmentList } from './AttachmentBadge'
import { composerCanPreview, useComposerAttachmentOpen } from '../../hooks/useAttachmentOpen'
import { attachmentImageRef } from '../../utils/imageDataCache'
import {
  PASTE_NEEDS_DESTINATION,
  PASTE_NOTHING_USABLE,
  PASTE_NOT_ACCEPTED,
  PASTE_TOO_LONG,
  PASTE_WHILE_STREAMING,
  insertPastedText,
  pasteIntent
} from '../../utils/composerPaste'
import { NoteBadgeList } from './NoteBadge'
import { PathRefBadgeList } from './PathRefBadge'
import { withPathRefs } from '../../../../shared/pathMentions'
import { PASTE_MAX_CHARS, normalizePaste, shouldChipPaste, splitPastes, typedText, withPastes, type ComposerPaste } from '../../../../shared/pastedText'
import { PasteBadgeList } from './PasteBadge'
import { PastedTextPreviewModal } from './PastedTextPreviewModal'
import { ComposerPlusMenu, type PlusModeMenu } from './ComposerPlusMenu'
import { AgentPickerModal } from '../agents/AgentPickerModal'
import { NotePreviewModal } from '../notes/NotePreviewModal'
import { useActiveSessionNotices, useComposerFolder, useComposerNotices, useComposerReadiness, usePlainChatLoginEngine } from './ComposerReadiness'
import { useVaultAvailability, useVaultStatus, useVaultTouch } from '../../hooks/useVault'
import { vaultOtherChatNotice } from './VaultOtherChatNotice'
import { useProcessWaitNotice } from './composerRunModelNotices'
import { ComposerNoticePanel, useNoticePanelPresence, type ComposerNotice } from './ComposerNoticePanel'
import { useComposerSendError, useComposerTargetStream } from './useComposerTarget'
import { useGithubNotices } from './composerGithubNotices'
import { setupWaitingSince, usePluginSetup } from './composerPluginSetup'
import { usePluginNeeds } from '../../hooks/usePluginNeeds'
import { useSkillLinkNotice } from './SkillLinkNotice'
import { useGuidedBuildNotice } from './GuidedBuildNotice'
import { skillLinkChatKey, useSkillLinkOfferStore } from '../../stores/skillLinkOffer.store'
import { openNewAgentWithSkill } from './skillLinkNewAgent'
import { parseSkillLink } from '../../../../shared/skillLink'
import { CacheExpiryNotice } from './CacheExpiryNotice'
import { useCacheExpiryNotice } from '../../hooks/useCacheExpiryNotice'
import type { ComposerAttachment, MessageAttachment } from '../../../../shared/attachments'
import type { NoteData } from '../../../../shared/notes'
import { useComposerDraftField, useComposerDraftKey } from '../../hooks/useComposerDraft'
import { useComposerAttachTargetStore } from '../../stores/composerAttachTarget.store'
import { useComposerDraftStore } from '../../stores/composerDraft.store'
import { createLogger } from '../../stores/logger.store'
import { useRunQueue } from '../../hooks/useRunQueue'
import { VoiceInputButton, useVoiceInputShown } from './voice/VoiceInputButton'
import { DictationMirror } from './voice/DictationMirror'
import { useComposerDictation } from './voice/useComposerDictation'
import { cloudHasContent } from '../../utils/minimalView'
import { matchesMentionQuery } from '../../utils/mentionMatch'

type AgentData = Awaited<ReturnType<typeof window.api.agents.list>>[number]
type TriggerChar = '@' | '#' | '/' | '?'

/**
 * The new-chat screen's routing: the badge's facts, plus the two ways the user
 * turns coordination on before the chat exists.
 */
export interface NewChatRouterInfo extends RouterBadgeInfo {
  /** The `[+]` menu's "Coordinate by …": the default conductor, named. */
  coordinateAction?: { conductorName: string; onCoordinate(): void }
  /** A pending chip's "Set as Coordinator": coordinate, with that agent conducting. */
  onSetCoordinator?: (agentId: string) => void
}

const logger = createLogger('composer')

/** Why "Set as Coordinator" waits — main's own refusals, word for word. */
const COORDINATOR_RUN_REASON = 'Interrupt the session before changing who answers.'
const COORDINATOR_TASK_REASON = 'Stop the autonomous task before changing who coordinates it.'

interface ChatInputProps {
  chatId: string | null
  /** Stable, profile-scoped identity for an entry-page composer. */
  draftKey?: string
  onNewChat?: (
    message: string,
    attachments?: ComposerAttachment[],
    noteIds?: string[],
    /** The `/` entry the message opens with, for its command card (see `sentCommandFor`). */
    command?: CliCommand | null
  ) => void | boolean | Promise<void | boolean>
  /**
   * Chat-mode sub-menu for the `[+]` button. Omitted when mode selection
   * doesn't apply (e.g. an active chat that wasn't created with a mode).
   */
  chatModeMenu?: PlusModeMenu
  modeColor?: ColorPreset | null
  /** The glyph the chat's hidden runtime chip shows instead of the bot (a runtime mode's terminal). */
  conductorIcon?: React.ReactNode
  /** Agent currently selected on the new-chat screen — used to source example prompts for `#`. */
  selectedAgent?: AgentData | null
  /**
   * A short reason sends are held for now — a local agent whose prompts are
   * still being drafted — or null. Blocks Send and Enter the way a readiness
   * refusal does (the text stays) and is Send's tooltip. No warning line of
   * its own: the page above the composer already says why.
   */
  sendHold?: string | null
  /** The empty composer's placeholder, when the screen above it has a better one than "Type a message...". */
  placeholder?: string
  /**
   * The blank agent whose next chat starts the guided first build, while the
   * new-chat screen offers it: the panel's first row, with Skip guidance.
   */
  guidedBuildAgentId?: string | null
  /**
   * On an empty screen (no chat) the notice panel is drawn out of the flow,
   * above the box's top edge; this reports how far it reaches up (0 when
   * there is none), so the screen reserves that space above the box.
   */
  onNoticePanelHeight?: (height: number) => void
  /**
   * Rows the caller adds to the notice panel, after the composer's own: the
   * last rows, nearest the box. Drawn in both the new-chat and the open-chat
   * configuration. Default none.
   */
  extraNotices?: ComposerNotice[]
  /**
   * The caller's send-error sink. Given, every error the composer raises
   * (a failed send, stop, queue restore, router change, an edit sent too late)
   * goes to `onSendError` instead of the chat store's `sendError`, and
   * `sendError` is its current value, which the composer compares against
   * when it clears its own notice. Omitted: the chat store's, which the chat
   * workspace shows as a banner.
   */
  sendError?: string | null
  onSendError?: (message: string | null) => void
  /**
   * Fired with `chatId` once a send into that existing chat was dispatched
   * (not for a new chat's send: `onNewChat` is the caller's already, and not
   * for saving an edited queued message).
   */
  onSent?: (chatId: string) => void
  /**
   * A new chat's send takes a draft that holds only files or notes (no text),
   * as an open chat's does. Default off: a new chat needs text for its title.
   */
  newChatAcceptsFilesOnly?: boolean
  /** The send button's `title` and `aria-label` when it is a plain send. Default "Send". */
  sendLabel?: string
  /**
   * Minimal view's cloud presentation: the same composer, restyled by class
   * only (borderless frosted glass, no toolbar row, no notice panel) so the
   * textarea never remounts and keeps focus, IME and selection. Visible only
   * while the draft has content (`cloudHasContent`).
   */
  minimal?: boolean
  /** Minimal view: told whether the cloud shows (its draft has content), before paint. */
  onCloudShownChange?: (shown: boolean) => void
  /**
   * The main chat view's composer for an open session (set by `ChatWorkspace`
   * only there): its voice input is the external controller's voice target.
   */
  controllerVoice?: boolean
  /**
   * New-chat MCP engagement buffer. When `chatId` is null, the on-demand MCP
   * popup picks add to / remove from this list (owned by MainArea) instead of
   * hitting the DB. The buffer is flushed onto the chat row after creation
   * inside `useNewChatFlow.startNewChat`.
   */
  pendingMcpIds?: string[]
  onTogglePendingMcp?: (mcpProviderId: string) => void
  onRemovePendingMcp?: (mcpProviderId: string) => void
  /**
   * New-chat screen only: the selected chat mode's MCP list. These become the
   * chat's baseline on send, so they're surfaced now — locked — alongside the
   * user's own picks, and count as selected in the `[+]` picker. Active chats
   * read the equivalent set from `chat_mcp_providers` instead.
   */
  baselineMcpIds?: string[]
  /**
   * New-chat agent engagement buffer — symmetric to `pendingMcpIds`. The `@`
   * popup routes *every* agent pick here. The buffer is flushed onto
   * `chat_on_demand_agents` (or bound as the chat's root when it's the sole
   * selection with no MCPs) inside `startNewChat`.
   */
  pendingAgentIds?: string[]
  onTogglePendingAgent?: (agentId: string) => void
  onRemovePendingAgent?: (agentId: string) => void
  /**
   * Who would answer, for the **new-chat** composer — the router the current
   * selection resolves to. Rendered at the right end of the controls row, left
   * of Send. Absent ⇒ no badge (nothing selected yet). An active chat needs no
   * prop: the composer reads its router off the chat row itself.
   */
  routerInfo?: NewChatRouterInfo
  /** Fired when the user presses ESC twice in quick succession with no popup open. */
  onDoubleEscape?: () => void
  /**
   * Optional `~` sole-character shortcut that opens a chat-mode picker above
   * the textarea (mirroring the @ / # / / popup positioning). When supplied,
   * ChatInput owns the popup rendering, keyboard navigation, and Enter-to-send
   * suppression — the parent only orchestrates open/close state and selection.
   */
  /** A Workspace chat: the `[+]` Actions menu offers Open Chat Folder. */
  onOpenChatFolder?: () => void
  /**
   * An open chat: the prompt-cache notice's **New chat** — the new-chat screen
   * set up like this chat (`useNewChatLike`). Absent: the notice offers only ✕.
   */
  onNewChatLike?: () => void
  tildeModePopup?: {
    open: boolean
    modes: ChatModeData[]
    activeId: string | null
    onOpenRequest: () => void
    onCancel: () => void
    onSelect: (mode: ChatModeData) => void
    renderIcon: (mode: ChatModeData) => React.ReactNode
    composeSecondary?: (mode: ChatModeData) => string | null | undefined
  }
}

const DOUBLE_ESC_WINDOW_MS = 400
// Stop takes the place of the Send that was just clicked; a click this soon
// after is the second half of a double-click, not a request to stop.
const STOP_CLICK_GRACE_MS = 500
// How long a disabled Send keeps the slot right of the mic after Send or Stop
// left it, so the mic does not move under a click meant for them.
const TRAILING_HOLD_MS = 800

/**
 * Shown when main sent a queued message being edited before the edit was saved.
 * Not for a cancel from its bubble or a stop: the user did those themselves.
 */
export const QUEUED_EDIT_TOO_LATE = 'Sent before your edit was saved — your edit is still here.'

/**
 * A message recalled into the composer with ArrowUp/ArrowDown: the chat it was
 * recalled in, which history entry, its typed text as recalled and the ids of
 * the paste chips it put in the draft (cycling continues only while the input
 * and the draft's chips are still exactly those), and the queue id when it is
 * a queued message being edited.
 */
interface Recall {
  chatId: string
  index: number
  text: string
  pasteIds: string[]
  queuedId?: string
}

/**
 * Grows the composer to its text, up to 180px. A hidden composer (the agent page keeps its
 * chat view mounted under `hidden` while settings are open) measures a scrollHeight of 0, and
 * writing that would leave the box a sliver once shown — so it is skipped, and the width
 * observer below refits when the box is laid out again.
 */
function fitComposerHeight(el: HTMLTextAreaElement): void {
  if (el.getClientRects().length === 0) return
  el.style.height = 'auto'
  el.style.height = Math.min(el.scrollHeight, 180) + 'px'
}

/** Whether the draft's chips are exactly `ids`, in order. */
function samePasteIds(pastes: readonly ComposerPaste[], ids: readonly string[]): boolean {
  return pastes.length === ids.length && pastes.every((paste, at) => paste.id === ids[at])
}

/**
 * Whether the caret is on the input's first line (ArrowUp, -1) or its last
 * (ArrowDown, 1), by line breaks. Anywhere else the arrow moves the caret.
 */
function caretOnEdgeLine(el: HTMLTextAreaElement, direction: -1 | 1): boolean {
  return direction < 0
    ? !el.value.slice(0, el.selectionStart).includes('\n')
    : !el.value.slice(el.selectionEnd).includes('\n')
}

/** How long after Cmd/Ctrl+Shift+V its paste event still counts as the plain (always inline) paste. */
const PLAIN_PASTE_WINDOW_MS = 1000

let pasteSeq = 0
/** A paste chip's id, unique within the session's drafts. */
function newPasteId(): string {
  pasteSeq += 1
  return `paste-${Date.now().toString(36)}-${pasteSeq}`
}

/**
 * A sent or queued message back in the composer: its typed text for the input
 * and its `<pasted_text>` blocks as fresh chips. A message with no blocks comes
 * back unchanged. Blocks that sat between typed text (a merged queue message)
 * come back as chips all the same, and go first again on send.
 */
function pastesFromContent(content: string): { text: string; pastes: ComposerPaste[] } {
  const pastes = splitPastes(content).flatMap((segment) =>
    segment.kind === 'paste' ? [{ id: newPasteId(), text: segment.text }] : []
  )
  return { text: pastes.length ? typedText(content) : content, pastes }
}

/** Find a trigger token (@, #, /, or ?) at the cursor position. */
function findTriggerToken(
  value: string,
  cursorPos: number
): { char: TriggerChar; start: number; filter: string } | null {
  let i = cursorPos - 1
  while (i >= 0) {
    const ch = value[i]
    if (ch === '@' || ch === '#' || ch === '/' || ch === '?') {
      if (i === 0 || /\s/.test(value[i - 1])) {
        return { char: ch, start: i, filter: value.slice(i + 1, cursorPos) }
      }
      return null
    }
    if (/\s/.test(ch)) return null
    i--
  }
  return null
}

export interface ChatInputHandle {
  focus: () => void
  clearInput: () => void
  /** Focus the input with the caret at the end of the draft (leaving minimal view). */
  focusAtEnd: () => void
  /** Whether a file drop would be taken now — the same rule the composer's own drop target applies. */
  acceptsFileDrop: () => boolean
  /**
   * Attach dropped files through the composer's one drop path. Minimal view's
   * transcript-wide drop target hands its drops here.
   */
  dropFiles: (dataTransfer: DataTransfer) => void
  /** Run the composer's own send, with its refusals and holds: what a click on Send does. */
  send: () => void
}

export const ChatInput = forwardRef<ChatInputHandle, ChatInputProps>(function ChatInput(
  {
    chatId,
    draftKey: suppliedDraftKey,
    onNewChat,
    chatModeMenu,
    modeColor,
    conductorIcon,
    selectedAgent,
    pendingMcpIds,
    onTogglePendingMcp,
    onRemovePendingMcp,
    baselineMcpIds,
    pendingAgentIds,
    onTogglePendingAgent,
    onRemovePendingAgent,
    routerInfo,
    onDoubleEscape,
    tildeModePopup,
    onOpenChatFolder,
    onNewChatLike,
    sendHold = null,
    placeholder,
    guidedBuildAgentId = null,
    onNoticePanelHeight,
    extraNotices,
    sendError,
    onSendError,
    onSent,
    newChatAcceptsFilesOnly = false,
    sendLabel,
    minimal = false,
    onCloudShownChange,
    controllerVoice = false
  },
  ref
) {
  const defaultDraftKey = useComposerDraftKey(chatId)
  const draftKey = suppliedDraftKey ?? defaultDraftKey
  const [input, setInput] = useComposerDraftField(draftKey, 'text')
  const [sending] = useComposerDraftField(draftKey, 'sending')
  // Files and folders referenced by path ("Mention in Cinna", Reference in a
  // new chat): chips that become lines naming each path when the message is sent.
  const [pathRefs, setPathRefs] = useComposerDraftField(draftKey, 'pathRefs')
  // Long plain-text pastes held as chips; they become `<pasted_text>` blocks
  // before the typed text when the message is sent.
  const [pastes, setPastes] = useComposerDraftField(draftKey, 'pastes')
  const [previewPasteId, setPreviewPasteId] = useState<string | null>(null)
  // The chip the last paste made, until any other edit: Cmd+Z then removes it
  // (the textarea's own undo stack never saw that paste).
  const undoablePasteRef = useRef<{ id: string; text: string } | null>(null)
  // When Cmd/Ctrl+Shift+V was last pressed: the paste it fires stays inline.
  const plainPasteAtRef = useRef(0)
  const [autonomousGoal, setAutonomousGoal] = useState<string | null>(null)
  // What went into the goal, so a started run consumes exactly that — as a
  // send does — and leaves anything added meanwhile.
  const autonomousSourceRef = useRef<{ text: string; paths: Set<string>; pasteIds: Set<string> } | null>(null)
  // The chat whose Improvement request dialog is open; another chat on screen closes it.
  const [improvementChatId, setImprovementChatId] = useState<string | null>(null)
  // Component state on purpose: navigating away drops edit mode and leaves the
  // text as an ordinary draft.
  const [recall, setRecall] = useState<Recall | null>(null)
  // Read against this chat only: on the first render after a chat switch the
  // state still holds the last chat's recall, until the reset effect below.
  const activeRecall = recall && recall.chatId === chatId ? recall : null
  const activeRecallRef = useRef(activeRecall)
  activeRecallRef.current = activeRecall
  const [capabilityPickerOpen, setCapabilityPickerOpen] = useState(false)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const lastEscapeAt = useRef(0)
  // Synchronous re-entrancy guard for the active-chat send. `isStreaming` only
  // flips true once the stream's `request-id` arrives, so it can't block a
  // second Enter fired during the `attachNotesAsync` await — this ref does.
  const { data: chatData } = useChatDetail(chatId)
  const { data: agents } = useAgents()
  const colorOf = useAgentColor()
  const isCinnaUser = useAuthStore((s) => s.currentUser?.type === 'cinna_user')
  // Hint bar telemetry. Every call is "the user just did X" — the store decides
  // whether that retires a hint, fires a contextual one, or neither. Emitting
  // from active chats too is intentional: the gestures are the same, so using
  // one in a live chat still retires the tip shown on the new-chat screen.
  const observeHint = useHintsStore((s) => s.observe)
  const setHintsBusy = useHintsStore((s) => s.setBusy)
  // Used only to gate the new-chat attach button: showing `[+]` for a
  // user with no Cinna account *and* no configured LLM provider would
  // lead them to attach files they have nowhere to send. Shared with the
  // hint bar so it can't advertise drag-drop while this button is hidden.
  const hasAnyDestination = useHasAttachDestination()
  const listboxId = useId()

  // Who answers in this chat, and who answers *next* — the one routing read the
  // composer makes, from the shared helper main's send path uses. Everything
  // downstream (the upload scope, the readiness refusal, the badge, the chips)
  // reads this rather than asking about `agentId` and `orchestrated` again.
  const chatRouting = useMemo(() => routingOf(chatData ?? {}), [chatData])
  const { data: onDemandAgentRows } = useChatOnDemandAgents(chatId)
  const attachedAgentIds = useMemo(
    () => (onDemandAgentRows ?? []).map((row) => row.agentId),
    [onDemandAgentRows]
  )
  // The sticky default: whoever the last user message was addressed to. Read
  // from the transcript, which is what main reads too.
  const lastAddressedAgentId = useMemo(() => {
    for (let i = (chatData?.messages ?? []).length - 1; i >= 0; i--) {
      const message = chatData!.messages[i]
      if (message.role === 'user' && message.addressedAgentId) return message.addressedAgentId
    }
    return null
  }, [chatData])
  const addressedAgentId = useChatStore((state) =>
    chatId ? state.addressedAgentByChat[chatId] : undefined
  )
  const setAddressedAgent = useChatStore((state) => state.setAddressedAgent)
  // The caller's error sink when it gives one, else the chat store's banner.
  const { setSendError, current: currentSendError } = useComposerSendError(sendError, onSendError)
  const onSentRef = useRef(onSent)
  onSentRef.current = onSent
  // Drops the too-late notice, and only that one, once the text it speaks of is
  // sent or cleared.
  const clearEditTooLate = useCallback(() => {
    if (currentSendError() === QUEUED_EDIT_TOO_LATE) setSendError(null)
  }, [setSendError, currentSendError])
  const queryClient = useQueryClient()
  const { data: models } = useModels()
  const answerTarget = useMemo(
    () =>
      chatRouting.answerer({
        addressed: addressedAgentId,
        lastAddressed: lastAddressedAgentId,
        attached: attachedAgentIds
      }),
    [chatRouting, addressedAgentId, lastAddressedAgentId, attachedAgentIds]
  )

  // Model capability drives both gating (show/hide the [+]) and scope
  // selection for the local-vs-cinna upload split below. Read off the chat
  // detail so a model swap mid-chat re-evaluates immediately.
  const modelCapability = useModelCapability(
    chatData?.providerId ?? null,
    chatData?.modelId ?? null
  )
  const modelSupportsMedia = modelCapability.acceptedMimeTypes.length > 0

  // Files belong to this draft. Uploads completing after navigation still
  // populate their originating composer, never the newly visible one.
  //
  // The scope: a message an agent answers uploads to the Cinna backend, one the
  // local model answers uses the local store. Asked of the chat's router rather
  // than re-derived here — see `src/shared/chatRouting.ts`. Whether an attach
  // button is offered at all is a separate question, asked of the target
  // agent's `capabilities.attachments` further down.
  const targetAgentForFiles = answerTarget.kind === 'agent' ? agents?.find((agent) => agent.id === answerTarget.agentId) : undefined
  const attachScope: 'cinna' | 'local' = chatId
    ? targetAgentForFiles?.capabilities.attachments === 'local' ? 'local' : chatRouting.attachmentTarget
    : 'local'
  const {
    attachments: pendingAttachments,
    isUploading,
    error: attachError,
    pick: pickAttachments,
    pickFromPaths: pickAttachmentsFromPaths,
    remove: handleRemoveAttachment,
    setError: setAttachError
  } = useChatAttachments(chatId, attachScope, draftKey)
  // Published for the surfaces outside the composer that add a file to it
  // (a command's output): same draft, same scope, decided only here.
  const setAttachTarget = useComposerAttachTargetStore((s) => s.set)
  const clearAttachTarget = useComposerAttachTargetStore((s) => s.clear)
  useEffect(() => {
    if (!chatId) return
    const target = { draftKey, scope: attachScope }
    setAttachTarget(chatId, target)
    // Gone with the composer, unless another one has registered since.
    return () => clearAttachTarget(chatId, target)
  }, [chatId, draftKey, attachScope, setAttachTarget, clearAttachTarget])
  // Voice input: the transcript joins the draft; a live dictation shows its
  // words at their span until they settle (see useComposerDictation).
  const {
    appendDictation, showVoiceError, liveDictation, dictationView, textValue, dictationTarget,
    freezeDictation, handleDictationSelect, endDictationOnEdit, handleDictationKey
  } = useComposerDictation({ draftKey, input, setInput, textareaRef })
  const liveDictationRef = useRef(liveDictation)
  liveDictationRef.current = liveDictation
  // The send. Who answers is main's decision, from `chats.router`; the composer
  // only says which agent the user addressed.
  const composer = useChatComposer(chatId)

  // Local kbd-nav index for the `~` chat-mode popup. Reset to the active mode
  // (or the first row) whenever the popup is freshly opened so navigation
  // starts from a sensible spot.
  const [tildeIndex, setTildeIndex] = useState(0)
  const tildeOpen = tildeModePopup?.open ?? false
  // `tildeActive` distinguishes a popup actually being driven by `~` (textarea
  // still holds the lone "~") from any other reason the open prop is true.
  const tildeActive = tildeOpen && input === '~'

  useEffect(() => {
    if (!tildeOpen || !tildeModePopup) return
    const idx = tildeModePopup.activeId
      ? tildeModePopup.modes.findIndex((m) => m.id === tildeModePopup.activeId)
      : -1
    setTildeIndex(idx >= 0 ? idx : 0)
  }, [tildeOpen]) // eslint-disable-line react-hooks/exhaustive-deps

  // Single source for "return focus to the composer". Used by the imperative
  // handle and by every attach path (menu pick + drag-drop) so focus restoration
  // stays consistent across call sites instead of duplicating inline closures.
  const focusComposer = useCallback(() => textareaRef.current?.focus(), [])

  useImperativeHandle(ref, () => ({
    focus: focusComposer,
    focusAtEnd: () => {
      const el = textareaRef.current
      if (!el) return
      el.focus()
      el.setSelectionRange(el.value.length, el.value.length)
    },
    acceptsFileDrop: () => dropRef.current.canAcceptDrop,
    dropFiles: (dataTransfer: DataTransfer) => dropRef.current.dropFiles(dataTransfer),
    // As the Send button: live dictation sends through its own controls first.
    send: () => { if (liveDictationRef.current) liveDictationRef.current.controls.send(); else void handleSendRef.current() },
    clearInput: () => {
      setInput('')
      const el = textareaRef.current
      if (el) el.style.height = 'auto'
    }
  }))

  useEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.focus()
    el.setSelectionRange(el.value.length, el.value.length)
    el.scrollTop = el.scrollHeight
  }, [draftKey])
  useLayoutEffect(() => {
    const el = textareaRef.current
    if (!el) return
    fitComposerHeight(el)
  }, [textValue, draftKey])
  // Refit on a width change: shown again after being hidden, or rewrapped by a window resize.
  useLayoutEffect(() => {
    const el = textareaRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    let width = el.getBoundingClientRect().width
    const observer = new ResizeObserver(() => {
      const next = el.getBoundingClientRect().width
      if (next === width) return
      width = next
      fitComposerHeight(el)
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  const { cancel: cancelStream } = useChatStream()
  // The store holds one port stream: the chat last on screen's. These read it
  // only when it is this composer's chat's — a new-chat composer (on the agent
  // page, the task page) must not inherit another chat's running turn as its
  // own, show its steered messages, or stop it.
  const { portStreaming: hasPortStream, requestId: activeRequestId, steeredTexts } = useComposerTargetStream(chatId)
  const isStreaming = hasPortStream || !!chatData?.activeRunId
  // Cloud bundle agents of this chat whose conversation can go to their publisher.
  const improvementTargets = useImprovementTargets(chatId, isStreaming)
  const createImprovement = useCreateImprovementRequest((sent) => setImprovementChatId((open) => (open === sent ? null : open)))
  // One mutation serves every chat this composer shows: its state is this chat's only when this chat sent it.
  const improvementSendIsHere = createImprovement.variables?.input.chatId === chatId
  const resetImprovementSend = (): void => { if (!createImprovement.isPending) createImprovement.reset() }

  // A turn that ended without finishing (stopped, failed) leaves what was
  // queued behind it held rather than sending it into a conversation that just
  // stopped. It comes back here, after anything typed since, for the user to
  // send or drop.
  const { data: runQueue } = useRunQueue(chatId)
  const heldQueueCount = runQueue?.held ? runQueue.items?.length ?? 0 : 0
  const restoringQueueRef = useRef(false)
  // The queued message being edited when it left the queue and ended edit mode,
  // kept while the composer still holds that edit: sending it or emptying the
  // input forgets it. `gone` once the composer's queue has shown it missing.
  const vanishedEditRef = useRef<{ chatId: string; id: string; gone: boolean } | null>(null)
  const draftKeyRef = useRef(draftKey)
  draftKeyRef.current = draftKey
  // Bumped when a send (or a queued-edit save) takes the composer's contents:
  // a paste still waiting on main's answer then lands in nothing, not in the
  // emptied composer after the message has gone. See `takeAmbiguousPaste`.
  const pasteGenRef = useRef(0)
  useEffect(() => {
    if (!chatId || !heldQueueCount || restoringQueueRef.current) return
    restoringQueueRef.current = true
    const key = draftKey
    // A queued message being edited is held with the rest. Edit mode ends now,
    // before the take empties the queue and that reads as main having sent it;
    // the input holds the edit, which takes the original's place in the queue.
    const heldItems = queryClient.getQueryData<RunQueueView>(['run-queue', chatId])?.items ?? []
    const recalledId = activeRecallRef.current?.queuedId
    // A drained start main refused: the edited message left the queue, which
    // ended edit mode as though main had sent it, and is back, held, under the
    // same id. It was never sent, so the edit still takes its place.
    const vanished = vanishedEditRef.current
    vanishedEditRef.current = null
    const returnedId = !recalledId && vanished?.chatId === chatId ? vanished.id : undefined
    const editedId = recalledId ?? returnedId
    const editedIndex = editedId ? heldItems.findIndex((item) => item.id === editedId) : -1
    if (editedIndex >= 0) {
      setRecall(null)
      if (editedId === returnedId) clearEditTooLate()
    }
    void window.api.run.queueTake(chatId)
      .then((items) => {
        if (!items.length) return
        // Raw contents, to find the edited message by; each split into its
        // typed text and its pastes, which come back as chips.
        const contents = items.map((item) => item.content)
        const split = contents.map(pastesFromContent)
        const texts = split.map((part) => part.text)
        // A queued message's files come back into the draft's files, after
        // those already there; a files-only message adds no text.
        const files = items.flatMap((item) => item.attachments ?? [])
        const joinText = (parts: string[]): string => parts.filter((part) => part.trim()).join('\n\n')
        useComposerDraftStore.getState().update(key, (draft) => {
          const kept = draft.text.replace(/\n+$/, '')
          const index = editedIndex < 0
            ? -1
            : contents.length === heldItems.length ? editedIndex : contents.indexOf(heldItems[editedIndex].content)
          const known = new Set(draft.files.attachments.map((file) => file.id))
          const added = files.filter((file) => !known.has(file.id) && known.add(file.id))
          const filesPatch = added.length
            ? { files: { ...draft.files, attachments: [...draft.files.attachments, ...added] } }
            : {}
          if (index >= 0) {
            // An emptied edit was never savable; the original stands, its
            // pastes with it. An edit that stands holds its own chips already.
            const editStands = !!kept.trim() || draft.pastes.length > 0
            const pastes = split.flatMap((part, at) => (at === index && editStands ? [] : part.pastes))
            return {
              text: joinText(texts.map((text, at) => (at === index && editStands ? kept : text))),
              pastes: [...draft.pastes, ...pastes],
              ...filesPatch
            }
          }
          const joined = joinText(texts)
          return {
            text: kept && joined ? `${kept}\n\n${joined}` : kept || joined,
            pastes: [...draft.pastes, ...split.flatMap((part) => part.pastes)],
            ...filesPatch
          }
        })
        requestAnimationFrame(() => {
          const el = textareaRef.current
          if (!el || draftKeyRef.current !== key) return
          fitComposerHeight(el)
          if (document.activeElement === document.body) el.focus()
          el.setSelectionRange(el.value.length, el.value.length)
          el.scrollTop = el.scrollHeight
        })
      })
      .catch((error) => setSendError(unwrapIpcError(error, 'Queued messages could not be restored.')))
      .finally(() => { restoringQueueRef.current = false })
  }, [chatId, draftKey, heldQueueCount, queryClient, setSendError, clearEditTooLate])

  // Message history for ArrowUp/ArrowDown: the user's own saved messages in
  // this chat, oldest first, then those the running turn took in (saved only
  // when the turn ends), then what is queued (non-held), which is newest.
  const historyEntries = useMemo((): { text: string; queuedId?: string }[] => {
    if (!chatId) return []
    const delivered = (chatData?.messages ?? [])
      .filter((message) => message.role === 'user' && typeof message.content === 'string' && message.content.trim())
      .map((message) => ({ text: message.content }))
    const steered = steeredTexts.map((text) => ({ text }))
    const queued = runQueue && !runQueue.held
      ? (runQueue.items ?? []).flatMap((item) => (item.content.trim() ? [{ text: item.content, queuedId: item.id }] : []))
      : []
    return [...delivered, ...steered, ...queued]
  }, [chatId, chatData?.messages, steeredTexts, runQueue])

  // Editing a recalled queued message. The bubble shows it. If the message
  // leaves the queue first, edit mode ends and the text stays here as an
  // ordinary draft: silently when the user cancelled it from its bubble, with a
  // sentence when main sent it first (ux_rules §6). A queue held by a stop is
  // the held-take effect's, above, which folds the edit into the held texts —
  // also when the edited message comes back held after leaving, a drained start
  // main refused: that effect takes the sentence back. Back in a queue that is
  // not held, a hand-over the running turn refused, it is the effect after
  // this one's.
  const editingId = chatId ? activeRecall?.queuedId : undefined
  const setEditingQueued = useChatStore((state) => state.setEditingQueued)
  // The store holds one edit: clearing it, a composer clears only the one it
  // set, so a second mounted composer (the task page's) never ends another's.
  const ownEditingRef = useRef<{ chatId: string; id: string } | null>(null)
  const releaseEditingQueued = useCallback(() => {
    const own = ownEditingRef.current
    ownEditingRef.current = null
    const current = useChatStore.getState().editingQueued
    if (own && current && current.chatId === own.chatId && current.id === own.id) setEditingQueued(null)
  }, [setEditingQueued])
  useEffect(() => {
    if (chatId && editingId) {
      ownEditingRef.current = { chatId, id: editingId }
      setEditingQueued({ chatId, id: editingId })
    } else {
      releaseEditingQueued()
    }
  }, [chatId, editingId, setEditingQueued, releaseEditingQueued])
  useEffect(() => releaseEditingQueued, [releaseEditingQueued])
  useEffect(() => {
    if (!editingId || !runQueue) return
    if ((runQueue.items ?? []).some((item) => item.id === editingId)) return
    setRecall(null)
    if (chatId) vanishedEditRef.current = { chatId, id: editingId, gone: true }
    if (!useChatStore.getState().cancelledQueuedIds.includes(editingId)) setSendError(QUEUED_EDIT_TOO_LATE)
  }, [chatId, editingId, runQueue, setSendError])
  // Main hands queued messages to the running turn, and puts them back, under
  // the same ids, when the turn would not take them. An edited message that
  // comes back so was never sent: while the composer still holds the edit,
  // edit mode returns on it and the sentence goes. Left an ordinary draft, the
  // edit would be sent as a message of its own, and the original with it.
  // Not while a send of that text is under way: it is no longer the edit.
  useEffect(() => {
    const vanished = vanishedEditRef.current
    if (!chatId || !vanished || vanished.chatId !== chatId || !runQueue || runQueue.held || activeRecall || sending) return
    const index = historyEntries.findIndex((entry) => entry.queuedId === vanished.id)
    if (index < 0) {
      vanished.gone = true
      return
    }
    // Still listed: the queue has not shown it leaving yet, so it has not come back.
    if (!vanished.gone || (!input.trim() && pastes.length === 0)) return
    vanishedEditRef.current = null
    // The original's raw content and no chips: the edit never matches it, so
    // the arrows move the caret rather than replace the edit.
    setRecall({ chatId, index, text: historyEntries[index].text, pasteIds: [], queuedId: vanished.id })
    clearEditTooLate()
  }, [chatId, runQueue, historyEntries, activeRecall, sending, input, pastes, clearEditTooLate])

  const saveQueuedEdit = useCallback(async (targetChatId: string, id: string): Promise<void> => {
    const text = input
    if ((!text.trim() && pastes.length === 0) || !useComposerDraftStore.getState().beginSend(draftKey)) return
    pasteGenRef.current += 1
    // By id, as a send consumes them: a chip pasted during the save survives it.
    const savedPastes = new Set(pastes.map((paste) => paste.id))
    try {
      if (await window.api.run.queueEdit(targetChatId, id, withPastes(text, pastes))) {
        useComposerDraftStore.getState().update(draftKey, (draft) => ({
          text: draft.text === text ? '' : draft.text,
          pastes: draft.pastes.filter((paste) => !savedPastes.has(paste.id))
        }))
        clearEditTooLate()
        setRecall(null)
      } else {
        // Gone from main's queue, perhaps only handed to the running turn,
        // which can refuse it and put it back. Main's queue changes reach the
        // cache before this answer, and the composer's render a tick after, so
        // the cache says where it is.
        const view = queryClient.getQueryData<RunQueueView>(['run-queue', targetChatId])
        const listed = (view?.items ?? []).some((item) => item.id === id)
        if (view && !view.held && listed) {
          // Put back already, never sent: the edit stands. Edit mode stays on
          // it, or — when a render in between showed it leaving and ended edit
          // mode — returns on it as the save ends.
          if (activeRecallRef.current?.queuedId !== id) vanishedEditRef.current = { chatId: targetChatId, id, gone: true }
        } else {
          setSendError(QUEUED_EDIT_TOO_LATE)
          vanishedEditRef.current = { chatId: targetChatId, id, gone: !!view && !listed }
          setRecall(null)
        }
      }
    } catch (error) {
      setSendError(unwrapIpcError(error, 'The queued message could not be saved.'))
    } finally {
      useComposerDraftStore.getState().endSend(draftKey)
    }
  }, [input, pastes, draftKey, setSendError, clearEditTooLate, queryClient])

  /**
   * Step through the history (-1 older, +1 newer). Active only while the input
   * and chips are empty or still hold the recalled entry unchanged; past the
   * newest the input and the recalled chips empty. An entry's pastes come back
   * as chips, replacing the last entry's. Returns whether the key was used.
   */
  const recallHistory = (direction: -1 | 1): boolean => {
    if (!chatId) return false
    // A pastes-only entry leaves the input empty too: the chip ids tell it
    // from the history's end, and a draft's own chip is never recalled over.
    const current = activeRecall && input === activeRecall.text && samePasteIds(pastes, activeRecall.pasteIds)
      ? activeRecall.index
      : input === '' && pastes.length === 0 ? historyEntries.length : null
    if (current === null || !historyEntries.length) return false
    const index = current + direction
    if (index < 0) return true
    const recalledIds = new Set(activeRecall && current === activeRecall.index ? activeRecall.pasteIds : [])
    if (index >= historyEntries.length) {
      if (current >= historyEntries.length) return false
      setRecall(null)
      useComposerDraftStore.getState().update(draftKey, (draft) => ({
        text: '',
        pastes: draft.pastes.filter((paste) => !recalledIds.has(paste.id))
      }))
      return true
    }
    const entry = historyEntries[index]
    const recalled = pastesFromContent(entry.text)
    setRecall({ chatId, index, text: recalled.text, pasteIds: recalled.pastes.map((paste) => paste.id), queuedId: entry.queuedId })
    useComposerDraftStore.getState().update(draftKey, (draft) => ({
      text: recalled.text,
      pastes: [...draft.pastes.filter((paste) => !recalledIds.has(paste.id)), ...recalled.pastes]
    }))
    requestAnimationFrame(() => {
      const el = textareaRef.current
      if (!el) return
      fitComposerHeight(el)
      el.setSelectionRange(el.value.length, el.value.length)
    })
    return true
  }

  // Trigger popup state — shared between @ (agents/MCP), # (example prompts),
  // / (CLI commands), and ? (notes).
  const [triggerChar, setTriggerChar] = useState<TriggerChar | null>(null)
  const [triggerFilter, setTriggerFilter] = useState('')
  const [triggerStart, setTriggerStart] = useState(0)
  const [triggerIndex, setTriggerIndex] = useState(0)

  // Notes attached via the `?` mention popup stay with the draft. Body is fetched on the main side
  // at send time, so late edits to a note are reflected in the attached `.md`.
  const {
    notes: pendingNotes,
    add: addPendingNote,
    remove: removePendingNote
  } = useChatNotes(chatId, draftKey)
  const clearComposer = useCallback(() => {
    // The send may finish after switching away or editing another draft.
    // Consume only the submitted values that are still unchanged.
    // By path, not identity: a mention merged in while the send was in flight
    // makes a new array that still holds the chips just sent.
    const sentPaths = new Set(pathRefs.map((ref) => ref.path))
    // By id, likewise: a paste chipped during the send survives it.
    const sentPastes = new Set(pastes.map((paste) => paste.id))
    useComposerDraftStore.getState().update(draftKey, (draft) => ({
      text: draft.text === input ? '' : draft.text,
      notes: draft.notes === pendingNotes ? [] : draft.notes,
      pathRefs: draft.pathRefs.filter((ref) => !sentPaths.has(ref.path)),
      pastes: draft.pastes.filter((paste) => !sentPastes.has(paste.id)),
      files: draft.files.attachments === pendingAttachments
        ? { ...draft.files, attachments: [], error: null }
        : draft.files
    }))
  }, [draftKey, input, pendingNotes, pathRefs, pastes, pendingAttachments])
  const { mutateAsync: attachNotesAsync } = useAttachNotesAsFiles()
  const fetchNote = useFetchNote()
  const [previewNoteId, setPreviewNoteId] = useState<string | null>(null)
  const previewNote = useMemo(
    () => pendingNotes.find((n) => n.id === previewNoteId) ?? null,
    [pendingNotes, previewNoteId]
  )
  // Double-Enter expansion target. Set the moment a note is picked via the
  // `?` popup; the very next Enter on an empty composer replaces the badge
  // with the note's live body (prompt-template shortcut). Any typing,
  // removing the targeted badge, or a chat switch cancels the gesture.
  const [pendingExpansionNoteId, setPendingExpansionNoteId] = useState<string | null>(
    null
  )
  // Preview is UI-only; reset whenever the chat row swaps so a modal
  // doesn't bleed into a different chat's composer. The expansion target
  // is also chat-local; navigation restores the draft without reopening popups.
  useEffect(() => {
    setPreviewNoteId(null)
    setPreviewPasteId(null)
    undoablePasteRef.current = null
    setPendingExpansionNoteId(null)
    setTriggerChar(null)
    setTriggerFilter('')
    setCapabilityPickerOpen(false)
    setAutonomousGoal(null)
    setRecall(null)
  }, [draftKey])

  // Hold the hint rotation while the composer has something open — changing the
  // tip under a user who's mid-selection competes for the attention they're
  // already spending. Cleared on unmount so a stale flag can't freeze the bar.
  const composerBusy =
    triggerChar !== null || tildeActive || capabilityPickerOpen || previewNoteId !== null || previewPasteId !== null
  useEffect(() => {
    setHintsBusy(composerBusy)
  }, [composerBusy, setHintsBusy])
  useEffect(() => () => setHintsBusy(false), [setHintsBusy])

  const enabledAgents = useMemo(
    // `enabled` and nothing else: it is the user's own toggle for this agent.
    // The folder-agent exclusion that used to sit beside it was a capability
    // gap — no local runner — and it is gone with the runner that closed it.
    () => (agents ?? []).filter((a) => a.enabled && !a.conductor),
    [agents]
  )

  // MCP servers available for on-demand engagement in this chat. Only the
  // settings-enabled providers — disabled ones can't connect anyway. Only
  // surfaced inside an active chat (`chatId != null`).
  const { data: allMcps } = useMcpProviders()
  const enabledMcps = useMemo(
    () => (allMcps ?? []).filter((m) => m.enabled),
    [allMcps]
  )
  const addOnDemandMcp = useAddOnDemandMcp()
  // In-chat `@`-agent gesture: bring another agent into the chat, moving it
  // onto the router that shape needs. Owns the switch→add→error sequence so the
  // view stays declarative.
  const attachAgent = useAttachAgentToChat(chatId)

  const boundAgent = useMemo(
    () => (chatData?.agentId ? (agents ?? []).find((a) => a.id === chatData.agentId) ?? null : null),
    [chatData?.agentId, agents]
  )

  // The agent that would take this message, resolved to a row.
  const answeringAgent: AgentData | null = useMemo(
    () =>
      answerTarget.kind === 'agent'
        ? (agents ?? []).find((a) => a.id === answerTarget.agentId) ?? null
        : null,
    [answerTarget, agents]
  )

  /**
   * What the badge says. An active chat reads its own row; the new-chat screen
   * is told by `MainArea`, which is where the pending selection lives.
   *
   * A `direct` chat with no agent — a plain chat with the local model — shows
   * no badge at all, which is what it has always done: there is no routing
   * decision to report, and a pill saying so would be chrome for the most
   * common chat in the app.
   */
  /**
   * In a chat the user routes, a chip is also the address: clicking one says
   * who the next message is for. Absent everywhere else, where a chip is only a
   * record of what is attached.
   *
   * The ring follows the *resolved* answerer, not the raw click — so before the
   * user has picked anybody, the chip that would actually answer is the one
   * marked, rather than none of them.
   */
  const chipAddressing = useMemo(
    () =>
      chatId && chatRouting.router === 'human'
        ? {
            addressedId: answerTarget.kind === 'agent' ? answerTarget.agentId : null,
            onAddress: (agentId: string) => setAddressedAgent(chatId, agentId)
          }
        : undefined,
    [chatId, chatRouting.router, answerTarget, setAddressedAgent]
  )

  /** The one-way coordination action behind the [+] menu's "Coordinate by …". */
  const setChatRouter = useSetChatRouter()
  // The chat's real agents: its root unless that is the chat's own hidden
  // runtime, and every attached agent.
  const realAgentIds = useMemo(
    () => [...(chatRouting.rootAgentId && !boundAgent?.conductor ? [chatRouting.rootAgentId] : []), ...attachedAgentIds],
    [chatRouting.rootAgentId, boundAgent?.conductor, attachedAgentIds]
  )
  const coordinateToggle = useMemo(() => {
    if (!chatId) return routerInfo?.coordinateAction ? { coordinating: false, conductorName: routerInfo.coordinateAction.conductorName, pending: false, onToggle: (next: boolean) => { if (next) routerInfo.coordinateAction?.onCoordinate() } } : undefined
    const coordinating = chatRouting.router === 'coordinator'
    // Until the agents and the attached rows load, who conducts and who
    // participates is unknown: no row that could vanish under an open menu.
    if (coordinating || !agents || !onDemandAgentRows) return undefined
    // Main's order: the root, then the attached agents; the first that can conduct does.
    const conductor = [boundAgent, ...attachedAgentIds.map((id) => (agents ?? []).find((agent) => agent.id === id))]
      .find((agent) => !!agent && canConduct(agent))
    // Nothing to coordinate: every real agent but the conductor is a
    // participant, and there would be none. A hidden runtime conducting
    // leaves every real agent a participant.
    if (!realAgentIds.some((id) => id !== conductor?.id)) return undefined
    const conductorName = conductor ? conductor.name : 'Default runtime'
    return {
      coordinating,
      conductorName,
      pending: setChatRouter.isPending,
      onToggle: (next: boolean) => {
        if (!next) return
        const router = 'coordinator'
        // `mutateAsync` with the failure handled here rather than a `mutate`
        // callback: turning coordination on is the one transition main can
        // refuse (no model), and a mutate-level `onError` is dropped if the
        // caller has unmounted — which would swallow the only explanation.
        // `setSendError` is a store action, so it lands either way.
        void setChatRouter
          .mutateAsync({ chatId, router })
          .catch((err) => setSendError(unwrapIpcError(err, 'Could not change who answers')))
      }
    }
  }, [chatId, routerInfo, chatRouting.router, realAgentIds, attachedAgentIds, boundAgent, agents, onDemandAgentRows, setChatRouter, setSendError])

  /**
   * "Set as Coordinator" on the chips. In a chat: main makes the agent the
   * root of a coordinated chat (optimistic, see `useSetChatCoordinator`), and
   * a refusal comes back to the chip's menu, which stays open with it. On the
   * new-chat screen: the draft coordinates, with that agent conducting.
   */
  const setChatCoordinator = useSetChatCoordinator()
  const chipCoordinatorMenu: ChipCoordinatorMenu | undefined = useMemo(() => {
    if (!chatId) {
      const onSet = routerInfo?.onSetCoordinator
      return onSet
        ? { conductorId: routerInfo?.router === 'coordinator' ? routerInfo.conductorId ?? null : null, blockedReason: null, onSet }
        : undefined
    }
    // One agent has nobody to coordinate: no chip offers it.
    if (!agents || !onDemandAgentRows || realAgentIds.length < 2) return undefined
    return {
      conductorId: chatRouting.router === 'coordinator' ? chatRouting.rootAgentId : null,
      blockedReason: chatData?.taskHeld
        ? COORDINATOR_TASK_REASON
        : isStreaming || !!chatData?.activeRunId || setChatCoordinator.isPending ? COORDINATOR_RUN_REASON : null,
      onSet: (agentId: string) => setChatCoordinator.mutateAsync({ chatId, agentId })
    }
  }, [chatId, routerInfo, chatRouting.router, chatRouting.rootAgentId, agents, onDemandAgentRows, realAgentIds.length, isStreaming, chatData?.activeRunId, chatData?.taskHeld, setChatCoordinator])

  // A direct chat's own local agent can run on its own: main makes it the
  // coordinator as it admits the task.
  const soloAgent = chatId && chatRouting.router === 'direct' && attachedAgentIds.length === 0 && boundAgent && !boundAgent.conductor && canConduct(boundAgent)
    ? boundAgent : null

  const badgeInfo: RouterBadgeInfo | null = useMemo(() => {
    if (!chatId) return routerInfo ?? null
    if (chatRouting.router === 'direct' && !chatRouting.rootAgentId) return null
    return {
      router: chatRouting.router,
      agentName: boundAgent?.name,
      conductorName: chatRouting.router === 'coordinator' ? boundAgent?.name : undefined,
      answererName: answeringAgent?.name,
      // The model's **name**, not its id: the new-chat badge resolves one and a
      // tooltip that bolds `claude-opus-5` beside one that bolds `Opus 5` is
      // two surfaces describing the same model two ways. Falls back to the id,
      // and the badge to "your local model", rather than inventing either.
      modelName: chatData?.modelId
        ? ((models ?? []).find((m) => m.id === chatData.modelId)?.name ?? chatData.modelId)
        : undefined
    }
  }, [chatId, routerInfo, chatRouting, boundAgent, answeringAgent, chatData?.modelId, models])

  // The chat's baseline MCPs, shown as locked chips below the composer. There
  // is no per-chat model picker or MCP toggle strip: the baseline is owned by
  // the chat mode (or the root runtime), and this strip is the only place it
  // can be seen.
  const { data: chatBaselineLinks } = useChatMcpProviders(chatId)
  const baselineIds = useMemo(() => {
    if (chatId) return (chatBaselineLinks ?? []).map((l) => l.mcpProviderId)
    return baselineMcpIds ?? []
  }, [chatId, chatBaselineLinks, baselineMcpIds])
  // The folder agent's own MCP addons that are on — the bound one in a chat,
  // the selected one on the new-chat screen: they come with the agent into
  // every session, so the `[+]` picker shows them locked like the mode's
  // baseline from the first keystroke, and the chip strip leaves them out
  // (the agent chip's menu lists them). One the agent turned off is not here:
  // the user may engage it for this chat like any other connector.
  const addonAgent = chatId ? boundAgent : (selectedAgent ?? null)
  const { data: agentAddonData } = useAgentMcpProviders(addonAgent?.id ?? null)
  const { data: agentAddonOff } = useAgentAddonOff(addonAgent?.id ?? null)
  const agentAddonIds = useMemo(
    () => (addonAgent ? (agentAddonData ?? []).filter((id) => !agentAddonOff?.has(mcpOffKey(id))) : []),
    [addonAgent, agentAddonData, agentAddonOff]
  )
  const lockedMcpIds = useMemo(
    () => [...new Set([...baselineIds, ...agentAddonIds])],
    [baselineIds, agentAddonIds]
  )

  // The `[+]` "Add agents / MCP" picker — cards, selection set, and toggle that
  // mirrors the `@`-mention routing. Logic lives in the hook (testable, out of
  // the view); see `useCapabilityPicker`.
  const {
    items: capabilityItems,
    selectedIds: selectedCapabilityIds,
    toggle: toggleCapability,
    hasCapabilities
  } = useCapabilityPicker({
    chatId,
    enabledAgents,
    enabledMcps,
    boundAgent,
    baselineMcpIds: lockedMcpIds,
    pendingAgentIds,
    pendingMcpIds,
    onTogglePendingAgent,
    onTogglePendingMcp
  })

  // Catalog section of the picker — catalog agents not on this computer yet,
  // which the user can Get inline. On success the new agent is selected via
  // the same `toggleCapability` routing (it's new and unselected, so toggle
  // engages it: pending buffer for a new chat, on-demand attach for active).
  const {
    catalogItems,
    installingId: installingCatalogId,
    busy: catalogBusy,
    install: installCatalogItem,
    error: catalogInstallError
  } = useCatalogPicker(toggleCapability)

  /**
   * Two backing flows feed the [+] button:
   *
   *  - Remote-agent target: Cinna-scoped upload (bytes go to the Cinna
   *    backend, A2A metadata carries the file id). Cinna users only.
   *
   *  - Raw LLM target: local-scoped upload (bytes copied into per-user
   *    `userData/files/`, resolved into provider-native image blocks at
   *    send time). Gated by the active model's capability — empty
   *    capability ⇒ hide the button.
   *
   * `canShowAttachButton` collapses both flows into one render gate; the
   * `attachScope` memo upstream picks which IPC route the picker calls.
   * `targetSupportsAttachments` mirrors the gate so pending uploads clear
   * the moment the user pivots to an incompatible target.
   */
  const attachmentTargetAgent: AgentData | null = chatId
    ? answeringAgent ?? null
    : selectedAgent ?? null
  // Asked of the agent's driver, not its kind: only an agent whose files go to
  // the Cinna backend takes one.
  const targetTakesCinnaFiles = attachmentTargetAgent?.capabilities.attachments === 'cinna'

  // Active-chat gates: split by destination so the wrong scope never queues.
  const canAttachToLocalAgent = attachmentTargetAgent?.capabilities.attachments === 'local'
  const canAttachToRemoteAgent = isCinnaUser && targetTakesCinnaFiles
  const canAttachToLlmModel =
    chatId !== null && !attachmentTargetAgent && modelSupportsMedia

  // New-chat: attachments are deferred until chat creation, so we don't
  // know yet whether the user is going to an LLM or a remote agent.
  // Accept files when *any* destination is plausible — Cinna account or
  // a configured LLM provider — so the button doesn't appear for users
  // who have no way to send a message yet.
  const canShowAttachButton = chatId
    ? canAttachToLocalAgent || canAttachToRemoteAgent || canAttachToLlmModel
    : hasAnyDestination

  const targetSupportsAttachments = chatId
    ? canAttachToLocalAgent || canAttachToRemoteAgent || canAttachToLlmModel
    : hasAnyDestination

  // The agent this message goes straight to, if it goes straight to one — the
  // router's own answer, in an active chat, and the first agent picked on the
  // new-chat screen (which is who `startNewChat` sends the first message to).
  // The composer refuses a send only to that agent. One attached as a tool of
  // the local model is not refused here: its failure comes back as a tool call
  // the model can read.
  const directTarget: AgentData | null = chatId
    ? answeringAgent
    : routerInfo && routerInfo.router !== 'coordinator'
      ? selectedAgent ?? null
      : null
  // A plain chat (no agent answers; not coordinated) runs on its mode's runtime: that engine's login is offered here.
  // An active chat counts only once its row is loaded; on the new-chat screen MCP picks alone keep it plain.
  const plainChat = !directTarget && !answeringAgent && (chatId
    ? !!chatData && !chatData.agentId && chatRouting.router === 'direct'
    : !selectedAgent && (pendingAgentIds ?? []).length === 0 && (!routerInfo || routerInfo.router === 'direct'))
  const runtimeLogin = usePlainChatLoginEngine(plainChat, chatModeMenu?.activeId ?? null)
  const readiness = useComposerReadiness(directTarget, input, runtimeLogin)
  // While a turn runs the row's one button is Stop on an empty composer, and
  // Send once there is text, a file or a note to send, or a queued message is
  // being edited — unless readiness refuses the target, whose Send would leave
  // no way to stop but the keyboard.
  // The refusal, not `blocksSend`: that one follows the typed text (a catalog
  // command gets through), and the button must not flip while typing. A new
  // chat has no turn of its own to stop: while its first send is in flight it
  // keeps a disabled Send (`sending`).
  const hasSendableFiles = (targetSupportsAttachments && pendingAttachments.length > 0) || pendingNotes.length > 0
  const showStop = isStreaming && chatId !== null && !editingId && ((!textValue.trim() && !hasSendableFiles && pathRefs.length === 0 && pastes.length === 0) || readiness.refusal !== null)
  const sendClickedAt = useRef(0)
  // Read by `handleSend` at call time, so Enter cannot slip past a refusal that
  // arrived after the callback was built.
  // A hold (the agent is still being drafted) blocks exactly like a refusal,
  // and lifts by itself — the typed text is left where it was.
  const held = !!sendHold
  // An old chat of an agent that has since moved into its vault: its turns are
  // refused (main's `vault_other_chat`), and the row offers a new chat instead.
  const vaultOtherChatId = useId()
  const vaultOtherChat = vaultOtherChatNotice(chatId ? chatData?.vaultReadiness : null, onNewChatLike, vaultOtherChatId)
  const blocksSend = readiness.blocksSend || held || vaultOtherChat !== null
  const blocksSendRef = useRef(blocksSend)
  blocksSendRef.current = blocksSend
  // Sending to an agent in a locked vault asks to unlock it: the row's own
  // Unlock, so the helper's prompt is the one the button raises. The draft is
  // left where it is, like any refusal.
  const vaultUnlockRef = useRef<(() => Promise<boolean>) | null>(null)
  const vaultLockedRefusal = readiness.refusal?.state === 'vault_locked'
  vaultUnlockRef.current =
    vaultLockedRefusal && readiness.action && !readiness.action.pending
      ? readiness.action.runAsync ?? (async () => { readiness.action?.run(); return true })
      : null
  // An Enter that asked to unlock remembers to send once the vault is open
  // (see the effect after `handleSend`); `watchFailed` when it joined an unlock
  // already in flight, whose outcome it can only read from the row.
  const sendAfterUnlockRef = useRef<{ draftKey: string; agentId: string; watchFailed: boolean } | null>(null)
  const vaultLockedAgentRef = useRef<string | null>(null)
  vaultLockedAgentRef.current = vaultLockedRefusal ? directTarget?.id ?? null : null
  // Typing to an agent whose vault is unlocked keeps it open (throttled, no
  // visible change, ux_rules rule 1).
  const vaultAgentId = directTarget?.source === 'vault' ? directTarget.id : null
  const { data: vaultStatus } = useVaultStatus(vaultAgentId)
  const touchVault = useVaultTouch()
  // Only a backend that keeps an idle window takes a touch (its capabilities say so).
  const { data: vaultAvailability } = useVaultAvailability()
  const vaultIdleTouch = !!vaultAgentId && vaultAvailability?.capabilities.idleTouch === true
  const vaultTouchAgentId = vaultIdleTouch && vaultStatus?.state === 'unlocked' ? vaultAgentId : null
  const readinessReasonId = useId()
  // The readiness answer, and what the folder agent's own state adds to it —
  // findings, missing credentials, its AI credential — with Finish setup
  // owned here, so a dialog opened from the panel outlives nothing it needs.
  // Tell the agent (Credentials Lock notices): a ready-made message as the user's next one. An
  // empty composer sends it as Enter would (queued behind a running turn, refused like any send);
  // a draft is never discarded or sent: the message goes after it and the composer takes focus.
  const draftHasContentRef = useRef(false)
  const tellAgentPendingRef = useRef<string | null>(null)
  const tellAgent = useCallback((message: string) => {
    if (draftHasContentRef.current) {
      setInput((current) => `${current.replace(/\s+$/, '')}\n\n${message}`)
      requestAnimationFrame(() => {
        const el = textareaRef.current
        if (!el) return
        el.focus()
        el.setSelectionRange(el.value.length, el.value.length)
      })
      return
    }
    tellAgentPendingRef.current = message
    setInput(message)
  }, [setInput])
  // From the click until the turn shows as running: the send itself, then its
  // optimistic bubble, which stands until the message's own row (or a refusal).
  const userRows = chatData?.messages?.filter((message) => message.role === 'user').length ?? 0
  const sentUnseen = useChatStore((s) => s.activeChatId === chatId && s.pendingUserMessage !== null && userRows <= s.pendingUserMessage.baselineUserCount)
  // What the agent's plugins need besides credentials: only a kit agent outside a vault gets plugins.
  const setupFolder = useComposerFolder(directTarget)
  const pluginNeeds = usePluginNeeds(setupFolder && !setupFolder.vault && setupFolder.skills ? setupFolder.id : null)
  const messageOnItsWay = sending || (chatId !== null && sentUnseen)
  const { notices: readinessNotices, dialog: finishSetupDialog, credentialSetup } = useComposerNotices(directTarget, readiness, readinessReasonId, draftKey, isStreaming, tellAgent,
    { id: chatId, sending: messageOnItsWay },
    { plugins: pluginNeeds.data?.map((need) => need.plugin) ?? [], loading: pluginNeeds.isLoading })
  // This chat's turn cannot start until another chat's lets go of the agent's process.
  const processWaitNotice = useProcessWaitNotice(chatId, isStreaming)
  // Only on the new-chat screen, before the session exists: each picked agent
  // already running a session elsewhere gets a warning row, after the
  // readiness rows. It never blocks Send.
  const sessionNotices = useActiveSessionNotices(chatId === null
    ? (pendingAgentIds ?? []).map((id) => ({ id, name: agents?.find((agent) => agent.id === id)?.name ?? 'This agent' }))
    : [])
  // A skill link pasted or clicked on this composer: the offer, above every other row.
  const skillLinkKey = skillLinkChatKey(chatId)
  const skillLinkNotice = useSkillLinkNotice(skillLinkKey, directTarget, { onNewAgent: openNewAgentWithSkill })
  // A blank agent's guided first build, offered on the new-chat screen: the first row.
  const guidedBuildNotice = useGuidedBuildNotice(chatId === null ? guidedBuildAgentId : null)
  // The agent's gh or git found nothing to authenticate with: Sign in to GitHub, Allow access, then
  // Continue, which sends its fixed message on the composer's own send (a refused agent sends nothing).
  const githubNotices = useGithubNotices(chatId, directTarget?.id ?? null,
    (text) => (blocksSendRef.current ? false : composer.submit(text)))
  // One checklist per plugin that still needs a repository, a connector or a credential set up, and
  // "is ready" + Continue once it does not.
  const setupBusy = isStreaming || messageOnItsWay
  const waiting = useMemo(
    () => (chatId === null || setupBusy ? null : setupWaitingSince(chatData?.messages, { agentId: setupFolder?.id ?? null, rootAgentId: chatData?.agentId ?? null })),
    [chatId, setupBusy, chatData?.messages, chatData?.agentId, setupFolder?.id]
  )
  const pluginSetup = usePluginSetup({
    chatId, folder: setupFolder, needs: pluginNeeds.data, credentialSetup: credentialSetup ?? null, waiting, busy: setupBusy,
    awaitingSignIn: (id) => allMcps?.find((provider) => provider.id === id)?.status === 'awaiting-auth',
    send: (text) => (blocksSendRef.current ? false : composer.submit(text))
  })
  const notices = [
    ...(guidedBuildNotice ? [guidedBuildNotice] : []),
    ...(skillLinkNotice ? [skillLinkNotice] : []),
    // Unlocking or logging in would not let this chat send: the row that does is the only one.
    // A GitHub row that says what a checklist's step says waits while that step is on screen.
    ...(vaultOtherChat ? [vaultOtherChat]
      : [...readinessNotices, ...pluginSetup.notices, ...githubNotices.filter((row) => !pluginSetup.hiddenKeys.has(row.key))]),
    ...sessionNotices,
    ...(processWaitNotice ? [processWaitNotice] : []),
    // The caller's rows last, nearest the box (the task page's strip).
    ...(extraNotices ?? [])
  ]
  // An open chat whose prompt cache has gone cold over a large context. In the
  // notice slot only when nothing there says the turn cannot run, nor has since
  // the hook's last snapshot (no swap under the pointer when readiness clears).
  const cacheNotice = useCacheExpiryNotice(chatId, { draftKey, streaming: isStreaming, blocked: notices.length > 0 })
  // Check again removes itself when its check clears the warning, and the focus
  // it held falls to the page body; hand it to the message box, where the user
  // goes next. Only from the body: a warning cleared in the background never
  // takes focus from wherever the user is.
  const warned = readiness.notice !== null
  const wasWarnedRef = useRef(warned)
  useEffect(() => {
    if (wasWarnedRef.current && !warned && document.activeElement === document.body) {
      focusComposer()
    }
    wasWarnedRef.current = warned
  }, [warned, focusComposer])

  // Drag-drop wiring. `dragOverDepth` is a counter (not a boolean) because
  // dragenter/dragleave fire on every child during a drag — we'd flicker
  // off the moment the pointer crosses an inner element. Counting nested
  // enters keeps the overlay stable until the user truly leaves.
  const [dragOverDepth, setDragOverDepth] = useState(0)
  const isDraggingOver = dragOverDepth > 0
  // A running turn takes files too: they queue and go once it ends. The
  // new-chat screen still takes none until its first send has landed: the
  // files would be cleared with the draft that send consumes.
  const attachBlockedByStream = !chatId && sending
  const canAcceptDrop = canShowAttachButton && !attachBlockedByStream
  const handleDragEnter = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      if (!canAcceptDrop) return
      // Only react to file drags — `Files` is in the types list when the OS
      // is dragging real files, vs. text/HTML selections from inside the app.
      if (!e.dataTransfer.types.includes('Files')) return
      e.preventDefault()
      setDragOverDepth((d) => d + 1)
    },
    [canAcceptDrop]
  )
  const handleDragOver = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      if (!canAcceptDrop) return
      if (!e.dataTransfer.types.includes('Files')) return
      e.preventDefault()
      // Hint at the action — "+" icon on the cursor — so the user knows
      // the drop will attach, not navigate.
      e.dataTransfer.dropEffect = 'copy'
    },
    [canAcceptDrop]
  )
  const handleDragLeave = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      if (!canAcceptDrop) return
      if (!e.dataTransfer.types.includes('Files')) return
      setDragOverDepth((d) => Math.max(0, d - 1))
    },
    [canAcceptDrop]
  )
  // The one drop path: the card's own target and minimal view's transcript
  // target (through the handle) both end here.
  const dropFiles = useCallback(
    (dataTransfer: DataTransfer) => {
      if (!canAcceptDrop) return
      if (!dataTransfer.types.includes('Files')) return
      setDragOverDepth(0)
      const dropped = Array.from(dataTransfer.files ?? [])
      if (dropped.length === 0) return
      // Renderer can't read file paths off `File` objects directly under
      // contextIsolation + sandbox — webUtils.getPathForFile is the
      // sanctioned bridge. Filter empty results so a folder drop (which
      // returns '') doesn't reach the main process.
      const paths = dropped
        .map((f) => window.api.files.getPathForFile(f))
        .filter((p): p is string => typeof p === 'string' && p.length > 0)
      if (paths.length === 0) {
        setAttachError('Folders and unresolved files cannot be attached')
        return
      }
      observeHint('files-dropped')
      void pickAttachmentsFromPaths(paths).finally(focusComposer)
    },
    [canAcceptDrop, pickAttachmentsFromPaths, setAttachError, focusComposer, observeHint]
  )
  const handleDrop = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      if (!canAcceptDrop) return
      if (!e.dataTransfer.types.includes('Files')) return
      e.preventDefault()
      freezeDictation()
      dropFiles(e.dataTransfer)
    },
    [canAcceptDrop, dropFiles, freezeDictation]
  )
  const dropRef = useRef({ canAcceptDrop, dropFiles })
  dropRef.current = { canAcceptDrop, dropFiles }

  // A refused oversize paste stops being news once a paste goes through, or a
  // chip is inserted or removed. Only that error: a file error stays.
  const clearPasteTooLong = useCallback(() => {
    if (attachError === PASTE_TOO_LONG) setAttachError(null)
  }, [attachError, setAttachError])

  // Whether a text paste chips, decided at the event. Long plain text becomes a
  // chip; anything else pastes natively.
  const textPasteChips = useCallback((el: HTMLTextAreaElement, text: string): boolean => {
    // Cmd/Ctrl+Shift+V always pastes inline.
    const plain = Date.now() - plainPasteAtRef.current < PLAIN_PASTE_WINDOW_MS
    plainPasteAtRef.current = 0
    if (plain) return false
    // A selection means "replace this"; a trigger token being typed (`@`,
    // `#`, `/`, `?`) means the paste is its filter.
    if (el.selectionStart !== el.selectionEnd) return false
    if (findTriggerToken(el.value, el.selectionStart)) return false
    return shouldChipPaste(text)
  }, [])

  const chipPaste = useCallback(
    (el: HTMLTextAreaElement, text: string) => {
      if (text.length > PASTE_MAX_CHARS) {
        setAttachError(PASTE_TOO_LONG)
        return
      }
      const paste: ComposerPaste = { id: newPasteId(), text }
      clearPasteTooLong()
      setPastes((curr) => [...curr, paste])
      undoablePasteRef.current = { id: paste.id, text: el.value }
    },
    [setAttachError, setPastes, clearPasteTooLong]
  )

  // A text paste: a chip when long, else the native paste.
  const takeTextPaste = useCallback(
    (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
      const el = e.currentTarget
      // text/plain only: a Mail or Gmail copy also carries text/html.
      const text = normalizePaste(e.clipboardData?.getData('text/plain') ?? '')
      if (!textPasteChips(el, text)) return
      e.preventDefault()
      chipPaste(el, text)
    },
    [textPasteChips, chipPaste]
  )

  const attachClipboardFiles = useCallback(() => {
    void window.api.files
      .pasteFromClipboard()
      .then(async (result) => {
        if (!result.success) setAttachError(result.error)
        else if (result.paths.length === 0) setAttachError(PASTE_NOTHING_USABLE)
        else await pickAttachmentsFromPaths(result.paths)
      })
      .catch((err: unknown) => setAttachError(unwrapIpcError(err)))
      .finally(focusComposer)
  }, [pickAttachmentsFromPaths, setAttachError, focusComposer])

  /**
   * A paste carrying both files and text (`pasteIntent` 'ask'). Whether the
   * clipboard references files is an asynchronous question to main, so the
   * native paste is prevented now and the event's own text held; the answer
   * then attaches (`onFiles`) or puts that text in as a native paste would:
   * a chip when long, else at the caret through `insertPastedText`. Nothing is
   * shown while waiting. `onFiles` null: files cannot be taken here, so main
   * is asked only when the text would chip (a Finder copy's names never chip),
   * and file references paste as their names. The answer is dropped when the
   * composer moved on meanwhile: another chat, a send, or focus elsewhere.
   */
  const takeAmbiguousPaste = useCallback(
    (e: React.ClipboardEvent<HTMLTextAreaElement>, onFiles: (() => void) | null) => {
      const el = e.currentTarget
      const raw = e.clipboardData?.getData('text/plain') ?? ''
      const text = normalizePaste(raw)
      const chips = textPasteChips(el, text)
      if (!onFiles && !chips) return
      e.preventDefault()
      const key = draftKeyRef.current
      const gen = pasteGenRef.current
      void window.api.files
        .clipboardHasFileRefs()
        .catch(() => false)
        .then((hasFileRefs) => {
          if (!el.isConnected || draftKeyRef.current !== key || pasteGenRef.current !== gen) return
          if (hasFileRefs && onFiles) onFiles()
          else if (chips && !hasFileRefs) chipPaste(el, text)
          else insertPastedText(el, raw)
        })
        .catch((err: unknown) => {
          logger.warn('held paste failed', { error: err instanceof Error ? err.message : String(err) })
        })
    },
    [textPasteChips, chipPaste]
  )

  // Paste: files and images attach as a drop does; text pastes natively, or as
  // a chip when long. See `pasteIntent` for how an Excel copy and a Finder copy
  // are told apart. A paste of files the composer cannot take says why, rather
  // than nothing.
  const openComposerAttachment = useComposerAttachmentOpen()
  const handlePaste = useCallback(
    (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
      // A paste ends a live dictation; the draft then holds what was shown.
      freezeDictation()
      const types = Array.from(e.clipboardData?.types ?? [])
      // A paste that is exactly one skill link is taken as the offer, not
      // inserted (L3: the paste event's own text, never a clipboard read).
      // Cmd/Ctrl+Shift+V still pastes it as text; a link inside prose is text.
      if (!types.includes('Files') && types.includes('text/plain')
        && Date.now() - plainPasteAtRef.current >= PLAIN_PASTE_WINDOW_MS) {
        const link = parseSkillLink(e.clipboardData?.getData('text/plain') ?? '')
        if (link) {
          e.preventDefault()
          useSkillLinkOfferStore.getState().raise(link, skillLinkKey)
          return
        }
      }
      const intent = pasteIntent(types)
      if (intent === 'text') {
        if (types.includes('text/plain')) takeTextPaste(e)
        return
      }
      // Files cannot be taken now: whatever text came with them pastes as
      // usual; only a paste with no text to fall back on says why.
      if (!canShowAttachButton || attachBlockedByStream) {
        if (intent === 'ask') {
          takeAmbiguousPaste(e, null)
          return
        }
        e.preventDefault()
        setAttachError(attachBlockedByStream ? PASTE_WHILE_STREAMING : chatId ? PASTE_NOT_ACCEPTED : PASTE_NEEDS_DESTINATION)
        return
      }
      if (intent === 'ask') {
        takeAmbiguousPaste(e, attachClipboardFiles)
        return
      }
      e.preventDefault()
      attachClipboardFiles()
    },
    [canShowAttachButton, attachBlockedByStream, chatId, setAttachError, takeTextPaste, takeAmbiguousPaste, attachClipboardFiles, skillLinkKey, freezeDictation]
  )

  /** Agent whose example_prompts `#` should surface. Bound agent wins in an active chat, else the selected agent on the new-chat screen. */
  const promptSourceAgent = boundAgent ?? selectedAgent ?? null
  const examplePrompts = useMemo(
    () => extractExamplePrompts(promptSourceAgent),
    [promptSourceAgent]
  )

  // CLI commands (`cinna.run.*`) fetched on demand from the prompt-source
  // agent's card. Same gating rule as '#'.
  const { data: cliCommands } = useCliCommands(promptSourceAgent?.id)
  const commands = useMemo(() => cliCommands ?? [], [cliCommands])
  const hasPluginCommands = useMemo(() => commands.some((c) => !!c.plugin), [commands])
  // A plugin command's form, with the span of the `/token` it stands in for
  // (→ on it in the `/` list), so Insert and Send replace exactly that — or
  // no span (`start: null`) for Run again on a sent message, which goes as
  // Tell agent's messages do: sent from an empty composer, after a draft.
  const [commandForm, setCommandForm] = useState<{
    command: CliCommand & { plugin: CliCommandPlugin }
    start: number | null
    length: number
    /** Run again: the form for the sent arguments (`runAgainForm`). */
    fields?: CommandArgField[]
    initialValues?: string[]
  } | null>(null)

  const filteredAgents = useMemo(
    () =>
      enabledAgents.filter(
        (a) =>
          matchesMentionQuery(a.name, triggerFilter) ||
          a.protocol.toLowerCase().includes(triggerFilter.toLowerCase())
      ),
    [enabledAgents, triggerFilter]
  )

  // MCP @-mention candidates: all settings-enabled MCPs, filtered by the
  // typed token. Available in both active chats (DB-backed engagement) and
  // the new-chat screen (buffered in `pendingMcpIds` until creation flushes
  // it onto the chat row).
  const inMcpMentionContext = !!chatId || onTogglePendingMcp !== undefined
  const filteredMcps = useMemo(() => {
    if (!inMcpMentionContext) return []
    const q = triggerFilter.toLowerCase()
    return enabledMcps.filter(
      (m) => matchesMentionQuery(m.name, q) || m.transportType.toLowerCase().includes(q)
    )
  }, [enabledMcps, triggerFilter, inMcpMentionContext])

  const filteredPrompts = useMemo(() => {
    const q = triggerFilter.toLowerCase()
    return examplePrompts.filter(
      (p) => p.label.toLowerCase().includes(q) || p.full.toLowerCase().includes(q)
    )
  }, [examplePrompts, triggerFilter])

  const filteredCommands = useMemo(() => {
    const q = triggerFilter.toLowerCase()
    return commands.filter(
      (c) => c.slug.toLowerCase().includes(q) || c.command.toLowerCase().includes(q)
    )
  }, [commands, triggerFilter])

  // Notes available for `?` attachment. Profile-scoped via `useNoteList`;
  // Assistant memory notes are not offered. Filter by title only — the user
  // explicitly asked to search titles, and matching body text would make
  // typing a common word balloon the list.
  const { regular: notes } = useNoteCollections()
  // With Notes off (Settings → Features → Capabilities) `?` is ordinary text.
  const notesEnabled = useCapabilities().notesEnabled
  const hasPickableNotes = notesEnabled && notes.length > 0
  const filteredNotes = useMemo(() => {
    const all = notes
    const q = triggerFilter.toLowerCase()
    if (!q) return all
    return all.filter((n) => n.title.toLowerCase().includes(q))
  }, [notes, triggerFilter])

  // `@` is available on new-chat (agent picker + MCP buffer) AND inside an
  // active chat (in-chat agent mention + DB-backed MCP attach). The popup
  // surfaces both an "Agents" and an "MCP" section in either context — the
  // distinction is just where selections are routed.
  const newChatHasContent = !chatId && (
    (!!onTogglePendingAgent && enabledAgents.length > 0) ||
    (!!onTogglePendingMcp && enabledMcps.length > 0)
  )
  const activeChatHasContent = !!chatId && (enabledAgents.length > 0 || enabledMcps.length > 0)
  const agentPopupOpen =
    triggerChar === '@' && (newChatHasContent || activeChatHasContent)
  const promptPopupOpen = triggerChar === '#' && examplePrompts.length > 0
  const commandPopupOpen = triggerChar === '/' && commands.length > 0
  const notePopupOpen = triggerChar === '?' && hasPickableNotes

  const closeTrigger = useCallback(() => {
    setTriggerChar(null)
    setTriggerFilter('')
    setTriggerIndex(0)
  }, [])

  const replaceTriggerToken = useCallback(
    (replacement: string): void => {
      const before = input.slice(0, triggerStart)
      const afterCursor = input.slice(triggerStart + 1 + triggerFilter.length)
      setInput(before + replacement + afterCursor)
      closeTrigger()
      setTimeout(() => {
        const el = textareaRef.current
        if (!el) return
        el.focus()
        fitComposerHeight(el)
      }, 0)
    },
    [input, triggerStart, triggerFilter, closeTrigger, setInput]
  )

  const selectAgent = useCallback(
    (agent: AgentData) => {
      replaceTriggerToken('')
      observeHint('mention-used')
      if (chatId) {
        // Active chat. Two things, and the order matters: an agent already in a
        // chat the user routes is simply *addressed* — that is what `@` means
        // once a chat is on `human`, and re-attaching it would be a no-op that
        // also re-armed its announce flag. An agent that is not in the chat yet
        // is brought in (the hook owns the router switch, the sole-bound-agent
        // no-op and the error handling), and addressed, so the message the user
        // is about to type goes to the agent they just named.
        // **The router this pick lands on, not the one it started from.** A
        // `direct` chat with an agent becomes `human` the moment a second one
        // arrives — and the message the user is about to type is for the agent
        // they just named, not for whoever the transcript says answered last.
        // Reading the *current* router here meant the address was never set on
        // exactly that transition, and every earlier user row carries the old
        // root, so the sticky default sent it back to the wrong agent.
        const willRoute =
          chatRouting.router === 'human' ||
          (chatRouting.router === 'direct' && !!chatRouting.rootAgentId && !boundAgent?.conductor)
        if (willRoute) setAddressedAgent(chatId, agent.id)
        if (!attachedAgentIds.includes(agent.id)) void attachAgent(agent.id)
        return
      }
      // New-chat agent picker: every pick adds to the buffer (mirror of the MCP
      // buffer). The router is decided at send time from the whole selection.
      onTogglePendingAgent?.(agent.id)
    },
    [
      replaceTriggerToken,
      onTogglePendingAgent,
      chatId,
      attachAgent,
      observeHint,
      chatRouting.router,
      chatRouting.rootAgentId,
      boundAgent?.conductor,
      attachedAgentIds,
      setAddressedAgent
    ]
  )

  /**
   * MCP `@-mention` selection. Routes two ways depending on context:
   *  - Active chat: persists immediately via `chat:on-demand-mcp-add`. The
   *    stream loop unions it with the chat-mode baseline on the next send
   *    and silently prepends a "user just enabled MCP X" announcement.
   *  - New chat: stashes the id in the parent's `pendingMcpIds` buffer.
   *    `useNewChatFlow.startNewChat` flushes the buffer onto the freshly
   *    created chat row before the first send.
   */
  const selectMcp = useCallback(
    (mcp: { id: string }) => {
      replaceTriggerToken('')
      observeHint('mention-used')
      if (chatId) {
        void addOnDemandMcp.mutateAsync({ chatId, mcpProviderId: mcp.id })
        return
      }
      onTogglePendingMcp?.(mcp.id)
    },
    [replaceTriggerToken, addOnDemandMcp, chatId, onTogglePendingMcp, observeHint]
  )

  const selectAgentOrMcp = useCallback(
    (item: AgentMcpItem) => {
      if (item.kind === 'agent') selectAgent(item.agent)
      else selectMcp(item.mcp)
    },
    [selectAgent, selectMcp]
  )

  const selectPrompt = useCallback(
    (prompt: ExamplePrompt) => {
      replaceTriggerToken(prompt.full)
      observeHint('prompt-picked')
    },
    [replaceTriggerToken, observeHint]
  )

  const selectCommand = useCallback(
    (command: CliCommand) => {
      // A plugin command takes its arguments after a space: leave the caret there.
      replaceTriggerToken(command.plugin ? `${command.command} ` : command.command)
      observeHint('command-picked')
    },
    [replaceTriggerToken, observeHint]
  )

  /**
   * Enter on a `/` list entry. A command typed out exactly, that takes no
   * arguments, alone in the composer, is sent at once on the composer's own
   * path (refusals and the queue apply) — there is nothing left to type.
   * Anything else is inserted as a click or Tab would.
   */
  const enterCommand = useCallback(
    (command: CliCommand | undefined) => {
      if (!command) return
      const token = /^\S*/.exec(input.slice(triggerStart))?.[0] ?? ''
      const takesNone = command.plugin ? commandArgFields(command.plugin).length === 0 : true
      const alone = (input.slice(0, triggerStart) + input.slice(triggerStart + token.length)).trim() === '' &&
        pastes.length === 0 && pathRefs.length === 0 && pendingAttachments.length === 0 && pendingNotes.length === 0
      if (token !== command.command || !takesNone || !alone) {
        selectCommand(command)
        return
      }
      closeTrigger()
      observeHint('command-picked')
      // Unchanged text: the send-once effect keys on `input` and would never fire.
      if (input === command.command) {
        void handleSendRef.current()
        return
      }
      tellAgentPendingRef.current = command.command
      setInput(command.command)
    },
    [input, triggerStart, pastes, pathRefs, pendingAttachments, pendingNotes, selectCommand, closeTrigger, observeHint, setInput]
  )

  const openCommandForm = useCallback(
    (command: CliCommand) => {
      if (!command.plugin) return
      // The whole `/token`, past the caret too: → with the caret mid-word must not leave its tail behind.
      const length = /^\S*/.exec(input.slice(triggerStart))?.[0].length ?? 1 + triggerFilter.length
      setCommandForm({ command: { ...command, plugin: command.plugin }, start: triggerStart, length })
      closeTrigger()
      observeHint('command-picked')
    },
    [input, triggerStart, triggerFilter, closeTrigger, observeHint]
  )

  /** The form's message in place of its `/token`: sent on the composer's own path, or left to edit. */
  const applyCommandForm = useCallback(
    (text: string, send: boolean) => {
      if (!commandForm) return
      const { start, length } = commandForm
      setCommandForm(null)
      if (start === null) {
        if (send) {
          tellAgent(text)
          return
        }
        // Insert: into an empty composer as is, after a draft otherwise; caret at the end.
        const next = draftHasContentRef.current ? `${input.replace(/\s+$/, '')}\n\n${text} ` : `${text} `
        setInput(next)
        requestAnimationFrame(() => {
          const el = textareaRef.current
          if (!el) return
          el.focus()
          el.setSelectionRange(next.length, next.length)
          fitComposerHeight(el)
        })
        return
      }
      const tokenStillThere = input.slice(start, start + length).startsWith('/')
      const before = tokenStillThere ? input.slice(0, start) : ''
      const after = tokenStillThere ? input.slice(start + length) : ''
      const inserted = send ? text : `${text} `
      const next = before + inserted + after
      if (send && next === input) {
        // Unchanged text: the send-once effect keys on `input` and would never fire.
        void handleSendRef.current()
        return
      }
      if (send) tellAgentPendingRef.current = next
      setInput(next)
      requestAnimationFrame(() => {
        const el = textareaRef.current
        if (!el) return
        el.focus()
        const caret = before.length + inserted.length
        el.setSelectionRange(caret, caret)
        fitComposerHeight(el)
      })
    },
    [commandForm, input, setInput, tellAgent]
  )

  // Send only when the command would be the whole message: text before it would keep it from
  // leading (no engine runs it), and text after it would become its arguments.
  const commandFormSendable = !commandForm || commandForm.start === null ||
    (input.slice(0, commandForm.start) + input.slice(commandForm.start + commandForm.length)).trim() === ''

  // Run again: publish what this chat's composer offers, and take a request for it.
  const publishCommands = usePluginCommandRunStore((s) => s.publish)
  const unpublishCommands = usePluginCommandRunStore((s) => s.unpublish)
  useEffect(() => {
    if (!chatId) return
    publishCommands(chatId, commands)
  }, [chatId, commands, publishCommands])
  useEffect(() => {
    if (!chatId) return
    return () => unpublishCommands(chatId)
  }, [chatId, unpublishCommands])
  const runAgainRequest = usePluginCommandRunStore((s) => (chatId && s.request?.chatId === chatId ? s.request : null))
  useEffect(() => {
    if (!runAgainRequest) return
    usePluginCommandRunStore.getState().take(runAgainRequest.seq)
    const invocation = parseCommandInvocation(runAgainRequest.text, commands)
    if (!invocation) return
    closeTrigger()
    const form = runAgainForm(invocation.command.plugin, invocation.args)
    setCommandForm({ command: invocation.command, start: null, length: 0, fields: form.fields, initialValues: form.values })
  }, [runAgainRequest, commands, closeTrigger])

  const selectNote = useCallback(
    (note: NoteData) => {
      // Drop the `?token` from the textarea — the badge stands in for it.
      replaceTriggerToken('')
      addPendingNote({ id: note.id, title: note.title || 'Untitled note' })
      // Arm the double-Enter expansion: the next Enter on an empty composer
      // swaps this note's badge for its body inline. Any typing clears it
      // (see `handleInput`).
      setPendingExpansionNoteId(note.id)
      // The one beat where the double-Enter tip is actionable — the hint bar
      // surfaces it now or never.
      observeHint('note-attached')
    },
    [replaceTriggerToken, addPendingNote, observeHint]
  )

  const handlePreviewNote = useCallback(
    (id: string) => {
      setPreviewNoteId(id)
      observeHint('note-previewed')
    },
    [observeHint]
  )

  const handleRemovePathRef = useCallback(
    (path: string) => setPathRefs((curr) => curr.filter((ref) => ref.path !== path)),
    [setPathRefs]
  )

  const handleRemovePaste = useCallback(
    (id: string) => {
      if (undoablePasteRef.current?.id === id) undoablePasteRef.current = null
      setPreviewPasteId((curr) => (curr === id ? null : curr))
      clearPasteTooLong()
      setPastes((curr) => curr.filter((paste) => paste.id !== id))
    },
    [setPastes, clearPasteTooLong]
  )

  // Insert as text: the paste goes where it would have gone on send — the
  // start, a blank line before whatever is typed — and the chip goes.
  const handleInsertPaste = useCallback(
    (id: string) => {
      const paste = pastes.find((p) => p.id === id)
      if (!paste) return
      handleRemovePaste(id)
      setInput((curr) => (curr ? `${paste.text}\n\n${curr}` : paste.text))
      requestAnimationFrame(() => {
        const el = textareaRef.current
        if (!el) return
        el.focus()
        fitComposerHeight(el)
        el.setSelectionRange(paste.text.length, paste.text.length)
      })
    },
    [pastes, handleRemovePaste, setInput]
  )
  const previewPaste = useMemo(
    () => pastes.find((p) => p.id === previewPasteId) ?? null,
    [pastes, previewPasteId]
  )

  const handleRemovePendingNote = useCallback(
    (id: string) => {
      if (pendingExpansionNoteId === id) setPendingExpansionNoteId(null)
      removePendingNote(id)
    },
    [pendingExpansionNoteId, removePendingNote]
  )

  /**
   * `[+]`-menu equivalents of the keyboard triggers. Each mouse-driven pick is
   * a teachable moment for the shortcut that does the same thing, so the menu
   * callbacks are wrapped rather than passed through.
   */
  const handleToggleCapability = useCallback(
    (id: string) => {
      observeHint('capability-picked-via-menu')
      toggleCapability(id)
    },
    [toggleCapability, observeHint]
  )

  const hintedModeMenu = useMemo<PlusModeMenu | undefined>(() => {
    if (!chatModeMenu) return undefined
    return {
      ...chatModeMenu,
      onSelectMode: (mode) => {
        if (mode) observeHint('mode-picked-via-menu')
        chatModeMenu.onSelectMode(mode)
      }
    }
  }, [chatModeMenu, observeHint])

  const handleTildeSelect = useCallback(
    (mode: ChatModeData) => {
      observeHint('mode-picked-via-tilde')
      tildeModePopup?.onSelect(mode)
    },
    [tildeModePopup, observeHint]
  )

  const handleSend = useCallback(async () => {
    const trimmed = input.trim()
    // A new chat's first send is in flight (`beginSend` below holds the draft
    // until the chat exists and its turn has started). Read from the store, not
    // `isStreaming`: this composer has no stream of its own to wait for.
    if (!chatId && useComposerDraftStore.getState().drafts[draftKey]?.sending) return

    // A recalled queued message: Enter saves the edit, it does not send anew.
    if (chatId && editingId) {
      await saveQueuedEdit(chatId, editingId)
      return
    }

    // Double-Enter note expansion: right after the user picked a note via
    // the `?` popup, an Enter on an empty composer means "drop the note's
    // body into the input as text" — a prompt-template paste, not a send.
    // Bypassed when the user has already typed text alongside the badges.
    if (pendingExpansionNoteId && trimmed.length === 0) {
      const expandId = pendingExpansionNoteId
      // Disarm AND detach the note synchronously before awaiting the fetch.
      // A rapid second Enter that lands during the await must not fall
      // through to the "attachment-only send" branch and dispatch the note
      // as a `.md` — clearing the pending list now makes `hasContent` false
      // for that re-entry. If the fetch fails the user can re-attach via `?`.
      setPendingExpansionNoteId(null)
      removePendingNote(expandId)
      try {
        const note = await fetchNote(expandId)
        observeHint('note-expanded-inline')
        setInput(note.body)
        requestAnimationFrame(() => {
          const el = textareaRef.current
          if (!el) return
          el.focus()
          fitComposerHeight(el)
          el.setSelectionRange(note.body.length, note.body.length)
        })
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err)
        setAttachError(`Note: ${detail}`)
      }
      return
    }

    // Refused: the agent is not ready, and the reason and its action are
    // already beside the disabled Send. Enter does nothing further — nothing
    // is cleared, so the message is still there when the agent is. Below the
    // note paste above on purpose: that sends nothing, so a refusal must not
    // stop it.
    if (blocksSendRef.current) {
      // A locked vault: unlock, and the message goes once it is open.
      const vaultAgent = vaultLockedAgentRef.current
      if (vaultAgent) {
        const unlock = vaultUnlockRef.current
        const intent = { draftKey, agentId: vaultAgent, watchFailed: !unlock }
        sendAfterUnlockRef.current = intent
        void unlock?.().then((ok) => {
          if (!ok && sendAfterUnlockRef.current === intent) sendAfterUnlockRef.current = null
        })
      }
      return
    }

    // A turn running here changes nothing below: main takes the message into
    // the turn, or holds it — files and all — until the turn ends.

    // Allow attachment-only sends (no text) so users can drop a file in and
    // hit send with a quick "look at this" — only for active chats where the
    // composer handles attachments; new chats still require text for title.
    const hasContent =
      trimmed.length > 0 ||
      pathRefs.length > 0 ||
      pastes.length > 0 ||
      ((chatId !== null || newChatAcceptsFilesOnly) && (pendingAttachments.length > 0 || pendingNotes.length > 0))
    if (!hasContent) return
    // Reference chips name their paths in the text itself; nothing is attached.
    // Paste chips go before it all as blocks: material first, instruction after.
    const outgoing = withPastes(withPathRefs(trimmed, pathRefs), pastes)
    // The `/` entry this message opens with, for its command card: one the composer offers now.
    const sentCommand = sentCommandFor(outgoing, commands)
    // A restored draft can render before destination queries finish. Keep its
    // files, and validate on send instead of deleting them during loading.
    if (pendingAttachments.length > 0 && !targetSupportsAttachments) {
      setAttachError('Choose a destination that supports these files, or remove them before sending.')
      return
    }
    if (chatId && pendingAttachments.some((file) => (file.source ?? 'cinna') !== attachScope)) {
      setAttachError('These files were attached for a different destination. Remove and reattach them before sending.')
      return
    }
    const attachmentsToSend =
      targetSupportsAttachments && pendingAttachments.length > 0
        ? [...pendingAttachments]
        : undefined

    // New chat path — attachments are held as `pending` on the renderer
    // until the chat row exists. `useNewChatFlow.startNewChat` ingests
    // them post-creation under the right scope (Cinna for remote agents,
    // local for raw LLM destinations), so there's no scope mismatch to
    // refuse here. Notes ride the same deferral — startNewChat will
    // materialize each into a `.md` attachment once the scope is known.
    if (!chatId) {
      if (!onNewChat || !useComposerDraftStore.getState().beginSend(draftKey)) return
      pasteGenRef.current += 1
      const noteIds = pendingNotes.map((n) => n.id)
      try {
        // The command goes only when there is one: a caller that takes no command sees the call it always did.
        const sent = await onNewChat(outgoing, attachmentsToSend, noteIds.length > 0 ? noteIds : undefined, ...(sentCommand ? [sentCommand] : []))
        if (sent !== false) clearComposer()
      } catch (error) {
        setSendError(unwrapIpcError(error, 'Could not start new chat'))
      } finally {
        useComposerDraftStore.getState().endSend(draftKey)
      }
      return
    }

    // Guard against a second Enter landing during the note-ingest await below
    // (which would double-send the same turn) — `isStreaming` can't yet, since
    // it only flips once the stream's `request-id` arrives.
    if (!useComposerDraftStore.getState().beginSend(draftKey)) return
    pasteGenRef.current += 1
    try {
      // Convert any pending notes into real .md attachments via the IPC
      // ingest path so they ride the same code-path as user-attached files
      // for the rest of the send. Scope mirrors the file pipeline: Cinna
      // when the destination is a remote agent (or unknown), local for raw
      // LLM chats.
      let noteAttachments: MessageAttachment[] = []
      if (pendingNotes.length > 0) {
        try {
          noteAttachments = await attachNotesAsync({
            chatId,
            scope: attachScope,
            noteIds: pendingNotes.map((n) => n.id)
          })
        } catch (err) {
          setAttachError(err instanceof Error ? err.message : String(err))
          return
        }
      }

      // Hand off to the composer hook, which sends on the one channel and lets
      // main resolve who answers from `chats.router`. The active-chat
      // composer only ever holds already-ingested attachments — `pending` is
      // gated to the new-chat path by `useChatAttachments` — so the type narrow
      // below is safe.
      const persistedAttachments = attachmentsToSend?.filter(
        (a): a is MessageAttachment => a.source !== 'pending'
      )
      const mergedAttachments =
        noteAttachments.length > 0
          ? [...(persistedAttachments ?? []), ...noteAttachments]
          : persistedAttachments
      const dispatched = await composer.submit(outgoing, mergedAttachments, sentCommand)
      // Consume submitted values from the source draft, even after navigation.
      if (dispatched) {
        clearComposer()
        clearEditTooLate()
        vanishedEditRef.current = null
        onSentRef.current?.(chatId)
      }
    } finally {
      useComposerDraftStore.getState().endSend(draftKey)
    }
  }, [
    input,
    draftKey,
    chatId,
    onNewChat,
    composer,
    pendingNotes,
    pathRefs,
    pastes,
    attachScope,
    attachNotesAsync,
    setAttachError,
    clearComposer,
    targetSupportsAttachments,
    pendingAttachments,
    setInput,
    setSendError,
    pendingExpansionNoteId,
    removePendingNote,
    fetchNote,
    observeHint,
    editingId,
    saveQueuedEdit,
    clearEditTooLate,
    commands
  ])
  const handleSendRef = useRef(handleSend)
  handleSendRef.current = handleSend
  // Tell the agent's message has landed in the empty composer: send it, once, on the normal path.
  useEffect(() => {
    const pending = tellAgentPendingRef.current
    if (pending === null) return
    tellAgentPendingRef.current = null
    if (input === pending) void handleSendRef.current()
  }, [input])

  // Send after unlock: once the vault an Enter asked to open is open and
  // nothing else blocks the send, what is in the composer goes, once. Another
  // chat or agent, an emptied composer, another refusal (a login after the
  // unlock) or an unlock that failed or was cancelled drops the intent.
  const unlockPending = vaultLockedRefusal && !!readiness.action?.pending
  const unlockFailed = vaultLockedRefusal && !!readiness.action?.failed
  const refusalState = readiness.refusal?.state ?? null
  const draftHasContent =
    input.trim().length > 0 || pathRefs.length > 0 || pastes.length > 0 ||
    (chatId !== null && (pendingAttachments.length > 0 || pendingNotes.length > 0))
  draftHasContentRef.current = draftHasContent
  const directTargetId = directTarget?.id ?? null
  useEffect(() => {
    const intent = sendAfterUnlockRef.current
    if (!intent) return
    if (intent.draftKey !== draftKey || intent.agentId !== directTargetId || !draftHasContent ||
        (refusalState !== null && refusalState !== 'vault_locked') ||
        (intent.watchFailed && unlockFailed && !unlockPending)) {
      sendAfterUnlockRef.current = null
      return
    }
    if (refusalState === null && !blocksSend) {
      sendAfterUnlockRef.current = null
      void handleSendRef.current()
    }
  }, [draftKey, directTargetId, draftHasContent, refusalState, blocksSend, unlockFailed, unlockPending])

  const handleCancel = useCallback(() => {
    if (chatId && (hasPortStream || chatData?.activeRunId)) {
      void window.api.run.cancelChat(chatId).catch((error) => {
        setSendError(unwrapIpcError(error, 'This turn could not be stopped.'))
      })
      return
    }
    if (activeRequestId) cancelStream(activeRequestId)
  }, [chatId, hasPortStream, chatData?.activeRunId, activeRequestId, cancelStream, setSendError])

  // The @ popup is the combined agent+MCP picker whenever we're in an MCP
  // mention context (active chat OR new-chat with the buffer wired up), so
  // the length used for keyboard nav is the sum across both sections.
  const useCombinedPopup = inMcpMentionContext
  const agentPopupItemCount = useCombinedPopup
    ? filteredAgents.length + filteredMcps.length
    : filteredAgents.length
  const activeListLength = agentPopupOpen
    ? agentPopupItemCount
    : promptPopupOpen
      ? filteredPrompts.length
      : commandPopupOpen
        ? filteredCommands.length
        : notePopupOpen
          ? filteredNotes.length
          : 0

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>): void => {
    if (vaultTouchAgentId) touchVault(vaultTouchAgentId)
    if (handleDictationKey(e)) return
    const mod = e.metaKey || e.ctrlKey
    const key = e.key.toLowerCase()
    if (mod && e.shiftKey && !e.altKey && key === 'v') plainPasteAtRef.current = Date.now()
    // Cmd+Z right after a chip paste takes that chip back; any other edit in
    // between hands undo back to the textarea.
    const undoable = undoablePasteRef.current
    undoablePasteRef.current = null
    if (mod && !e.shiftKey && !e.altKey && key === 'z' && undoable && e.currentTarget.value === undoable.text) {
      e.preventDefault()
      handleRemovePaste(undoable.id)
      return
    }
    // Modifiers alone, or the paste chord itself, are not an edit.
    if (undoable && (['Meta', 'Control', 'Shift', 'Alt'].includes(e.key) || (mod && key === 'v'))) undoablePasteRef.current = undoable
    // Tilde-shortcut popup is in progress (open AND textarea still holds the
    // lone "~"): route arrow/enter/tab/esc into the mode popup, identical to
    // the @ / # / / popups.
    if (tildeActive && tildeModePopup) {
      const count = tildeModePopup.modes.length
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        if (count > 0) setTildeIndex((i) => (i + 1) % count)
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        if (count > 0) setTildeIndex((i) => (i - 1 + count) % count)
        return
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault()
        const mode = tildeModePopup.modes[tildeIndex]
        if (mode) handleTildeSelect(mode)
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        tildeModePopup.onCancel()
        return
      }
    }

    if (triggerChar && activeListLength > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        setTriggerIndex((prev) => (prev + 1) % activeListLength)
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        setTriggerIndex((prev) => (prev - 1 + activeListLength) % activeListLength)
        return
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault()
        if (agentPopupOpen) {
          // The combined picker flattens agents then MCPs (matching the
          // render order in `AgentMcpMentionPopup`); single-section popup
          // is agents-only.
          if (useCombinedPopup) {
            if (triggerIndex < filteredAgents.length) {
              selectAgent(filteredAgents[triggerIndex])
            } else {
              const mcp = filteredMcps[triggerIndex - filteredAgents.length]
              if (mcp) selectMcp(mcp)
            }
          } else {
            selectAgent(filteredAgents[triggerIndex])
          }
        } else if (promptPopupOpen) selectPrompt(filteredPrompts[triggerIndex])
        else if (commandPopupOpen) {
          if (e.key === 'Enter') enterCommand(filteredCommands[triggerIndex])
          else selectCommand(filteredCommands[triggerIndex])
        }
        else if (notePopupOpen) selectNote(filteredNotes[triggerIndex])
        return
      }
      // → on a plugin command opens its form; on anything else the caret moves as usual.
      if (e.key === 'ArrowRight' && commandPopupOpen && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey) {
        const command = filteredCommands[triggerIndex]
        if (command?.plugin) {
          e.preventDefault()
          openCommandForm(command)
          return
        }
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        closeTrigger()
        lastEscapeAt.current = 0
        return
      }
    }

    // Esc while editing a queued message leaves the edit and empties the input
    // and its chips — every chip in the draft is the edit's, as a recall only
    // starts from a draft with none. It is its own gesture: it does not arm
    // the Esc Esc stop.
    if (e.key === 'Escape' && chatId && editingId) {
      e.preventDefault()
      lastEscapeAt.current = 0
      setRecall(null)
      useComposerDraftStore.getState().update(draftKey, () => ({ text: '', pastes: [] }))
      clearEditTooLate()
      return
    }

    // Within a multi-line entry the arrows move the caret; only past its first
    // or last line do they step through the history.
    if (
      chatId &&
      (e.key === 'ArrowUp' || e.key === 'ArrowDown') &&
      !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey &&
      caretOnEdgeLine(e.currentTarget, e.key === 'ArrowUp' ? -1 : 1) &&
      recallHistory(e.key === 'ArrowUp' ? -1 : 1)
    ) {
      e.preventDefault()
      return
    }

    if (e.key === 'Escape' && onDoubleEscape) {
      e.preventDefault()
      const now = Date.now()
      if (now - lastEscapeAt.current <= DOUBLE_ESC_WINDOW_MS) {
        lastEscapeAt.current = 0
        observeHint('double-escape')
        onDoubleEscape()
      } else {
        lastEscapeAt.current = now
        // A lone ESC is the half-gesture — the hint that completes it is only
        // useful in the 400 ms before the chord window lapses.
        observeHint('escape-pressed-once')
      }
      return
    }

    // The same chord stops a running turn in an active chat, exactly as the
    // Stop button does. A lone Esc only arms it. No hints here: those belong to
    // the new-chat screen above.
    if (e.key === 'Escape' && chatId && isStreaming) {
      e.preventDefault()
      const now = Date.now()
      if (now - lastEscapeAt.current <= DOUBLE_ESC_WINDOW_MS) {
        lastEscapeAt.current = 0
        handleCancel()
      } else {
        lastEscapeAt.current = now
      }
      return
    }

    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      void handleSend()
    }
  }

  const handleInput = (e: React.ChangeEvent<HTMLTextAreaElement>): void => {
    const value = e.target.value
    const prevValue = input
    setInput(value)
    undoablePasteRef.current = null
    if (!value && pastes.length === 0) {
      clearEditTooLate()
      vanishedEditRef.current = null
    }

    const el = e.target
    fitComposerHeight(el)

    // User is typing — they're no longer in the "just picked a note" beat,
    // so the next Enter should send normally with the note as a `.md`
    // attachment instead of expanding inline.
    if (pendingExpansionNoteId) setPendingExpansionNoteId(null)

    // `~` shortcut — opens the mode popup only when it's the first and only
    // character typed. Continuing to type closes the popup and leaves the `~`
    // in place (the user meant to type it).
    if (tildeModePopup) {
      if (prevValue === '' && value === '~') {
        tildeModePopup.onOpenRequest()
      } else if (tildeOpen && prevValue === '~' && value !== '~') {
        tildeModePopup.onCancel()
      }
    }

    const cursorPos = el.selectionStart
    const token = findTriggerToken(value, cursorPos)

    if (!token) {
      if (triggerChar) closeTrigger()
      return
    }

    // Gate each trigger by context.
    // `@` opens the combined agent + MCP picker in both new-chat (agent picks
    // buffer in `pendingAgentIds`, MCP picks in `pendingMcpIds`) and active
    // chats (in-chat agent mention + DB-backed MCP attach).
    const agentGate = token.char === '@' && (newChatHasContent || activeChatHasContent)
    const promptGate = token.char === '#' && examplePrompts.length > 0
    const commandGate = token.char === '/' && commands.length > 0
    const noteGate = token.char === '?' && hasPickableNotes
    if (!agentGate && !promptGate && !commandGate && !noteGate) {
      if (triggerChar) closeTrigger()
      return
    }

    // Opening (not merely filtering) the note picker — fire once on the
    // transition, not on every keystroke that narrows the list.
    if (token.char === '?' && triggerChar !== '?') observeHint('note-picker-opened')

    setTriggerChar(token.char)
    setTriggerFilter(token.filter)
    setTriggerStart(token.start)
    setTriggerIndex(0)
  }

  const inputBorderColor = isDraggingOver
    ? 'var(--color-accent)'
    : modeColor ? modeColor.border : 'var(--color-border)'

  // Something a send would carry: text (live dictated words included), a path
  // chip, a paste chip, or files where they can go.
  const hasSendContent = !!textValue.trim() || pathRefs.length > 0 || pastes.length > 0 || ((chatId !== null || newChatAcceptsFilesOnly) && hasSendableFiles)
  const sendDisabled =
    sending ||
    (editingId
      ? !input.trim() && pastes.length === 0
      : blocksSend || !hasSendContent)
  // The row always holds a control. With the mic there, an empty draft's Send
  // is left out rather than shown disabled: the mic is what the user can do.
  // Shown, if disabled, whenever there is content (a refusal's reason is its
  // tooltip), while a first send is in flight (it does not vanish under the
  // click), while a queued message is edited (Save), and when there is no mic.
  const voiceShown = useVoiceInputShown()
  const showSend = !showStop && (!voiceShown || hasSendContent || sending || !!editingId)
  // When the slot right of the mic empties (a send cleared the draft before
  // Stop arrives, a turn ended under a click on Stop, the draft was cleared),
  // a disabled Send holds it a moment: the mic would otherwise slide under the
  // pointer and a double click's second half would start a recording. Not
  // across a chat switch, where nothing was clicked.
  const trailingWanted = showSend || showStop
  const [trailingHeld, setTrailingHeld] = useState(false)
  const trailingPrev = useRef({ wanted: trailingWanted, draftKey })
  useLayoutEffect(() => {
    const prev = trailingPrev.current
    trailingPrev.current = { wanted: trailingWanted, draftKey }
    if (trailingWanted || !prev.wanted || prev.draftKey !== draftKey) {
      setTrailingHeld(false)
      return
    }
    setTrailingHeld(true)
    const timer = setTimeout(() => setTrailingHeld(false), TRAILING_HOLD_MS)
    return () => clearTimeout(timer)
  }, [trailingWanted, draftKey])
  const sendShown = showSend || (trailingHeld && !showStop)
  // The headphone double click: exactly what a click on Send would do, and
  // nothing where Send is disabled or Stop stands in its place.
  // Returns whether it sent: the external controller tells its device.
  const sendFromHeadphones = (): boolean => {
    if (showStop || sendDisabled) return false
    textareaRef.current?.focus()
    void handleSend()
    return true
  }

  // Minimal view's cloud: shown only while the draft has something to send.
  const cloudEmpty = minimal && !cloudHasContent({
    // Live words count, so the cloud shows while the user dictates into an empty draft.
    text: textValue,
    attachments: pendingAttachments.length,
    notes: pendingNotes.length,
    pathRefs: pathRefs.length,
    pastes: pastes.length,
    attachError
  })
  const cloudShown = minimal && !cloudEmpty
  // The anchored panel's reach above the box, for the empty screen's reserve.
  const noticeAnchorRef = useRef<HTMLDivElement>(null)
  const onNoticePanelHeightRef = useRef(onNoticePanelHeight)
  onNoticePanelHeightRef.current = onNoticePanelHeight
  // The panel as drawn: the live notices, or the last ones while it sinks
  // back under the box after they are gone. This ChatInput stays mounted
  // across chat switches, so the chat resets the hold, and keys the panel so
  // another chat's rows are drawn fresh rather than folded and unfolded.
  const noticePanel = useNoticePanelPresence(notices, chatId)
  const noticePanelKey = chatId ?? 'new'
  // Out of the flow only for a caller that reserves the reach
  // (`onNoticePanelHeight`, the new-chat screen); another empty-screen caller
  // (the task page, its composer pinned under a scroll area) keeps it in the flow.
  const noticeAnchored = chatId === null && !!onNoticePanelHeight && noticePanel.notices.length > 0
  useLayoutEffect(() => {
    const el = noticeAnchorRef.current
    if (!noticeAnchored || !el) {
      onNoticePanelHeightRef.current?.(0)
      return
    }
    const report = (): void => onNoticePanelHeightRef.current?.(el.getBoundingClientRect().height)
    report()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(report)
    observer.observe(el)
    return () => observer.disconnect()
  }, [noticeAnchored])
  const onCloudShownChangeRef = useRef(onCloudShownChange)
  onCloudShownChangeRef.current = onCloudShownChange
  useLayoutEffect(() => { onCloudShownChangeRef.current?.(cloudShown) }, [cloudShown])
  const popupOpen = agentPopupOpen || promptPopupOpen || commandPopupOpen || notePopupOpen || (tildeActive && !!tildeModePopup)

  // Minimal view switches classes on these same elements, never the tree, so
  // the textarea below keeps its node (focus, IME, selection) across the switch.
  return (
    <div
      data-sidebar-band-limit
      data-testid={minimal ? 'minimal-cloud' : undefined}
      data-cloud-empty={cloudEmpty || undefined}
      data-composer-popup={popupOpen || undefined}
      // The cloud stays clear of the restore button in the corner.
      className={`w-full max-w-3xl mx-auto relative ${minimal ? 'composer-cloud px-[3.25rem]' : 'px-4'}`}
    >
      <div className={`absolute bottom-full right-4 mb-2 ${minimal ? 'hidden' : ''}`}><PendingHandoffControl chatId={chatId} /></div>
      {agentPopupOpen &&
        (useCombinedPopup ? (
          <AgentMcpMentionPopup
            agents={filteredAgents}
            mcps={filteredMcps}
            selectedIndex={triggerIndex}
            onSelect={selectAgentOrMcp}
            onClose={closeTrigger}
            listboxId={listboxId}
            anchorRef={textareaRef}
          />
        ) : (
          <AgentMentionPopup
            items={filteredAgents}
            selectedIndex={triggerIndex}
            onSelect={selectAgent}
            onClose={closeTrigger}
            listboxId={listboxId}
            anchorRef={textareaRef}
          />
        ))}

      {promptPopupOpen && (
        <ExamplePromptPopup
          items={filteredPrompts}
          selectedIndex={triggerIndex}
          onSelect={selectPrompt}
          onClose={closeTrigger}
          listboxId={listboxId}
          anchorRef={textareaRef}
        />
      )}

      {commandPopupOpen && (
        <CliCommandPopup
          items={filteredCommands}
          selectedIndex={triggerIndex}
          onSelect={selectCommand}
          onClose={closeTrigger}
          listboxId={listboxId}
          anchorRef={textareaRef}
          hasPluginCommands={hasPluginCommands}
          onOpenForm={openCommandForm}
        />
      )}

      {commandForm && (
        <PluginCommandDialog
          command={commandForm.command}
          fields={commandForm.fields}
          initialValues={commandForm.initialValues}
          onInsert={(text) => applyCommandForm(text, false)}
          onSend={commandFormSendable ? (text) => applyCommandForm(text, true) : undefined}
          onClose={() => setCommandForm(null)}
        />
      )}

      {notePopupOpen && (
        <NoteMentionPopup
          items={filteredNotes}
          selectedIndex={triggerIndex}
          onSelect={selectNote}
          onClose={closeTrigger}
          listboxId={listboxId}
          anchorRef={textareaRef}
        />
      )}

      {tildeActive && tildeModePopup && (
        <MentionPopup<ChatModeData>
          items={tildeModePopup.modes}
          selectedIndex={tildeIndex}
          onSelect={handleTildeSelect}
          onClose={tildeModePopup.onCancel}
          listboxId={`${listboxId}-tilde-modes`}
          anchorRef={textareaRef}
          header="Chat Modes"
          ariaLabel="Chat modes"
          width="w-72"
          renderIcon={tildeModePopup.renderIcon}
          getKey={(m) => m.id}
          getPrimary={(m) => m.name}
          getSecondary={tildeModePopup.composeSecondary}
          getGroup={(m) => composerModeGroup(m, tildeModePopup.modes)}
        />
      )}

      {/* No box of its own; the cloud hides it. */}
      <div className={minimal ? 'hidden' : 'contents'}>
        {noticePanel.notices.length > 0
          ? noticeAnchored
            // An empty screen (New chat, an agent page): out of the flow, its
            // bottom tucked behind the box's top edge where the in-flow panel
            // sits, growing upward. The box stays where it is whatever rows
            // come and go (picking an agent by "@", Skip guidance, a readiness
            // fix: ux_rules rule 1), and the screen reserves the reported
            // height above the box, moving the heading and prompts instead of
            // covering them. The panel's own -mb-3 makes this box 12 px
            // shorter than it, so bottom-full puts the panel's last 12 px
            // under the input card (z-[1]), as in an open chat.
            ? <div ref={noticeAnchorRef} data-testid="composer-notice-anchor" className="absolute inset-x-4 bottom-full"><ComposerNoticePanel key={noticePanelKey} {...noticePanel} /></div>
            : <ComposerNoticePanel key={noticePanelKey} {...noticePanel} />
          : cacheNotice && <CacheExpiryNotice notice={cacheNotice.notice} onNewChat={onNewChatLike} onDismiss={cacheNotice.dismiss} />}
      </div>
      {finishSetupDialog}
      {pluginSetup.dialog}

      <div
        // Takes its turn in the secondary buttons' border glow (useAmbientButtons).
        data-ambient-card={minimal ? undefined : true}
        className={minimal
          ? 'composer-cloud-card relative z-[1] rounded-2xl'
          : 'ambient-grid-surface ambient-button splash-block relative z-[1] rounded-2xl bg-[var(--color-bg-input)] border overflow-hidden transition-colors duration-200'}
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        style={minimal ? undefined : {
          borderColor: inputBorderColor,
          // The mode's tint is translucent: laid over the opaque input colour,
          // not in its place, or the notice panel tucked under the box's top
          // edge shows through as a band.
          backgroundImage: modeColor ? `linear-gradient(${modeColor.bg}, ${modeColor.bg})` : undefined,
          '--ambient-input-tint': inputBorderColor
        } as CSSProperties}
      >
        <AmbientGrid active={!minimal} inputRef={textareaRef} borderGlow={false} />
        <textarea
          ref={textareaRef}
          // Found by surfaces outside the composer that hand focus back to it (a brief card's Keep talking).
          data-chat-composer={chatId ?? 'new'}
          value={textValue}
          onChange={(e) => {
            // A keystroke ends a live dictation keeping its words, plus the key.
            endDictationOnEdit(e)
            handleInput(e)
          }}
          onSelect={handleDictationSelect}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          data-dictating={dictationView ? '' : undefined}
          placeholder={held ? sendHold ?? undefined : chatId && isStreaming ? 'Send a follow-up · Esc Esc to stop' : placeholder ?? 'Type a message...'}
          rows={1}
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={agentPopupOpen || promptPopupOpen || commandPopupOpen || notePopupOpen}
          aria-controls={
            agentPopupOpen || promptPopupOpen || commandPopupOpen || notePopupOpen
              ? listboxId
              : undefined
          }
          aria-activedescendant={
            (agentPopupOpen && agentPopupItemCount > 0) ||
            (promptPopupOpen && filteredPrompts.length > 0) ||
            (commandPopupOpen && filteredCommands.length > 0) ||
            (notePopupOpen && filteredNotes.length > 0)
              ? `${listboxId}-opt-${triggerIndex}`
              : undefined
          }
          className={`w-full bg-transparent placeholder-[var(--color-text-muted)] placeholder:opacity-40
            px-4 pt-3 pb-3 resize-none text-sm leading-relaxed focus:outline-none ${dictationView
              ? 'text-transparent caret-[var(--color-text)]'
              : 'text-[var(--color-text)]'}`}
        />
        {dictationView && (
          <DictationMirror
            textareaRef={textareaRef}
            value={dictationView.value}
            partialStart={dictationView.partialStart}
            partialEnd={dictationView.partialEnd}
          />
        )}
        {(pendingAttachments.length > 0 || pendingNotes.length > 0 || pathRefs.length > 0 || pastes.length > 0) && (
          <div className="px-3 pb-2 pt-1 flex flex-wrap items-end gap-1 justify-end">
            <AttachmentList
              attachments={pendingAttachments}
              variant="input"
              onRemove={(id) => {
                const att = pendingAttachments.find((a) => a.id === id)
                if (att) handleRemoveAttachment(att)
              }}
              onClick={openComposerAttachment}
              canClick={composerCanPreview}
              previewsOnClick
              thumbnailFor={attachmentImageRef}
              align="right"
            />
            <NoteBadgeList
              notes={pendingNotes}
              onRemove={handleRemovePendingNote}
              onPreview={handlePreviewNote}
              align="right"
            />
            <PathRefBadgeList refs={pathRefs} onRemove={handleRemovePathRef} align="right" />
            <PasteBadgeList pastes={pastes} onRemove={handleRemovePaste} onPreview={setPreviewPasteId} align="right" />
          </div>
        )}
        {isDraggingOver && (
          // Pointer-events off so the overlay never eats the underlying
          // drop event — the container's own handler does the work.
          <div
            className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center
              rounded-2xl bg-[var(--color-accent)]/10 border-2 border-dashed
              border-[var(--color-accent)] text-[var(--color-accent)] text-xs font-medium"
          >
            Drop to attach
          </div>
        )}
      </div>
      {/* The cloud has no toolbar: its attach error sits under it instead, one line. */}
      {minimal && attachError && (
        <div
          role="alert"
          title={attachError}
          className="relative z-[1] mt-1 px-1 truncate text-right text-[11px] text-[var(--color-danger)]"
        >
          {attachError}
        </div>
      )}


      {previewNote && (
        <NotePreviewModal
          noteId={previewNote.id}
          fallbackTitle={previewNote.title}
          onClose={() => setPreviewNoteId(null)}
        />
      )}
      {previewPaste && (
        <PastedTextPreviewModal
          text={previewPaste.text}
          onClose={() => setPreviewPasteId(null)}
          onInsert={() => handleInsertPaste(previewPaste.id)}
          onRemove={() => handleRemovePaste(previewPaste.id)}
        />
      )}

      {chatId && improvementChatId === chatId && improvementTargets.length > 0 && (
        <ImprovementRequestDialog
          key={`improvement-${chatId}`}
          chatId={chatId}
          targets={improvementTargets}
          pending={improvementSendIsHere && createImprovement.isPending}
          error={improvementSendIsHere && createImprovement.error ? unwrapIpcError(createImprovement.error, 'The request could not be sent.') : null}
          onSubmit={(input, confirmation) => createImprovement.mutate({ input, confirmation })}
          onTargetChange={resetImprovementSend}
          onClose={() => setImprovementChatId(null)}
        />
      )}
      {chatId && autonomousGoal !== null && <AutonomousTaskDialog key={`autonomous-${chatId}`} chatId={chatId} initialGoal={autonomousGoal}
        agentName={soloAgent?.name}
        onClose={() => setAutonomousGoal(null)} onStarted={() => {
          const source = autonomousSourceRef.current
          if (!source) return
          useComposerDraftStore.getState().update(draftKey, (draft) => ({
            text: draft.text === source.text ? '' : draft.text,
            pathRefs: draft.pathRefs.filter((ref) => !source.paths.has(ref.path)),
            pastes: draft.pastes.filter((paste) => !source.pasteIds.has(paste.id))
          }))
        }} />}
      <AgentPickerModal
        open={capabilityPickerOpen}
        title="Add agents & tools"
        multiSelect
        activeFirst
        items={capabilityItems}
        selectedIds={selectedCapabilityIds}
        onToggle={handleToggleCapability}
        catalogItems={catalogItems}
        installingCatalogId={installingCatalogId}
        catalogBusy={catalogBusy}
        onInstallCatalog={installCatalogItem}
        catalogError={catalogInstallError}
        onClose={() => setCapabilityPickerOpen(false)}
        searchPlaceholder="Search agents and MCP servers…"
        emptyLabel="No agents or MCP servers available"
      />

      {/* `@container/composer`: the session badges collapse by this row's width.
          `gap-2`: a chip scrolled half out of view must not touch the badges. */}
      {/* Hidden, not unmounted, in the cloud: the voice input keeps its state. */}
      <div className={`@container/composer ${minimal ? 'hidden' : 'flex'} items-center justify-between gap-2 px-1 pt-2`}>
        {/*
          One line at every width (ux_rules §1): a session badge arriving on the
          right must never fold this cluster onto a second row and move the
          textarea while the user types. The chips shrink to a floor
          (`agentChipClass`) and what still does not fit scrolls sideways,
          scrollbar hidden. The plus menu stays outside the scroller, fixed
          width: its menus are positioned absolutely and a scrolling box would
          clip them.
        */}
        <div className="flex items-center gap-1.5 flex-nowrap min-w-0">
          <div className="shrink-0">
            <ComposerPlusMenu
              canAttachFiles={canShowAttachButton && !attachBlockedByStream}
              uploading={isUploading}
              onAttachFiles={() => {
                observeHint('files-picked-via-menu')
                // Return focus to the composer after the file dialog closes so the
                // user can keep typing without re-clicking the input.
                void pickAttachments().finally(focusComposer)
              }}
              hasCapabilities={hasCapabilities || catalogItems.length > 0}
              onOpenCapabilityPicker={() => setCapabilityPickerOpen(true)}
              modeMenu={hintedModeMenu}
              coordinateToggle={coordinateToggle}
              autonomousRun={chatId && (chatRouting.router === 'coordinator' || soloAgent)
                ? { disabled: isStreaming, onStart: () => {
                  autonomousSourceRef.current = {
                    text: input,
                    paths: new Set(pathRefs.map((ref) => ref.path)),
                    pasteIds: new Set(pastes.map((paste) => paste.id))
                  }
                  setAutonomousGoal(withPastes(withPathRefs(input.trim(), pathRefs), pastes))
                } } : undefined}
              actions={chatId && (improvementTargets.length > 0 || onOpenChatFolder) ? {
                ...(improvementTargets.length > 0 ? { improvementRequest: {
                  disabled: isStreaming,
                  reason: 'Available once the agent has finished replying',
                  onOpen: () => { resetImprovementSend(); setImprovementChatId(chatId) }
                } } : {}),
                ...(onOpenChatFolder ? { openChatFolder: { disabled: false, onOpen: onOpenChatFolder } } : {})
              } : undefined}
              activeModeColor={modeColor ? { border: modeColor.border } : null}
            />
          </div>
          <div
            data-testid="composer-chips"
            className="flex items-center gap-1.5 flex-nowrap min-w-0 overflow-x-auto p-0.5 -m-0.5 empty:hidden
              [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
            // A chip reached with Tab may sit past the visible edge.
            onFocus={(event) => event.target.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })}
          >
            <AgentChipMenuHost>
            {chatId && boundAgent && (
              <AgentChip
                name={boundAgent.name}
                // The hidden runtime has no identity to colour by; an agent the
                // user picked keeps its own colour as coordinator too.
                colors={boundAgent.conductor ? ACCENT_CHIP : colorOf(boundAgent.id)}
                icon={boundAgent.conductor ? conductorIcon : undefined}
                coordinator={chatRouting.router === 'coordinator'}
                label={chatRouting.router === 'coordinator' ? `${boundAgent.name} — Coordinator` : boundAgent.name}
                // A hidden runtime conductor has no page, no folder and no role to hand over.
                menu={boundAgent.conductor ? undefined : {
                  agent: boundAgent,
                  chat: { chatId },
                  setCoordinator: chatRouting.router === 'coordinator' || !chipCoordinatorMenu ? undefined : {
                    disabledReason: !canConduct(boundAgent) ? CANNOT_CONDUCT_REASON : chipCoordinatorMenu.blockedReason,
                    onSet: () => chipCoordinatorMenu.onSet(boundAgent.id)
                  }
                }}
              />
            )}
            {chatId ? (
              <OnDemandAgentChips chatId={chatId} addressing={chipAddressing} coordinatorMenu={chipCoordinatorMenu} />
            ) : pendingAgentIds ? (
              // Without onRemovePendingAgent the picks are fixed (the task page's queue start): chips without ×.
              <OnDemandAgentChips
                pendingIds={pendingAgentIds}
                onRemovePending={onRemovePendingAgent}
                coordination={routerInfo?.router === 'coordinator' ? { conductorId: routerInfo.conductorId ?? null, conductorName: routerInfo.conductorName ?? 'Default runtime' } : undefined}
                coordinatorMenu={chipCoordinatorMenu}
              />
            ) : null}
            {chatId ? (
              <ActiveMcpChips
                chatId={chatId}
                baselineIds={baselineIds}
                agentAddonIds={agentAddonIds}
                agentName={addonAgent?.name}
              />
            ) : pendingMcpIds && onRemovePendingMcp ? (
              <ActiveMcpChips
                pendingIds={pendingMcpIds}
                onRemovePending={onRemovePendingMcp}
                baselineIds={baselineIds}
                agentAddonIds={agentAddonIds}
                agentName={addonAgent?.name}
              />
            ) : null}
            </AgentChipMenuHost>
          </div>
        </div>

        {/* An attach error sits in the toolbar's empty middle, one line, so
            showing it moves neither the composer nor Send (ux_rules §1). */}
        <div
          role={attachError ? 'alert' : undefined}
          title={attachError ?? undefined}
          className="flex-1 min-w-0 truncate text-right text-[11px] text-[var(--color-danger)]"
        >
          {attachError}
        </div>

        {/* `shrink-0`: the left cluster gives way (its chips shrink, then
            scroll); this one never does, so Send never folds or moves. */}
        <div className="flex items-center gap-1.5 shrink-0">
          {chatId && <SessionMetaBadges chatId={chatId} />}
          {badgeInfo && (badgeInfo.router !== 'direct' || (chatId ? boundAgent : selectedAgent)) && (
            <RouterBadge
              chatId={chatId ?? undefined}
              router={badgeInfo.router}
              connectionAgent={chatId ? boundAgent : selectedAgent}
              agentName={badgeInfo.agentName}
              answererName={badgeInfo.answererName}
              modelName={badgeInfo.modelName}
              conductorName={badgeInfo.conductorName}
            />
          )}
          {/* One button, always the rightmost, the same size in every state, so
              swapping it moves nothing (ux_rules §1). Idle: green Send. While a
              turn runs: Stop on an empty input, a blue Send (into the turn or
              its queue) while there is text. Esc Esc stops the turn in either,
              except while a queued message is edited, where Esc leaves the edit.
              With the mic shown, an empty idle draft has no Send (`showSend`):
              the mic is then the rightmost, and Send appears beside it with
              the first character. */}
          {/* Voice input, left of Send: the transcript is appended to the
              draft, never sent by itself; a headphone double click sends it.
              Its errors are toasts: often heard, not watched, from the headphones.
              Keyed by the draft, so a chat switch unmounts it: a recording is
              discarded, and a transcription in flight lands in the old draft
              and is never sent from the new chat. */}
          <VoiceInputButton key={draftKey} onText={appendDictation} onError={showVoiceError} onSend={sendFromHeadphones} composerRef={textareaRef} dictation={dictationTarget} controllerChatId={controllerVoice && chatId ? chatId : undefined} />
          {/* Separate keys, so focus never passes from Send to Stop on one node;
              a click on Send hands focus back to the input instead. */}
          {showStop ? (
            <button
              key="stop"
              onClick={() => { if (Date.now() - sendClickedAt.current >= STOP_CLICK_GRACE_MS) handleCancel() }}
              aria-label="Stop"
              title="Stop (Esc Esc)"
              className="p-1.5 rounded-lg bg-[var(--color-danger)] hover:opacity-80 text-white transition-opacity"
            >
              <Square size={16} />
            </button>
          ) : sendShown && (
            <button
              key="send"
              onClick={() => {
                sendClickedAt.current = Date.now()
                textareaRef.current?.focus()
                // Mid-dictation: stop, and send once the last words land.
                if (liveDictation) liveDictation.controls.send()
                else void handleSend()
              }}
              aria-label={editingId ? 'Save' : sendLabel ?? 'Send'}
              aria-describedby={!editingId ? (vaultOtherChat ? vaultOtherChatId : readiness.text ? readinessReasonId : undefined) : undefined}
              title={editingId ? 'Save queued message' : (held ? sendHold : null) ?? (vaultOtherChat ? vaultOtherChat.title : null) ?? (readiness.refusal ? readiness.title : null) ?? (isStreaming ? 'Send a follow-up · Esc Esc to stop' : sendLabel)}
              disabled={sendDisabled}
              className={`p-1.5 rounded-lg ${isStreaming ? 'bg-[var(--color-send-queued)]' : 'bg-[var(--color-success)]'} hover:opacity-80 text-white
                disabled:opacity-20 disabled:cursor-not-allowed transition-opacity`}
            >
              {editingId ? <Check size={16} /> : <SendHorizontal size={16} />}
            </button>
          )}
        </div>
      </div>

    </div>
  )
})
