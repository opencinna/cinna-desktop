import { useEffect, useRef, useState } from 'react'
import {
  AlertTriangle,
  Ban,
  BadgeCheck,
  BookOpen,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  Circle,
  CircleSlash,
  Download,
  Globe,
  GraduationCap,
  Hammer,
  KeyRound,
  Library,
  Loader2,
  MessageSquareShare,
  PackageSearch,
  Plug,
  Puzzle,
  RefreshCw,
  Send,
  ShieldCheck,
  SkipForward,
  SquareSlash,
  TerminalSquare,
  Undo2,
  UserPlus,
  Users,
  Webhook,
  X,
  XCircle,
  Zap,
  type LucideIcon
} from 'lucide-react'
import { useChatStore } from '../../stores/chat.store'
import { useUIStore } from '../../stores/ui.store'
import { ambientMeshStyle } from '../ui/ambientMesh'
import { NoticeButton, NoticeSplitButton, StableLabel } from './ComposerNoticePanel'
import { useCapabilityProposalsContext, type CapabilityActionKind, type CapabilityProposalsValue } from '../../hooks/useCapabilityProposals'
import {
  CAPABILITY_ARTICLE_MAX,
  type CapabilityAddType,
  type CapabilityAgentSubKind,
  type CapabilityCardAction,
  type CapabilityKind,
  type CapabilityProposalDto,
  type CapabilityRefusalCode,
  type CapabilitySourceTrust,
  type CapabilityStep,
  type CapabilityProgressStep
} from '../../../../shared/capabilityDiscovery'

/**
 * `capabilities_propose` in the transcript: the agent asks for an addon, and
 * the user decides from what the catalog vouches for (`proposal.item`), never
 * from the agent's own words, which sit on one labelled plain-text line.
 *
 * The proposal is the transcript's (`useCapabilityProposalsOwner` in
 * `MessageStream`), found here by the tool call's id; every write goes
 * through it, so a card that remounts mid-install loses nothing. Chat-chrome
 * scale, the ask-block shell of `BuildBriefCard` while it waits on the user.
 */

const KIND_ICON: Record<CapabilityKind, LucideIcon> = { plugin: Puzzle, skill: GraduationCap, mcp: Plug, knowledge: BookOpen, agent: Bot }
const KIND_WORD: Record<CapabilityKind, string> = { plugin: 'Plugin', skill: 'Skill', mcp: 'MCP server', knowledge: 'Knowledge', agent: 'Agent' }
const ADD_ICON: Record<CapabilityAddType, LucideIcon> = { skill: GraduationCap, command: SquareSlash, agent: Bot, mcp_server: Plug, hooks: Webhook }
const ADD_WORD: Record<CapabilityAddType, string> = { skill: 'Skill', command: 'Command', agent: 'Agent', mcp_server: 'MCP server', hooks: 'Hooks' }
const TRUST: Record<CapabilitySourceTrust, { icon: LucideIcon; text: string }> = {
  admin: { icon: ShieldCheck, text: 'Curated by your administrator' },
  catalog: { icon: Library, text: "Published to this server's skills catalog" },
  public: { icon: Globe, text: 'From a public directory, not reviewed on this server' },
  own: { icon: Bot, text: 'One of your own agents' }
}
const CATALOG_AGENT_TRUST = { icon: Library, text: "Published to this instance's agent catalog" }

export const CAPABILITY_STEP_LABELS: Record<CapabilityStep, string> = {
  wait_turn: "Waiting for the agent's turn to end",
  download: 'Downloading and verifying',
  pin: 'Adding to the agent',
  connectors: 'Starting connectors',
  credentials: 'Preparing credentials',
  link: 'Adding to the agent',
  connect: 'Connecting',
  create_agent: 'Installing the agent'
}

export const CAPABILITY_REFUSAL_TEXT: Record<CapabilityRefusalCode, string> = {
  not_found: 'No longer available from a source you can use.',
  not_allowed: "Not allowed by this server's addon policy.",
  not_runnable: "Can't run on this computer.",
  already_installed: 'Already installed and set up on this agent.',
  conversation_mode: 'Proposals work only in building mode.',
  limit: 'Too many open proposals in this chat.',
  disabled: 'Agent proposals are turned off on this server.'
}

const PENDING_LABEL: Record<string, string> = {
  install: 'Starting install…',
  connect: 'Connecting…',
  use_in_chat: 'Sharing…',
  delegate: 'Delegating…',
  install_agent: 'Installing…',
  dismiss: 'Dismissing…',
  retry: 'Retrying…',
  skip: 'Skipping…',
  undo: 'Removing…'
}

const LINE = 'text-[11px] text-[var(--color-text-secondary)]'
const MUTED = 'text-[var(--color-text-muted)]'

