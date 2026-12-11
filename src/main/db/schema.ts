import type { DelegationOriginKind, DelegationTargetKind, DelegationChannel, DelegationState, DelegationDispatchState, DelegationReply } from '../../shared/delegations'
import type { ScriptRuntimeCheckpoint } from '../tasks/scriptRuntimeTypes'
import type { LocalScheduleDefinition, LocalScheduleOccurrence, ScheduleCommandOutcome } from '../../shared/localSchedules'
import type { TaskScript } from '../../shared/taskScript'
import type { TaskRuntimeCheckpoint } from '../tasks/runtimeTypes'
import { sqliteTable, text, integer, blob, primaryKey, real } from 'drizzle-orm/sqlite-core'
import type { MessagePart } from '../../shared/messageParts'
import type { RemoteAgentMetadata } from '../../shared/agentMetadata'
import type { MessageAttachment } from '../../shared/attachments'
import type { CliCommand } from '../../shared/cliCommands'
import type { JobDepDescriptor, JobSyncManifest } from '../../shared/sync'
import type { ChatRouter } from '../../shared/chatRouting'
import type { ChatOrigin } from '../../shared/chatOrigin'
import type { ArtifactKind, ArtifactVisibility } from '../../shared/artifacts'
import type { ChatRunResultStatus } from '../../shared/chatRunResult'
import type { MessageTelemetry, SessionTelemetry } from '../../shared/sessionTelemetry'
import type { RuntimeModelCatalog } from '../../shared/runtimeModelCatalog'
import type { InputRequest, InputResumeMode } from '../../shared/runEvents'
import type { RecordedHandoverExecution, HandoverReportStatus, HandoverState } from '../../shared/handovers'
import type { RequestResolution } from '../../shared/localAgentRequests'
import type { TaskStatus } from '../../shared/taskStatus'
import type { TaskDispatchMode, TaskDispatchPauseReason } from '../../shared/taskDispatch'
import type { TaskHandoffReceipt } from '../../shared/taskHandoff'
import type {
  TaskArtifact,
  TaskAssignee,
  TaskCustomFields,
  TaskLocalFile,
  TaskBudget,
  TaskChatRole,
  TaskExecutor,
  TaskInputRequestStatus,
  TaskOrigin,
  TaskPriority,
  TaskRouter
} from '../../shared/tasks'

export const users = sqliteTable('users', {
  id: text('id').primaryKey(),
  type: text('type').notNull().default('local_user'), // 'local_user' | 'cinna_user'
  username: text('username').notNull().unique(),
  displayName: text('display_name').notNull(),
  passwordHash: text('password_hash'),
  salt: text('salt'),
  cinnaFullName: text('cinna_full_name'),
  cinnaServerUrl: text('cinna_server_url'),
  cinnaHostingType: text('cinna_hosting_type'), // 'cloud' | 'self_hosted'
  cinnaClientId: text('cinna_client_id'),
  cinnaAccessTokenEnc: blob('cinna_access_token_enc', { mode: 'buffer' }),
  cinnaRefreshTokenEnc: blob('cinna_refresh_token_enc', { mode: 'buffer' }),
  cinnaTokenExpiresAt: integer('cinna_token_expires_at'),
  createdAt: integer('created_at', { mode: 'timestamp' })
    .notNull()
    .$defaultFn(() => new Date())
})

export const llmProviders = sqliteTable('llm_providers', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().default('__default__'),
  type: text('type').notNull(), // 'anthropic' | 'openai' | 'gemini' | 'openai_compatible'
  name: text('name').notNull(),
  configRevision: integer('config_revision').notNull().default(0),
  apiKeyEncrypted: blob('api_key_enc', { mode: 'buffer' }),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  defaultModelId: text('default_model_id'),
  /**
   * Curated list of selectable model ids for a managed provider — the Cinna
   * account-config `suggested_models` (admin-curated `available_models`, else the
   * key's `discovered_models`). When non-empty it REPLACES the adapter's model
   * list in the picker (`providerService.listModels`), so the user only sees the
   * models the admin offered. Null/empty for local providers and managed
   * providers with no curation (the adapter list applies as before).
   */
  availableModels: text('available_models', { mode: 'json' }).$type<string[]>(),
  /**
   * Custom API base URL — used by `openai_compatible` providers (self-hosted /
   * enterprise gateways) so the OpenAI adapter targets the right endpoint.
   * Null for the native first-party providers.
   */
  baseUrl: text('base_url'),
  /**
   * True when this provider was auto-materialized from the Cinna account-config
   * endpoint. Sync owns the row content; the row is profile-scoped and read-only
   * in the user's own UI. See `accountConfigService` + `docs/llm/account_provisioning`.
   */
  managed: integer('managed', { mode: 'boolean' }).notNull().default(false),
  /**
   * For managed rows: true when the underlying Cinna credential was provisioned
   * by an admin (`is_admin_managed`), false when it's the user's own Cinna-account
   * credential. Drives the "Managed by your administrator" vs "From your account"
   * UI distinction. Always false for non-managed (local) providers.
   */
  adminManaged: integer('admin_managed', { mode: 'boolean' }).notNull().default(false),
  /**
   * For managed rows: the credential exists but cannot be used for API calls in
   * the app (e.g. an Anthropic OAuth token `sk-ant-oat…`, valid for the Claude
   * apps but not the Messages API). Such rows are still materialized so they show
   * in the AI-credentials list, but get no adapter and no auto-created chat mode;
   * the UI shows a "Not supported" badge. Always false for usable/local providers.
   */
  unsupported: integer('unsupported', { mode: 'boolean' }).notNull().default(false),
  createdAt: integer('created_at', { mode: 'timestamp' })
    .notNull()
    .$defaultFn(() => new Date())
})

export const mcpProviders = sqliteTable('mcp_providers', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().default('__default__'),
  name: text('name').notNull(),
  transportType: text('transport_type').notNull(), // 'stdio' | 'sse' | 'streamable-http'
  command: text('command'),
  args: text('args', { mode: 'json' }).$type<string[]>(),
  url: text('url'),
  env: text('env', { mode: 'json' }).$type<Record<string, string>>(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  authTokensEncrypted: blob('auth_tokens_enc', { mode: 'buffer' }),
  clientInfo: text('client_info', { mode: 'json' }).$type<Record<string, unknown>>(),
  oauthDiscoveryState: text('oauth_discovery_state', { mode: 'json' }).$type<import('@modelcontextprotocol/client').OAuthDiscoveryState>(),
  configRevision: integer('config_revision').notNull().default(0),
  /**
   * How a remote (sse / streamable-http) server authenticates: `'oauth'` (DCR,
   * the historic default — also covers servers needing no auth at all, since
   * the OAuth-capable transport just never hits a 401) or `'bearer'` (a static
   * token the user pastes in, sent as `Authorization: Bearer <token>`).
   * Unused for `stdio` transport.
   */
  authType: text('auth_type').notNull().default('oauth'), // 'oauth' | 'bearer'
  bearerTokenEncrypted: blob('bearer_token_enc', { mode: 'buffer' }),
  /**
   * True when this provider was auto-created from a synced job dependency
   * descriptor (disabled "finish setup" shell). Lets the UI mark it amber and
   * cleanup tools distinguish it from user-created providers. Never
   * auto-connected — the user finishes setup (creds/env) before it runs.
   */
  createdBySync: integer('created_by_sync', { mode: 'boolean' }).notNull().default(false),
  /**
   * The addon directory entry (`{source, id}`) this provider was created
   * from, or null for one the user set up by hand. The directory shows such a
   * provider once, as "On this computer", carrying the entry's metadata.
   */
  registryRef: text('registry_ref', { mode: 'json' }).$type<{ source: string; id: string }>(),
  /**
   * Who owns a provider the user did not set up by hand:
   * `plugin:<entry_uuid>@<archive_sha256>` for an MCP server of a pinned
   * marketplace plugin's snapshot, or null. Created with the pin, deleted once
   * no pin references the snapshot; only env values and credentials are editable.
   */
  managedBy: text('managed_by'),
  /**
   * A managed provider's values for its plugin's `${VAR}` placeholders: one
   * encrypted JSON object (safeStorage), read in main only, at launch.
   */
  envSecretEncrypted: blob('env_secret_enc', { mode: 'buffer' }),
  /** A managed provider's spec: its cached folder, the names the user fills in, declared headers (`mcp/managed.ts`). */
  managedSpec: text('managed_spec', { mode: 'json' }).$type<import('../mcp/managed').ManagedSpec>(),
  createdAt: integer('created_at', { mode: 'timestamp' })
    .notNull()
    .$defaultFn(() => new Date())
})

