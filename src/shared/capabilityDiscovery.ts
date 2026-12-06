/**
 * Capability discovery: the `capabilities_search` / `capabilities_propose`
 * tools on the `cinna` MCP server, the proposal a propose call creates, and
 * the `[Cinna] …` continuation a proposal's final state posts.
 *
 * Names, shapes and refusal codes mirror cinna-core's `capabilities/1`
 * protocol (core plan §10): the tool output is snake_case because it is what
 * the agent reads, exactly as core's env toolset answers. The proposal the
 * renderer reads ({@link CapabilityProposalDto}) is desktop-local and
 * camelCase; its id is not core's.
 *
 * Shared because both processes read it: main validates calls and runs the
 * proposal (`services/capabilityDiscovery/`), the renderer draws the card and the
 * continuation's status line from the same types.
 */

/** The tools, as the agent's session lists them on the `cinna` server. */
export const CAPABILITIES_SEARCH_TOOL = 'capabilities_search'
export const CAPABILITIES_PROPOSE_TOOL = 'capabilities_propose'

/** The provider name the transcript rows carry (`tool_call.toolProvider`). */
export const CAPABILITIES_PROVIDER_NAME = 'Cinna capabilities'

export const CAPABILITY_KINDS = ['plugin', 'skill', 'mcp'] as const
export type CapabilityKind = (typeof CAPABILITY_KINDS)[number]

export const CAPABILITY_REASON_MAX = 300
export const CAPABILITY_QUERY_MAX = 200
export const CAPABILITY_SEARCH_LIMIT_DEFAULT = 10
/** A larger `limit` is answered with this many rows, never refused. */
export const CAPABILITY_SEARCH_LIMIT_MAX = 50

/** Open proposals (`proposed|installing|needs_signin`) per chat before `limit`. */
export const CAPABILITY_OPEN_PROPOSALS_MAX = 5
/** Automatic installs per chat (D5). */
export const CAPABILITY_AUTO_INSTALLS_MAX = 3

export const CAPABILITY_REFUSAL_CODES = [
  'not_found',
  'not_allowed',
  'not_runnable',
  'already_installed',
  'conversation_mode',
  'limit',
  'disabled'
] as const
export type CapabilityRefusalCode = (typeof CAPABILITY_REFUSAL_CODES)[number]

/** `AddonPolicy.agentProposals` (core `agent_proposals`). Absent → `auto_allowed` (Q7). */
export type AgentProposalsPolicy = 'off' | 'propose' | 'auto_allowed'
export const DEFAULT_AGENT_PROPOSALS: AgentProposalsPolicy = 'auto_allowed'

/**
 * A stored or core-sent `agent_proposals` as one of its three values. Missing (an
 * older core sends none) → the default, `auto_allowed` (Q7); a value this app does
 * not know (a newer core's) → `propose`, the cautious reading: a card the person
 * decides on, never an install.
 */
export function agentProposalsOf(raw: unknown): AgentProposalsPolicy {
  if (raw === 'off' || raw === 'propose' || raw === 'auto_allowed') return raw
  return raw === undefined || raw === null ? DEFAULT_AGENT_PROPOSALS : 'propose'
}

/** Who curates a source. Only `admin` may be trusted for auto-install (Q6). */
export type CapabilitySourceTrust = 'admin' | 'catalog' | 'public'

export type CapabilityAddType = 'skill' | 'command' | 'agent' | 'mcp_server' | 'hooks'
export type CapabilityInstalledState = 'not_installed' | 'installed' | 'installed_needs_setup'
export type CapabilityAction = 'install' | 'connect' | 'finish_setup'

/** One credential the item needs, as the directory lists it (`requires.credentials[]`). */
export interface CapabilityCredentialNeed {
  slot: string
  type: string
  description?: string | null
  oauth_app?: { id: string; name: string } | null
}