/**
 * Which card a proposal is drawn as (S1). `addon` is the phase-1 card (plugin,
 * skill, MCP; also a proposal with no kind, a refusal before any item). A kind,
 * agent sub-kind or offered action this client does not know is the generic
 * card: the title, the summary and Dismiss, nothing it cannot stand behind.
 */
type CardKind = 'addon' | 'knowledge' | 'agent' | 'generic'

/** The actions a card's primary button can run; `open` is the title, never a button. */
type PrimaryAction = Exclude<CapabilityCardAction, 'open'>
const PRIMARY_ACTIONS: readonly PrimaryAction[] = ['install', 'connect', 'use_in_chat', 'delegate', 'install_agent']
const PRIMARY: Record<PrimaryAction, { label: string; icon: LucideIcon }> = {
  install: { label: 'Install', icon: Download },
  connect: { label: 'Connect', icon: Plug },
  use_in_chat: { label: 'Use in this chat', icon: MessageSquareShare },
  delegate: { label: 'Delegate', icon: Send },
  install_agent: { label: 'Install as new agent', icon: UserPlus }
}

/**
 * The primary button's action: the first non-`open` one the card offers. A
 * phase-1 proposal that lists none (an older main, a stored row) keeps its
 * Install (Connect for an MCP server).
 */
function primaryActionOf(proposal: CapabilityProposalDto): PrimaryAction | null {
  const offered = (proposal.actions ?? []).find((action): action is PrimaryAction => (PRIMARY_ACTIONS as readonly string[]).includes(action))
  if (offered) return offered
  if (proposal.kind === 'mcp') return 'connect'
  if (proposal.kind === null || proposal.kind === 'plugin' || proposal.kind === 'skill') return 'install'
  return null
}

/** An agent proposal's sub-kind: the item's, else what the action that ran implies. */
function agentSubKindOf(proposal: CapabilityProposalDto): CapabilityAgentSubKind | null {
  const sub = proposal.item?.agent?.sub_kind
  if (sub) return sub
  if (proposal.action === 'delegate') return 'own_agent'
  if (proposal.action === 'install_agent') return 'catalog_agent'
  return null
}

function cardKindOf(proposal: CapabilityProposalDto): CardKind {
  const base = ((): CardKind => {
    switch (proposal.kind) {
      case null:
      case 'plugin':
      case 'skill':
      case 'mcp':
        return 'addon'
      case 'knowledge':
        return 'knowledge'
      case 'agent':
        return agentSubKindOf(proposal) === 'discoverable_agent' ? 'generic' : 'agent'
      default:
        return 'generic'
    }
  })()
  if (base !== 'generic' && proposal.state === 'proposed' && primaryActionOf(proposal) === null) return 'generic'
  return base
}

const CARD_NAME: Record<CardKind, string> = { addon: 'Addon proposal', knowledge: 'Knowledge proposal', agent: 'Agent proposal', generic: 'Proposal' }

/** The card's title: the catalog's, never the agent's. */
function titleOf(proposal: CapabilityProposalDto, kind: CardKind = cardKindOf(proposal)): string {
  return proposal.item?.title || CARD_NAME[kind]
}

/** The title opens the item's page in the browser: offered while proposed, the item's page after. */
function opensInBrowser(proposal: CapabilityProposalDto): boolean {
  if (proposal.state === 'proposed') return (proposal.actions ?? []).includes('open')
  return !!proposal.item?.web_url
}

/** Final states drawn as one line, with their details behind a chevron. */
function isCollapsed(proposal: CapabilityProposalDto): boolean {
  if (proposal.state === 'ready') return !(proposal.auto && proposal.canUndo)
  if (proposal.state === 'refused') return proposal.refusal?.code !== 'conversation_mode'
  return proposal.state === 'dismissed' || proposal.state === 'undone'
}

/** A block that waits on the user wears the ask tone. */
function asksUser(proposal: CapabilityProposalDto): boolean {
  return proposal.state === 'proposed' || proposal.state === 'needs_signin' || proposal.state === 'failed'
}

const isInstall = (action: CapabilityActionKind | null): boolean =>
  action === 'install' || action === 'install-agent' || action === 'install-user'

export function CapabilityCard({ toolCallId }: { toolCallId: string }): React.JSX.Element {
  const ctx = useCapabilityProposalsContext()
  const streaming = useChatStore((s) => s.isStreaming && s.activeChatId === ctx?.chatId)
  // The transcript's source mounts with the first call: until it answers there is nothing to match yet.
  if (!ctx) return <CapabilitySkeleton />
  const proposal = ctx.proposals?.find((entry) => entry.toolCallId === toolCallId) ?? null
  if (proposal) return <ProposalCard proposal={proposal} ctx={ctx} />
  if (ctx.failed) return <CapabilityLoadError onRetry={ctx.refetch} />
  if (!ctx.loaded || streaming) return <CapabilitySkeleton />
  return <CapabilityNotRecorded />
}