export const chats = sqliteTable('chats', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().default('__default__'),
  title: text('title').notNull().default('New Chat'),
  modelId: text('model_id'),
  providerId: text('provider_id'),
  modeId: text('mode_id'),
  agentId: text('agent_id'),
  /**
   * Who answers a message in this chat — `direct` (the bound agent, or the
   * local model when `agentId` is null), `human` (several agents, the user
   * addresses one per message), or `coordinator` (the local model conducts,
   * calling agents and MCP servers as tools). See `src/shared/chatRouting.ts`,
   * which is the only place the value is interpreted.
   */
  router: text('router').$type<ChatRouter>().notNull().default('direct'),
  /**
   * When a chat is spawned by a Job's `executeLocal`, this carries the
   * `job_runs.id` so the stream-completion hook can flip the run's status
   * without the renderer having to remember the pairing.
   */
  originatingJobRunId: text('originating_job_run_id'),
  /**
   * When true, the chat does not appear in the main Chats sidebar list.
   * Used by job-spawned chats so the user's chat list isn't cluttered with
   * every job run. The user can promote a hidden chat to the list via the
   * "Move to Chats" button on the run row (which clears this flag).
   */
  hiddenFromList: integer('hidden_from_list', { mode: 'boolean' }).notNull().default(false),
  /**
   * Who opened the chat (`shared/chatOrigin.ts`). Written once at creation and
   * never changed; the desktop-notification decision reads it.
   */
  origin: text('origin').$type<ChatOrigin>().notNull().default('user'),
  /**
   * A blank kit agent's guided first build: its turns carry the guidance in
   * the turn header and it is offered `build_brief_propose`. Validated and
   * written once by main when the new chat is bound (`chatService.update`),
   * never changed after.
   */
  guidedBuild: integer('guided_build', { mode: 'boolean' }).notNull().default(false),
  /**
   * The person switched this chat to building mode (capability discovery DD1):
   * the agent's `capabilities_search` / `capabilities_propose` answer only
   * here. Set only by the "Switch to building" action (`capabilities:switch-to-building`),
   * never by the agent, and never cleared in v1.
   */
  buildingMode: integer('building_mode', { mode: 'boolean' }).notNull().default(false),
  /**
   * The dashboard whose chat panel opened this chat (Dashboards D3), or null.
   * Written once at creation by `dashboards:panel-chat`; nulled when the
   * dashboard is deleted. The run service accepts a `dashboardContext` only
   * for a chat whose origin is that dashboard.
   */
  originDashboardId: text('origin_dashboard_id'),
  /**
   * The Agent Vault this chat's transcript lives in, or null. Set once by
   * main when the chat is bound to a vault agent; such a chat is a stub here
   * (title "<agent> · <date>") and its messages never reach SQLite (D23, D30).
   */
  vaultId: text('vault_id'),
  /**
   * The user message (core `/messages`) opened in this chat, or null (user
   * messages D7). Set once, when the person opens a received message with an
   * agent; such a chat offers `messages_send` its `reply_to`, and a delegation
   * from it never takes the standing Cloud grant.
   */
  openedMessageId: text('opened_message_id'),
  /**
   * A placeholder title main gave the chat at creation (a dashboard panel's
   * "<dashboard> · <agent>"), or null. While `title` still equals it, auto
   * titling treats the title as untouched, as it does `'New Chat'`.
   */
  initialTitle: text('initial_title'),
  /**
   * The chat's place in the sidebar's Pinned block, higher first; null when
   * not pinned. Pinning takes the highest rank + 1, and a drag inside Pinned
   * writes a rank between its new neighbours. Never bumps `updatedAt`.
   */
  pinnedRank: real('pinned_rank'),
  /**
   * A rank the user gave the chat by dragging it inside its Chats-list group,
   * on the same scale as the recency (ms) it replaces; null for a chat never
   * dragged, which sorts by its recency. It holds the chat's place against
   * later activity. Never bumps `updatedAt`.
   */
  sortKey: real('sort_key'),
  deletedAt: integer('deleted_at', { mode: 'timestamp' }),
  createdAt: integer('created_at', { mode: 'timestamp' })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer('updated_at', { mode: 'timestamp' })
    .notNull()
    .$defaultFn(() => new Date())
})

/**
 * The last known telemetry of a chat's agent session (`shared/sessionTelemetry`),
 * one JSON document per chat, so it survives restarts.
 */
export const sessionTelemetry = sqliteTable('session_telemetry', {
  chatId: text('chat_id').primaryKey().references(() => chats.id, { onDelete: 'cascade' }),
  json: text('json', { mode: 'json' }).notNull().$type<SessionTelemetry>(),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull()
})

export const chatRunResults = sqliteTable('chat_run_results', {
  chatId: text('chat_id').primaryKey().references(() => chats.id, { onDelete: 'cascade' }),
  runId: text('run_id').notNull(),
  status: text('status').$type<ChatRunResultStatus>().notNull(),
  unread: integer('unread', { mode: 'boolean' }).notNull().default(true)
})

/** A direct-chat agent turn that has started and not yet ended. See `migrations/inflight-turns.ts`. */
export const inflightTurns = sqliteTable('inflight_turns', {
  id: text('id').primaryKey(),
  profileId: text('profile_id').notNull(),
  chatId: text('chat_id').notNull().references(() => chats.id, { onDelete: 'cascade' }),
  agentId: text('agent_id').notNull(),
  driver: text('driver').notNull(),
  userMessageId: text('user_message_id'),
  draftMessageId: text('draft_message_id'),
  startedAt: integer('started_at', { mode: 'timestamp_ms' }).notNull()
})

export const chatMcpProviders = sqliteTable(
  'chat_mcp_providers',
  {
    chatId: text('chat_id')
      .notNull()
      .references(() => chats.id, { onDelete: 'cascade' }),
    mcpProviderId: text('mcp_provider_id')
      .notNull()
      .references(() => mcpProviders.id, { onDelete: 'cascade' })
  },
  (table) => [primaryKey({ columns: [table.chatId, table.mcpProviderId] })]
)

/**
 * MCP connectors attached to a folder agent as addons: every session of that
 * agent is offered their tools through the conductor bridge. A link only — the
 * connector stays in the global list. See `db/agentMcp.ts`.
 */
export const agentMcpProviders = sqliteTable(
  'agent_mcp_providers',
  {
    agentId: text('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    mcpProviderId: text('mcp_provider_id')
      .notNull()
      .references(() => mcpProviders.id, { onDelete: 'cascade' }),
    createdAt: integer('created_at', { mode: 'timestamp' })
      .notNull()
      .$defaultFn(() => new Date()),
    /**
     * Who attached it: null for the user (the directory, the picker), `'plugin'`
     * for a plugin's sync. A plugin's sync lets go only of what a plugin
     * attached; the user attaching a plugin-attached connector claims it.
     */
    attachedBy: text('attached_by').$type<'plugin'>()
  },
  (table) => [primaryKey({ columns: [table.agentId, table.mcpProviderId] })]
)

/**
 * A folder agent's addons turned off on this computer: `plugin:<pin name>` or
 * `mcp:<mcp_provider_id>`. A row means off. Not in the manifest — a local,
 * temporary choice that works on a read-only team agent too. See
 * `db/agentAddonOff.ts`.
 */
export const agentAddonOff = sqliteTable(
  'agent_addon_off',
  {
    agentId: text('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    addonKey: text('addon_key').notNull(),
    createdAt: integer('created_at', { mode: 'timestamp' })
      .notNull()
      .$defaultFn(() => new Date())
  },
  (table) => [primaryKey({ columns: [table.agentId, table.addonKey] })]
)

/**
 * On-demand MCP attachments: MCPs the user `@-mentions` into a specific chat
 * to engage them lazily without bloating every chat's token budget. Lives
 * separately from `chat_mcp_providers` (which is owned by the chat mode) so
 * the user's per-chat engagements don't tangle with the mode's baseline set.
 *
 * `pendingAnnounce = true` means the silent "User specifically enabled MCP X"
 * prefix is still owed on the next send — flipped to false after the prefix
 * is consumed so follow-up turns don't repeat the announcement.
 */
export const chatOnDemandMcps = sqliteTable(
  'chat_on_demand_mcps',
  {
    chatId: text('chat_id')
      .notNull()
      .references(() => chats.id, { onDelete: 'cascade' }),
    mcpProviderId: text('mcp_provider_id')
      .notNull()
      .references(() => mcpProviders.id, { onDelete: 'cascade' }),
    pendingAnnounce: integer('pending_announce', { mode: 'boolean' })
      .notNull()
      .default(true),
    createdAt: integer('created_at', { mode: 'timestamp' })
      .notNull()
      .$defaultFn(() => new Date())
  },
  (table) => [primaryKey({ columns: [table.chatId, table.mcpProviderId] })]
)

export const chatModes = sqliteTable('chat_modes', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().default('__default__'),
  name: text('name').notNull(),
  providerId: text('provider_id'),
  modelId: text('model_id'),
  engine: text('engine').$type<import('../../shared/engine').AgentEngine>(),
  systemPrompt: text('system_prompt').notNull().default(''),
  toolPolicy: text('tool_policy').$type<import('../../shared/chatModeRuntime').ChatToolPolicy>().notNull().default('connectors'),
  /** Work tier (`simple` | `medium` | `complex`), shown as Effort; null = no preference. */
  complexity: text('complexity').$type<import('../../shared/modelFamilies').WorkComplexity>(),
  /**
   * Set only on a runtime mode: the engine it stands for. Unique per user where
   * not null (partial index `chat_modes_builtin_engine`, created by the migration).
   */
  builtinEngine: text('builtin_engine').$type<import('../../shared/engine').AgentEngine>(),
  mcpProviderIds: text('mcp_provider_ids', { mode: 'json' }).$type<string[]>().default([]),
  colorPreset: text('color_preset').notNull().default('slate'),
  isDefault: integer('is_default', { mode: 'boolean' }).notNull().default(false),
  /**
   * True when this mode was auto-materialized from the Cinna account-config
   * endpoint (one default mode per provisioned credential). Profile-scoped,
   * sync-owned, read-only in the user's own UI. Mirrors `llmProviders.managed`.
   */
  managed: integer('managed', { mode: 'boolean' }).notNull().default(false),
  /** Mirrors {@link llmProviders.adminManaged} for the mode's credential. */
  adminManaged: integer('admin_managed', { mode: 'boolean' }).notNull().default(false),
  createdAt: integer('created_at', { mode: 'timestamp' })
    .notNull()
    .$defaultFn(() => new Date())
})

export const agents = sqliteTable('agents', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().default('__default__'),
  name: text('name').notNull(),
  description: text('description'),
  protocol: text('protocol').notNull(), // 'a2a' (extensible: more protocols later)
  cardUrl: text('card_url'), // A2A: well-known agent card URL
  endpointUrl: text('endpoint_url'), // resolved endpoint from agent card
  protocolInterfaceUrl: text('protocol_interface_url'), // resolved 0.3.x-compatible endpoint URL
  protocolInterfaceVersion: text('protocol_interface_version'), // matched protocol version (e.g. "0.3.0")
  accessTokenEncrypted: blob('access_token_enc', { mode: 'buffer' }),
  cardData: text('card_data', { mode: 'json' }).$type<Record<string, unknown>>(), // cached agent card JSON
  skills: text('skills', { mode: 'json' }).$type<Array<{ id: string; name: string; description?: string }>>(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  source: text('source').notNull().default('local'), // 'local' | 'remote' | 'folder'
  remoteTargetType: text('remote_target_type'), // 'agent' | 'app_mcp_route' | 'identity'
  remoteTargetId: text('remote_target_id'), // UUID from Cinna backend
  remoteMetadata: text('remote_metadata', { mode: 'json' }).$type<RemoteAgentMetadata>(), // entrypoint_prompt, example_prompts, etc.
  /**
   * True when this (local) agent was auto-created from a synced job dependency
   * descriptor — a disabled shell carrying just the card URL. The user enables
   * + configures it to finish setup; card fetch/token happen then.
   */
  createdBySync: integer('created_by_sync', { mode: 'boolean' }).notNull().default(false),
  /**
   * Folder agents only (`source = 'folder'`): the absolute path of the agent
   * folder on this machine. Null for A2A and Cinna-synced agents. Machine-local
   * and never synced — {@link agentRowToDescriptor} skips non-`'local'` rows.
   */
  localPath: text('local_path'),
  /** Folder agents only: the {@link agentRoots} row this folder was scanned
   *  from. No SQL FK on purpose — see `migrations/agent-roots.ts`. */
  localRootId: text('local_root_id'),
  /**
   * Which driver runs this agent. Every insert writes it; migrations backfill
   * legacy rows. Unknown values remain stored and visible but refuse execution.
   * Folder agents use ACP with their launcher in driverConfig.
   */
  driver: text('driver'),
  /** Driver-owned settings. Includes the ACP launcher; never a secret store. */
  driverConfig: text('driver_config', { mode: 'json' }).$type<Record<string, unknown>>(),
  createdAt: integer('created_at', { mode: 'timestamp' })
    .notNull()
    .$defaultFn(() => new Date())
})

/**
 * Registered agents roots — the workshop folders the scanner walks. Exactly one
 * row per user carries `isDefault`: the agents home (`~/CinnaAgents`
 * unless the `localAgentsHome` app setting overrides it). Extra rows are folders
 * the user adopted, e.g. an existing kit workshop.
 *
 * Everything about a folder agent lives in the folder (Invariant 1); this table
 * only remembers *where to look*.
 */
export const agentRoots = sqliteTable('agent_roots', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull(),
  /** Absolute path of the workshop root (the folder containing `Local/`). */
  path: text('path').notNull(),
  /** Display name for the sidebar group. */
  label: text('label').notNull(),
  isDefault: integer('is_default', { mode: 'boolean' }).notNull().default(false),
  /**
   * `'workshop'` — the kit shape: templates installed, agents under `Local/`.
   * `'external'` — a folder the user pointed at, walked for `AGENT.md` /
   * `AGENTS.md` / `CLAUDE.md`, never
   * written into. See `AgentRootKind` in `src/shared/localAgents.ts`.
   */
  kind: text('kind').notNull().default('workshop'),
  createdAt: integer('created_at', { mode: 'timestamp' })
    .notNull()
    .$defaultFn(() => new Date())
})

