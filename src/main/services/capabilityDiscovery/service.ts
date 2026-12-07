/**
 * Capability discovery's proposals: what the agent's `capabilities_search`
 * and `capabilities_propose` answer, and everything a proposal goes through
 * after — install, sign in, the `[Cinna] …` continuation (plans
 * `capability_discovery.md` DD1–DD13, core plan §3–§6).
 *
 * * **The agent's words never decide.** A proposed ref is resolved again
 *   through this agent's addon directory (DD4); the card's item and the
 *   continuation are built from that entry, the `reason` is only shown.
 * * **State machine** (core §3.2): every action is a guarded transition, made
 *   only from the state the caller read, persisted, then broadcast
 *   (`CAPABILITIES_IPC.updated`). An invalid one answers `invalid_transition`.
 * * **Installs wait for the turn to end** (`wait_turn`): the engine's process
 *   is replaced to pick up what was added, which would end a running reply.
 * * **One continuation** per proposal reaching `ready|dismissed|failed|undone`,
 *   after the turn ends, as a desktop-authored system row with a `cinna_notice`
 *   part (origin `cinna`), which starts the agent's next turn.
 *
 * Pure over {@link CapabilityDeps}; `index.ts` wires the app's services.
 * Core: no Electron.
 */

import { randomBytes } from 'node:crypto'
import {
  BUILDING_MODE_CONTINUATION,
  BUILDING_MODE_STATUS,
  CAPABILITIES_IPC,
  CAPABILITY_ADDON_KINDS,
  CAPABILITY_ARTICLE_MAX,
  CAPABILITY_CONTINUATION_STATES,
  CAPABILITY_KNOWLEDGE_MIN_QUERY,
  CAPABILITY_OPEN_PROPOSALS_MAX,
  CAPABILITY_PHASE2_ACTIONS,
  CAPABILITY_SEARCH_LIMIT_DEFAULT,
  CINNA_NOTICE_PART_KIND,
  capabilityRef,
  continuationText,
  parseCapabilityRef,
  type CapabilityAction,
  type CapabilityActionResult,
  type CapabilityAgentInfo,
  type CapabilityArticle,
  type CapabilityCardAction,
  type CapabilityInstalledState,
  type CapabilityItem,
  type CapabilityKind,
  type CapabilityOutcome,
  type CapabilityProgressStep,
  type CapabilityProposalDto,
  type CapabilityProposalState,
  type CapabilityProposeOutput,
  type CapabilityRefusalCode,
  type CapabilityRow,
  type CapabilitySearchOutput,
  type CapabilitySearchRefusal,
  type CapabilitySignin,
  type CapabilitySimpleResult,
  type CapabilityStep,
  type CapabilityStepStatus,
  type CapabilitySystemNotice,
  type CapabilityTrustedSourceDto
} from '../../../shared/capabilityDiscovery'
import {
  addonRefKey,
  type AddonActionResult,
  type AddonDirectoryResult,
  type AddonPolicy,
  type AddonRef,
  type AddonSearchResult,
  type AgentDirectoryEntry
} from '../../../shared/addons/directory'
import type { CredentialSetupDto } from '../../../shared/serviceCredentials'
import { encodeTaskTarget } from '../../../shared/taskTargets'
import { CINNA_ADAPTER_ID } from '../../tasks/adapters/cinnaTaskAdapter'
import type { MessagePart } from '../../../shared/messageParts'
import type { CapabilityProposalPatch, CapabilityProposalRow, CapabilityProposalInsert } from '../../db/capabilityProposals'
import type { AddonAddOptions } from '../addonDirectory/directory'
import {
  LOCAL_SOURCE,
  MCP_REGISTRY_PREFIX,
  autoInstallGuard,
  canRememberSource,
  itemOfEntry,
  localAgentIdOf,
  matchScore,
  mcpTransportOf,
  notAllowed,
  notRunnable,
  queryWords,
  rowOfEntry,
  trustOfSource
} from './mapping'
import type { CapabilityProposeInput, CapabilitySearchInput, CapabilityToolFault } from './toolProvider'

/** `installing` untouched this long, on read, was interrupted (core §3.2). */
export const STALE_INSTALL_MS = 15 * 60_000

export interface CapabilityScope {
  profileUserId: string
  settingsUserId: string
}

/** One folder agent's own session in one chat: what the tools act for. */
export interface CapabilitySession {
  scope: CapabilityScope
  chatId: string
  agentId: string
  /**
   * No person is present in this turn (a task, a schedule, a delegated executor, any
   * non-person origin): the tools still search and leave a card, but never switch the
   * chat to building mode and never install by themselves.
   */
  unattended?: boolean
}

export interface CapabilityChat {
  id: string
  /** The chat's owner (a shared chat's may differ from the profile reading it). */
  userId: string
  agentId: string | null
  buildingMode: boolean
}

export interface CapabilityDeps {
  now(): number
  proposals: {
    insert(values: CapabilityProposalInsert, now?: number): CapabilityProposalRow
    get(profileUserId: string, id: string): CapabilityProposalRow | null
    listForChat(profileUserId: string, chatId: string): CapabilityProposalRow[]
    listInStates(states: CapabilityProposalState[]): CapabilityProposalRow[]
    update(profileUserId: string, id: string, patch: CapabilityProposalPatch, from?: CapabilityProposalState, now?: number): CapabilityProposalRow | null
  }
  /** The chat as the profile sees it, or null (gone, deleted, or not visible). */
  chat(profileUserId: string, chatId: string): CapabilityChat | null
  /** Set the owner's chat to building mode; answers whether it changed. */
  setBuilding(ownerUserId: string, chatId: string): boolean
  /** Whether the capability tools are offered to this agent (a folder agent of this settings scope, not a vault one). */
  offersTools(settingsUserId: string, agentId: string): boolean
  agentName(settingsUserId: string, agentId: string): string | null
  policy(settingsUserId: string): AddonPolicy
  /** The profile signs in to a Cinna server (core search is asked); a guest or local profile is not. */
  isCinnaProfile(profileUserId: string): boolean
  /** `GET <path>` on the profile's server; throws when nothing answered. */
  coreGet(profileUserId: string, path: string): Promise<{ status: number; body: unknown }>
  /** `POST` / `DELETE <path>` on the profile's server; throws when nothing answered. */
  coreSend(profileUserId: string, method: 'POST' | 'DELETE', path: string, json?: unknown): Promise<{ status: number; body: unknown }>
  directory: {
    list(settingsUserId: string, agentId: string): Promise<AddonDirectoryResult>
    search(settingsUserId: string, agentId: string, query: string): Promise<AddonSearchResult>
    add(settingsUserId: string, agentId: string, ref: AddonRef, options?: AddonAddOptions): Promise<AddonActionResult>
    remove(settingsUserId: string, agentId: string, ref: AddonRef): Promise<AddonActionResult>
  }
  /** The local connector created from this directory ref, if any (a directory entry merged into "On this computer"). */
  findMcpByRef(settingsUserId: string, ref: AddonRef): string | null
  /** The agent's credential setup, or null when it cannot be read. */
  credentialSetup(agentId: string): CredentialSetupDto | null
  /** Start one slot's sign-in in the system browser. */
  authorizeSlot(agentId: string, slotKey: string, oauthAppId: string | null): Promise<unknown>
  /** Whether a sign-in flow for this slot is waiting for the browser right now. */
  signinWaiting(agentId: string, slotKey: string): boolean
  /** Open the waiting flow's page again; false when no flow for the slot is waiting. */
  reopenSignin(agentId: string, slotKey: string): Promise<boolean>
  /** Connect a local MCP connector interactively (its OAuth sign-in, as the picker's Sign in). */
  connectMcp(settingsUserId: string, mcpProviderId: string): Promise<unknown>
  mcpConnected(mcpProviderId: string): boolean
  isRunning(chatId: string): boolean
  onRunClosed(listener: (chatId: string) => void): () => void
  /** Start the chat's next turn with a desktop-authored message; resolves once it is persisted. */
  startContinuation(scope: CapabilityScope, chatId: string, content: string, parts: MessagePart[]): Promise<void>
  /** Save a desktop-authored status line in the chat without starting a turn (the agent's own turn is running). */
  saveStatusLine(chatId: string, content: string, parts: MessagePart[]): void
  /** Make the agent's next turn load what was added or removed (a new process, a fresh session where needed). */
  prepareNextTurn(settingsUserId: string, agentId: string, chatId: string): void
  publish(channel: string, payload: unknown): void
  /** The active profile's scope, or null while none is activated. */
  currentScope(): CapabilityScope | null
  log(level: 'info' | 'warn', message: string, fields?: Record<string, unknown>): void
  /** Open an http(s) page in the system browser (the host's `shell.openExternal`). */
  openExternal(url: string): Promise<void>
  /** Install a catalog agent bundle as a new agent of this profile (core creates it); throws with `code` on failure. */
  quickInstallAgent(profileUserId: string, bundleId: string): Promise<{ agentId: string; agentName: string }>
}

/** Refusal sentences the agent reads. */
export const CAPABILITY_REFUSAL_TEXT: Record<CapabilityRefusalCode, string> = {
  disabled: 'Your administrator turned off proposing addons from a chat.',
  // No longer produced (a capability call switches the chat itself); kept for the persisted rows and the contract's code list.
  conversation_mode: 'This chat is in conversation mode. Capabilities can be searched and proposed only in building mode.',
  limit: `This chat already has ${CAPABILITY_OPEN_PROPOSALS_MAX} proposals waiting for the person. Wait for them to decide before proposing more.`,
  not_found: 'Nothing with this ref is available to this agent. Use a ref exactly as capabilities_search returned it.',
  not_runnable: 'This addon cannot run on this computer for this agent right now.',
  not_allowed: 'Your administrator’s policy does not allow adding this here.',
  already_installed: 'This is already installed for this agent and set up.'
}

