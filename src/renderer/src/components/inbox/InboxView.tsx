import { useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, Inbox as InboxIcon, Loader2, MessageSquare } from 'lucide-react'
import { useQueryClient } from '@tanstack/react-query'
import { useAgents } from '../../hooks/useAgents'
import { describeUnreadable, INBOX_QUERY_KEY, inboxWaitingCount, useAnswerAsk, useInboxList, useInboxReadCount } from '../../hooks/useInbox'
import { useRelativeNow } from '../../hooks/useRelativeNow'
import { navigate, useUIStore } from '../../stores/ui.store'
import { useChatStore } from '../../stores/chat.store'
import { useOpenTask } from '../../hooks/useTasks'
import { formatRelativeFromDate } from '../../utils/cinnaTime'
import { unwrapIpcError } from '../../utils/ipcError'
import { AnswerDeliveryError } from '../../utils/answerError'
import { PermissionRequestBlock } from '../chat/PermissionRequestBlock'
import { AskUserQuestionBlock } from '../chat/AskUserQuestionBlock'
import { DispatchGateCard, DispatchPausedCard } from './InboxDispatchCards'
import { UpdateAvailableCard } from './InboxUpdateCard'
import { SkillDisconnectedCard } from './InboxDisconnectedCard'
import { GithubNeedCard } from './InboxGithubCard'
import { CredentialsLockedCard } from './InboxCredentialsLockCard'
import { ASK_NO_LONGER_WAITING, disconnectedKey } from '../../../../shared/inbox'
import { describeQuestionAnswers } from '../../../../shared/localAgentRequests'
import { MESSAGE_APPROVAL_PREFIX } from '../../../../shared/messages'
import { MessageApprovalForRequest } from '../messages/MessageApprovalCard'
import { InboxUserMessageCard } from './InboxUserMessageCard'
import { InboxMessagesHistory } from './InboxMessagesHistory'
import { useMessagesSupport } from '../../hooks/useMessages'
import type { MessageDraft, UserMessage } from '../../../../shared/messages'
import { MessageDraftCard } from '../messages/MessageDraftCard'
import type {
  CredentialsLockedInboxItem,
  GithubNeedInboxItem,
  InboxAnswerCode,
  InboxEntry,
  InboxQueuedFor,
  SkillDisconnectedInboxItem,
  TaskDispatchInboxItem,
  UpdateAvailableInboxItem
} from '../../../../shared/inbox'

/**
 * One row of the list: an ask, one of the task dispatcher's cards (an
 * approval of outside content, a paused queue), an agent with an update
 * available, a catalog skill that is disconnected, or a GitHub need a run
 * with no chat hit, or a scheduled run whose credentials stayed locked. All
 * kinds share the order and the retention.
 */
type InboxRowItem =
  | { key: string; at: Date; ask: InboxEntry; dispatch?: undefined; update?: undefined; disconnected?: undefined; github?: undefined; locked?: undefined; message?: undefined; draft?: undefined }
  | { key: string; at: Date; ask?: undefined; dispatch: TaskDispatchInboxItem; update?: undefined; disconnected?: undefined; github?: undefined; locked?: undefined; message?: undefined; draft?: undefined }
  | { key: string; at: Date; ask?: undefined; dispatch?: undefined; update: UpdateAvailableInboxItem; disconnected?: undefined; github?: undefined; locked?: undefined; message?: undefined; draft?: undefined }
  | { key: string; at: Date; ask?: undefined; dispatch?: undefined; update?: undefined; disconnected: SkillDisconnectedInboxItem; github?: undefined; locked?: undefined; message?: undefined; draft?: undefined }
  | { key: string; at: Date; ask?: undefined; dispatch?: undefined; update?: undefined; disconnected?: undefined; github: GithubNeedInboxItem; locked?: undefined; message?: undefined; draft?: undefined }
  | { key: string; at: Date; ask?: undefined; dispatch?: undefined; update?: undefined; disconnected?: undefined; github?: undefined; locked: CredentialsLockedInboxItem; message?: undefined; draft?: undefined }
  | { key: string; at: Date; ask?: undefined; dispatch?: undefined; update?: undefined; disconnected?: undefined; github?: undefined; locked?: undefined; message: UserMessage; draft?: undefined }
  | { key: string; at: Date; ask?: undefined; dispatch?: undefined; update?: undefined; disconnected?: undefined; github?: undefined; locked?: undefined; message?: undefined; draft: MessageDraft }