/**
 * On-demand agent attachments: agents the user `@-mentions` into a specific
 * chat so the orchestrator (local LLM) can call them as emulated MCP tools.
 * Mirrors {@link chatOnDemandMcps} exactly — lives separately from chat-mode
 * config so per-chat engagements don't tangle with the mode's baseline set.
 *
 * `pendingAnnounce = true` means the silent "User specifically enabled agent X"
 * prefix is still owed on the next send — flipped to false after the prefix
 * is consumed so follow-up turns don't repeat the announcement.
 */
export const chatOnDemandAgents = sqliteTable(
  'chat_on_demand_agents',
  {
    chatId: text('chat_id')
      .notNull()
      .references(() => chats.id, { onDelete: 'cascade' }),
    agentId: text('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    pendingAnnounce: integer('pending_announce', { mode: 'boolean' })
      .notNull()
      .default(true),
    createdAt: integer('created_at', { mode: 'timestamp' })
      .notNull()
      .$defaultFn(() => new Date())
  },
  (table) => [primaryKey({ columns: [table.chatId, table.agentId] })]
)

/**
 * Per-profile enable/disable preference for synced agents. Sync owns the
 * `agents` row content (name, skills, etc.), so user-controllable state is
 * kept here — survives sync without being clobbered, and only affects whether
 * the agent appears in selectors.
 */
export const agentOverrides = sqliteTable(
  'agent_overrides',
  {
    userId: text('user_id').notNull(),
    agentId: text('agent_id').notNull(),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    updatedAt: integer('updated_at', { mode: 'timestamp' })
      .notNull()
      .$defaultFn(() => new Date())
  },
  (table) => [primaryKey({ columns: [table.userId, table.agentId] })]
)

/**
 * Per-profile ⌘1–⌘9 bindings: which agent a digit starts a chat with. Kept out
 * of {@link agentOverrides} because an override row carries `enabled`, and one
 * created only for a shortcut would enable a disabled agent. `(user_id,
 * agent_id)` is also unique — see `migrations/agent-shortcuts.ts`.
 */
export const agentShortcuts = sqliteTable(
  'agent_shortcuts',
  {
    userId: text('user_id').notNull(),
    slot: integer('slot').notNull(),
    agentId: text('agent_id').notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp' })
      .notNull()
      .$defaultFn(() => new Date())
  },
  (table) => [primaryKey({ columns: [table.userId, table.slot] })]
)

/**
 * Per-profile color preset of an agent (ids in `src/shared/agentColors.ts`).
 * Kept out of {@link agentOverrides} for the reason {@link agentShortcuts} is:
 * an override row carries `enabled`. No row means None — see
 * `migrations/agent-colors.ts`.
 */
export const agentColors = sqliteTable(
  'agent_colors',
  {
    userId: text('user_id').notNull(),
    agentId: text('agent_id').notNull(),
    preset: text('preset').notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp' })
      .notNull()
      .$defaultFn(() => new Date())
  },
  (table) => [primaryKey({ columns: [table.userId, table.agentId] })]
)

/** Agents a profile muted in the status overlay; a row means muted — see `migrations/agent-status-mutes.ts`. */
export const agentStatusMutes = sqliteTable(
  'agent_status_mutes',
  {
    userId: text('user_id').notNull(),
    agentId: text('agent_id').notNull(),
    createdAt: integer('created_at', { mode: 'timestamp' })
      .notNull()
      .$defaultFn(() => new Date())
  },
  (table) => [primaryKey({ columns: [table.userId, table.agentId] })]
)

/**
 * Files a profile pinned for an agent — see `migrations/agent-pinned-files.ts`.
 * `path` is relative to the agent folder when `inside`, absolute otherwise.
 */
export const agentPinnedFiles = sqliteTable(
  'agent_pinned_files',
  {
    userId: text('user_id').notNull(),
    agentId: text('agent_id').notNull(),
    path: text('path').notNull(),
    inside: integer('inside', { mode: 'boolean' }).notNull(),
    rank: real('rank').notNull(),
    createdAt: integer('created_at', { mode: 'timestamp' })
      .notNull()
      .$defaultFn(() => new Date())
  },
  (table) => [primaryKey({ columns: [table.userId, table.agentId, table.path] })]
)

/**
 * Per-profile enable/disable preference for sync-managed LLM providers and
 * chat modes (materialized from the Cinna account-config endpoint). The synced
 * rows in `llm_providers` / `chat_modes` are owned by account-config sync, so
 * the user's local on/off choice is kept here — survives re-sync (and a
 * remove/re-add round-trip) without being clobbered, exactly like
 * {@link agentOverrides}. `kind` discriminates the two resource families so one
 * table backs both. Manual cleanup of a deleted user's rows happens in
 * `userRepo.deleteWithCascade`.
 */
export const managedOverrides = sqliteTable(
  'managed_overrides',
  {
    userId: text('user_id').notNull(),
    kind: text('kind').notNull(), // 'provider' | 'mode'
    resourceId: text('resource_id').notNull(),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    // Per-mode model choice overriding the synced default (null = use default).
    modelId: text('model_id'),
    updatedAt: integer('updated_at', { mode: 'timestamp' })
      .notNull()
      .$defaultFn(() => new Date())
  },
  (table) => [primaryKey({ columns: [table.userId, table.kind, table.resourceId] })]
)

export const a2aSessions = sqliteTable('a2a_sessions', {
  id: text('id').primaryKey(),
  chatId: text('chat_id')
    .notNull()
    .references(() => chats.id, { onDelete: 'cascade' }),
  agentId: text('agent_id')
    .notNull()
    .references(() => agents.id, { onDelete: 'cascade' }),
  contextId: text('context_id'), // server-assigned context for conversation continuity
  taskId: text('task_id'), // server-assigned task id for the current/last task
  taskState: text('task_state'), // last known task state (working, completed, etc.)
  /** The engine the last prompted turn of this (chat, agent) was started on; null: none recorded. */
  runEngine: text('run_engine'),
  /** The model that turn asked its engine for; null beside an engine: the engine's own default. */
  runModel: text('run_model'),
  createdAt: integer('created_at', { mode: 'timestamp' })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer('updated_at', { mode: 'timestamp' })
    .notNull()
    .$defaultFn(() => new Date())
})

/** Private remote continuity; credential fingerprints never cross the IPC DTO. */
export const managedAgentSessions = sqliteTable('managed_agent_sessions', {
  id: text('id').primaryKey(),
  chatId: text('chat_id').notNull().references(() => chats.id, { onDelete: 'cascade' }),
  agentId: text('agent_id').notNull().references(() => agents.id, { onDelete: 'cascade' }),
  binding: text('binding').notNull(),
  sessionId: text('session_id').notNull(),
  state: text('state').notNull(),
  /** The current turn's acknowledged `user.message` id; relaunch recovery follows from it. */
  kickoffEventId: text('kickoff_event_id'),
  /** The chat's user row that kickoff answers; recovery follows it only for that row's turn. */
  kickoffMessageId: text('kickoff_message_id'),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date())
})