const SEARCH_REFUSAL = (code: 'disabled' | 'conversation_mode'): CapabilitySearchRefusal => ({
  status: 'refused',
  refusal: { code, message: CAPABILITY_REFUSAL_TEXT[code] }
})

const OPEN: CapabilityProposalState[] = ['proposed', 'installing', 'needs_signin']
/** States a phase-1 row reaches only through an install (its action is read from its kind). */
const INSTALL_STATES: ReadonlySet<CapabilityProposalState> = new Set(['installing', 'needs_signin', 'ready', 'failed', 'undone'])

type SearchInput = CapabilitySearchInput

/** Phase-2 kinds: core's own items, never in the addon directory. */
const NEW_KINDS: ReadonlySet<CapabilityKind> = new Set(['knowledge', 'agent'])
const ADDON_KINDS: ReadonlySet<CapabilityKind> = new Set(CAPABILITY_ADDON_KINDS)
/** The ref prefixes of core's knowledge and agent rows (core dispatches its resolve by them). */
const NEW_KIND_REF = /^(knowledge|agent|catalog-agent|agent-connector):/

/** What desktop can do with a core row's actions, by kind (and an agent row's sub kind). */
function supportedActions(row: Pick<CapabilityRow, 'kind' | 'agent'>): ReadonlySet<CapabilityAction> {
  if (row.kind === 'knowledge') return new Set<CapabilityAction>(['use_in_chat', 'open'])
  if (row.kind === 'agent' && row.agent?.sub_kind === 'own_agent') return new Set<CapabilityAction>(['delegate'])
  if (row.kind === 'agent' && row.agent?.sub_kind === 'catalog_agent') return new Set<CapabilityAction>(['install_agent'])
  return new Set()
}

/** An http(s) URL, else null. */
function webUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:' ? value : null
  } catch {
    return null
  }
}

function agentInfoOf(value: unknown): CapabilityAgentInfo | null {
  const raw = value && typeof value === 'object' ? (value as Record<string, unknown>) : null
  const sub = raw?.sub_kind
  if (!raw || (sub !== 'own_agent' && sub !== 'discoverable_agent' && sub !== 'catalog_agent')) return null
  const id = (field: unknown): string | null => (typeof field === 'string' && field !== '' ? field : null)
  return { sub_kind: sub, agent_id: id(raw.agent_id), bundle_id: id(raw.bundle_id), connector_id: id(raw.connector_id) }
}

const ACTION_NOT_AVAILABLE = { ok: false as const, code: 'action_not_available', message: 'This action isn’t available any more.' }

function invalid(code: string, message: string): { ok: false; code: string; message: string } {
  return { ok: false, code, message }
}

const INVALID_TRANSITION = invalid('invalid_transition', 'This proposal has moved on. Look at the card again.')
const NOT_FOUND = invalid('not_found', 'This proposal is not in a chat you can see.')
const REQUEST_FAILED = invalid('request_failed', 'The server could not be reached. Try again.')

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** Core's search row, checked field by field; null when it is not one. */
function coreRow(raw: unknown): CapabilityRow | null {
  const row = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null
  if (!row || typeof row.ref !== 'string' || typeof row.name !== 'string') return null
  const kind = row.kind
  if (kind !== 'plugin' && kind !== 'skill' && kind !== 'mcp' && kind !== 'knowledge' && kind !== 'agent') return null
  // An agent row is read by its sub kind; one desktop does not know is no row.
  const agent = kind === 'agent' ? agentInfoOf(row.agent) : null
  if (kind === 'agent' && !agent) return null
  const source = row.source && typeof row.source === 'object' ? (row.source as Record<string, unknown>) : null
  const trust = source?.trust === 'admin' || source?.trust === 'catalog' || source?.trust === 'public' || source?.trust === 'own' ? source.trust : null
  if (!source || !trust || typeof source.id !== 'string') return null
  const text = (value: unknown, fallback = ''): string => (typeof value === 'string' ? value : fallback)
  const publisher = row.publisher && typeof row.publisher === 'object' ? (row.publisher as Record<string, unknown>) : null
  const requires = row.requires && typeof row.requires === 'object' ? (row.requires as Record<string, unknown>) : null
  const base: CapabilityRow = {
    ref: row.ref,
    kind,
    name: row.name,
    title: text(row.title, row.name),
    summary: text(row.summary),
    publisher: publisher && typeof publisher.name === 'string' ? { name: publisher.name, verified: publisher.verified === true } : null,
    source: { type: text(source.type), id: source.id, name: text(source.name, source.id), trust },
    version: typeof row.version === 'string' ? row.version : null,
    digest: typeof row.digest === 'string' ? row.digest : null,
    adds: (Array.isArray(row.adds) ? row.adds : []).flatMap((add): CapabilityRow['adds'] => {
      const value = add && typeof add === 'object' ? (add as Record<string, unknown>) : null
      const type = value?.type
      if (!value || typeof value.name !== 'string' || (type !== 'skill' && type !== 'command' && type !== 'agent' && type !== 'mcp_server' && type !== 'hooks')) return []
      return type === 'mcp_server' ? [{ type, name: value.name, transport: mcpTransportOf(value.transport) }] : [{ type, name: value.name }]
    }),
    requires: {
      credentials: (Array.isArray(requires?.credentials) ? requires.credentials : []).flatMap((need) => {
        const value = need && typeof need === 'object' ? (need as Record<string, unknown>) : null
        if (!value || typeof value.slot !== 'string') return []
        const app = value.oauth_app && typeof value.oauth_app === 'object' ? (value.oauth_app as Record<string, unknown>) : null
        return [{
          slot: value.slot,
          type: text(value.type, 'unknown'),
          description: typeof value.description === 'string' ? value.description : null,
          oauth_app: app && typeof app.id === 'string' ? { id: app.id, name: text(app.name, app.id) } : null
        }]
      })
    },
    runs_code: typeof row.runs_code === 'boolean' ? row.runs_code : null,
    installed_state: null,
    actions: []
  }
  if (!NEW_KINDS.has(kind)) return base
  // Knowledge and agent rows are core's alone (no directory entry): its installed_state, and the actions desktop supports.
  const installed = row.installed_state
  const coreActions = Array.isArray(row.actions) ? row.actions : []
  const withAgent: CapabilityRow = { ...base, agent, web_url: webUrl(row.web_url) }
  const supported = supportedActions(withAgent)
  return {
    ...withAgent,
    installed_state: installed === 'not_installed' || installed === 'installed' || installed === 'installed_needs_setup' ? (installed as CapabilityInstalledState) : null,
    actions: [...new Set(coreActions.filter((action): action is CapabilityAction => supported.has(action as CapabilityAction)))]
  }
}

/** Core answered "no such route" (an older core): a 405, or a 404 that carries no coded detail. */
function routeMissing(status: number, body: unknown): boolean {
  if (status === 405) return true
  if (status !== 404) return false
  const detail = body && typeof body === 'object' ? (body as { detail?: unknown }).detail : undefined
  return !(detail && typeof detail === 'object' && typeof (detail as { code?: unknown }).code === 'string')
}

function initialSteps(kind: CapabilityKind | null, waiting: boolean): CapabilityProgressStep[] {
  const steps: CapabilityStep[] = kind === 'plugin' ? ['download', 'pin', 'connectors', 'credentials'] : kind === 'skill' ? ['link'] : ['connect']
  return [...(waiting ? [{ step: 'wait_turn' as const, status: 'running' as const }] : []), ...steps.map((step) => ({ step, status: 'pending' as const }))]
}

const PENDING_CONTINUATION_MS = 24 * 60 * 60 * 1000