function dispatchKey(item: TaskDispatchInboxItem): string {
  return item.kind === 'dispatch_gate' ? `gate:${item.gateId}` : `paused:${item.agentId}:${item.pausedAt.getTime()}`
}

function rowsOf(
  entries: readonly InboxEntry[],
  dispatch: readonly TaskDispatchInboxItem[],
  updates: readonly UpdateAvailableInboxItem[] = [],
  disconnected: readonly SkillDisconnectedInboxItem[] = [],
  github: readonly GithubNeedInboxItem[] = [],
  locked: readonly CredentialsLockedInboxItem[] = [],
  messages: readonly UserMessage[] = [],
  drafts: readonly MessageDraft[] = []
): InboxRowItem[] {
  return [
    ...entries.map((ask): InboxRowItem => ({ key: ask.requestId, at: ask.createdAt, ask })),
    ...dispatch.map((item): InboxRowItem => ({
      key: dispatchKey(item),
      at: item.kind === 'dispatch_gate' ? item.createdAt : item.pausedAt,
      dispatch: item
    })),
    // One card per agent (and skill) and version: a newer version is a new card, so a
    // retained "Updated." card never stands in for the next one.
    ...updates.map((item): InboxRowItem => ({
      // A skill's card is one per agent *and* skill.
      key: `update:${item.agentId}:${item.target === 'skill' ? `skill:${item.skillName}:` : ''}${item.version ?? item.changedAt?.getTime() ?? ''}`,
      at: item.changedAt ?? new Date(0),
      update: item
    })),
    // One card per agent and pin: a pin disconnected again after a reconnect is the same key, and a new mount.
    ...disconnected.map((item): InboxRowItem => ({
      key: `disconnected:${disconnectedKey(item.agentId, item.packageUuid, item.revision)}`,
      at: new Date(0),
      disconnected: item
    })),
    // One card per need, as main dedupes them: one for the sign-in, one per owner for an install.
    ...github.map((item): InboxRowItem => ({ key: `github:${item.need.key}`, at: new Date(0), github: item })),
    // One card per failed run main recorded (the newest per agent and schedule).
    ...locked.map((item): InboxRowItem => ({ key: `credentials-locked:${item.id}`, at: new Date(item.at), locked: item })),
    // One card per message someone sent that waits (received, not handled, not archived).
    ...messages.map((item): InboxRowItem => ({ key: `message:${item.id}`, at: new Date(item.createdAt), message: item })),
    // One card per draft an agent or the CLI prepared on core that waits on Send (step 2).
    ...drafts.map((item): InboxRowItem => ({ key: `draft:${item.id}`, at: new Date(item.createdAt), draft: item }))
  ]
}

/**
 * The inbox — one flat list of every ask waiting on a human, newest first.
 *
 * ## It renders the transcript's own blocks, not copies of them
 *
 * A permission ask and a question look the same here as they do in the chat
 * they came from, because they *are* the same components: an ask has one
 * rendering, and a second one would be a second place for "Always allow" to
 * mean something slightly different. The row around them supplies what the
 * transcript gets from context — which task this is, which agent is asking,
 * and the way back to the work (the task page, never the chat — see the row).
 *
 * ## A row the user has acted on never leaves while they are looking at it
 *
 * The list re-reads itself every few seconds, and answering an ask removes it
 * from the next read. Letting that removal happen would pull the row out from
 * under the outcome the user is still reading and jump everything below it
 * (`ux_rules.md` §1). So an entry that has been answered *here* is retained for
 * as long as this view is mounted, showing what it settled as; leaving the
 * inbox and coming back is what clears it, and so does opening the Messages
 * history. An archived message is the exception: it leaves at once, its Undo
 * on the toast.
 *
 * Rows that leave for any other reason — answered in the transcript, expired
 * with the turn that raised them — do disappear on the next read. Nothing the
 * user is pointing at moves, because nothing they did caused it.
 *
 * ## The order is fixed when a row first appears, not on every read
 *
 * Newest first is how the list is *built*; it is not a sort re-applied every
 * five seconds. Two job runs can be in flight at once, and an ask arriving
 * while the user's pointer is already on **Deny** would otherwise be inserted
 * above that row and push it — and its two neighbouring buttons — down a whole
 * card. The click would then land on a permission nobody read (`ux_rules.md`
 * §1, which is explicit that nothing may be inserted above a control the user
 * is about to press). So an arrival joins at the **end**, where it can move
 * nothing, and the order a row was first seen in holds for the life of the
 * mount.
 *
 * No grouping, no filters, no board. One list, and the oldest thing in it is
 * the one that has been waiting longest.
 */