export const messages = sqliteTable('messages', {
  id: text('id').primaryKey(),
  chatId: text('chat_id')
    .notNull()
    .references(() => chats.id, { onDelete: 'cascade' }),
  role: text('role').notNull(), // 'user' | 'assistant' | 'tool_call' | 'error' | 'agent_transition'
  content: text('content').notNull(),
  toolCallId: text('tool_call_id'),
  toolName: text('tool_name'),
  toolInput: text('tool_input', { mode: 'json' }).$type<Record<string, unknown>>(),
  toolCalls: text('tool_calls', { mode: 'json' }).$type<
    Array<{ id: string; name: string; input: Record<string, unknown> }>
  >(),
  toolError: integer('tool_error', { mode: 'boolean' }),
  toolProvider: text('tool_provider'),
  /** Agent id backing an orchestrated agent tool-call (drives the sub-thread's
   *  per-agent hash color); null for MCP tool calls and non-tool rows. */
  toolAgentId: text('tool_agent_id'),
  parts: text('parts', { mode: 'json' }).$type<MessagePart[]>(),
  /** File attachments persisted on user messages — drives badge rendering. */
  attachments: text('attachments', { mode: 'json' }).$type<MessageAttachment[]>(),
  /** Agent a user turn was routed to in a direct-A2A chat (null for LLM root). */
  addressedAgentId: text('addressed_agent_id'),
  /** Agent that produced an assistant turn in a direct-A2A chat (null for LLM root). */
  sourceAgentId: text('source_agent_id'),
  /** What the runtime reported an assistant turn used (ACP agents); on the turn's last row. */
  telemetry: text('telemetry', { mode: 'json' }).$type<MessageTelemetry>(),
  /** The `/` command a user message was sent with (the composer's own entry); drives its command card. */
  command: text('command', { mode: 'json' }).$type<CliCommand>(),
  sortOrder: integer('sort_order').notNull(),
  createdAt: integer('created_at', { mode: 'timestamp' })
    .notNull()
    .$defaultFn(() => new Date())
})

/**
 * A Job is a reusable unit of work — a saved spec (title, description, prompt,
 * execution config) the user can run repeatedly. Profile-scoped (per-account).
 * Two execution variants:
 *   - 'local'      → spawns a new chat seeded with the prompt; existing chat
 *                    pipeline drives the conversation.
 *   - 'cinna_task' → POSTs to cinna-core /api/v1/tasks/; the conversation lives
 *                    on cinna-core, desktop keeps a pointer + status.
 */
export const jobs = sqliteTable('jobs', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull(),
  type: text('type').notNull().default('local'), // 'local' | 'cinna_task'
  title: text('title').notNull(),
  description: text('description'),
  prompt: text('prompt').notNull(),
  router: text('router').$type<'coordinator' | 'script'>(),
  script: text('script', { mode: 'json' }).$type<TaskScript>(),
  budget: text('budget', { mode: 'json' }).$type<TaskBudget>(),
  agentId: text('agent_id'),
  modeId: text('mode_id'),
  cinnaAgentId: text('cinna_agent_id'),
  cinnaPriority: text('cinna_priority'), // 'low' | 'normal' | 'high' | 'urgent'
  colorPreset: text('color_preset'),
  iconName: text('icon_name'),
  /**
   * Optional sidebar folder this job lives in. Null = job sits at the root
   * level of the Jobs sidebar. Folders are user-defined groupings (see
   * `jobFolders`). No FK — folder deletes set this column to null manually.
   */
  folderId: text('folder_id'),
  /**
   * Sort key within its parent (folder or root). Lower = closer to the top.
   * Drag-drop renumbers all rows in the affected group; new jobs are inserted
   * at the top (min - 1). Real number to allow occasional gap-based inserts
   * without renumbering, but the move handler still rewrites the full set.
   */
  position: integer('position').notNull().default(0),
  /**
   * Portable dependency manifest ({modeName, deps[]}) — the synced truth for a
   * job's agents/MCPs/mode. The `jobAgents`/`jobMcpProviders` join rows +
   * `modeId` are the materialized resolvable subset. See `shared/sync.ts`
   * `JobSyncManifest` and `src/main/sync/manifest.ts`.
   */
  syncDeps: text('sync_deps', { mode: 'json' }).$type<JobSyncManifest>(),
  deletedAt: integer('deleted_at', { mode: 'timestamp' }),
  createdAt: integer('created_at', { mode: 'timestamp' })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer('updated_at', { mode: 'timestamp' })
    .notNull()
    .$defaultFn(() => new Date())
})

/**
 * User-defined groupings for jobs in the sidebar. Profile-scoped. A folder is
 * a thin collapsible separator — it has a name, a sort position, and a
 * collapsed flag that persists across launches.
 */
export const jobFolders = sqliteTable('job_folders', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull(),
  name: text('name').notNull(),
  position: integer('position').notNull().default(0),
  collapsed: integer('collapsed', { mode: 'boolean' }).notNull().default(false),
  createdAt: integer('created_at', { mode: 'timestamp' })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer('updated_at', { mode: 'timestamp' })
    .notNull()
    .$defaultFn(() => new Date())
})

export const jobMcpProviders = sqliteTable(
  'job_mcp_providers',
  {
    jobId: text('job_id')
      .notNull()
      .references(() => jobs.id, { onDelete: 'cascade' }),
    mcpProviderId: text('mcp_provider_id')
      .notNull()
      .references(() => mcpProviders.id, { onDelete: 'cascade' })
  },
  (table) => [primaryKey({ columns: [table.jobId, table.mcpProviderId] })]
)

/**
 * Agents attached to a job. Replaces the single `jobs.agent_id` column so a
 * job can carry multiple counterparties: at run time `jobRouting`
 * (`src/shared/jobRouting.ts`) decides direct (one agent, no MCPs) vs. a
 * coordinated chat whose conductor is the first agent, by `position`, that can
 * conduct. Mirrors {@link jobMcpProviders}.
 */