function CapabilitySkeleton(): React.JSX.Element {
  return (
    <div role="group" aria-label="Addon proposal" aria-busy="true" data-capability-card="matching"
      className="max-w-lg space-y-1.5 rounded-lg border border-[var(--color-border)] px-3.5 py-3">
      <div className="h-3 w-40 animate-pulse rounded bg-[var(--color-bg-tertiary)] motion-reduce:animate-none" />
      <div className="h-2.5 w-64 animate-pulse rounded bg-[var(--color-bg-tertiary)] motion-reduce:animate-none" />
    </div>
  )
}

function CapabilityLoadError({ onRetry }: { onRetry: () => void }): React.JSX.Element {
  return (
    <div data-capability-card="error" className={`flex max-w-lg items-center gap-2 ${LINE}`}>
      <PackageSearch size={12} className={`shrink-0 ${MUTED}`} aria-hidden="true" />
      <span className="min-w-0 flex-1">Addon proposal · Couldn’t load this proposal.</span>
      <NoticeButton onClick={onRetry}><RefreshCw size={12} aria-hidden="true" />Retry</NoticeButton>
    </div>
  )
}

/**
 * A propose call with no proposal behind it. Shows no tool input at all: the
 * default tool block renders input strings as Markdown, and the agent's
 * `reason` must never be.
 */
export function CapabilityNotRecorded(): React.JSX.Element {
  return (
    <div data-capability-card="not-recorded" className={`flex max-w-lg items-center gap-1.5 ${LINE}`}>
      <PackageSearch size={12} className={`shrink-0 ${MUTED}`} aria-hidden="true" />
      <span>Addon proposal</span>
      <span className={MUTED}>· Not recorded — there is nothing to act on.</span>
    </div>
  )
}

/** A propose call the tool refused as invalid: one line, no input. */
export function CapabilityToolErrorRow(): React.JSX.Element {
  return (
    <div data-capability-card="invalid" className={`flex max-w-lg items-center gap-1.5 ${LINE}`}>
      <PackageSearch size={12} className={`shrink-0 ${MUTED}`} aria-hidden="true" />
      <span>Addon proposal</span>
      <span className={MUTED}>· The agent’s request was not valid — nothing was proposed.</span>
    </div>
  )
}