export function createCapabilityService(deps: CapabilityDeps) {
  /** Proposals this process is installing now: never read as stale. */
  const running = new Set<string>()
  /** Profiles whose core refused the knowledge and agent kinds (contract < 1.37): their searches ask for addons only. */
  const coreLacksNewKinds = new Set<string>()
  /** Continuations being posted now (the row's flag is set once one is accepted). */
  const posting = new Set<string>()

  function publish(row: CapabilityProposalRow, settingsUserId: string): CapabilityProposalDto {
    const dto = toDto(row, settingsUserId)
    deps.publish(CAPABILITIES_IPC.updated, dto)
    return dto
  }

  function toDto(row: CapabilityProposalRow, settingsUserId: string): CapabilityProposalDto {
    const policy = deps.policy(settingsUserId)
    const canRememberSource = row.state === 'proposed' && !trustUnsupported.has(row.profileUserId) && rememberable(row, policy)
    return {
      id: row.id,
      chatId: row.chatId,
      agentId: row.agentId,
      toolCallId: row.toolCallId,
      ref: row.ref,
      kind: row.kind,
      state: row.state,
      auto: row.auto,
      item: row.item ?? null,
      reason: row.reason,
      refusal: row.refusal ?? null,
      progress: row.progress ?? [],
      signin: row.signin ?? [],
      outcome: row.outcome ?? null,
      error: row.error ?? null,
      canUndo: row.state === 'ready' && row.auto,
      canRememberSource,
      canRememberForAgent: canRememberSource && localAgentSupported.get(row.profileUserId) === true && localAgentIdOf(row.agentId) !== null,
      action: actionOf(row),
      actions: cardActionsOf(row),
      brief: row.brief ?? null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt
    }
  }

  /** DD13 as judged at propose (the entry's hooks and servers), under the policy now. */
  function rememberable(row: CapabilityProposalRow, policy: AddonPolicy): boolean {
    return row.canRemember && canRememberSource(policy, row.item ?? null, null)
  }

  /** The card's actions while it is `proposed` (phase 2 §5): by kind and an agent's sub kind; Open only with a web page. */
  function cardActionsOf(row: CapabilityProposalRow): CapabilityCardAction[] {
    const item = row.item
    if (row.state !== 'proposed' || !item) return []
    const open: CapabilityCardAction[] = webUrl(item.web_url) ? ['open'] : []
    switch (item.kind) {
      case 'plugin':
      case 'skill':
        return ['install']
      case 'mcp':
        return ['connect']
      case 'knowledge':
        return articleRouteMissing.has(row.profileUserId) ? open : ['use_in_chat', ...open]
      case 'agent':
        if (item.agent?.sub_kind === 'own_agent' && item.agent.agent_id) return ['delegate', ...open]
        if (item.agent?.sub_kind === 'catalog_agent' && item.agent.bundle_id) return ['install_agent', ...open]
        return []
      default:
        return []
    }
  }

  /** The action that ran: stored since phase 2; a phase-1 row that went past `proposed` through an install reads as its kind's. */
  function actionOf(row: CapabilityProposalRow): CapabilityCardAction | null {
    if (row.action) return row.action
    if (!row.kind || !ADDON_KINDS.has(row.kind) || !INSTALL_STATES.has(row.state)) return null
    return row.kind === 'mcp' ? 'connect' : 'install'
  }

  /** The words an interrupted proposal's error carries: an addon's install, or a phase-2 action. */
  function interruptedText(row: CapabilityProposalRow, addon: string): string {
    return row.kind && NEW_KINDS.has(row.kind) ? 'The action was interrupted.' : addon
  }

  /** The stale guard (core §3.2): an `installing` nobody here is running, untouched for 15 minutes, failed. */
  function fresh(row: CapabilityProposalRow): CapabilityProposalRow {
    if (row.state !== 'installing' || running.has(row.id) || deps.now() - row.updatedAt < STALE_INSTALL_MS) return row
    return deps.proposals.update(row.profileUserId, row.id, { state: 'failed', error: { code: 'interrupted', message: interruptedText(row, 'The install was interrupted.') } }, 'installing', deps.now()) ?? row
  }

  /** Core's row for a knowledge or agent ref (`/resolve` dispatches by prefix); null when it names nothing or did not answer. */
  async function resolveCoreItem(profileUserId: string, ref: string): Promise<CapabilityRow | null> {
    try {
      const answer = await deps.coreGet(profileUserId, `/api/v1/capabilities/resolve?${new URLSearchParams({ ref, runs_on: 'desktop' }).toString()}`)
      if (answer.status < 200 || answer.status >= 300) return null
      const row = coreRow((answer.body as { data?: unknown } | null)?.data ?? answer.body)
      return row && row.ref === ref && NEW_KINDS.has(row.kind) ? row : null
    } catch (err) {
      deps.log('warn', 'core capability resolve did not answer', { error: errorText(err) })
      return null
    }
  }

  /**
   * `capabilities_propose` for a knowledge article or an agent (phase 2): core's items, never the addon
   * directory. A plain proposal always (never automatic, nothing to remember); an own agent needs the brief.
   */
  async function proposeCoreItem(
    session: CapabilitySession,
    input: CapabilityProposeInput,
    toolCallId: string | null,
    refuse: (code: CapabilityRefusalCode, resolved: { item: CapabilityItem } | null) => CapabilityProposeOutput
  ): Promise<CapabilityProposeOutput | CapabilityToolFault> {
    const { profileUserId, settingsUserId } = session.scope
    if (!deps.isCinnaProfile(profileUserId)) return refuse('not_found', null)
    const row = await resolveCoreItem(profileUserId, input.ref)
    if (!row) return refuse('not_found', null)
    const { installed_state: installed, actions: _actions, ...item } = row
    const resolved = { item }
    const sub = item.kind === 'agent' ? (item.agent?.sub_kind ?? null) : null
    // Another person's agent (connected as tools) is not offered here; an agent row missing the id its action needs cannot run either.
    if (input.ref.startsWith('agent-connector:') || sub === 'discoverable_agent') return refuse('not_runnable', resolved)
    if ((sub === 'own_agent' && !item.agent?.agent_id) || (sub === 'catalog_agent' && !item.agent?.bundle_id)) return refuse('not_runnable', resolved)
    if (sub === 'catalog_agent' && installed === 'installed') return refuse('already_installed', resolved)
    if (sub === 'own_agent' && !input.brief) return { fault: { code: 'invalid_input', message: 'brief is required to propose an agent for delegation' } }
    // Counted again after the await: parallel proposes all passed the first count. The insert below is synchronous.
    if (deps.proposals.listForChat(profileUserId, session.chatId).map(fresh).filter((candidate) => OPEN.includes(candidate.state)).length >= CAPABILITY_OPEN_PROPOSALS_MAX) {
      return refuse('limit', resolved)
    }
    const created = deps.proposals.insert(
      {
        profileUserId,
        chatId: session.chatId,
        agentId: session.agentId,
        toolCallId,
        ref: item.ref,
        reason: input.reason,
        kind: item.kind,
        item,
        state: 'proposed',
        auto: false,
        canRemember: false,
        brief: sub === 'own_agent' ? (input.brief ?? null) : null,
        refusal: null,
        progress: null,
        signin: null,
        outcome: null,
        error: null
      },
      deps.now()
    )
    publish(created, settingsUserId)
    return { status: 'proposed', proposal_id: created.id, title: item.title, version: item.version }
  }

  /** Resolves once the chat has no running turn. */
  function whenIdle(chatId: string): Promise<void> {
    if (!deps.isRunning(chatId)) return Promise.resolve()
    return new Promise((resolve) => {
      const stop = deps.onRunClosed((closed) => {
        if (closed !== chatId || deps.isRunning(chatId)) return
        stop()
        resolve()
      })
      // Closed between the check and the subscription.
      if (!deps.isRunning(chatId)) {
        stop()
        resolve()
      }
    })
  }

  /** The agent's directory entries, or null with why it could not be read. */
  async function agentEntries(settingsUserId: string, agentId: string): Promise<AgentDirectoryEntry[] | null> {
    const listed = await deps.directory.list(settingsUserId, agentId)
    return listed.ok ? listed.entries : null
  }

  /** The credential slots of this plugin or skill that are still to be connected, as sign-ins. */
  function missingSignins(agentId: string, item: CapabilityItem): CapabilitySignin[] {
    let setup: CredentialSetupDto | null = null
    try {
      setup = deps.credentialSetup(agentId)
    } catch {
      setup = null
    }
    if (!setup || (item.kind !== 'plugin' && item.kind !== 'skill')) return []
    const skills = new Set(item.adds.filter((add) => add.type === 'skill').map((add) => add.name))
    if (item.kind === 'skill') skills.add(item.name)
    const mine = setup.skillSlots.filter(
      (slot) => (item.kind === 'plugin' && slot.plugins.includes(item.name)) || slot.skills.some((name) => skills.has(name))
    )
    return mine.flatMap((slot) => {
      if (slot.state === 'connected' || slot.state === 'env' || slot.state === 'other_build') return []
      const need = item.requires.credentials.find((credential) => credential.slot === slot.slot)
      return [{
        slot: `skill:${slot.slot}`,
        type: slot.type,
        label: need?.oauth_app?.name ?? slot.description ?? slot.slot,
        oauthApp: need?.oauth_app ?? null,
        connected: false
      }]
    })
  }

  function setupMissing(agentId: string, entry: AgentDirectoryEntry): boolean {
    if (entry.state !== 'added' || (entry.kind !== 'plugin' && entry.kind !== 'skill')) return false
    const item = itemOfEntry(entry)
    return !!item && missingSignins(agentId, item).length > 0
  }

  /**
   * The agent's listed entry a parsed ref names. Core names every marketplace item
   * `core-marketplace:<id>`, the directory lists a plugin as `core-marketplace-plugin:<id>`;
   * and a directory server already made a connector here is listed under `this-computer`.
   */
  function entryOf(entries: AgentDirectoryEntry[], settingsUserId: string, parsed: { source: string; id: string }): AgentDirectoryEntry | null {
    const key = addonRefKey(parsed)
    let entry = entries.find((candidate) => addonRefKey(candidate.ref) === key) ?? null
    if (!entry && parsed.source === 'core-marketplace') {
      const asPlugin = addonRefKey({ source: 'core-marketplace-plugin', id: parsed.id })
      entry = entries.find((candidate) => addonRefKey(candidate.ref) === asPlugin) ?? null
    }
    if (!entry) {
      const local = deps.findMcpByRef(settingsUserId, parsed)
      const merged = local ? entries.find((candidate) => candidate.ref.source === LOCAL_SOURCE && candidate.ref.id === local) : undefined
      if (merged) entry = { ...merged, ref: parsed }
    }
    return entry
  }

  /** The directory entry a ref names for this agent: the trusted re-resolve (DD4). `coreSource`: the item's source id is core's own. */
  async function resolve(session: CapabilitySession, ref: string): Promise<{ entry: AgentDirectoryEntry; item: CapabilityItem; coreSource: boolean } | null> {
    const parsed = parseCapabilityRef(ref)
    if (!parsed || parsed.source === LOCAL_SOURCE || !trustOfSource(parsed.source)) return null
    // A guest or local profile is offered the public registries only.
    if (!deps.isCinnaProfile(session.scope.profileUserId) && !parsed.source.startsWith(MCP_REGISTRY_PREFIX)) return null
    const entries = await agentEntries(session.scope.settingsUserId, session.agentId)
    if (!entries) return null
    const key = addonRefKey(parsed)
    let entry = entryOf(entries, session.scope.settingsUserId, parsed)
    if (!entry && parsed.source.startsWith(MCP_REGISTRY_PREFIX)) {
      // The official registry is searched, never listed: find it the way the picker does.
      const found = await deps.directory.search(session.scope.settingsUserId, session.agentId, parsed.id)
      entry = found.ok ? (found.entries.find((candidate) => addonRefKey(candidate.ref) === key) ?? null) : null
    }
    if (!entry) return null
    const item = itemOfEntry(entry)
    if (!item) return null
    // Core names the source (its marketplace uuid); the trust a person gave rests on that id, so core's answer wins when there is one.
    if (deps.isCinnaProfile(session.scope.profileUserId) && !parsed.source.startsWith(MCP_REGISTRY_PREFIX)) {
      try {
        const answer = await deps.coreGet(session.scope.profileUserId, `/api/v1/capabilities/resolve?${new URLSearchParams({ ref, runs_on: 'desktop' }).toString()}`)
        const data = answer.status >= 200 && answer.status < 300 ? coreRow((answer.body as { data?: unknown } | null)?.data ?? answer.body) : null
        if (data && data.ref === ref) return { entry, item: { ...item, source: data.source }, coreSource: data.source.id.startsWith('marketplace:') }
      } catch (err) {
        deps.log('warn', 'core capability resolve did not answer; using the addon directory', { error: errorText(err) })
      }
    }
    return { entry, item, coreSource: false }
  }

  /* ---- trusted sources: core's own store (`/api/v1/capabilities/trusted-sources`), the only one ---- */

  /** Profiles whose server answered "no such route" to a trust write: the option is hidden for them. */
  const trustUnsupported = new Set<string>()
  /** Profiles whose server answered the article route with a plain 404 (an older core): Use in this chat is hidden for them. */
  const articleRouteMissing = new Set<string>()
  /** Per profile: whether its server lists `local_agent` in `supported_scopes` (D13b); unknown until it answered once. */
  const localAgentSupported = new Map<string, boolean>()
  const TRUST_PATH = '/api/v1/capabilities/trusted-sources'

  interface CoreTrust {
    id: string
    scope: 'user' | 'agent' | 'local_agent'
    agentId: string | null
    localAgentId: string | null
    agentName: string | null
    sourceId: string
    sourceName: string
    createdAt: number
  }

  function coreTrustOf(raw: unknown): CoreTrust | null {
    const row = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null
    if (!row || typeof row.id !== 'string' || typeof row.source_id !== 'string') return null
    const created = typeof row.created_at === 'string' ? Date.parse(row.created_at) : NaN
    const agentId = typeof row.agent_id === 'string' ? row.agent_id : null
    const localAgentId = typeof row.local_agent_id === 'string' && row.local_agent_id !== '' ? row.local_agent_id.toLowerCase() : null
    // A core before the scope field: an agent id makes it an agent row.
    const scope = row.scope === 'user' || row.scope === 'agent' || row.scope === 'local_agent' ? row.scope : agentId ? 'agent' : 'user'
    return {
      id: row.id,
      scope,
      agentId,
      localAgentId,
      agentName: typeof row.agent_name === 'string' ? row.agent_name : null,
      sourceId: row.source_id,
      sourceName: typeof row.source_name === 'string' ? row.source_name : row.source_id,
      createdAt: Number.isFinite(created) ? created : 0
    }
  }

  /**
   * The profile's trusted sources from core; null when there is no Cinna server, it has no such route,
   * or it did not answer. `localAgentId`: this folder agent's manifest id — core then adds that agent's
   * `local_agent` rows to the user-wide ones (sent unless the server is known not to support the scope;
   * an older core ignores the parameter). `all`: every row, local agents' included (Settings).
   */
  async function coreTrusts(profileUserId: string, query: { localAgentId?: string | null; all?: boolean }): Promise<CoreTrust[] | null> {
    if (!deps.isCinnaProfile(profileUserId) || trustUnsupported.has(profileUserId)) return null
    const search = query.all
      ? '?include_local_agents=true'
      : query.localAgentId && localAgentSupported.get(profileUserId) !== false
        ? `?${new URLSearchParams({ local_agent_id: query.localAgentId }).toString()}`
        : ''
    try {
      const answer = await deps.coreGet(profileUserId, `${TRUST_PATH}${search}`)
      if (answer.status < 200 || answer.status >= 300) {
        if (routeMissing(answer.status, answer.body)) trustUnsupported.add(profileUserId)
        return null
      }
      const body = answer.body && typeof answer.body === 'object' ? (answer.body as { data?: unknown; supported_scopes?: unknown }) : {}
      localAgentSupported.set(profileUserId, Array.isArray(body.supported_scopes) && body.supported_scopes.includes('local_agent'))
      return (Array.isArray(body.data) ? body.data : []).flatMap((raw) => coreTrustOf(raw) ?? [])
    } catch (err) {
      deps.log('warn', 'core trusted sources did not answer', { error: errorText(err) })
      return null
    }
  }

  /**
   * Whether a row trusts this source for this agent: a user-wide row, or a `local_agent` row with this
   * agent's manifest id. A cloud `agent` row never applies (desktop folder agents are not core agents).
   */
  function trustsSource(rows: CoreTrust[], profileUserId: string, sourceId: string, localAgentId: string | null): boolean {
    return rows.some(
      (row) =>
        row.sourceId === sourceId &&
        ((row.scope === 'user' && row.agentId === null && row.localAgentId === null) ||
          (row.scope === 'local_agent' && localAgentId !== null && localAgentSupported.get(profileUserId) === true && row.localAgentId === localAgentId))
    )
  }

  function sessionChat(session: CapabilitySession): CapabilityChat | null {
    const chat = deps.chat(session.scope.profileUserId, session.chatId)
    return chat && chat.agentId === session.agentId ? chat : null
  }

  function patchStep(row: CapabilityProposalRow, step: CapabilityStep, status: CapabilityStepStatus, detail?: string | null): CapabilityProgressStep[] {
    const steps = [...(row.progress ?? [])]
    const at = steps.findIndex((candidate) => candidate.step === step)
    const next: CapabilityProgressStep = { step, status, ...(detail ? { detail } : {}) }
    if (at === -1) steps.push(next)
    else steps[at] = next
    return steps
  }

  /** Persist a change to a proposal this process owns right now, then tell the renderer. */
  function save(row: CapabilityProposalRow, patch: CapabilityProposalPatch, scope: CapabilityScope, from?: CapabilityProposalState): CapabilityProposalRow | null {
    const next = deps.proposals.update(row.profileUserId, row.id, patch, from, deps.now())
    if (next) publish(next, scope.settingsUserId)
    return next
  }

  function outcomeOf(item: CapabilityItem | null): CapabilityOutcome {
    const adds = item?.adds ?? []
    const names = (type: string): string[] => adds.filter((add) => add.type === type).map((add) => add.name)
    const outcome: CapabilityOutcome = {}
    const skills = names('skill')
    const commands = names('command')
    const servers = names('mcp_server')
    if (skills.length) outcome.skills = skills
    if (commands.length) outcome.commands = commands
    if (servers.length) outcome.mcpServers = servers
    return outcome
  }

  /** Install a proposal now in `installing`: wait for the turn, add, then sign-in or ready. */
  async function runInstall(id: string, scope: CapabilityScope): Promise<void> {
    if (running.has(id)) return
    running.add(id)
    try {
      let row = deps.proposals.get(scope.profileUserId, id)
      if (!row || row.state !== 'installing' || !row.item) return
      if (deps.isRunning(row.chatId)) {
        row = save(row, { progress: initialSteps(row.kind, true) }, scope, 'installing') ?? row
        await whenIdle(row.chatId)
        row = deps.proposals.get(scope.profileUserId, id)
        if (!row || row.state !== 'installing') return
        row = save(row, { progress: patchStep(row, 'wait_turn', 'done') }, scope, 'installing') ?? row
      } else {
        row = save(row, { progress: initialSteps(row.kind, false) }, scope, 'installing') ?? row
      }
      const parsed = parseCapabilityRef(row.ref)
      if (!parsed) throw Object.assign(new Error('This addon’s reference cannot be read.'), { code: 'not_found' })
      const kindStep: CapabilityStep | null = row.kind === 'skill' ? 'link' : row.kind === 'mcp' ? 'connect' : null
      let current = row
      const step = (name: CapabilityStep, status: CapabilityStepStatus, detail?: string | null): void => {
        const latest = deps.proposals.get(scope.profileUserId, id) ?? current
        current = save(latest, { progress: patchStep(latest, name, status, detail) }, scope, 'installing') ?? latest
      }
      if (kindStep) step(kindStep, 'running')
      const result = await deps.directory.add(scope.settingsUserId, row.agentId, parsed, row.kind === 'plugin' ? { onProgress: (name, status, detail) => step(name, status, detail) } : {})
      if (!result.ok) {
        const latest = deps.proposals.get(scope.profileUserId, id) ?? current
        const failedStep = (latest.progress ?? []).find((candidate) => candidate.status === 'running')
        const progress = failedStep ? patchStep(latest, failedStep.step, 'failed', result.message) : latest.progress
        const failed = save(latest, { state: 'failed', error: { code: result.code, message: result.message }, progress }, scope, 'installing')
        if (failed) void continueAfter(failed, scope)
        return
      }
      if (kindStep) step(kindStep, 'done')
      const latest = deps.proposals.get(scope.profileUserId, id) ?? current
      if (latest.state !== 'installing') return
      const signin = missingSignins(latest.agentId, latest.item!)
      if (result.next === 'oauth' && result.mcpProviderId) {
        signin.push({ slot: `mcp:${result.mcpProviderId}`, type: 'oauth', label: latest.item!.title, oauthApp: null, connected: false, mcpProviderId: result.mcpProviderId })
      }
      const outcome = outcomeOf(latest.item ?? null)
      if (signin.length === 0) {
        const ready = save(latest, { state: 'ready', signin: [], outcome }, scope, 'installing')
        if (ready) void continueAfter(ready, scope)
        return
      }
      const waiting = save(latest, { state: 'needs_signin', signin, outcome }, scope, 'installing')
      // A manual install with exactly one sign-in, an OAuth app's, starts it at once (DD11). Never an automatic one.
      if (waiting && !waiting.auto && signin.length === 1 && signin[0].type === 'oauth2_app' && signin[0].oauthApp) {
        try {
          await deps.authorizeSlot(waiting.agentId, signin[0].slot, signin[0].oauthApp.id)
          markStarted(scope, id, signin[0].slot, deps.now())
        } catch (err) {
          deps.log('warn', 'a proposal’s sign-in could not start', { proposalId: id, error: errorText(err) })
        }
      }
    } catch (err) {
      const latest = deps.proposals.get(scope.profileUserId, id)
      const failed = latest && latest.state === 'installing'
        ? save(latest, { state: 'failed', error: { code: (err as { code?: string })?.code ?? 'failed', message: errorText(err).slice(0, 300) || 'The install failed.' } }, scope, 'installing')
        : null
      if (failed) void continueAfter(failed, scope)
    } finally {
      running.delete(id)
    }
  }

  /** Install as new agent (phase 2): core creates the agent from its bundle; nothing about this agent's engine changes. */
  async function runAgentInstall(id: string, scope: CapabilityScope, retrying = false): Promise<void> {
    if (running.has(id)) return
    running.add(id)
    try {
      const row = deps.proposals.get(scope.profileUserId, id)
      if (!row || row.state !== 'installing') return
      const bundleId = row.item?.agent?.bundle_id
      if (!bundleId) throw Object.assign(new Error('This agent’s bundle cannot be read.'), { code: 'not_found' })
      // A retry may follow a POST whose reply was lost: if core already has the agent, do not create a second one.
      if (retrying) {
        const current = await resolveCoreItem(scope.profileUserId, row.item!.ref)
        if (current?.installed_state === 'installed') {
          const latestNow = deps.proposals.get(scope.profileUserId, id)
          if (!latestNow || latestNow.state !== 'installing') return
          const done = save(
            latestNow,
            { state: 'ready', outcome: { agentName: row.item!.title }, progress: patchStep(latestNow, 'create_agent', 'done') },
            scope,
            'installing'
          )
          if (done) void continueAfter(done, scope)
          return
        }
      }
      const installed = await deps.quickInstallAgent(scope.profileUserId, bundleId)
      const latest = deps.proposals.get(scope.profileUserId, id)
      if (!latest || latest.state !== 'installing') return
      const ready = save(
        latest,
        { state: 'ready', outcome: { agentId: installed.agentId, agentName: installed.agentName }, progress: patchStep(latest, 'create_agent', 'done') },
        scope,
        'installing'
      )
      if (ready) void continueAfter(ready, scope)
    } catch (err) {
      const latest = deps.proposals.get(scope.profileUserId, id)
      const code = typeof (err as { code?: unknown })?.code === 'string' ? (err as { code: string }).code : 'install_failed'
      const message = errorText(err).slice(0, 300) || 'The agent could not be installed.'
      const failed = latest && latest.state === 'installing'
        ? save(latest, { state: 'failed', error: { code, message }, progress: patchStep(latest, 'create_agent', 'failed', message) }, scope, 'installing')
        : null
      if (failed) void continueAfter(failed, scope)
    } finally {
      running.delete(id)
    }
  }

  /**
   * Use in this chat (phase 2, Q10): the article is fetched now, in the call (the card says Sharing…),
   * and its text, cut at {@link CAPABILITY_ARTICLE_MAX}, goes into the continuation. Gone (404): failed,
   * reported once. Not reached: the card stays as it was and says so.
   */
  async function shareArticle(row: CapabilityProposalRow, scope: CapabilityScope): Promise<CapabilityActionResult> {
    const item = row.item!
    const from = row.state
    const articleId = item.ref.slice('knowledge:'.length)
    let got: { status: number; body: unknown }
    try {
      got = await deps.coreGet(scope.profileUserId, `/api/v1/capabilities/knowledge-articles/${encodeURIComponent(articleId)}`)
    } catch (err) {
      deps.log('warn', 'core did not answer the knowledge article', { proposalId: row.id, error: errorText(err) })
      return REQUEST_FAILED
    }
    // A 404 without core's coded detail is an older core with no such route: nothing to fail, the card just cannot share.
    if (got.status === 404 && routeMissing(got.status, got.body)) {
      articleRouteMissing.add(scope.profileUserId)
      publish(row, scope.settingsUserId)
      return answer(row, scope)
    }
    if (got.status === 404) {
      const error = { code: 'not_found', message: 'This article is gone or no longer shared with you.' }
      // A retry that finds it still gone changes nothing: its failure was already reported.
      if (from === 'failed') return answer(save(row, { error }, scope, 'failed'), scope)
      const failed = save(row, { state: 'failed', action: 'use_in_chat', error }, scope, from)
      if (failed) void continueAfter(failed, scope)
      return answer(failed, scope)
    }
    if (got.status < 200 || got.status >= 300) return REQUEST_FAILED
    const body = got.body && typeof got.body === 'object' ? (got.body as Record<string, unknown>) : {}
    const source = body.source && typeof body.source === 'object' ? (body.source as Record<string, unknown>) : null
    const chars = Array.from(typeof body.content === 'string' ? body.content : '')
    const article: CapabilityArticle = {
      articleId,
      title: typeof body.title === 'string' && body.title.trim() !== '' ? body.title : item.title,
      sourceName: typeof source?.name === 'string' && source.name.trim() !== '' ? source.name : item.source.name,
      content: chars.slice(0, CAPABILITY_ARTICLE_MAX).join(''),
      truncated: chars.length > CAPABILITY_ARTICLE_MAX,
      length: chars.length,
      nonce: randomBytes(4).toString('hex')
    }
    const ready = save(
      row,
      { state: 'ready', action: 'use_in_chat', article, error: null, continuationPosted: false, outcome: { articleId, articleTruncated: article.truncated } },
      scope,
      from
    )
    if (ready) void continueAfter(ready, scope)
    return answer(ready, scope)
  }

  /**
   * The continuation, once (DD12): after the chat's turn ends, the next turn
   * is made to load what changed (only for `ready` and `undone`), then the
   * `[Cinna] …` message starts it.
   */
  async function continueAfter(row: CapabilityProposalRow, scope: CapabilityScope): Promise<void> {
    if (row.continuationPosted || posting.has(row.id) || !CAPABILITY_CONTINUATION_STATES.has(row.state) || !row.item) return
    posting.add(row.id)
    let claimedState: CapabilityProposalState | null = null
    try {
      await whenIdle(row.chatId)
      const latest = deps.proposals.get(scope.profileUserId, row.id)
      if (!latest || latest.continuationPosted || latest.state !== row.state) return
      const state = latest.state as 'ready' | 'dismissed' | 'failed' | 'undone'
      const action = actionOf(latest)
      // Only an addon added or removed changes what the engine loads; a phase-2 action never does.
      const phase2 = action !== null && CAPABILITY_PHASE2_ACTIONS.has(action)
      if ((state === 'ready' && !phase2) || state === 'undone') deps.prepareNextTurn(scope.settingsUserId, latest.agentId, latest.chatId)
      const content = continuationText({ state, item: latest.item!, signin: latest.signin ?? [], outcome: latest.outcome, error: latest.error, action, article: latest.article ?? null })
      const notice: CapabilitySystemNotice = { kind: 'capability_proposal', proposalId: latest.id, state, title: latest.item!.title, ...(action ? { action } : {}) }
      // Claimed before the turn starts, so a second path that reaches here posts nothing.
      const claimed = deps.proposals.update(latest.profileUserId, latest.id, { continuationPosted: true }, state, deps.now())
      if (!claimed) return
      claimedState = state
      await post(scope, latest.chatId, content, notice)
    } catch (err) {
      // A turn that did not start is not a posted continuation: release the claim so a later trigger can post it.
      if (claimedState) deps.proposals.update(row.profileUserId, row.id, { continuationPosted: false }, claimedState, deps.now())
      deps.log('warn', 'a proposal’s continuation was not posted', { proposalId: row.id, error: errorText(err) })
    } finally {
      posting.delete(row.id)
      // The state moved on while this one waited (an undo during the ready wait): its continuation is still owed.
      try {
        const after = deps.proposals.get(scope.profileUserId, row.id)
        if (after && after.state !== row.state && !after.continuationPosted) void continueAfter(after, scope)
      } catch { /* the next trigger posts it */ }
    }
  }

  /** The sign-in main or the person opened in the browser, until it settles. */
  function markStarted(scope: CapabilityScope, proposalId: string, slot: string, at: number | null): void {
    const row = deps.proposals.get(scope.profileUserId, proposalId)
    if (!row || row.state !== 'needs_signin') return
    const signin = (row.signin ?? []).map((entry) => (entry.slot === slot ? { ...entry, startedAt: at } : entry))
    save(row, { signin }, scope, 'needs_signin')
  }

  /**
   * A capability call in a conversation-mode chat is a building request (D4 revised):
   * the chat is switched here, in the call, with a status line and no turn of its own.
   */
  function switchAutomatically(chat: CapabilityChat): void {
    if (chat.buildingMode) return
    if (!deps.setBuilding(chat.userId, chat.id)) return
    chat.buildingMode = true
    deps.publish(CAPABILITIES_IPC.buildingChanged, { chatId: chat.id, building: true })
    try {
      deps.saveStatusLine(chat.id, BUILDING_MODE_STATUS, [{ kind: CINNA_NOTICE_PART_KIND, text: '', notice: { kind: 'building_mode' } }])
    } catch (err) {
      deps.log('warn', 'the building-mode status line was not saved', { chatId: chat.id, error: errorText(err) })
    }
  }

  /** Start the chat's next turn with a continuation; a turn that took the chat meanwhile is waited out, twice at most. */
  async function post(scope: CapabilityScope, chatId: string, content: string, notice: CapabilitySystemNotice): Promise<void> {
    const parts: MessagePart[] = [{ kind: CINNA_NOTICE_PART_KIND, text: '', notice }]
    for (let attempt = 0; ; attempt++) {
      await whenIdle(chatId)
      try {
        await deps.startContinuation(scope, chatId, content, parts)
        return
      } catch (err) {
        if (attempt >= 2 || !deps.isRunning(chatId)) throw err
      }
    }
  }

  function ownedRow(scope: CapabilityScope, proposalId: string): CapabilityProposalRow | null {
    const row = typeof proposalId === 'string' ? deps.proposals.get(scope.profileUserId, proposalId) : null
    if (!row || !deps.chat(scope.profileUserId, row.chatId)) return null
    return fresh(row)
  }

  function answer(row: CapabilityProposalRow | null, scope: CapabilityScope): CapabilityActionResult {
    return row ? { ok: true, proposal: toDto(row, scope.settingsUserId) } : INVALID_TRANSITION
  }

  /** Recompute every waiting proposal's sign-ins (a credential or connector changed); all connected → ready. */
  function refreshSignins(onlyMcp?: string): void {
    const scope = deps.currentScope()
    if (!scope) return
    let rows: CapabilityProposalRow[]
    try {
      rows = deps.proposals.listInStates(['needs_signin']).filter((row) => row.profileUserId === scope.profileUserId)
    } catch {
      return
    }
    for (const row of rows) {
      const signin = row.signin ?? []
      if (onlyMcp && !signin.some((entry) => entry.mcpProviderId === onlyMcp)) continue
      // A sign-in main opened that no longer waits (failed, cancelled, expired) reads as not started again.
      const stale = signin.some((entry) => entry.startedAt && !entry.connected && !entry.mcpProviderId && !deps.signinWaiting(row.agentId, entry.slot))
      const missing = row.item ? new Set(missingSignins(row.agentId, row.item).map((entry) => entry.slot)) : new Set<string>()
      const next = signin.map((entry) => ({
        ...entry,
        connected: entry.mcpProviderId ? deps.mcpConnected(entry.mcpProviderId) : !missing.has(entry.slot),
        ...(entry.startedAt && !entry.mcpProviderId && !deps.signinWaiting(row.agentId, entry.slot) ? { startedAt: null } : {})
      }))
      const changed = stale || next.some((entry, at) => entry.connected !== signin[at].connected)
      if (!changed && !next.every((entry) => entry.connected)) continue
      if (next.every((entry) => entry.connected)) {
        const ready = save(row, { state: 'ready', signin: next }, scope, 'needs_signin')
        if (ready) void continueAfter(ready, scope)
      } else save(row, { signin: next }, scope, 'needs_signin')
    }
  }

  const service = {
    /** `capabilities_search` (DD3): core's search, else the addon directory; refused unless the chat is building. */
    async search(session: CapabilitySession, input: SearchInput): Promise<CapabilitySearchOutput | CapabilitySearchRefusal | null> {
      const chat = sessionChat(session)
      if (!chat) return null
      const { profileUserId, settingsUserId } = session.scope
      const policy = deps.policy(settingsUserId)
      if (policy.agentProposals === 'off') return SEARCH_REFUSAL('disabled')
      if (!session.unattended) switchAutomatically(chat)
      const limit = input.limit || CAPABILITY_SEARCH_LIMIT_DEFAULT
      // No kinds: every addon kind and agents, and knowledge only for a query long enough to embed (core D9).
      const requested: CapabilityKind[] = input.kinds ?? [
        ...CAPABILITY_ADDON_KINDS,
        'agent',
        ...(input.q.trim().length >= CAPABILITY_KNOWLEDGE_MIN_QUERY ? (['knowledge'] as const) : [])
      ]
      const kinds = new Set(requested)
      const entries = (await agentEntries(settingsUserId, session.agentId)) ?? []
      const cinna = deps.isCinnaProfile(profileUserId)
      if (cinna) {
        const ask = (sent: CapabilityKind[]): Promise<{ status: number; body: unknown }> => {
          const params = new URLSearchParams({ q: input.q, kinds: sent.join(','), runs_on: 'desktop', limit: String(limit) })
          return deps.coreGet(profileUserId, `/api/v1/capabilities/search?${params.toString()}`)
        }
        const addonOnly = (list: CapabilityKind[]): CapabilityKind[] => list.filter((kind) => ADDON_KINDS.has(kind))
        let sent = coreLacksNewKinds.has(profileUserId) ? addonOnly(requested) : requested
        // Only knowledge or agents asked of a core that has neither: nothing can answer.
        if (sent.length === 0) return { data: [], count: 0 }
        let answer: { status: number; body: unknown } | null = null
        try {
          answer = await ask(sent)
          // A core before contract 1.37 refuses the new kinds (422): ask again for the addons, and remember it.
          if (answer.status === 422 && sent.some((kind) => NEW_KINDS.has(kind))) {
            // Remembered only when core's complaint is about the kinds; any other 422 is this call's.
            const detail = (answer.body as { detail?: unknown } | null)?.detail
            const coded = detail && typeof detail === 'object' ? (detail as { code?: unknown }).code : undefined
            if (coded === 'invalid_input' || JSON.stringify(detail ?? answer.body ?? '').toLowerCase().includes('kind')) {
              coreLacksNewKinds.add(profileUserId)
            }
            sent = addonOnly(sent)
            if (sent.length === 0) return { data: [], count: 0 }
            answer = await ask(sent)
          }
        } catch (err) {
          deps.log('warn', 'core capability search did not answer; using the addon directory', { error: errorText(err) })
        }
        if (answer && answer.status >= 200 && answer.status < 300) {
          // Whether "For this agent" can be offered is learnt here, before any card exists (the flag is memory only).
          if (!localAgentSupported.has(profileUserId)) void coreTrusts(profileUserId, {})
          const body = answer.body && typeof answer.body === 'object' ? (answer.body as { data?: unknown; warnings?: unknown }) : {}
          const data = body.data
          const rows = (Array.isArray(data) ? data : []).flatMap((raw): CapabilityRow[] => {
            const row = coreRow(raw)
            if (!row || !kinds.has(row.kind)) return []
            if (NEW_KINDS.has(row.kind)) {
              // Another person's agent connects as tools, which desktop does not offer.
              if (row.kind === 'agent' && row.agent?.sub_kind === 'discoverable_agent') return []
              return [row]
            }
            const parsed = parseCapabilityRef(row.ref)
            const entry = parsed ? entryOf(entries, settingsUserId, parsed) : null
            if (entry) {
              const own = rowOfEntry(entry, setupMissing(session.agentId, entry))
              return [{ ...row, installed_state: own?.installed_state ?? 'not_installed', actions: own?.actions ?? [] }]
            }
            return [{ ...row, installed_state: 'not_installed' as const, actions: [row.kind === 'mcp' ? ('connect' as const) : ('install' as const)] }]
          }).slice(0, limit)
          const warnings = Array.isArray(body.warnings) ? body.warnings.filter((warning): warning is string => typeof warning === 'string') : null
          return { data: rows, count: rows.length, ...(warnings ? { warnings } : {}) }
        }
        // A coded 404 (not_found) is an answer: nothing matched.
        if (answer && answer.status === 404 && !routeMissing(answer.status, answer.body)) return { data: [], count: 0 }
      }
      // An older core, an unanswered one, or no Cinna account: the directory this agent sees (addons only).
      const words = queryWords(input.q)
      const searched = await deps.directory.search(settingsUserId, session.agentId, input.q.slice(0, 200)).catch(() => null)
      const pool = new Map<string, AgentDirectoryEntry>()
      for (const entry of [...entries, ...(searched?.ok ? searched.entries : [])]) {
        const key = capabilityRef(entry.ref)
        if (!pool.has(key)) pool.set(key, entry)
      }
      const scored = [...pool.values()]
        .filter((entry) => entry.ref.source !== LOCAL_SOURCE)
        .filter((entry) => cinna || (entry.ref.source.startsWith(MCP_REGISTRY_PREFIX) && entry.kind === 'mcp'))
        .filter((entry) => kinds.has(entry.kind as CapabilityKind))
        .map((entry, order) => ({ entry, order, score: matchScore(entry, words) }))
        .filter((candidate) => candidate.score > 0)
        .sort((a, b) => b.score - a.score || a.order - b.order)
      const rows: CapabilityRow[] = []
      for (const { entry } of scored) {
        if (rows.length >= limit) break
        const row = rowOfEntry(entry, setupMissing(session.agentId, entry))
        if (row) rows.push(row)
      }
      return { data: rows, count: rows.length }
    },

    /** `capabilities_propose` (DD7): checks in core's order; every outcome is persisted. Null: the session is not this agent's chat. */
    async propose(session: CapabilitySession, input: CapabilityProposeInput, toolCallId: string | null): Promise<CapabilityProposeOutput | CapabilityToolFault | null> {
      const chat = sessionChat(session)
      if (!chat) return null
      const { profileUserId, settingsUserId } = session.scope
      const policy = deps.policy(settingsUserId)
      const base = { profileUserId, chatId: session.chatId, agentId: session.agentId, toolCallId, ref: input.ref, reason: input.reason }
      const refuse = (code: CapabilityRefusalCode, resolved: { item: CapabilityItem } | null): CapabilityProposeOutput => {
        const refusal = { code, message: CAPABILITY_REFUSAL_TEXT[code] }
        const row = deps.proposals.insert(
          { ...base, kind: resolved?.item.kind ?? null, item: resolved?.item ?? null, state: 'refused', auto: false, refusal, progress: null, signin: null, outcome: null, error: null },
          deps.now()
        )
        publish(row, settingsUserId)
        return { status: 'refused', proposal_id: row.id, refusal }
      }
      if (policy.agentProposals === 'off') return refuse('disabled', null)
      if (!session.unattended) switchAutomatically(chat)
      if (deps.proposals.listForChat(profileUserId, session.chatId).map(fresh).filter((row) => OPEN.includes(row.state)).length >= CAPABILITY_OPEN_PROPOSALS_MAX) return refuse('limit', null)
      if (NEW_KIND_REF.test(input.ref)) return proposeCoreItem(session, input, toolCallId, refuse)
      const resolved = await resolve(session, input.ref)
      if (!resolved) return refuse('not_found', null)
      const { entry, item, coreSource } = resolved
      if (notRunnable(entry)) return refuse('not_runnable', resolved)
      if (notAllowed(entry, policy)) return refuse('not_allowed', resolved)
      // Trust is core's, keyed by core's own source id; only an item not yet installed can use it.
      const localAgentId = localAgentIdOf(session.agentId)
      const trusts = entry.state !== 'added' && coreSource && item.source.trust === 'admin' ? await coreTrusts(profileUserId, { localAgentId }) : null
      // Counted again after the awaits: parallel proposes all passed the first count. The insert below is synchronous.
      const chatRows = deps.proposals.listForChat(profileUserId, session.chatId).map(fresh)
      if (chatRows.filter((row) => OPEN.includes(row.state)).length >= CAPABILITY_OPEN_PROPOSALS_MAX) return refuse('limit', resolved)
      const create = (state: CapabilityProposalState, extra: Partial<CapabilityProposalInsert> = {}): CapabilityProposalRow => {
        const row = deps.proposals.insert(
          { ...base, ref: item.ref, kind: item.kind, item, state, auto: false, refusal: null, progress: null, signin: null, outcome: null, error: null, ...extra },
          deps.now()
        )
        publish(row, settingsUserId)
        return row
      }
      if (entry.state === 'added') {
        const signin = missingSignins(session.agentId, item)
        if (entry.setupStep === 'oauth' && entry.mcpProviderId) {
          signin.push({ slot: `mcp:${entry.mcpProviderId}`, type: 'oauth', label: item.title, oauthApp: null, connected: false, mcpProviderId: entry.mcpProviderId })
        }
        if (signin.length === 0) return refuse('already_installed', resolved)
        const row = create('needs_signin', { signin, outcome: outcomeOf(item) })
        return { status: 'proposed', proposal_id: row.id, title: item.title, version: item.version }
      }
      const trusted = !!trusts && trustsSource(trusts, profileUserId, item.source.id, localAgentId)
      const guard = autoInstallGuard({ policy, item, entry, trusted, autoInChat: chatRows.filter((row) => row.auto).length, unattended: session.unattended })
      if (!guard) {
        const row = create('installing', { auto: true, action: item.kind === 'mcp' ? 'connect' : 'install' })
        void runInstall(row.id, session.scope)
        return { status: 'auto_installing', proposal_id: row.id, title: item.title, version: item.version }
      }
      // Which guard made it a plain proposal, only when the person had trusted the source.
      // "Always install from…" only where core's own source id is known and its trust store answered.
      const row = create('proposed', { canRemember: coreSource && trusts !== null && canRememberSource(policy, item, entry), ...(trusted ? { outcome: { autoSkipped: guard } } : {}) })
      return { status: 'proposed', proposal_id: row.id, title: item.title, version: item.version }
    },

    /** A chat's proposals, oldest first (stale installs read as failed). */
    list(scope: CapabilityScope, chatId: string): CapabilityProposalDto[] {
      if (typeof chatId !== 'string' || !deps.chat(scope.profileUserId, chatId)) return []
      return deps.proposals.listForChat(scope.profileUserId, chatId).map((row) => toDto(fresh(row), scope.settingsUserId))
    },

    async install(scope: CapabilityScope, proposalId: string, rememberSource?: 'agent' | 'user'): Promise<CapabilityActionResult> {
      const row = ownedRow(scope, proposalId)
      if (!row) return NOT_FOUND
      if (row.state !== 'proposed' || !row.item) return INVALID_TRANSITION
      // Install is the addons' action; a knowledge or agent card has its own (`act`).
      if (!row.kind || !ADDON_KINDS.has(row.kind)) return ACTION_NOT_AVAILABLE
      if (rememberSource) {
        const dto = toDto(row, scope.settingsUserId)
        const allowed = rememberSource === 'agent' ? dto.canRememberForAgent : dto.canRememberSource
        if (!allowed) return invalid('source_not_trustable', 'Installs from this source cannot be made automatic.')
        // "For this agent" is core's local_agent scope, keyed on the agent's manifest id (D13b); "all my agents" is the user scope.
        const localAgentId = localAgentIdOf(row.agentId)
        const body = rememberSource === 'agent' && localAgentId
          ? { scope: 'local_agent', local_agent_id: localAgentId, source_id: row.item.source.id }
          : { scope: 'user', source_id: row.item.source.id }
        // The install goes on whatever core answers: the person asked for it first; trust is the extra.
        try {
          const added = await deps.coreSend(scope.profileUserId, 'POST', TRUST_PATH, body)
          if (added.status < 200 || added.status >= 300) {
            if (routeMissing(added.status, added.body)) trustUnsupported.add(scope.profileUserId)
            // A server that refuses the scope does not have it: the option goes from the other cards.
            else if (body.scope === 'local_agent' && added.status === 422) localAgentSupported.set(scope.profileUserId, false)
            deps.log('warn', 'core did not keep the trusted source', { status: added.status })
          }
        } catch (err) {
          deps.log('warn', 'core did not keep the trusted source', { error: errorText(err) })
        }
      }
      const action: CapabilityCardAction = row.kind === 'mcp' ? 'connect' : 'install'
      const next = save(row, { state: 'installing', action, error: null, progress: initialSteps(row.kind, deps.isRunning(row.chatId)) }, scope, 'proposed')
      if (next) void runInstall(next.id, scope)
      return answer(next, scope)
    },

    /**
     * The card's action by name (phase 2 §5), only from `proposed` and only one the card offers.
     * `install`/`connect` are {@link install}; `open` opens the item's page and changes nothing;
     * `use_in_chat` fetches the article now; `delegate` is ready at once; `install_agent` runs in the background.
     */
    async act(scope: CapabilityScope, proposalId: string, action: CapabilityCardAction): Promise<CapabilityActionResult> {
      const row = ownedRow(scope, proposalId)
      if (!row) return NOT_FOUND
      if (!row.item) return INVALID_TRANSITION
      // Opening the item's page works in any state: it changes nothing.
      if (action === 'open') {
        const url = webUrl(row.item.web_url)
        if (!url) return ACTION_NOT_AVAILABLE
        try {
          await deps.openExternal(url)
        } catch (err) {
          deps.log('warn', 'a proposal’s page did not open', { proposalId, error: errorText(err) })
          return invalid('open_failed', 'The page could not be opened.')
        }
        return answer(row, scope)
      }
      if (row.state !== 'proposed') return INVALID_TRANSITION
      if (!cardActionsOf(row).includes(action)) return ACTION_NOT_AVAILABLE
      const item = row.item
      switch (action) {
        case 'install':
        case 'connect':
          return service.install(scope, proposalId)
        case 'use_in_chat':
          return shareArticle(row, scope)
        case 'delegate': {
          const agentId = item.agent?.agent_id
          if (!agentId) return ACTION_NOT_AVAILABLE
          const target = encodeTaskTarget({ kind: 'cloud', adapter: CINNA_ADAPTER_ID, agentId })
          const ready = save(row, { state: 'ready', action: 'delegate', error: null, outcome: { target, agentName: item.title } }, scope, 'proposed')
          if (ready) void continueAfter(ready, scope)
          return answer(ready, scope)
        }
        case 'install_agent': {
          const next = save(row, { state: 'installing', action: 'install_agent', error: null, progress: [{ step: 'create_agent', status: 'running' }] }, scope, 'proposed')
          if (next) void runAgentInstall(next.id, scope)
          return answer(next, scope)
        }
        default:
          return ACTION_NOT_AVAILABLE
      }
    },

    async dismiss(scope: CapabilityScope, proposalId: string): Promise<CapabilityActionResult> {
      const row = ownedRow(scope, proposalId)
      if (!row) return NOT_FOUND
      // A failed install can be put away too; its failure, once reported, is not reported again.
      if (row.state !== 'proposed' && row.state !== 'failed') return INVALID_TRANSITION
      const next = save(row, { state: 'dismissed' }, scope, row.state)
      if (next) void continueAfter(next, scope)
      return answer(next, scope)
    },

    async retry(scope: CapabilityScope, proposalId: string): Promise<CapabilityActionResult> {
      const row = ownedRow(scope, proposalId)
      if (!row) return NOT_FOUND
      if (row.state !== 'failed' || !row.item) return INVALID_TRANSITION
      // Retry runs the action that failed again.
      const action = actionOf(row)
      if (action === 'use_in_chat') return shareArticle(row, scope)
      if (action === 'install_agent') {
        const next = save(row, { state: 'installing', error: null, continuationPosted: false, progress: [{ step: 'create_agent', status: 'running' }] }, scope, 'failed')
        if (next) void runAgentInstall(next.id, scope, true)
        return answer(next, scope)
      }
      if (!row.kind || !ADDON_KINDS.has(row.kind)) return INVALID_TRANSITION
      // A retried install reports again when it ends.
      const next = save(row, { state: 'installing', error: null, continuationPosted: false, progress: initialSteps(row.kind, deps.isRunning(row.chatId)) }, scope, 'failed')
      if (next) void runInstall(next.id, scope)
      return answer(next, scope)
    },

    async skipSignin(scope: CapabilityScope, proposalId: string): Promise<CapabilityActionResult> {
      const row = ownedRow(scope, proposalId)
      if (!row) return NOT_FOUND
      if (row.state !== 'needs_signin') return INVALID_TRANSITION
      const skipped = (row.signin ?? []).filter((entry) => !entry.connected).map((entry) => entry.slot)
      const next = save(row, { state: 'ready', outcome: { ...(row.outcome ?? {}), signinSkipped: skipped } }, scope, 'needs_signin')
      if (next) void continueAfter(next, scope)
      return answer(next, scope)
    },

    /** Start one of the proposal's sign-ins in the system browser; the card follows the credential change. */
    async signin(scope: CapabilityScope, proposalId: string, slot: string): Promise<CapabilityActionResult> {
      const row = ownedRow(scope, proposalId)
      if (!row) return NOT_FOUND
      if (row.state !== 'needs_signin') return INVALID_TRANSITION
      const entry = (row.signin ?? []).find((candidate) => candidate.slot === slot)
      if (!entry) return invalid('unknown_slot', 'This proposal has no such sign-in.')
      if (entry.connected) return answer(row, scope)
      try {
        if (entry.mcpProviderId) {
          // The connector's interactive connect is its sign-in (the picker's); it resolves when the sign-in does.
          markStarted(scope, proposalId, entry.slot, deps.now())
          void deps.connectMcp(scope.settingsUserId, entry.mcpProviderId).then(
            () => refreshSignins(entry.mcpProviderId!),
            (err) => {
              deps.log('warn', 'a proposal’s connector sign-in failed', { proposalId, error: errorText(err) })
              markStarted(scope, proposalId, entry.slot, null)
            }
          )
        } else if (!(await deps.reopenSignin(row.agentId, entry.slot))) {
          // A flow already waiting for this slot is reopened, never started twice.
          await deps.authorizeSlot(row.agentId, entry.slot, entry.oauthApp?.id ?? null)
          markStarted(scope, proposalId, entry.slot, deps.now())
        }
      } catch (err) {
        const code = typeof (err as { code?: unknown })?.code === 'string' ? (err as { code: string }).code : 'signin_failed'
        return invalid(code, errorText(err).slice(0, 300) || 'The sign-in could not start.')
      }
      return answer(deps.proposals.get(scope.profileUserId, proposalId) ?? row, scope)
    },

    async undo(scope: CapabilityScope, proposalId: string): Promise<CapabilityActionResult> {
      const row = ownedRow(scope, proposalId)
      if (!row) return NOT_FOUND
      if (row.state !== 'ready' || !row.auto) return INVALID_TRANSITION
      const parsed = parseCapabilityRef(row.ref)
      if (!parsed) return INVALID_TRANSITION
      const removed = await deps.directory.remove(scope.settingsUserId, row.agentId, parsed)
      if (!removed.ok) return invalid(removed.code, removed.message)
      const next = save(row, { state: 'undone', continuationPosted: false }, scope, 'ready')
      if (next) void continueAfter(next, scope)
      return answer(next, scope)
    },

    buildingMode(scope: CapabilityScope, chatId: string): boolean {
      return typeof chatId === 'string' ? (deps.chat(scope.profileUserId, chatId)?.buildingMode ?? false) : false
    },

    /** The person's Switch to building (DD1): set once, then the continuation that starts the agent's next turn. */
    async switchToBuilding(scope: CapabilityScope, chatId: string): Promise<CapabilitySimpleResult> {
      const chat = typeof chatId === 'string' ? deps.chat(scope.profileUserId, chatId) : null
      if (!chat) return invalid('not_found', 'This chat is not one you can see.')
      if (!chat.agentId || !deps.offersTools(scope.settingsUserId, chat.agentId)) {
        return invalid('not_supported', 'Only a chat with a local agent has a building mode.')
      }
      if (chat.buildingMode) return { ok: true }
      if (!deps.setBuilding(chat.userId, chat.id)) return { ok: true }
      deps.publish(CAPABILITIES_IPC.buildingChanged, { chatId: chat.id, building: true })
      void post(scope, chat.id, BUILDING_MODE_CONTINUATION, { kind: 'building_mode' }).catch((err) =>
        deps.log('warn', 'the building-mode continuation was not posted', { chatId, error: errorText(err) })
      )
      return { ok: true }
    },

    /** The sources the person told core to install from by themselves (none off a Cinna server). */
    async trustedSources(scope: CapabilityScope): Promise<CapabilityTrustedSourceDto[]> {
      const rows = (await coreTrusts(scope.profileUserId, { all: true })) ?? []
      return rows.map((row) => ({
        id: row.id,
        scope: row.scope,
        agentId: row.agentId,
        localAgentId: row.localAgentId,
        agentName:
          row.scope === 'local_agent' && row.localAgentId
            ? deps.agentName(scope.settingsUserId, `folder:${row.localAgentId}`)
            : row.agentId
              ? (deps.agentName(scope.settingsUserId, row.agentId) ?? row.agentName)
              : null,
        sourceId: row.sourceId,
        sourceName: row.sourceName,
        createdAt: row.createdAt
      }))
    },

    async revokeTrustedSource(scope: CapabilityScope, id: string): Promise<CapabilitySimpleResult> {
      const gone = invalid('not_found', 'This source is not trusted any more.')
      if (typeof id !== 'string' || id === '' || !deps.isCinnaProfile(scope.profileUserId)) return gone
      try {
        const answer = await deps.coreSend(scope.profileUserId, 'DELETE', `${TRUST_PATH}/${encodeURIComponent(id)}`)
        if (answer.status >= 200 && answer.status < 300) return { ok: true }
        if (answer.status === 404) return gone
        return invalid('request_failed', 'The server did not remove this source. Try again.')
      } catch (err) {
        deps.log('warn', 'core did not remove the trusted source', { error: errorText(err) })
        return invalid('request_failed', 'The server could not be reached. Try again.')
      }
    },

    /** App start: installs the last app was running are failed, interrupted (no continuation: nobody is in the chat yet). */
    recoverInterrupted(): number {
      let count = 0
      for (const row of deps.proposals.listInStates(['installing'])) {
        const message = interruptedText(row, 'The app closed during the install.')
        if (deps.proposals.update(row.profileUserId, row.id, { state: 'failed', error: { code: 'interrupted', message } }, 'installing', deps.now())) count++
      }
      return count
    },

    /** App start: continuations a failed start or a quit left unposted (recent ones only), each after the chat's turn as usual. */
    postPendingContinuations(): number {
      const scope = deps.currentScope()
      if (!scope) return 0
      const since = deps.now() - PENDING_CONTINUATION_MS
      let count = 0
      // Not `failed`: an install the last quit interrupted is marked failed without anyone in the chat.
      for (const row of deps.proposals.listInStates(['ready', 'dismissed', 'undone'])) {
        if (row.profileUserId !== scope.profileUserId || row.continuationPosted || !row.item || row.updatedAt < since) continue
        count++
        void continueAfter(row, scope)
      }
      return count
    },

    /** Follow credential and connector changes for proposals waiting on a sign-in. */
    credentialsChanged(): void {
      refreshSignins()
    },
    mcpChanged(mcpProviderId: string): void {
      refreshSignins(mcpProviderId)
    },

    /** Tests: wait for the work an action started in the background. */
    _idle(chatId: string): Promise<void> {
      return whenIdle(chatId)
    }
  }
  return service
}

export type CapabilityService = ReturnType<typeof createCapabilityService>