/**
 * The refusals that end an ask rather than bounce an answer off it.
 *
 * All five codes are failures; only one of them leaves anything to press again.
 * A `malformed` answer is the row's own fault and retrying is the right
 * response, so it keeps its controls and shows the reason beside them
 * (`ux_rules.md` §6). The other four say the ask is gone — the turn died, the
 * park timed out, somebody answered it in the transcript — and a card that
 * stays amber with three live buttons under "This request is no longer waiting
 * for an answer." is offering a decision that cannot be made.
 */
const SETTLED_REFUSALS: readonly InboxAnswerCode[] = [
  'no_longer_waiting',
  'already_answered',
  'not_here',
  'not_owned'
]

export function InboxView(): React.JSX.Element {
  const { data, isLoading, isError, isSuccess, isFetching, refetch } = useInboxList()
  const revealGateId = useUIStore((s) => s.revealInboxGateId)
  const setRevealGateId = useUIStore((s) => s.setRevealInboxGateId)
  /*
   * Run next asked to show an approval that a settled read does not hold (it
   * was answered or replaced on the way): let the intent go, so it cannot
   * mark a card that arrives much later. Only once no read is in flight, since
   * Run next re-reads the Inbox as it opens it.
   */
  useEffect(() => {
    if (!revealGateId || !isSuccess || isFetching) return
    const present = (data?.dispatch ?? []).some((item) => item.kind === 'dispatch_gate' && item.gateId === revealGateId)
    if (!present) setRevealGateId(null)
  }, [revealGateId, isSuccess, isFetching, data, setRevealGateId])
  const { data: agents, isPending: agentsPending } = useAgents()
  const now = useRelativeNow()
  const [retained, setRetained] = useState<InboxRowItem[]>([])
  /** The Messages history instead of the list; offered only while the profile's core carries messages. */
  const messagesSupported = useMessagesSupport().supported
  const [historyOn, setHistoryOn] = useState(false)
  const showHistory = historyOn && messagesSupported
  /**
   * The render order, by request id, in the order each row was first seen.
   *
   * Written from inside the memo rather than from an effect, so a row renders
   * on the pass it arrives in instead of one frame later — appending an id that
   * is already there is a no-op, which is what makes that safe to repeat under
   * a double-invoked render.
   */
  const order = useRef<string[]>([])

  const entries = useMemo(() => {
    const byId = new Map<string, InboxRowItem>()
    for (const row of retained) byId.set(row.key, row)
    for (const row of rowsOf(data?.entries ?? [], data?.dispatch ?? [], data?.updates ?? [], data?.disconnected ?? [], data?.github ?? [], data?.credentialsLocked ?? [], data?.userMessages ?? [], data?.drafts ?? [])) {
      byId.set(row.key, row)
    }
    const known = new Set(order.current)
    const fresh = [...byId.values()]
      .filter((row) => !known.has(row.key))
      .sort((a, b) => b.at.getTime() - a.at.getTime())
    if (fresh.length > 0) order.current = [...order.current, ...fresh.map((row) => row.key)]
    return order.current
      .map((id) => byId.get(id))
      .filter((row): row is InboxRowItem => row !== undefined)
  }, [data, retained])

  /**
   * Who is asking, or nothing at all.
   *
   * **"An agent" means the agent is gone, so it must not also mean "the list
   * has not loaded yet".** The agents query is in flight on every cold open of
   * this view, and falling back to that phrase in the meantime put it on every
   * row for the first moment of every load — teaching the reader that the one
   * sentence reserved for a deleted agent is what loading looks like. While the
   * list is pending the segment is simply absent and the row reads as its time.
   */
  const agentLabel = (agentId: string | null): string | null => {
    if (!agentId || agentsPending) return null
    return (agents ?? []).find((a) => a.id === agentId)?.name ?? 'An agent'
  }

  /** What is still waiting — the number the sidebar badge shows. */
  const waiting = inboxWaitingCount(data)
  /**
   * What this read could not reach, in the one sentence both surfaces use.
   *
   * Null on a rejected query as well as on a complete one: `data` is then the
   * *previous* read, and repeating an old service failure beside "could not be
   * refreshed" would report two problems where there is one.
   */
  const unreadable = isError ? null : describeUnreadable(data?.unreadable ?? [])

  const retain = (row: InboxRowItem): void => {
    setRetained((prev) =>
      prev.some((e) => e.key === row.key) ? prev : [...prev, row]
    )
  }

  const release = (row: InboxRowItem): void => {
    setRetained((prev) => prev.filter((e) => e.key !== row.key))
  }

  return (
    /*
      The asks, and only the asks: what is waiting on the user. The recent
      tasks that used to sit under them are the Tasks view's **Recent**
      grouping now — all the work belongs there, and this screen is what needs
      an answer.
    */
    <div className="flex-1 overflow-y-auto pt-[var(--topbar-h)]">
      <div data-sidebar-band-limit className="w-full max-w-2xl mx-auto px-6 py-6 space-y-4">
        <header className="flex items-center gap-2">
          <h1 className="text-base font-semibold text-[var(--color-text)]">Inbox</h1>
          {/*
            Beside the title rather than under it: a count is not a description
            of the word above it (`ux_rules.md` §7).

            **`data`, not `entries`.** A retained row is still rendered and no
            longer waiting, so counting what is on screen would read "2 waiting"
            beside a sidebar badge reading 1 — with the wrong number attached to
            the word that claims to explain it.
          */}
          {isSuccess && waiting > 0 && (
            <span className="text-[11px] text-[var(--color-text-muted)]">{waiting} waiting</span>
          )}
          {/*
            At the far end of the title's line, where appearing (only while the
            core carries messages) moves nothing. Styled as the agent header's
            secondary buttons; the negative margin keeps the line no taller
            than the title, so the list below does not shift when it appears.
          */}
          {messagesSupported && (
            <button
              type="button"
              data-testid="inbox-messages-toggle"
              aria-pressed={showHistory}
              title={showHistory ? 'Back to what is waiting' : 'Messages handled, archived and sent'}
              onClick={() => {
                // Opening the history is leaving the list: what was kept for being
                // acted on here goes, so coming back shows only what still waits.
                if (!historyOn) setRetained([])
                setHistoryOn(!historyOn)
              }}
              className={`ambient-button -my-1 ml-auto flex items-center gap-1.5 rounded-md border border-[var(--color-border)] px-3 py-1.5 text-xs font-medium text-[var(--color-text)] transition-colors hover:bg-[var(--color-bg-hover)] ${
                showHistory ? 'bg-[var(--color-bg-hover)]' : ''
              }`}
            >
              <MessageSquare size={13} aria-hidden="true" />
              Messages
            </button>
          )}
        </header>

        {showHistory ? (
          <InboxMessagesHistory now={now} />
        ) : isLoading && !data ? (
          <div className="flex items-center justify-center py-12 text-xs text-[var(--color-text-muted)]">
            <Loader2 size={14} className="animate-spin mr-2" />
            Loading…
          </div>
        ) : (isError || unreadable) && entries.length === 0 ? (
          /*
            **Not the empty state.** A read that failed and a profile with
            nothing waiting are the same shape here — no rows — and telling
            someone whose agent is parked that nothing is waiting on them is the
            silent failure `ux_rules.md` §6 calls the worst outcome.

            A read that *succeeded* with nothing local while a service could
            not be reached is the same trap one step smaller: the read worked,
            so nothing above says anything is wrong, and "Nothing is waiting on
            you." would be a claim about a system this app did not manage to
            ask. Same block, one weaker sentence.
          */
          <div className="flex flex-col items-center justify-center gap-2 py-16 text-center">
            <AlertTriangle size={24} className="text-[var(--color-warning)] opacity-70" />
            <div className="text-sm text-[var(--color-text-secondary)]">
              {isError ? 'The inbox could not be read.' : 'Part of the inbox could not be read.'}
            </div>
            <div className="text-xs text-[var(--color-text-muted)]">
              Anything waiting is still waiting — this is the list, not the requests.
            </div>
            <RetryButton onRetry={() => void refetch()} />
          </div>
        ) : entries.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 py-16 text-center">
            <InboxIcon size={24} className="text-[var(--color-text-muted)] opacity-50" />
            <div className="text-sm text-[var(--color-text-muted)]">
              Nothing is waiting on you.
            </div>
            <div className="text-xs text-[var(--color-text-muted)] opacity-80">
              An agent that stops to ask something will show up here, whether or not its
              chat is open.
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            {entries.map((row) =>
              row.ask ? (
                <InboxRow
                  key={row.key}
                  entry={row.ask}
                  agentLabel={agentLabel(row.ask.agentId)}
                  now={now}
                  onActed={() => retain(row)}
                />
              ) : row.update ? (
                <UpdateAvailableCard key={row.key} item={row.update} onActed={() => retain(row)} />
              ) : row.disconnected ? (
                <SkillDisconnectedCard key={row.key} item={row.disconnected} onActed={() => retain(row)} />
              ) : row.github ? (
                <GithubNeedCard key={row.key} item={row.github} onActed={() => retain(row)} />
              ) : row.locked ? (
                <CredentialsLockedCard key={row.key} item={row.locked} onActed={() => retain(row)} />
              ) : row.message ? (
                <InboxUserMessageCard key={row.key} message={row.message} now={now} onActed={() => retain(row)} onRemoved={() => release(row)} />
              ) : row.draft ? (
                <InboxDraftRow key={row.key} draft={row.draft} now={now} onActed={() => retain(row)} />
              ) : row.dispatch.kind === 'dispatch_gate' ? (
                <DispatchGateCard
                  key={row.key}
                  item={row.dispatch}
                  agentLabel={agentLabel(row.dispatch.agentId)}
                  now={now}
                  onActed={() => retain(row)}
                />
              ) : (
                <DispatchPausedCard
                  key={row.key}
                  item={row.dispatch}
                  agentLabel={agentLabel(row.dispatch.agentId)}
                  now={now}
                  onActed={() => retain(row)}
                />
              )
            )}
            {/*
              Under the list, never over it: a refresh can fail at any moment,
              including while the pointer is on a row's buttons, and a line that
              appeared above them would move them (`ux_rules.md` §1). The rows
              above are the last good read and are still answerable — the ask
              lives in the main process, not in this list.

              One line, never two: a rejected refresh and an unreadable service
              are the same slot, because the second is what the first hides.
            */}
            {(isError || unreadable) && (
              <div className="flex items-center gap-2 pt-1 text-[11px] text-[var(--color-text-muted)]">
                <AlertTriangle size={12} className="text-[var(--color-warning)] shrink-0" />
                <span>
                  {isError
                    ? 'Showing the last read — the inbox could not be refreshed.'
                    : `${unreadable} — some requests may be missing.`}
                </span>
                <RetryButton onRetry={() => void refetch()} />
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

/**
 * A draft waiting on Send (user messages step 2): the same article shell as an ask (title, "source · time", a link back), around the draft's own card. Retained
 * once acted on, like every row, so its settled line stays in place.
 */
function InboxDraftRow({ draft, now, onActed }: { draft: MessageDraft; now: Date; onActed: () => void }): React.JSX.Element {
  const article = useRef<HTMLElement>(null)
  const setActiveChatId = useChatStore((s) => s.setActiveChatId)
  const setActiveView = useUIStore((s) => s.setActiveView)
  /** The row's height when Send or Don't send was pressed, held as a floor so the rows below stay put (`ux_rules.md` §1, as `InboxRow`). */
  const [floor, setFloor] = useState<number | null>(null)
  return (
    <article
      ref={article}
      data-testid="inbox-draft-row"
      data-draft-id={draft.id}
      style={floor === null ? undefined : { minHeight: floor }}
      className="rounded-lg border border-[var(--color-border)] bg-[var(--color-bg-secondary)]/40 px-3 py-2.5"
    >
      <div className="min-w-0 mb-2 flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="text-[13px] font-medium text-[var(--color-text)] truncate">Message to approve</div>
          <div className="text-[11px] text-[var(--color-text-muted)] truncate">
            {[draft.sourceLabel, formatRelativeFromDate(new Date(draft.createdAt), now)].join(' · ')}
          </div>
        </div>
        {draft.chatId && (
          <button
            type="button"
            data-testid="inbox-draft-open-chat"
            onClick={() => {
              const chatId = draft.chatId
              if (!chatId) return
              navigate(() => {
                setActiveChatId(chatId)
                setActiveView('chat')
              })
            }}
            className="shrink-0 text-[11px] font-medium text-[var(--color-accent)] hover:text-[var(--color-accent-hover)] transition-colors"
          >
            Open the chat
          </button>
        )}
      </div>
      <MessageDraftCard
        draftId={draft.id}
        heading="Message to send"
        fill
        onActed={() => {
          // Before the card settles, so the footprint kept is the one the user clicked in.
          const height = article.current?.getBoundingClientRect().height
          if (height) setFloor(height)
          onActed()
        }}
      />
    </article>
  )
}

/**
 * The one control a failed read offers. Accent, because a muted text button
 * beside muted prose is not a control anybody finds (`ux_rules.md` §11).
 */
function RetryButton({ onRetry }: { onRetry: () => void }): React.JSX.Element {
  return (
    <button
      type="button"
      onClick={onRetry}
      className="text-[11px] font-medium text-[var(--color-accent)] hover:text-[var(--color-accent-hover)] transition-colors"
    >
      Try again
    </button>
  )
}

/** One waiting ask: who is asking about what, and the ask itself. */
function InboxRow({
  entry,
  agentLabel,
  now,
  onActed
}: {
  entry: InboxEntry
  /** Who is asking, already resolved — null while unknown, never a placeholder. */
  agentLabel: string | null
  now: Date
  onActed: (entry: InboxEntry) => void
}): React.JSX.Element {
  const answer = useAnswerAsk()
  const queryClient = useQueryClient()
  const openTask = useOpenTask()
  const card = useRef<HTMLElement>(null)
  /**
   * The card's height at the moment it was answered, held as a floor.
   *
   * A settling ask is genuinely shorter than a waiting one — three buttons
   * become one line — so without this, answering the first of two rows pulls
   * the second one up by about the height of a button, and the pointer that
   * just clicked *Allow once* is left over the next row's controls
   * (`ux_rules.md` §1). The space was already the user's; keeping it costs
   * nothing and is what the rule means by reserving it.
   *
   * It does not stop a *refusal* from making the card taller — the reason has
   * to render somewhere, and rule 6 puts it beside the control that produced
   * it. Growth pushes the rows below down rather than sliding them under the
   * pointer, which is the direction that does not mis-click.
   */
  const [floor, setFloor] = useState<number | null>(null)
  // Only the question block needs telling: `PermissionRequestBlock` keeps its
  // own record of what it answered, and a question's block is handed one. Both
  // halves matter — without this the row would keep offering Answer, whose only
  // remaining outcome is "already answered", and would show nothing about what
  // the user chose a moment ago.
  const [settledAs, setSettledAs] = useState<string | null>(null)
  /**
   * An answer main stored for the task's queue (`result.queued`), shown as
   * waiting only until the first Inbox read that lands after main answered.
   * Main stored it before answering, so that read already says what became
   * of it: `entry.queuedAnswer` while it waits, or a send error and the
   * question again — the same error as last time included.
   */
  const reads = useInboxReadCount()
  const [queuedHere, setQueuedHere] = useState<{ text: string; reads: number } | null>(null)
  /**
   * Deliver, and keep the row whatever happens.
   *
   * Retained **before** the await rather than after it: a refusal rejects, and
   * a `return` after the throw would never run — leaving the one row whose
   * outcome the user most needs to read as the one row free to vanish under
   * them at the next poll.
   */
  const deliver = async (payload: {
    requestId: string
    reply?: 'once' | 'always' | 'reject'
    answers?: string[][]
  }): Promise<{ remembered?: boolean }> => {
    // Before the await, so the footprint frozen is the one the user clicked in.
    // `getBoundingClientRect` rather than `offsetHeight`: the latter rounds to
    // an integer, which left the rows below free to move by the fraction it
    // dropped. Zero means no layout to freeze (jsdom, an unmounted ref).
    const height = card.current?.getBoundingClientRect().height
    if (height) setFloor(height)
    onActed(entry)
    let result: Awaited<ReturnType<typeof answer>>
    try {
      result = await answer(payload)
    } catch (err) {
      // A failure *below* `inbox:answer` — not a refusal it returns as data —
      // arrives wrapped in Electron's own prose, and is the one case where the
      // ask may well still be live. Re-thrown so the block that raised it shows
      // the reason beside the control and keeps that control (§6).
      throw new Error(unwrapIpcError(err, 'That answer could not be delivered.'))
    }
    if (result.ok && result.queued && payload.answers) {
      // Stored, not sent: the card says when it goes, in main's words once
      // the next read lands (the same join main stores).
      setQueuedHere({
        text: payload.answers.map((answers) => answers.join(', ')).join('\n'),
        reads: result.readsAtAnswer
      })
      return {}
    }
    if (result.ok) {
      // The runner's own sentence, from the shared helper that writes the
      // transcript's copy of it — so the two cannot drift into two spellings
      // of one decision. A permission needs none: its block keeps its own
      // record, and handing it one would overwrite "Allowed once."
      if (payload.answers) setSettledAs(describeQuestionAnswers(payload.answers))
      return { remembered: result.remembered }
    }
    if (result.code && SETTLED_REFUSALS.includes(result.code)) {
      // **Resolved, not thrown, and that is the whole point.** The sentence
      // becomes the block's `decision`, which is the slot the runner already
      // writes "No answer — the request expired." into — so the card settles
      // into the same read-only shape a dead ask has in the transcript, rather
      // than staying amber with three buttons that cannot work.
      setSettledAs(result.reason ?? ASK_NO_LONGER_WAITING)
      return {}
    }
    throw new AnswerDeliveryError(result)
  }

  return (
    <article
      ref={card}
      style={floor === null ? undefined : { minHeight: floor }}
      className="rounded-lg border border-[var(--color-border)] bg-[var(--color-bg-secondary)]/40 px-3 py-2.5"
    >
      {/*
        **The way back is the task, never the conversation.** There is nothing
        in the transcript to open: the assistant message carrying the ask is
        persisted only once the turn's `run()` resolves
        (`a2aStreamingService.streamToAgent`), and a parked ask is by definition
        a turn that has not — so the chat holds the job's prompt and nothing
        else, over a sidebar that does not list a job-spawned chat at all. A
        control that lands on a screen missing the very thing it was pressed
        from is the silent failure of `ux_rules.md` §6.

        The task page is the screen that *does* have it: what the work is, where
        it stands, and the conversation as its own labelled action once there is
        something in it. It is a text action in the accent colour rather than a
        clickable title, because a control the colour of the prose beside it is
        not a control anybody finds (§11).
      */}
      <div className="min-w-0 mb-2 flex items-start justify-between gap-3">
        <div className="min-w-0">
          {/*
            13px, the size of the ask's own headline below it. At `text-xs` the
            card's subject was set smaller than its body — one scale per surface
            (`ux_rules.md` §12), and here the block inside is what sets it.
          */}
          <div
            className="text-[13px] font-medium text-[var(--color-text)] truncate"
            title={entry.taskTitle}
          >
            {entry.taskTitle}
          </div>
          <div className="text-[11px] text-[var(--color-text-muted)] truncate">
            {[agentLabel, formatRelativeFromDate(entry.createdAt, now)]
              .filter(Boolean)
              .join(' · ')}
          </div>
        </div>
        <button
          type="button"
          onClick={() => openTask(entry.taskId)}
          className="shrink-0 text-[11px] font-medium text-[var(--color-accent)] hover:text-[var(--color-accent-hover)] transition-colors"
        >
          Open the task
        </button>
      </div>
      <AskBody
        entry={entry}
        settledAs={settledAs}
        onMessageAnswered={(sentence) => {
          // Answered on the card itself (not through `inbox:answer`): kept, with what it settled as.
          onActed(entry)
          setSettledAs(sentence)
          // Main closed the ask: the badge reads it now rather than at the next poll.
          void queryClient.invalidateQueries({ queryKey: INBOX_QUERY_KEY })
        }}
        queuedAnswer={entry.queuedAnswer ??
          (queuedHere && reads <= queuedHere.reads ? queuedHere.text : null)}
        onDeliver={deliver}
      />
    </article>
  )
}

/**
 * When the queue sends a stored answer: once the agent's running task
 * finishes (Manual and One at a time), or once it has room under N (Up to N).
 * Before main's first read after the answer, the agent is not known yet.
 */
export function queuedWhen(queue: InboxQueuedFor | undefined): string {
  if (!queue) return 'Sends when the agent’s queue has room.'
  return queue.maxRuns === null
    ? `Sends when ${queue.agentName}’s running task finishes.`
    : `Sends when ${queue.agentName} has room in its queue.`
}

/** The ask itself, in whichever block the transcript would have used. */
function AskBody({
  entry,
  settledAs,
  queuedAnswer,
  onDeliver,
  onMessageAnswered
}: {
  entry: InboxEntry
  /** A `msg_` card was sent, cancelled or failed for good from the Inbox: its sentence. */
  onMessageAnswered?: (sentence: string) => void
  /** The answer waiting for the task's queue to send it, or null. */
  queuedAnswer: string | null
  /**
   * What this row settled as, once it has been answered from here — the record
   * to show, and the fact that there is no address left to answer again.
   */
  settledAs: string | null
  onDeliver: (payload: {
    requestId: string
    reply?: 'once' | 'always' | 'reject'
    answers?: string[][]
  }) => Promise<{ remembered?: boolean }>
}): React.JSX.Element {
  const request = entry.request
  if (request.kind === 'permission') {
    return (
      <PermissionRequestBlock
        request={{
          action: request.action,
          resources: request.resources,
          // OpenCode's `save[]`, which the block documents as deliberately
          // unread: the grant it offers is derived from the resources above and
          // written into the agent's own folder. It is not carried on an
          // `InputRequest` and nothing here needs to invent one.
          savable: [],
          callId: request.callId,
          ...(request.allowRemember === false ? { allowRemember: false } : {}),
          ...(request.rememberScope === 'chat' ? { rememberScope: 'chat' as const } : {}),
          ...(request.toolInput ? { toolInput: request.toolInput } : {})
        }}
        requestId={entry.requestId}
        // False only once this row has settled — a live ask is always
        // answerable, and a permission the user answered is settled by the
        // block's own state rather than by anything here.
        interactive={settledAs === null}
        decision={settledAs ?? undefined}
        onAnswer={(requestId, reply) => onDeliver({ requestId, reply })}
      />
    )
  }
  // An agent's `messages_send`: the same card as in its transcript (Send / Edit / Cancel), while it waits.
  if (request.kind === 'question' && settledAs === null && entry.requestId.startsWith(MESSAGE_APPROVAL_PREFIX)) {
    return (
      <MessageApprovalForRequest
        requestId={entry.requestId}
        fallback={<AskUserQuestionBlock questions={request.questions} interactive={false} chatId={entry.chatId} />}
        onAnswered={onMessageAnswered}
      />
    )
  }
  if (request.kind === 'question' || (request.kind === 'auth' && entry.resume === 'next_message')) {
    const questions = request.kind === 'question' ? request.questions : [{
      question: `${request.message} Reply when you are ready to continue.`, multiSelect: false, options: []
    }]
    if (queuedAnswer !== null && settledAs === null) {
      // Stored for the task's queue: the question as a record, the answer as
      // given, and when it goes. Nothing to press — it is answered.
      return (
        <div>
          <AskUserQuestionBlock questions={questions} interactive={false} chatId={entry.chatId} />
          <div data-inbox-queued className="mt-2 px-1 text-[12px]">
            <div className="text-[var(--color-text-secondary)] whitespace-pre-wrap break-words">{queuedAnswer}</div>
            <div className="mt-0.5 text-[11px] text-[var(--color-text-muted)]">
              {queuedWhen(entry.queuedFor)}
            </div>
          </div>
        </div>
      )
    }
    return (
      <>
        <AskUserQuestionBlock
          questions={questions}
          // Both delivery modes use the Inbox address. Main either replies to a
          // parked driver or starts the next turn; the modal awaits acceptance.
          interactive={false}
          chatId={entry.chatId}
          liveRequestId={settledAs === null ? entry.requestId : undefined}
          decision={settledAs ?? undefined}
          // The handover gate is the desktop's own question about a brief no
          // agent has been handed yet: it says who is asking, and it drops the
          // free-text option main would refuse (§10, §6).
          askedByDesktop={entry.deliveryOwner === 'handover'}
          onAnswerLocal={(requestId, answers) => onDeliver({ requestId, answers })}
        />
        {/* The queue could not send the last answer: why, under the question it
            can be answered again from (§6). */}
        {entry.queuedError && settledAs === null && (
          <div role="alert" data-inbox-queued-error className="mt-2 px-1 text-[12px] text-[var(--color-danger)]">
            {`Not sent: ${entry.queuedError}`}
          </div>
        )}
      </>
    )
  }
  // Unsupported reply-mode auth/elicitation stays descriptive; next-message
  // auth above has an explicit response path through the question modal.
  return (
    <div className="text-[11px] text-[var(--color-text-muted)]">
      {request.kind === 'auth'
        ? request.message
        : 'This request is answered in the conversation it came from.'}
    </div>
  )
}