function ProposalCard({ proposal, ctx }: { proposal: CapabilityProposalDto; ctx: CapabilityProposalsValue }): React.JSX.Element {
  // Collapsed only if it was already final when it first appeared; one that settles on screen stays as it is.
  const [startedFinal] = useState(() => isCollapsed(proposal))
  const collapsed = isCollapsed(proposal)
  const [override, setOverride] = useState<boolean | null>(null)
  const open = override ?? (!collapsed || !startedFinal)
  const showDetails = open
  const item = proposal.item
  const kind = cardKindOf(proposal)
  const title = titleOf(proposal, kind)
  const KindIcon = kind !== 'generic' && proposal.kind ? KIND_ICON[proposal.kind] ?? PackageSearch : PackageSearch
  const openable = kind !== 'generic' && opensInBrowser(proposal)
  const pending = ctx.pendingOf(proposal.id)
  const error = ctx.errorOf(proposal.id)
  const asks = asksUser(proposal)
  const actions = <ActionRow proposal={proposal} ctx={ctx} pending={pending} kind={kind} />
  const hasActions = actionsFor(proposal, ctx.building)
  const canExpand = collapsed && (item !== null || proposal.reason.trim() !== '')

  // The action row going away under the focus (Install → installing) leaves it on the card, not on the page.
  const containerRef = useRef<HTMLDivElement>(null)
  const hadActions = useRef(hasActions)
  useEffect(() => {
    if (hadActions.current && !hasActions) {
      const active = document.activeElement
      if (!active || active === document.body) containerRef.current?.focus({ preventScroll: true })
    }
    hadActions.current = hasActions
  }, [hasActions])

  return (
    <div
      ref={containerRef}
      tabIndex={-1}
      role="group"
      aria-label={`${CARD_NAME[kind]}: ${title}`}
      data-capability-card={proposal.state}
      data-capability-card-kind={kind}
      data-tone={asks ? 'ask' : undefined}
      style={ambientMeshStyle(proposal.id)}
      className={
        'ambient-block max-w-lg rounded-lg border px-3.5 py-3 focus:outline-none ' +
        (asks ? 'border-[var(--color-accent)]/40' : 'border-[var(--color-border)]')
      }
    >
      <div className="flex items-start gap-2">
        <KindIcon size={14} aria-hidden="true" className={`mt-0.5 shrink-0 ${asks ? 'text-[var(--color-accent)]' : MUTED}`} />
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          {openable ? (
            // Sandboxed renderer: never an <a href>; main opens the item's page in the system browser.
            <button type="button" aria-label={`${title}, opens in a browser`} title={`${title} — opens in a browser`}
              onClick={() => ctx.run(proposal, 'open')}
              className="min-w-0 truncate rounded text-left text-[13px] font-medium text-[var(--color-accent)] hover:text-[var(--color-accent-hover)] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-accent)]">
              {title}
            </button>
          ) : (
            <span className="min-w-0 truncate text-[13px] font-medium text-[var(--color-text)]" title={title}>{title}</span>
          )}
          {kind !== 'generic' && proposal.kind && (
            <span data-capability-kind={proposal.kind} className="shrink-0 rounded bg-[var(--color-bg-tertiary)] px-1 text-[10px] text-[var(--color-text-secondary)]">{KIND_WORD[proposal.kind]}</span>
          )}
          {item?.version && (
            <span className="shrink-0 rounded border border-[var(--color-border)] px-1 font-mono text-[10px] text-[var(--color-text-secondary)]">{item.version}</span>
          )}
        </div>
        {canExpand && (
          <button type="button" aria-expanded={open} aria-label={open ? 'Hide details' : 'Show details'} title={open ? 'Hide details' : 'Show details'}
            onClick={() => setOverride(!open)}
            className="-my-0.5 shrink-0 rounded p-0.5 text-[var(--color-text-secondary)] transition-colors hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text)]">
            <ChevronDown size={14} aria-hidden="true" className={`transition-transform duration-150 ${open ? 'rotate-180' : ''}`} />
          </button>
        )}
      </div>

      {showDetails && <Details proposal={proposal} kind={kind} title={title} />}

      <div className="mt-2">
        <StateBlock proposal={proposal} ctx={ctx} pending={pending} kind={kind} title={title} />
      </div>

      {hasActions && <div className="mt-2.5 flex flex-wrap items-center justify-end gap-1.5">{actions}</div>}
      {/* Last in the card, only when there is one: nothing above it moves (ux_rules 1, 6). */}
      {error && <p role="alert" className="mt-1.5 text-[11px] text-[var(--color-danger)]">{error}</p>}
      {proposal.refusal?.code === 'conversation_mode' && ctx.buildingError && (
        <p role="alert" className="mt-1.5 text-[11px] text-[var(--color-danger)]">{ctx.buildingError}</p>
      )}
    </div>
  )
}