export const jobAgents = sqliteTable(
  'job_agents',
  {
    jobId: text('job_id')
      .notNull()
      .references(() => jobs.id, { onDelete: 'cascade' }),
    agentId: text('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    /** The order the user picked; ties (legacy rows at 0) break on `agentId`. */
    position: integer('position').notNull().default(0)
  },
  (table) => [primaryKey({ columns: [table.jobId, table.agentId] })]
)

/**
 * One row per execution of a Job. For local runs `localChatId` points at the
 * spawned chat. For cinna_task runs `cinnaTaskId` + `cinnaShortCode` point at
 * the remote task. Status flips to a terminal value when the run finishes
 * (locally: when the first assistant turn finalizes; cinna: when polling
 * observes a terminal cinna-core status).
 */
export const jobRuns = sqliteTable('job_runs', {
  id: text('id').primaryKey(),
  jobId: text('job_id')
    .notNull()
    .references(() => jobs.id, { onDelete: 'cascade' }),
  userId: text('user_id').notNull(),
  type: text('type').notNull(), // 'local' | 'cinna_task'
  localChatId: text('local_chat_id').references(() => chats.id, { onDelete: 'set null' }),
  cinnaTaskId: text('cinna_task_id'),
  cinnaShortCode: text('cinna_short_code'),
  status: text('status').notNull().default('pending'), // pending | running | succeeded | failed | cancelled
  /**
   * The task this run produced (agent runtime plan, phase 5). Nullable: runs
   * that predate the tasks table are history, and `cinnaTaskId` /
   * `cinnaShortCode` above are mirrors of the task's `remoteId` / `remoteKey`
   * for one phase so a downgrade still finds the remote task.
   */
  taskId: text('task_id'),
  errorMessage: text('error_message'),
  startedAt: integer('started_at', { mode: 'timestamp' }),
  finishedAt: integer('finished_at', { mode: 'timestamp' }),
  createdAt: integer('created_at', { mode: 'timestamp' })
    .notNull()
    .$defaultFn(() => new Date())
})

/**
 * Tracks each agent's catch-up cursor per chat — the last message id that has
 * already been replayed to that agent. Catch-up packets start from the next
 * message after this cursor.
 *
 * What makes a `human` chat work: when the user addresses agent B after agent A
 * answered, B's driver is handed the thread it missed ahead of the user's text.
 * The cursor advances only when a turn **completes**, so a failed or cancelled
 * turn leaves the same gap for the retry to carry.
 *
 * A row exists only once an agent has taken a turn in the chat. No row means
 * "has seen nothing", which is what the first turn's whole-thread packet is.
 */
export const chatAgentCursors = sqliteTable(
  'chat_agent_cursors',
  {
    chatId: text('chat_id')
      .notNull()
      .references(() => chats.id, { onDelete: 'cascade' }),
    agentId: text('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    /** The last message this agent has been shown. Null while it has seen none. */
    lastMessageId: text('last_message_id'),
    updatedAt: integer('updated_at', { mode: 'timestamp' })
      .notNull()
      .$defaultFn(() => new Date())
  },
  (table) => [primaryKey({ columns: [table.chatId, table.agentId] })]
)

/**
 * The unit of work that outlives a chat view (agent runtime plan, phase 5).
 *
 * A task is a goal with a status, an assignee, a handoff note and artifacts.
 * SQLite is always where it lives; a linked profile may additionally carry it
 * to the user's other devices through app-sync, and bind it to a remote system
 * through a `RemoteTaskAdapter`. The status vocabulary is cinna-core's — see
 * `src/shared/taskStatus.ts` for why, and `migrations/tasks.ts` for why these
 * columns and not others.
 *
 * `origin` never changes; `executor` does, and flipping it is how work changes
 * hands. Field authority follows `executor` (`taskService`), not this table.
 */
export const tasks = sqliteTable('tasks', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull(),
  title: text('title').notNull(),
  /** The original ask, immutable once created. cinna's `original_message`. */
  goal: text('goal').notNull(),
  /** The working description, edited as the task is understood. cinna's `current_description`. */
  description: text('description'),
  status: text('status').$type<TaskStatus>().notNull().default('new'),
  priority: text('priority').$type<TaskPriority>().notNull().default('normal'),
  router: text('router').$type<TaskRouter>().notNull().default('direct'),

  origin: text('origin').$type<TaskOrigin>().notNull().default('local'),
  executor: text('executor').$type<TaskExecutor>().notNull().default('desktop'),
  /**
   * The sync device id running this task while `executor = 'desktop'`. Null
   * means *this* device, which is also what a profile with sync off always
   * has. The claim that keeps two devices from both believing they own a run.
   */
  executorDevice: text('executor_device'),

  /** Never synced — chats are not a synced collection, so a replica opens with no thread. */
  chatId: text('chat_id').references(() => chats.id, { onDelete: 'set null' }),
  /** Device-local `agents` row id. Never synced; `assigneeRef` travels instead. */
  assigneeAgentId: text('assignee_agent_id'),
  /** Display hint. May be stale, may name an agent that exists only on the remote. */
  assigneeName: text('assignee_name'),
  assigneeKind: text('assignee_kind')
    .$type<TaskAssignee['kind']>()
    .notNull()
    .default('model'),
  /** Portable assignee descriptor for app-sync — the `kind: 'agent'` arm of `JobDepDescriptor`. */
  assigneeRef: text('assignee_ref', { mode: 'json' }).$type<JobDepDescriptor | null>(),
  /** One level only. Enforced in `taskService`, not by the schema. */
  parentTaskId: text('parent_task_id'),
  /** Provenance. No FK: jobs can be deleted, and job runs do not sync at all. */
  jobId: text('job_id'),
  jobRunId: text('job_run_id'),

  /** The adapter's id. Null = a desktop-only task. Read nowhere outside `main/tasks/adapters/`. */
  remoteAdapter: text('remote_adapter'),
  remoteId: text('remote_id'),
  /** The remote's human key — a short code, `ENG-421`, `#1234`. Display only. */
  remoteKey: text('remote_key'),
  remoteUrl: text('remote_url'),
  /** Opaque to everything outside the adapter that wrote it. */
  remoteState: text('remote_state', { mode: 'json' }).$type<Record<string, unknown> | null>(),
  /** Per-device bookkeeping: never synced, or a peer inherits a watermark it never earned. */
  remoteSyncedAt: integer('remote_synced_at', { mode: 'timestamp' }),
  /** Field names changed since the last successful push. Dirty-field, never whole-record. */
  remoteDirty: text('remote_dirty', { mode: 'json' }).$type<string[] | null>(),

  handoffNote: text('handoff_note'),
  artifacts: text('artifacts', { mode: 'json' }).$type<TaskArtifact[] | null>(),
  /** Read by the headless task runner in phase 6; carried across sync from here. */
  budget: text('budget', { mode: 'json' }).$type<TaskBudget | null>(),
  script: text('script', { mode: 'json' }).$type<TaskScript>(),
  /** User-defined fields; null when the task has none. Synced; absent on the wire keeps the local value. */
  customFields: text('custom_fields', { mode: 'json' }).$type<TaskCustomFields | null>(),
  /** The home's own word for the status (a folder's `doing`); null when it has none. */
  statusLabel: text('status_label'),
  /**
   * The task lives on this machine only — its home is a folder path — so
   * device sync never sends it and never overwrites it. Set at creation.
   */
  deviceLocal: integer('device_local', { mode: 'boolean' }).notNull().default(false),
  /** sha256 of file content Cinna wrote. Never synced. */
  trustedDigest: text('trusted_digest'),
  /**
   * sha256 of content that came from outside Cinna with no file behind it (a
   * task made from a received user message): untrusted until `trustedDigest`
   * equals it, as a folder file's content is. Never synced.
   */
  outsideDigest: text('outside_digest'),
  /** The file a folder task lives in, as last read. Never synced. */
  localFile: text('local_file', { mode: 'json' }).$type<TaskLocalFile | null>(),
  /** The agent whose `tasks_create` made this task. Device-local; never synced. */
  createdByAgentId: text('created_by_agent_id'),
  /** The chat that agent called `tasks_create` from. Device-local; never synced. */
  createdByChatId: text('created_by_chat_id'),
  /** Depth in a chain of tool-created work (0 = not tool-created, or created outside any task). Never synced. */
  chainDepth: integer('chain_depth').notNull().default(0),
  /**
   * Why the task dispatcher left this task blocked (`TaskDto.dispatchNote`).
   * Device-local, never synced; cleared by every status write that leaves
   * `blocked` (`taskService.statusPatch`).
   */
  dispatchNote: text('dispatch_note'),
  /**
   * The folder agent whose task queue dispatched this task and still owns how
   * it settles: set when a dispatched run is accepted, kept while the task
   * waits on an ask (so the turn an answer resumes is settled by the report
   * rule too), cleared once the dispatcher settles it or any status other than
   * Active or Waiting is written. Device-local, never synced.
   */
  dispatchAgentId: text('dispatch_agent_id'),
  /**
   * The user started the task's current run (`task:start`, or Run next on its
   * agent's queue); an automatic start clears it, and a continuation (an Inbox
   * answer, a follow-up) leaves it. Device-local, never synced: whether a turn
   * here notifies is this device's business.
   */
  startedByUser: integer('started_by_user', { mode: 'boolean' }).notNull().default(false),
  /**
   * The conversation bound in `chatId` took this task on itself (`tasks_create`
   * with `category: active`, or an attaching `tasks_report`): only a report,
   * an answered ask or a person's move changes its status, never how a turn
   * ended. Travels in device sync; an older peer's payload keeps the local value.
   */
  sessionOwned: integer('session_owned', { mode: 'boolean' }).notNull().default(false),
  /**
   * Made by `inboxService.taskForChat` to hold a chat's first ask (a lazy
   * task), not by a person or an agent: the one kind that gives way to a task
   * the conversation takes on itself (`taskToolService.givesWay`). Set at
   * creation only. Device-local, never synced: a peer's copy reads false.
   */
  askBorn: integer('ask_born', { mode: 'boolean' }).notNull().default(false),
  errorMessage: text('error_message'),

  createdAt: integer('created_at', { mode: 'timestamp' })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer('updated_at', { mode: 'timestamp' })
    .notNull()
    .$defaultFn(() => new Date()),
  startedAt: integer('started_at', { mode: 'timestamp' }),
  finishedAt: integer('finished_at', { mode: 'timestamp' }),
  /** App-sync carries tombstones, so a delete is a soft one. */
  deletedAt: integer('deleted_at', { mode: 'timestamp' })
})

/**
 * One open (or settled) human-input request against a task — the persistent
 * twin of `agents/drivers/pendingRequests`, which is in-memory and dies with the
 * turn.
 *
 * The id **is** the run's `requestId`, because that is already the address an
 * answer is posted to (`per_*` / `que_*` for a local agent). One id, one row,
 * one answer path.
 *
 * Deliberately **not** synced: a `reply`-mode ask is an address on this machine
 * that dies with the driver process holding it, so a row for it on another
 * device would offer a button nothing could answer. A remote's open asks get no
 * row at all — the remote is the registry and the desktop is the view.
 */
/**
 * A comment on a task — an agent's `tasks_comment`, or a person's later. Device
 * local: not a synced collection. `remoteStatus` records the best-effort copy
 * to the task's home (a bound service's comments, a folder file's log section).
 */
export const taskComments = sqliteTable('task_comments', {
  id: text('id').primaryKey(),
  taskId: text('task_id').notNull().references(() => tasks.id, { onDelete: 'cascade' }),
  userId: text('user_id').notNull(),
  authorKind: text('author_kind').$type<'agent' | 'user'>().notNull(),
  authorAgentId: text('author_agent_id'),
  body: text('body').notNull(),
  remoteStatus: text('remote_status').$type<'pending' | 'sent' | 'failed' | null>(),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull()
})

/**
 * How the task dispatcher works one folder agent's queue, per profile and on
 * this device only (`services/taskDispatchService.ts`). No row means `manual`
 * and not paused. A table of its own rather than columns on `agent_overrides`
 * for the reason {@link agentColors} is: an override row carries `enabled`.
 * No FK to `agents.id` (sync may re-create a row under the same id). Not a
 * synced collection.
 *
 * `max_runs` is the N of `up_to` (null in the other modes). The runs in
 * flight are {@link agentTaskDispatchRuns}; an install from before `up_to`
 * still has `active_task_id` / `active_chat_id` here, emptied into that table
 * by the migration and never written again.
 */
export const agentTaskDispatch = sqliteTable(
  'agent_task_dispatch',
  {
    userId: text('user_id').notNull(),
    agentId: text('agent_id').notNull(),
    mode: text('mode').$type<TaskDispatchMode>().notNull().default('manual'),
    maxRuns: integer('max_runs'),
    pausedReason: text('paused_reason').$type<TaskDispatchPauseReason | null>(),
    pausedTaskId: text('paused_task_id'),
    pausedAt: integer('paused_at', { mode: 'timestamp_ms' }),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull()
  },
  (table) => [primaryKey({ columns: [table.userId, table.agentId] })]
)

/**
 * Every dispatched run in flight, one row per (profile, agent, task), kept so
 * that each run Cinna quit under is found at the next boot and flagged. A row
 * is written when the run is about to start (`chat_id` null) and gets its chat
 * once the run is accepted; the settle removes it. Device-local, no FK.
 */
export const agentTaskDispatchRuns = sqliteTable(
  'agent_task_dispatch_runs',
  {
    userId: text('user_id').notNull(),
    agentId: text('agent_id').notNull(),
    taskId: text('task_id').notNull(),
    chatId: text('chat_id'),
    startedAt: integer('started_at', { mode: 'timestamp_ms' }).notNull()
  },
  (table) => [primaryKey({ columns: [table.userId, table.agentId, table.taskId] })]
)

/**
 * The dispatcher's Inbox approval before it runs a task whose file content
 * came from outside Cinna: one row per task and content digest. `body` is the
 * prompt exactly as it would be sent. Device-local, never synced; removed with
 * its task.
 */
export const taskDispatchGates = sqliteTable('task_dispatch_gates', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull(),
  taskId: text('task_id').notNull().references(() => tasks.id, { onDelete: 'cascade' }),
  agentId: text('agent_id').notNull(),
  digest: text('digest').notNull(),
  title: text('title').notNull(),
  filePath: text('file_path'),
  body: text('body').notNull(),
  status: text('status').$type<'open' | 'approved' | 'skipped' | 'superseded'>().notNull().default('open'),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  settledAt: integer('settled_at', { mode: 'timestamp_ms' })
})