/**
 * One search row, core §10.1 field for field. Every field is catalog data from
 * the directory, never the agent's text.
 */
export interface CapabilityRow {
  /** `<AddonRef.source>:<AddonRef.id>`. */
  ref: string
  kind: CapabilityKind
  name: string
  title: string
  summary: string
  publisher: { name: string; verified: boolean } | null
  source: { type: string; id: string; name: string; trust: CapabilitySourceTrust }
  version: string | null
  digest: string | null
  adds: Array<{ type: CapabilityAddType; name: string }>
  requires: { credentials: CapabilityCredentialNeed[] }
  runs_code: boolean | null
  installed_state: CapabilityInstalledState | null
  actions: CapabilityAction[]
}

/** The card's trusted item: a row without the per-agent fields. */
export type CapabilityItem = Omit<CapabilityRow, 'installed_state' | 'actions'>

/** `capabilities_search` output. */
export interface CapabilitySearchOutput {
  data: CapabilityRow[]
  count: number
}

/** `capabilities_propose` output. A refusal is a normal result (`isError: false`). */
export type CapabilityProposeOutput =
  | { status: 'proposed' | 'auto_installing'; proposal_id: string; title: string; version: string | null }
  | { status: 'refused'; proposal_id: string; refusal: { code: CapabilityRefusalCode; message: string } }

/** A search refused before it ran (only `conversation_mode` and `disabled`). */
export interface CapabilitySearchRefusal {
  status: 'refused'
  refusal: { code: CapabilityRefusalCode; message: string }
}

/** Input or transport faults: `isError: true`, `structuredContent: {error}`. */
export type CapabilityToolErrorCode = 'invalid_input' | 'invalid_session'

export const CAPABILITY_STATES = [
  'proposed',
  'installing',
  'needs_signin',
  'ready',
  'dismissed',
  'failed',
  'refused',
  'undone'
] as const
export type CapabilityProposalState = (typeof CAPABILITY_STATES)[number]

/** States that post a continuation when reached. */
export const CAPABILITY_CONTINUATION_STATES: ReadonlySet<CapabilityProposalState> = new Set([
  'ready',
  'dismissed',
  'failed',
  'undone'
])

/**
 * Install steps, desktop's own: `wait_turn` (the agent's turn is still
 * running), `download` (download and verify), `pin`, `connectors`,
 * `credentials` (plugin); `link` (skill); `connect` (MCP connector).
 */
export type CapabilityStep = 'wait_turn' | 'download' | 'pin' | 'connectors' | 'credentials' | 'link' | 'connect'
export type CapabilityStepStatus = 'pending' | 'running' | 'done' | 'failed'

export interface CapabilityProgressStep {
  step: CapabilityStep
  status: CapabilityStepStatus
  detail?: string | null
}

/** One sign-in the proposal still needs, or has had. `slot` is the slot key `authorizeSlot` takes. */
export interface CapabilitySignin {
  slot: string
  type: string
  label: string
  oauthApp: { id: string; name: string } | null
  connected: boolean
  /** An MCP connector's own OAuth (not a credential slot). */
  mcpProviderId?: string | null
  /** Epoch ms: main opened this sign-in in the browser and it has not settled; the card reads it as waiting. */
  startedAt?: number | null
}

export interface CapabilityOutcome {
  /** New skills, commands and connectors, for the continuation. */
  skills?: string[]
  commands?: string[]
  mcpServers?: string[]
  /** Slots left unconnected by Skip sign-in. */
  signinSkipped?: string[]
  /** The auto-install guard that made this a plain proposal. */
  autoSkipped?: string | null
}