/** Blocks 2–5: the catalog's facts, then the agent's reason (and an own agent's brief) as plain text. */
function Details({ proposal, kind, title }: { proposal: CapabilityProposalDto; kind: CardKind; title: string }): React.JSX.Element {
  const item = proposal.item
  if (kind === 'generic') {
    return <>{item?.summary && <p className="mt-1 line-clamp-2 break-words text-[12px] text-[var(--color-text-secondary)]">{item.summary}</p>}</>
  }
  const subKind = kind === 'agent' ? agentSubKindOf(proposal) : null
  const trust = !item || subKind === 'own_agent' ? null : subKind === 'catalog_agent' ? CATALOG_AGENT_TRUST : TRUST[item.source.trust]
  const sourceText = subKind === 'own_agent' ? 'Your agents' : item?.source.name
  const publisher = item?.publisher && item.publisher.name !== item.source.name ? item.publisher : null
  const adds = item?.adds ?? []
  const shownAdds = adds.slice(0, 3)
  const moreAdds = adds.slice(3)
  const creds = item?.requires.credentials ?? []
  const showSignin = proposal.state === 'needs_signin'
  return (
    <>
      {item?.summary && <p className="mt-1 line-clamp-2 break-words text-[12px] text-[var(--color-text-secondary)]">{item.summary}</p>}
      {item && (
        <div className={`mt-1 flex flex-wrap items-center gap-x-1 ${LINE}`}>
          {publisher && (
            <>
              <span>{publisher.name}</span>
              {publisher.verified && (
                <span title="Verified publisher" className="inline-flex">
                  <BadgeCheck size={12} aria-hidden="true" className="text-[var(--color-accent)]" />
                  <span className="sr-only">Verified publisher</span>
                </span>
              )}
              <span aria-hidden="true">·</span>
            </>
          )}
          <span>{sourceText}</span>
          {trust && (
            <span title={trust.text} className={`inline-flex ${MUTED}`}>
              <trust.icon size={12} aria-hidden="true" />
              <span className="sr-only">{trust.text}</span>
            </span>
          )}
        </div>
      )}
      {item && (adds.length > 0 || (creds.length > 0 && !showSignin) || item.runs_code) && (
        <dl className="mt-1.5 grid grid-cols-[4.5rem_1fr] gap-x-2 gap-y-0.5 text-[11px]">
          {adds.length > 0 && (
            <>
              <dt className={MUTED}>Contents</dt>
              <dd className="flex min-w-0 flex-wrap items-center gap-x-1 text-[var(--color-text)]">
                {shownAdds.map((add, index) => {
                  const Icon = ADD_ICON[add.type] ?? Puzzle
                  return (
                    <span key={`${add.type}:${add.name}`} className="inline-flex min-w-0 items-center gap-0.5">
                      {index > 0 && <span aria-hidden="true" className={`mr-0.5 ${MUTED}`}>·</span>}
                      <Icon size={11} aria-hidden="true" className={`shrink-0 ${MUTED}`} />
                      <span className="sr-only">{ADD_WORD[add.type] ?? add.type}</span>
                      <span className="truncate">{add.name}</span>
                    </span>
                  )
                })}
                {moreAdds.length > 0 && (
                  <span className={MUTED} title={moreAdds.map((add) => add.name).join(', ')}>+{moreAdds.length} more</span>
                )}
              </dd>
            </>
          )}
          {creds.length > 0 && !showSignin && (
            <>
              <dt className={MUTED}>Sign-in</dt>
              <dd className="flex min-w-0 flex-wrap gap-x-1.5 text-[var(--color-text)]">
                {creds.map((cred) => cred.oauth_app
                  ? <span key={cred.slot}>{cred.oauth_app.name}</span>
                  : <span key={cred.slot} className="max-w-[12rem] truncate font-mono text-[10.5px]" title={cred.slot}>{cred.slot}</span>)}
              </dd>
            </>
          )}
          {item.runs_code && (
            <>
              <dt className={MUTED}>Code</dt>
              <dd className="flex items-center gap-1 text-[var(--color-text)]">
                <TerminalSquare size={11} aria-hidden="true" className="shrink-0 text-[var(--color-warning)]" />
                Runs its own code in the agent’s environment
              </dd>
            </>
          )}
        </dl>
      )}
      {proposal.reason.trim() !== '' && (
        // The agent's words: plain text only, never Markdown, never a link (they are not the catalog's).
        <p data-capability-reason className="mt-2 whitespace-pre-wrap break-words rounded-md bg-[var(--color-bg-tertiary)] px-2 py-1.5 text-[11px] text-[var(--color-text-secondary)]">
          <span className="font-medium text-[var(--color-text)]">Agent:</span> {proposal.reason}
        </p>
      )}
      {subKind === 'own_agent' && proposal.brief && (
        // The request the delegate receives, in the agent's words: plain text, never truncated, scrolls when long.
        <div data-capability-brief className="mt-1.5 max-h-48 overflow-y-auto whitespace-pre-wrap break-words rounded-md bg-[var(--color-bg-tertiary)] px-2 py-1.5 text-[11px] text-[var(--color-text-secondary)]">
          <span className="font-medium text-[var(--color-text)]">Agent's brief for {title}:</span>
          {'\n'}{proposal.brief}
        </div>
      )}
    </>
  )
}

function StatusLine({ icon: Icon, tone, children }: { icon: LucideIcon; tone?: string; children: React.ReactNode }): React.JSX.Element {
  return (
    <div className={`flex items-start gap-1.5 ${LINE}`}>
      <Icon size={12} aria-hidden="true" className={`mt-px shrink-0 ${tone ?? MUTED}`} />
      <span className="min-w-0 break-words">{children}</span>
    </div>
  )
}

/** A refusal in one sentence, in the words of the card's kind; else the phase-1 sentence. */
function refusalText(proposal: CapabilityProposalDto, kind: CardKind): string | null {
  const code = proposal.refusal?.code
  if (!code) return null
  if (kind === 'knowledge' && code === 'not_found') return 'This article is gone or no longer shared with you.'
  if (kind === 'agent') {
    if (code === 'not_found') return 'This agent is no longer available to you.'
    if (code === 'not_runnable') return "This agent can't be connected from this app."
    if (code === 'already_installed' && agentSubKindOf(proposal) === 'catalog_agent') return 'You already have this agent.'
  }
  return CAPABILITY_REFUSAL_TEXT[code] ?? null
}

/** What a failed action reads: the error's own sentence, else "<verb> failed."; never the steps it got through. */
function failedText(proposal: CapabilityProposalDto, kind: CardKind): string {
  if (kind === 'addon') {
    return proposal.error?.code === 'interrupted' ? 'The install was interrupted.' : proposal.error?.message || 'The install failed.'
  }
  if (proposal.error?.code === 'interrupted') return 'The action was interrupted.'
  const sub = kind === 'agent' ? agentSubKindOf(proposal) : null
  const verb = kind === 'knowledge' ? 'Sharing' : sub === 'own_agent' ? 'Delegating' : sub === 'catalog_agent' ? 'Installing the agent' : 'The action'
  return proposal.error?.message || `${verb} failed.`
}