// Local execution receipts deliberately survive task deletion and do not sync.
export const taskHandoffs = sqliteTable('task_handoffs', {
  taskId: text('task_id').primaryKey(),
  userId: text('user_id').notNull(),
  chatId: text('chat_id'),
  receipt: text('receipt', { mode: 'json' }).$type<TaskHandoffReceipt>().notNull()
})

export const taskScriptRuntimes = sqliteTable('task_script_runtimes', {
  taskId: text('task_id').primaryKey().references(() => tasks.id, { onDelete: 'cascade' }),
  userId: text('user_id').notNull(),
  checkpoint: text('checkpoint', { mode: 'json' }).$type<ScriptRuntimeCheckpoint>().notNull()
})

// Execution opt-in and receipts belong to one profile on this device. Job/task
// references deliberately survive their deletion so uncertainty stays visible.
export const localScheduleBindings = sqliteTable('local_schedule_bindings', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  manifestId: text('manifest_id').notNull(),
  name: text('name').notNull(),
  definition: text('definition', { mode: 'json' }).$type<LocalScheduleDefinition>().notNull(),
  revision: text('revision').notNull(),
  jobId: text('job_id').notNull(),
  jobFingerprint: text('job_fingerprint').notNull(),
  jobIds: text('job_ids', { mode: 'json' }).$type<string[]>().notNull(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(false),
  reason: text('reason'),
  watermark: integer('watermark').notNull(),
  nextDueAt: integer('next_due_at'),
  enabledSince: integer('enabled_since'),
  lastAttemptAt: integer('last_attempt_at'),
  lastCompletedAt: integer('last_completed_at'),
  cursorVersion: integer('cursor_version').notNull().default(0),
  editorMetadata: text('editor_metadata', { mode: 'json' }).$type<import('../../shared/scheduleTemplates').ScheduleEditorMetadata>()
})
export const localScheduleOccurrences = sqliteTable('local_schedule_occurrences', {
  id: text('id').primaryKey(),
  bindingId: text('binding_id').notNull().references(() => localScheduleBindings.id, { onDelete: 'cascade' }),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  civilKey: text('civil_key').notNull(),
  utcMinute: integer('utc_minute').notNull(),
  definition: text('definition', { mode: 'json' }).$type<LocalScheduleDefinition>().notNull(),
  revision: text('revision').notNull(),
  status: text('status').$type<LocalScheduleOccurrence['status']>().notNull(),
  taskId: text('task_id'),
  runId: text('run_id'),
  chatId: text('chat_id'),
  reason: text('reason'),
  scheduledFor: integer('scheduled_for'),
  observedAt: integer('observed_at'),
  startedAt: integer('started_at'),
  finishedAt: integer('finished_at'),
  coveredThrough: integer('covered_through'),
  triggerKind: text('trigger_kind').$type<'scheduled' | 'catch_up'>(),
  resultKind: text('result_kind').$type<'quiet_ok' | 'agent_started' | 'execution_error'>(),
  commandOutcome: text('command_outcome', { mode: 'json' }).$type<ScheduleCommandOutcome>()
})

/**
 * Every chat that worked on a task, one row per (task, chat): the task page's
 * Started in and Sessions rows. `userId` is the task row's profile, never the
 * chat's owner (a `__default__` chat is shared into account profiles). No FK
 * to chats, as `tasks.job_id`: a deleted chat keeps its row, so the page can
 * say so. Device-local, never synced. See `migrations/task-chats.ts`.
 */
export const taskChats = sqliteTable(
  'task_chats',
  {
    taskId: text('task_id').notNull().references(() => tasks.id, { onDelete: 'cascade' }),
    chatId: text('chat_id').notNull(),
    userId: text('user_id').notNull(),
    role: text('role').$type<TaskChatRole>().notNull(),
    firstAt: integer('first_at', { mode: 'timestamp' }).notNull(),
    lastAt: integer('last_at', { mode: 'timestamp' }).notNull()
  },
  (table) => [primaryKey({ columns: [table.taskId, table.chatId] })]
)

export const taskRuntimes = sqliteTable('task_runtimes', {
  taskId: text('task_id').primaryKey().references(() => tasks.id, { onDelete: 'cascade' }),
  userId: text('user_id').notNull(),
  checkpoint: text('checkpoint', { mode: 'json' }).$type<TaskRuntimeCheckpoint>().notNull()
})

export const taskInputRequests = sqliteTable('task_input_requests', {
  /** The run's `requestId`, verbatim. */
  id: text('id').primaryKey(),
  taskId: text('task_id')
    .notNull()
    .references(() => tasks.id, { onDelete: 'cascade' }),
  chatId: text('chat_id').notNull(),
  agentId: text('agent_id'),
  /**
   * Who answers this ask when the user does.
   *
   * `driver` — a live engine park, addressed by `askDelivery`. `runner` — a
   * durable coordinator gate, resumed by its runner. `handover` — the file
   * handover gate (`handoverService`), which has no turn behind it at all: the
   * answer is what *decides* whether a turn starts. Like a runner row it names
   * no agent and resumes by `reply`; unlike one it is reached through
   * `taskRunnerBridge` before the `runner` arm can claim it.
   */
  deliveryOwner: text('delivery_owner').$type<'driver' | 'runner' | 'handover'>().notNull().default('driver'),
  rootRunId: text('root_run_id'),
  invocationId: text('invocation_id'),
  /** The `InputRequest` from `shared/runEvents.ts`, verbatim — not a second union. */
  request: text('request', { mode: 'json' }).$type<InputRequest>().notNull(),
  resume: text('resume').$type<InputResumeMode>().notNull(),
  status: text('status').$type<TaskInputRequestStatus>().notNull().default('open'),
  resolution: text('resolution', { mode: 'json' }).$type<RequestResolution | null>(),
  createdAt: integer('created_at', { mode: 'timestamp' })
    .notNull()
    .$defaultFn(() => new Date()),
  resolvedAt: integer('resolved_at', { mode: 'timestamp' }),
  /**
   * An Inbox answer to a `next_message` ask on a task a dispatcher queue owns,
   * stored until the queue sends it (`taskDispatchService`, as a flight that
   * holds a runner slot and the agent's folder). The ask stays open meanwhile.
   * Null when nothing waits to be sent.
   */
  queuedAnswer: text('queued_answer'),
  queuedAt: integer('queued_at', { mode: 'timestamp' }),
  /** Why the queue could not send the last stored answer; cleared by the next answer. */
  queuedError: text('queued_error')
})

/**
 * Local-store backed attachments. One row per file the user picked into a
 * chat composer where the destination is a raw LLM (no Cinna backend in the
 * picture). The actual bytes live at `storagePath` under `userData/files/...`;
 * this row carries the metadata the renderer and adapter need (filename, mime,
 * size). Cleanup follows the chat — `ON DELETE CASCADE` deletes the metadata
 * row, and a small post-delete sweep removes the on-disk blob.
 */
export const chatFiles = sqliteTable('chat_files', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull(),
  chatId: text('chat_id')
    .notNull()
    .references(() => chats.id, { onDelete: 'cascade' }),
  storagePath: text('storage_path').notNull(),
  mimeType: text('mime_type').notNull(),
  size: integer('size').notNull(),
  filename: text('filename').notNull(),
  createdAt: integer('created_at', { mode: 'timestamp' })
    .notNull()
    .$defaultFn(() => new Date())
})

/**
 * A Note is a profile-scoped markdown document. Lightweight write-and-read
 * storage — the renderer edits the raw markdown text and renders it via the
 * same react-markdown stack used in chat bubbles.
 */