export interface CapabilityProposalDto {
  id: string
  chatId: string
  agentId: string
  toolCallId: string | null
  ref: string
  kind: CapabilityKind | null
  state: CapabilityProposalState
  auto: boolean
  /** Null only for a refusal whose ref did not resolve. */
  item: CapabilityItem | null
  /** The agent's words: plain text, drawn on its own labelled line only. */
  reason: string
  refusal: { code: CapabilityRefusalCode; message: string } | null
  progress: CapabilityProgressStep[]
  signin: CapabilitySignin[]
  outcome: CapabilityOutcome | null
  error: { code: string; message: string } | null
  canUndo: boolean
  canRememberSource: boolean
  createdAt: number
  updatedAt: number
}

/** A source the user trusts for auto-install (D5). `agentId` null = all my agents. */
export interface CapabilityTrustedSourceDto {
  id: string
  agentId: string | null
  agentName: string | null
  sourceId: string
  sourceName: string
  createdAt: number
}

/** IPC answers: data, never a thrown error (a thrown code does not survive IPC). */
export type CapabilityActionResult =
  | { ok: true; proposal: CapabilityProposalDto }
  | { ok: false; code: string; message: string }

/**
 * What a continuation's user message carries so the transcript draws a status
 * line from it (never from the content, which is addressed to the agent).
 */
export type CapabilitySystemNotice =
  | { kind: 'capability_proposal'; proposalId: string; state: 'ready' | 'dismissed' | 'failed' | 'undone'; title: string }
  | { kind: 'building_mode' }

export const CINNA_NOTICE_PREFIX = '[Cinna] '

/** The ref an {@link import('./addons/directory').AddonRef} is searched and proposed by. */
export function capabilityRef(ref: { source: string; id: string }): string {
  return `${ref.source}:${ref.id}`
}

/**
 * The AddonRef a capability ref names. Sources contain `:` themselves
 * (`mcp-registry:<registryId>`), so the id is after the last `:` that leaves
 * a known source shape: `mcp-registry:<registry>:<id>`, else split on the first.
 */
export function parseCapabilityRef(ref: string): { source: string; id: string } | null {
  if (typeof ref !== 'string' || ref.length === 0 || ref.length > 500) return null
  if (ref.startsWith('mcp-registry:')) {
    const rest = ref.slice('mcp-registry:'.length)
    const at = rest.indexOf(':')
    if (at <= 0 || at === rest.length - 1) return null
    return { source: `mcp-registry:${rest.slice(0, at)}`, id: rest.slice(at + 1) }
  }
  const at = ref.indexOf(':')
  if (at <= 0 || at === ref.length - 1) return null
  return { source: ref.slice(0, at), id: ref.slice(at + 1) }
}

/** Core §4 wording, built from the item — never from the agent's reason. */
export function continuationText(input: {
  state: 'ready' | 'dismissed' | 'failed' | 'undone'
  item: Pick<CapabilityItem, 'title' | 'version' | 'kind'>
  signin?: CapabilitySignin[]
  outcome?: CapabilityOutcome | null
  error?: { message: string } | null
}): string {
  const { title, version, kind } = input.item
  switch (input.state) {
    case 'ready': {
      const parts = [`The user installed ${title}${version ? ` ${version}` : ''} (${kind}).`]
      const skipped = new Set(input.outcome?.signinSkipped ?? [])
      // `label (slot)`, the slot as core names it (a desktop `skill:` key loses its prefix); a local connector's sign-in has no slot.
      const creds = (input.signin ?? []).map((s) => {
        const who = s.slot.startsWith('mcp:') ? s.label : `${s.label} (${s.slot.replace(/^skill:/, '')})`
        return s.connected ? `${who} connected` : skipped.has(s.slot) ? `${who} not connected (sign-in skipped)` : `${who} not connected`
      })
      if (creds.length > 0) parts.push(`Credentials: ${creds.join('; ')}.`)
      if (input.outcome?.skills?.length) parts.push(`New skills: ${input.outcome.skills.join(', ')}.`)
      if (input.outcome?.commands?.length) parts.push(`New commands: ${input.outcome.commands.join(', ')}.`)
      if (input.outcome?.mcpServers?.length) parts.push(`New MCP servers: ${input.outcome.mcpServers.join(', ')}.`)
      parts.push('Continue the task.')
      return CINNA_NOTICE_PREFIX + parts.join(' ')
    }
    case 'dismissed':
      return `${CINNA_NOTICE_PREFIX}The user dismissed ${title}. Do not set it up by hand without asking the user first.`
    case 'failed':
      return `${CINNA_NOTICE_PREFIX}Installing ${title} failed: ${input.error?.message ?? 'unknown error'}.`
    case 'undone':
      return `${CINNA_NOTICE_PREFIX}The user removed ${title}, which had been installed automatically.`
  }
}