/** A finished action, in the words of the card's kind. */
function readyText(proposal: CapabilityProposalDto, kind: CardKind, title: string): string {
  if (kind === 'addon') return 'Installed'
  if (kind === 'knowledge') {
    const cut = proposal.outcome?.articleTruncated ? ` (cut to the first ${CAPABILITY_ARTICLE_MAX.toLocaleString('en-US')} characters)` : ''
    return `Shared with the agent${cut}`
  }
  if (kind === 'agent') {
    const sub = agentSubKindOf(proposal)
    if (sub === 'own_agent') return `Approved: the agent hands this to ${title} next`
    if (sub === 'catalog_agent') return proposal.outcome?.agentName ? `Installed as ${proposal.outcome.agentName}` : 'Installed as a new agent'
  }
  return 'Done'
}

function StateBlock({ proposal, ctx, pending, kind, title }: {
  proposal: CapabilityProposalDto
  ctx: CapabilityProposalsValue
  pending: CapabilityActionKind | null
  kind: CardKind
  title: string
}): React.JSX.Element | null {
  const sourceName = proposal.item?.source.name ?? 'this source'
  const provenance = proposal.auto && (proposal.state === 'installing' || proposal.state === 'needs_signin' || proposal.state === 'ready' || proposal.state === 'failed')
    ? (
      <div className={`flex flex-wrap items-center gap-x-1 ${LINE}`}>
        <Zap size={12} aria-hidden="true" className={`shrink-0 ${MUTED}`} />
        <span>Auto-install from {sourceName}</span>
        <button type="button" onClick={openTrustedSources}
          className="ml-1.5 font-medium text-[var(--color-accent)] hover:text-[var(--color-accent-hover)] hover:underline">
          Auto-install sources
        </button>
      </div>
    )
    : null
  const body = ((): React.ReactNode => {
    switch (proposal.state) {
      case 'proposed':
        return null
      case 'installing':
        return <ProgressList steps={proposal.progress} />
      case 'needs_signin':
        return <SigninList proposal={proposal} ctx={ctx} pending={pending} />
      case 'ready': {
        const skippedSlots = proposal.outcome?.signinSkipped ?? []
        const skippedNames = skippedSlots.map((slot) => {
          const entry = proposal.signin.find((candidate) => candidate.slot === slot)
          return entry?.oauthApp?.name || entry?.label || slot
        })
        return (
          <>
            <StatusLine icon={CheckCircle2} tone="text-[var(--color-success)]">{readyText(proposal, kind, title)}</StatusLine>
            {skippedNames.length > 0 && (
              <StatusLine icon={AlertTriangle} tone="text-[var(--color-warning)]">Not signed in to {skippedNames.join(', ')}</StatusLine>
            )}
          </>
        )
      }
      case 'dismissed':
        return <StatusLine icon={CircleSlash}>Dismissed</StatusLine>
      case 'undone':
        return <StatusLine icon={Undo2}>Removed — it had been installed automatically</StatusLine>
      case 'failed':
        return (
          <StatusLine icon={XCircle} tone="text-[var(--color-danger)]">{failedText(proposal, kind)}</StatusLine>
        )
      case 'refused':
        return (
          <StatusLine icon={Ban}>
            {proposal.refusal?.code === 'conversation_mode' && ctx.building
              ? 'Building mode is on.'
              : refusalText(proposal, kind) || 'Not proposed.'}
          </StatusLine>
        )
      default:
        return null
    }
  })()
  if (!provenance && !body) return null
  return <div className="space-y-1">{provenance}{body}</div>
}

function openTrustedSources(): void {
  const ui = useUIStore.getState()
  ui.setSettingsMenu('profile-agents')
  ui.setActiveView('settings')
}

const STEP_ICON: Record<CapabilityProgressStep['status'], { icon: LucideIcon; tone: string; spin?: boolean; word: string }> = {
  pending: { icon: Circle, tone: MUTED, word: 'Waiting' },
  running: { icon: Loader2, tone: 'text-[var(--color-accent)]', spin: true, word: 'In progress' },
  done: { icon: CheckCircle2, tone: 'text-[var(--color-success)]', word: 'Done' },
  failed: { icon: XCircle, tone: 'text-[var(--color-danger)]', word: 'Failed' }
}