export const notes = sqliteTable('notes', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull(),
  title: text('title').notNull().default('Untitled note'),
  body: text('body').notNull().default(''),
  /** Sidebar folder this note belongs to. Null = root. No FK (folder
   *  deletion detaches notes back to root manually, same as jobs). */
  folderId: text('folder_id'),
  position: integer('position').notNull().default(0),
  deletedAt: integer('deleted_at', { mode: 'timestamp' }),
  createdAt: integer('created_at', { mode: 'timestamp' })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer('updated_at', { mode: 'timestamp' })
    .notNull()
    .$defaultFn(() => new Date())
})

/**
 * User-defined groupings for notes in the sidebar. Profile-scoped. A thin
 * collapsible separator with a name, a sort position, and a collapsed flag —
 * directly mirrors `jobFolders`.
 */
export const noteFolders = sqliteTable('note_folders', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull(),
  name: text('name').notNull(),
  position: integer('position').notNull().default(0),
  collapsed: integer('collapsed', { mode: 'boolean' }).notNull().default(false),
  createdAt: integer('created_at', { mode: 'timestamp' })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer('updated_at', { mode: 'timestamp' })
    .notNull()
    .$defaultFn(() => new Date())
})

/**
 * Installation-global key/value store for user-toggleable feature flags
 * (e.g. AI-function switches in Settings > Features). Values are stored as
 * JSON strings so the repo can hand back typed primitives without juggling
 * schema changes per flag.
 */
export const appSettings = sqliteTable('app_settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp' })
    .notNull()
    .$defaultFn(() => new Date())
})

/**
 * Inbox cards the user dismissed, per profile: the card's kind and the key
 * its computation derives. Cleared by that computation once the state the
 * card was dismissed in is over. See `migrations/inbox-dismissals.ts`.
 */
export const inboxDismissals = sqliteTable(
  'inbox_dismissals',
  {
    userId: text('user_id').notNull(),
    kind: text('kind').notNull(),
    itemKey: text('item_key').notNull(),
    createdAt: integer('created_at', { mode: 'timestamp' })
      .notNull()
      .$defaultFn(() => new Date())
  },
  (table) => [primaryKey({ columns: [table.userId, table.kind, table.itemKey] })]
)

/**
 * The models (and effort levels) a CLI runtime last advertised, per profile and
 * runtime — one `shared/runtimeModelCatalog` document. See
 * `migrations/runtime-model-catalogs.ts`.
 */
export const runtimeModelCatalogs = sqliteTable(
  'runtime_model_catalogs',
  {
    userId: text('user_id').notNull(),
    engine: text('engine').notNull(),
    json: text('json', { mode: 'json' }).notNull().$type<RuntimeModelCatalog>(),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull()
  },
  (table) => [primaryKey({ columns: [table.userId, table.engine] })]
)

/**
 * `handovers` — one `.cinna/handovers/<id>/` folder, as the desktop sees it.
 *
 * The requester writes `brief.md`, the executor writes `report.md`, and Cinna
 * writes neither (`drafts/file_handovers` §3.2). This table is where every
 * desktop-side fact about that exchange lives instead: which task the brief
 * became, whether the gate was answered, what the report last said.
 *
 * See `migrations/handovers.ts` for why `agent_id` carries no foreign key and
 * why `task_id` is `SET NULL`.
 */
export const handovers = sqliteTable('handovers', {
  id: text('id').primaryKey(),
  /** Profile scope: tasks, chats and asks are written under the same id. */
  userId: text('user_id').notNull(),
  /** The executor agent's `agents` row id. Positional; no FK — see the migration. */
  agentId: text('agent_id').notNull(),
  folderPath: text('folder_path').notNull(),
  /** The requester's own id for this handover. Unique per folder, not globally. */
  handoverId: text('handover_id').notNull(),
  taskId: text('task_id').references(() => tasks.id, { onDelete: 'set null' }),
  /** Origin as *validated* at intake, never as the brief claimed it (§3.5). */
  originAgentId: text('origin_agent_id'),
  originChatId: text('origin_chat_id'),
  originTaskId: text('origin_task_id'),
  depth: integer('depth').notNull().default(1),
  groupId: text('group_id'),
  execution: text('execution').$type<RecordedHandoverExecution>().notNull().default('ask'),
  state: text('state').$type<HandoverState>().notNull().default('seen'),
  refusalReason: text('refusal_reason'),
  /** {@link HandoverWarning} — acted on anyway, with something to say about it. */
  warning: text('warning'),
  /** sha256 of the brief bytes. What makes a rescan of an unchanged folder free. */
  briefDigest: text('brief_digest').notNull(),
  /**
   * `mtimeNs:size` of `brief.md` as the last scan found it — the cheap half of
   * the digest above.
   *
   * The scan walks every handover of every bare agent once a minute, and
   * hashing a brief nobody has touched since last week is work that grows with
   * the number of projects and buys nothing. A stamp that matches skips the
   * read; a stamp that does not, or cannot be taken, falls through to it, so
   * the digest is still what decides anything.
   */
  briefStat: text('brief_stat'),
  reportDigest: text('report_digest'),
  /** The same stamp for `report.md`. See {@link handovers.briefStat}. */
  reportStat: text('report_stat'),
  reportStatus: text('report_status').$type<HandoverReportStatus>(),
  /** The executor's last one-liner, so a group packet reads off the rows alone. */
  summary: text('summary'),
  /**
   * Which `revisions/NNN.md` have been sent on this handover's chat, as a JSON
   * array of file names. A revision is delivered once and never again; this is
   * the whole of its state, which is why it is a column and not a table.
   */
  revisionsDelivered: text('revisions_delivered'),
  /** The Inbox address of the gate, so a later scan can withdraw it. */
  gateRequestId: text('gate_request_id'),
  /**
   * The chat created *for* the gate and not yet used.
   *
   * `task_input_requests.chat_id` is NOT NULL and the task has no chat until it
   * starts, so the gate has to bring one. It is handed to
   * `taskExecutionService.start` as `reuseChatId` on Run and deleted on Skip;
   * `tasks.chat_id` stays null until a turn actually begins.
   */
  gateChatId: text('gate_chat_id'),
  runId: text('run_id'),
  /**
   * When the origin was woken with the return packet, and the turn that carried
   * it. Set once: the report digest is what stops a rescan waking twice, and
   * this is the record that makes a missed wake visible rather than silent.
   */
  wokeAt: integer('woke_at', { mode: 'timestamp' }),
  wakeRunId: text('wake_run_id'),
  /**
   * When the brief stopped being on disk — the requester withdrew it, or the
   * folder was tidied after the work was done. The row and its task stay; the
   * surfaces that name `.cinna/handovers/<id>` stop claiming it is there.
   */
  briefMissingAt: integer('brief_missing_at', { mode: 'timestamp' }),
  lastScannedAt: integer('last_scanned_at', { mode: 'timestamp' }),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull()
})

/** Durable bus state. File reconciliation remains in handovers, linked 1:1. */
export const delegations = sqliteTable('delegations', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull(),
  requesterKey: text('requester_key').notNull(),
  originKey: text('origin_key').notNull(),
  originKind: text('origin_kind').$type<DelegationOriginKind>().notNull(),
  originAgentId: text('origin_agent_id'),
  originChatId: text('origin_chat_id'),
  originTaskId: text('origin_task_id'),
  originRemoteRef: text('origin_remote_ref'),
  targetKind: text('target_kind').$type<DelegationTargetKind>().notNull(),
  targetAgentId: text('target_agent_id').notNull(),
  channel: text('channel').$type<DelegationChannel>().notNull(),
  rootDelegationId: text('root_delegation_id').notNull(),
  depth: integer('depth').notNull().default(1),
  taskId: text('task_id').references(() => tasks.id, { onDelete: 'set null' }),
  handoverId: text('handover_id').unique(),
  title: text('title').notNull().default(''),
  brief: text('brief').notNull().default(''),
  execution: text('execution').$type<RecordedHandoverExecution>().notNull().default('ask'),
  state: text('state').$type<DelegationState>().notNull().default('seen'),
  refusalReason: text('refusal_reason'),
  warning: text('warning'),
  resultStatus: text('result_status').$type<HandoverReportStatus>(),
  summary: text('summary'),
  question: text('question'),
  resultDigest: text('result_digest'),
  artifacts: text('artifacts', { mode: 'json' }).$type<string[]>().notNull().default([]),
  resultBody: text('result_body'),
  /**
   * The newest inbound (`user`/`system`) message in the executor chat when the current result was
   * applied. A later same-status result with no new input since is the executor restating itself.
   */
  resultInputId: text('result_input_id'),
  pendingReplies: text('pending_replies', { mode: 'json' }).$type<DelegationReply[]>().notNull().default([]),
  questionAudience: text('question_audience').$type<'requester' | 'user'>(),
  groupId: text('group_id'),
  wokeAt: integer('woke_at', { mode: 'timestamp' }),
  wakeRunId: text('wake_run_id'),
  wakeDigest: text('wake_digest'),
  runId: text('run_id'),
  gateRequestId: text('gate_request_id'),
  gateChatId: text('gate_chat_id'),
  remoteConnectionId: text('remote_connection_id'),
  remoteTaskId: text('remote_task_id'),
  remoteTaskKey: text('remote_task_key'),
  remoteUrl: text('remote_url'),
  dispatchState: text('dispatch_state').$type<DelegationDispatchState>(),
  dispatchError: text('dispatch_error'),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull()
})

export const serviceCredentials = sqliteTable('service_credentials', { id: text('id').primaryKey(), userId: text('user_id').notNull() })

/**
 * Artifacts this profile published from a path on this machine (artifacts
 * A12): the memory behind *Update "<title>" (rev N)*, kept in sync with core
 * after every publish and Share action. Unique per (profile, server,
 * artifact). `approved_agent_id` once named the agent whose publish of this
 * path the user approved (D2); it is no longer read or written — an agent's
 * republish is decided by `agent_id` and core's answer (A8) — and stays only
 * to spare a migration. See `migrations/published-artifacts.ts`.
 */