export const BUILDING_MODE_CONTINUATION = `${CINNA_NOTICE_PREFIX}The user switched this chat to building mode. Continue the task.`

/** The status line row's text when a capability call switched the chat by itself; no turn follows it. */
export const BUILDING_MODE_STATUS = `${CINNA_NOTICE_PREFIX}This chat switched to building mode.`

/** IPC channels (`ipc/capabilityDiscovery.ipc.ts`). Every answer is data. */
export const CAPABILITIES_IPC = {
  /** `{chatId}` → `CapabilityProposalDto[]`, oldest first (the card matches by `toolCallId`). */
  list: 'capabilities:list',
  /** `{proposalId, rememberSource?: 'agent'|'user'}` → {@link CapabilityActionResult}. */
  install: 'capabilities:install',
  dismiss: 'capabilities:dismiss',
  retry: 'capabilities:retry',
  skipSignin: 'capabilities:skip-signin',
  /** Start the sign-in of one of the proposal's `signin[]` entries (system browser). `{proposalId, slot}`. */
  signin: 'capabilities:signin',
  undo: 'capabilities:undo',
  /** `{chatId}` → `{ok:true} | {ok:false, code, message}`: the "Switch to building" chip. */
  switchToBuilding: 'capabilities:switch-to-building',
  /** `{chatId}` → `boolean`. */
  buildingMode: 'capabilities:building-mode',
  trustedSources: 'capabilities:trusted-sources',
  /** `{id}` → `{ok:true} | {ok:false, code, message}`. */
  revokeTrustedSource: 'capabilities:revoke-trusted-source',
  /** main → renderer: one proposal changed (`CapabilityProposalDto`). */
  updated: 'capabilities:proposal-updated',
  /** main → renderer: a chat's building flag changed (`{chatId, building}`). */
  buildingChanged: 'capabilities:building-changed'
} as const

export type CapabilitySimpleResult = { ok: true } | { ok: false; code: string; message: string }

/**
 * A continuation is a `role: 'system'` message (desktop-authored turn, origin
 * `cinna`) whose `parts` is one `{kind: 'cinna_notice', notice}` part: the
 * transcript draws it as a status line from `notice`, never from `content`.
 */
export const CINNA_NOTICE_PART_KIND = 'cinna_notice'

/** The notice a persisted message's parts carry, or null. */
export function cinnaNoticeOf(parts: unknown): CapabilitySystemNotice | null {
  if (!Array.isArray(parts) || parts.length === 0) return null
  const part = parts[0] as { kind?: unknown; notice?: unknown } | null
  if (!part || part.kind !== CINNA_NOTICE_PART_KIND || !part.notice || typeof part.notice !== 'object') return null
  const notice = part.notice as Record<string, unknown>
  if (notice.kind === 'building_mode') return { kind: 'building_mode' }
  if (
    notice.kind === 'capability_proposal' &&
    typeof notice.proposalId === 'string' &&
    typeof notice.title === 'string' &&
    (notice.state === 'ready' || notice.state === 'dismissed' || notice.state === 'failed' || notice.state === 'undone')
  ) {
    return { kind: 'capability_proposal', proposalId: notice.proposalId, state: notice.state, title: notice.title }
  }
  return null
}