function ProgressList({ steps }: { steps: CapabilityProgressStep[] }): React.JSX.Element {
  const rows = steps.length > 0 ? steps : [{ step: null, status: 'running' as const, detail: null }]
  return (
    <ul aria-live="polite" aria-label="Progress" className="space-y-0.5">
      {rows.map((row, index) => {
        const look = STEP_ICON[row.status]
        return (
          <li key={`${row.step ?? 'start'}-${index}`} className={`flex items-center gap-1.5 ${LINE}`}>
            <look.icon size={12} aria-hidden="true" className={`shrink-0 ${look.tone} ${look.spin ? 'animate-spin motion-reduce:animate-none' : ''}`} />
            <span className="sr-only">{look.word}:</span>
            <span className="min-w-0 truncate">
              {row.step ? CAPABILITY_STEP_LABELS[row.step] ?? row.step : 'Starting'}
              {row.detail && <span className={MUTED}> · {row.detail}</span>}
            </span>
          </li>
        )
      })}
    </ul>
  )
}

function SigninList({ proposal, ctx, pending }: { proposal: CapabilityProposalDto; ctx: CapabilityProposalsValue; pending: CapabilityActionKind | null }): React.JSX.Element {
  return (
    <div>
      <div className="text-[11px] font-medium text-[var(--color-text)]">Sign in to finish setup</div>
      <ul className="mt-1 divide-y divide-[var(--color-border)] rounded-md border border-[var(--color-border)]">
        {proposal.signin.map((entry) => {
          const name = entry.oauthApp?.name || entry.label || entry.slot
          const waiting = !entry.connected && ctx.signinWaiting(proposal.id, entry.slot)
          const mine = pending === `signin:${entry.slot}`
          const blocked = pending !== null && !mine
          return (
            <li key={entry.slot} className="flex min-h-[2rem] items-center gap-1.5 px-2 py-1 text-[11px]">
              <KeyRound size={12} aria-hidden="true" className={`shrink-0 ${MUTED}`} />
              <span className="min-w-0 flex-1 truncate text-[var(--color-text)]" title={name}>{name}</span>
              {entry.connected ? (
                <span className="flex shrink-0 items-center gap-1 text-[var(--color-success)]">
                  <CheckCircle2 size={12} aria-hidden="true" />Connected
                </span>
              ) : (
                <>
                  {waiting && <span className={`shrink-0 ${MUTED}`}>Finish in your browser…</span>}
                  <NoticeButton aria-disabled={pending !== null || undefined} aria-busy={mine || undefined}
                    aria-label={waiting ? `Reopen sign-in for ${name}` : `Sign in to ${name}`}
                    title={waiting ? `Reopen sign-in for ${name}` : `Sign in to ${name}`}
                    className={blocked ? 'cursor-not-allowed !opacity-50' : ''}
                    onClick={() => { if (pending === null) ctx.run(proposal, `signin:${entry.slot}`) }}>
                    <StableLabel pending={mine} pendingLabel={<><Loader2 size={12} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />Opening…</>}
                      label={waiting ? <><RefreshCw size={12} aria-hidden="true" />Reopen</> : <><KeyRound size={12} aria-hidden="true" />Sign in</>}
                      reserve={<><RefreshCw size={12} aria-hidden="true" />Sign in</>} />
                  </NoticeButton>
                </>
              )}
            </li>
          )
        })}
      </ul>
    </div>
  )
}

/** Whether the state has an action row at all. */
function actionsFor(proposal: CapabilityProposalDto, building = false): boolean {
  switch (proposal.state) {
    case 'proposed':
    case 'needs_signin':
    case 'failed':
      return true
    case 'ready':
      return proposal.auto && proposal.canUndo
    case 'refused':
      return proposal.refusal?.code === 'conversation_mode' && !building
    default:
      return false
  }
}

/** One labelled action: icon + verb, its pending label in the same cell, inert while anything on the card runs. */
function Action({ proposal, ctx, pending, action, label, icon: Icon, primary = false }: {
  proposal: CapabilityProposalDto
  ctx: CapabilityProposalsValue
  pending: CapabilityActionKind | null
  action: CapabilityActionKind
  label: string
  icon: LucideIcon
  primary?: boolean
}): React.JSX.Element {
  const mine = pending === action
  return (
    <NoticeButton aria-label={label} aria-disabled={pending !== null || undefined} aria-busy={mine || undefined}
      className={`${primary ? 'composer-notice-button-primary' : ''} ${pending !== null && !mine ? 'cursor-not-allowed !opacity-50' : ''}`}
      onClick={() => { if (pending === null) ctx.run(proposal, action) }}>
      <StableLabel pending={mine} label={<><Icon size={12} aria-hidden="true" />{label}</>}
        pendingLabel={<><Loader2 size={12} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />{PENDING_LABEL[action] ?? label}</>} />
    </NoticeButton>
  )
}