export const publishedArtifacts = sqliteTable('published_artifacts', {
  id: text('id').primaryKey(),
  profileUserId: text('profile_user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  serverUrl: text('server_url').notNull(),
  sourcePath: text('source_path').notNull(),
  agentId: text('agent_id').notNull(),
  artifactId: text('artifact_id').notNull(),
  title: text('title').notNull(),
  kind: text('kind').$type<ArtifactKind>().notNull(),
  revision: integer('revision').notNull(),
  visibility: text('visibility').$type<ArtifactVisibility>().notNull(),
  url: text('url').notNull(),
  liveLinkCount: integer('live_link_count').notNull().default(0),
  approvedAgentId: text('approved_agent_id'),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull()
})

/**
 * The last supported artifacts answer per (profile, server): what a relaunch
 * offers Publish… from before core answers again. See `migrations/artifact-support.ts`.
 */
export const artifactSupport = sqliteTable(
  'artifact_support',
  {
    profileUserId: text('profile_user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    serverUrl: text('server_url').notNull(),
    instanceName: text('instance_name'),
    maxRevisionBytes: integer('max_revision_bytes').notNull(),
    maxRevisionFiles: integer('max_revision_files').notNull(),
    maxFileBytes: integer('max_file_bytes').notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull()
  },
  (table) => [primaryKey({ columns: [table.profileUserId, table.serverUrl] })]
)

/** An artifact card in a chat, rendered after `message_id`. Goes with its chat. */
export const chatArtifactCards = sqliteTable('chat_artifact_cards', {
  id: text('id').primaryKey(),
  profileUserId: text('profile_user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  chatId: text('chat_id').notNull().references(() => chats.id, { onDelete: 'cascade' }),
  messageId: text('message_id').notNull(),
  artifactId: text('artifact_id').notNull(),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull()
})

/** A per-profile dashboard. See `migrations/dashboards.ts`. */
export const dashboards = sqliteTable('dashboards', {
  id: text('id').primaryKey(),
  profileUserId: text('profile_user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  sortOrder: integer('sort_order').notNull().default(0),
  /** The core dashboard backing its cloud tiles (D6), or null before the first one. */
  coreDashboardId: text('core_dashboard_id'),
  /** The profile's server URL when `coreDashboardId` was made. */
  coreServer: text('core_server'),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull()
})

/** A component placed on a dashboard; references the agent by manifest id. */
export const dashboardTiles = sqliteTable('dashboard_tiles', {
  id: text('id').primaryKey(),
  dashboardId: text('dashboard_id').notNull().references(() => dashboards.id, { onDelete: 'cascade' }),
  agentManifestId: text('agent_manifest_id').notNull(),
  component: text('component').notNull(),
  /** The skill that ships the component, or null for the agent's own (D2). */
  skill: text('skill'),
  title: text('title'),
  size: text('size').notNull(),
  /** The cells of a `custom` size, kept while a preset is chosen. */
  customCols: integer('custom_cols'),
  customRows: integer('custom_rows'),
  position: integer('position').notNull().default(0),
  paramsJson: text('params_json').notNull().default('{}'),
  refreshOverrideJson: text('refresh_override_json'),
  /** The user's change to the component's suggested questions (`TilePromptOverride` JSON), or null. */
  promptOverrideJson: text('prompt_override_json'),
  /** Interface switches (Edit tile); both on by default. */
  showBorder: integer('show_border', { mode: 'boolean' }).notNull().default(true),
  showTitle: integer('show_title', { mode: 'boolean' }).notNull().default(true),
  /** `local` (a folder agent; `agentManifestId`) or `remote` (a cloud agent, D6; `agentManifestId` is `''`). */
  source: text('source').notNull().default('local'),
  /** A cloud tile's core agent id. */
  remoteAgentId: text('remote_agent_id'),
  /** A cloud tile's block on the backing core dashboard. */
  coreBlockId: text('core_block_id'),
  /** A cloud tile's component as core last described it (`CoreComponent` JSON), for drawing offline. */
  cloudComponentJson: text('cloud_component_json'),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull()
})

/** A tile's last good result per params hash, with the last error beside it. */
export const dashboardTileResults = sqliteTable(
  'dashboard_tile_results',
  {
    tileId: text('tile_id').notNull().references(() => dashboardTiles.id, { onDelete: 'cascade' }),
    paramsHash: text('params_hash').notNull(),
    resultJson: text('result_json'),
    fetchedAt: integer('fetched_at'),
    error: text('error'),
    durationMs: integer('duration_ms'),
    tooLarge: integer('too_large', { mode: 'boolean' }).notNull().default(false),
    updatedAt: integer('updated_at').notNull()
  },
  (table) => [primaryKey({ columns: [table.tileId, table.paramsHash] })]
)

/**
 * The last good brand theme per Cinna server origin: the served document as
 * JSON, its revision and the ETag to revalidate it with. See
 * `migrations/brand-themes.ts`.
 */
export const brandThemes = sqliteTable('brand_themes', {
  origin: text('origin').primaryKey(),
  revision: integer('revision').notNull(),
  etag: text('etag'),
  themeJson: text('theme_json').notNull(),
  fetchedAt: integer('fetched_at', { mode: 'timestamp_ms' }).notNull()
})

/** A brand theme asset's bytes, once per sha256, with the MIME type sniffed from them. */
export const brandThemeAssets = sqliteTable('brand_theme_assets', {
  sha256: text('sha256').primaryKey(),
  mime: text('mime').notNull(),
  bytes: blob('bytes', { mode: 'buffer' }).notNull()
})

/**
 * A folder agent's `capabilities_propose` call and what became of it
 * (capability discovery DD8): the card in the transcript finds it by
 * `tool_call_id`. Desktop-local; JSON columns hold the shared DTO's parts.
 * See `migrations/capability-discovery.ts`.
 */
export const capabilityProposals = sqliteTable('capability_proposals', {
  id: text('id').primaryKey(),
  profileUserId: text('profile_user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  chatId: text('chat_id').notNull().references(() => chats.id, { onDelete: 'cascade' }),
  agentId: text('agent_id').notNull(),
  toolCallId: text('tool_call_id'),
  ref: text('ref').notNull(),
  kind: text('kind').$type<import('../../shared/capabilityDiscovery').CapabilityKind>(),
  item: text('item', { mode: 'json' }).$type<import('../../shared/capabilityDiscovery').CapabilityItem>(),
  reason: text('reason').notNull().default(''),
  state: text('state').$type<import('../../shared/capabilityDiscovery').CapabilityProposalState>().notNull(),
  auto: integer('auto', { mode: 'boolean' }).notNull().default(false),
  /** "Always install from this source" may be offered: judged at propose from the directory entry (no hooks, no local servers). */
  canRemember: integer('can_remember', { mode: 'boolean' }).notNull().default(false),
  refusal: text('refusal', { mode: 'json' }).$type<{ code: import('../../shared/capabilityDiscovery').CapabilityRefusalCode; message: string }>(),
  progress: text('progress', { mode: 'json' }).$type<import('../../shared/capabilityDiscovery').CapabilityProgressStep[]>(),
  signin: text('signin', { mode: 'json' }).$type<import('../../shared/capabilityDiscovery').CapabilitySignin[]>(),
  outcome: text('outcome', { mode: 'json' }).$type<import('../../shared/capabilityDiscovery').CapabilityOutcome>(),
  error: text('error', { mode: 'json' }).$type<{ code: string; message: string }>(),
  continuationPosted: integer('continuation_posted', { mode: 'boolean' }).notNull().default(false),
  /** The card action the person (or the automatic install) ran; null before one ran, and on phase-1 rows. */
  action: text('action').$type<import('../../shared/capabilityDiscovery').CapabilityCardAction>(),
  /** Own-agent proposals: the agent's request for the delegate (`capabilities_propose.brief`). */
  brief: text('brief'),
  /** Use in this chat: the article fetched from core, cut at the inline limit. Main only, never in the DTO. */
  article: text('article', { mode: 'json' }).$type<import('../../shared/capabilityDiscovery').CapabilityArticle>(),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull()
})

/**
 * A source the person trusts for automatic installs (capability discovery
 * DD13): `agent_id` null = all their agents. Created only by an Install with
 * "Always install from …"; revoked from Settings.
 */
export const capabilitySourceTrust = sqliteTable('capability_source_trust', {
  id: text('id').primaryKey(),
  profileUserId: text('profile_user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  agentId: text('agent_id'),
  sourceId: text('source_id').notNull(),
  sourceName: text('source_name').notNull(),
  createdAt: integer('created_at').notNull()
})

/**
 * The last supported messages answer per (profile, server): a relaunch offers
 * `messages_send` before core answers again. See `migrations/user-messages.ts`.
 */
export const messageSupport = sqliteTable(
  'message_support',
  {
    profileUserId: text('profile_user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    serverUrl: text('server_url').notNull(),
    instanceName: text('instance_name'),
    updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull()
  },
  (table) => [primaryKey({ columns: [table.profileUserId, table.serverUrl] })]
)

/**
 * Which chat a sent user message came from (local only), so a reply to it
 * links back there. Written on every successful send from a chat.
 */
export const userMessageOrigins = sqliteTable(
  'user_message_origins',
  {
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    messageId: text('message_id').notNull(),
    threadId: text('thread_id'),
    chatId: text('chat_id').notNull(),
    createdAt: integer('created_at').notNull()
  },
  (table) => [primaryKey({ columns: [table.userId, table.messageId] })]
)