function ActionRow({ proposal, ctx, pending, kind }: { proposal: CapabilityProposalDto; ctx: CapabilityProposalsValue; pending: CapabilityActionKind | null; kind: CardKind }): React.JSX.Element | null {
  const common = { proposal, ctx, pending }
  switch (proposal.state) {
    case 'proposed': {
      const primary = kind === 'generic' ? null : primaryActionOf(proposal)
      if (!primary) return <Action {...common} action="dismiss" label="Dismiss" icon={X} />
      const sourceName = proposal.item?.source.name ?? 'this source'
      const look = PRIMARY[primary]
      // "Always install from…" rides on an install (Connect is the MCP server's install), as in phase 1.
      const remember = proposal.canRememberSource && (primary === 'install' || primary === 'connect')
      return (
        <>
          <Action {...common} action="dismiss" label="Dismiss" icon={X} />
          {remember ? (
            <NoticeSplitButton
              label={look.label}
              icon={look.icon}
              pending={pending === primary || isInstall(pending)}
              pendingLabel={PENDING_LABEL[primary]}
              disabled={pending !== null}
              onClick={() => ctx.run(proposal, primary)}
              moreLabel={primary === 'connect' ? 'More connect options' : 'More install options'}
              heading={`Always ${primary === 'connect' ? 'connect' : 'install'} from ${sourceName}`}
              items={[
                ...(proposal.canRememberForAgent
                  ? [{ label: 'For this agent', icon: Bot, disabled: pending !== null, onSelect: () => ctx.run(proposal, 'install-agent') }]
                  : []),
                { label: 'For all my agents', icon: Users, disabled: pending !== null, onSelect: () => ctx.run(proposal, 'install-user') }
              ]}
            />
          ) : (
            <Action {...common} action={primary} label={look.label} icon={look.icon} primary />
          )}
        </>
      )
    }
    case 'needs_signin':
      return <Action {...common} action="skip" label="Skip sign-in" icon={SkipForward} />
    case 'failed':
      return (
        <>
          <Action {...common} action="dismiss" label="Dismiss" icon={X} />
          <Action {...common} action="retry" label="Retry" icon={RefreshCw} primary />
        </>
      )
    case 'ready':
      return proposal.auto && proposal.canUndo ? <Action {...common} action="undo" label="Undo" icon={Undo2} /> : null
    case 'refused':
      return proposal.refusal?.code === 'conversation_mode' && !ctx.building ? <BuildingModeChip ctx={ctx} /> : null
    default:
      return null
  }
}

/**
 * "Switch to building": the one way a chat enters building mode (the agent
 * cannot). Once on it is plain text, "Building mode is on.", not a dead button.
 */
export function BuildingModeChip({ ctx }: { ctx: CapabilityProposalsValue }): React.JSX.Element {
  if (ctx.building) {
    return <span className={`inline-flex items-center gap-1 ${MUTED}`}><Check size={12} aria-hidden="true" />Building mode is on.</span>
  }
  return (
    <NoticeButton className="composer-notice-button-primary" aria-label="Switch to building" aria-busy={ctx.buildingPending || undefined}
      aria-disabled={ctx.buildingPending || undefined}
      onClick={() => { if (!ctx.buildingPending) ctx.switchToBuilding() }}>
      <StableLabel pending={ctx.buildingPending} label={<><Hammer size={12} aria-hidden="true" />Switch to building</>}
        pendingLabel={<><Loader2 size={12} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />Switching…</>} />
    </NoticeButton>
  )
}

/** A `capabilities_search` result that was refused, or null for anything else. */
export function parseCapabilitySearchRefusal(content: unknown): { code: string; message: string } | null {
  let value = content
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value)
    } catch {
      return null
    }
  }
  if (!value || typeof value !== 'object') return null
  const result = value as { status?: unknown; refusal?: { code?: unknown; message?: unknown } | null }
  if (result.status !== 'refused' || !result.refusal || typeof result.refusal.code !== 'string') return null
  return { code: result.refusal.code, message: typeof result.refusal.message === 'string' ? result.refusal.message : '' }
}

/** A search the chat's mode refused: one line and the chip that switches it. */
export function CapabilitySearchRefusedRow(): React.JSX.Element {
  const ctx = useCapabilityProposalsContext()
  return (
    <div data-capability-search="conversation_mode" className="max-w-lg">
      <div className={`flex flex-wrap items-center gap-1.5 ${LINE}`}>
        <PackageSearch size={12} className={`shrink-0 ${MUTED}`} aria-hidden="true" />
        <span>Addon search</span>
        <span className={`min-w-0 flex-1 ${MUTED}`}>· Searching for addons works only in building mode.</span>
        {ctx && <BuildingModeChip ctx={ctx} />}
      </div>
      {ctx?.buildingError && <p role="alert" className="mt-1 text-[11px] text-[var(--color-danger)]">{ctx.buildingError}</p>}
    </div>
  )
}
