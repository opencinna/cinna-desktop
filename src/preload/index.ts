import type { AgentCredentialAccounts, AutoAttachedCredential, CredentialSetupDto, OAuthAppDto, SlotOAuthAppsDto, OAuthAuthorizableType, OAuthConnectFlow, ServiceCredentialsChangedPayload, ServiceCredentialDto, ServiceCredentialInput, ServiceCredentialAttachmentDto, ServiceCredentialAttachOptions, ServiceCredentialResult } from '../shared/serviceCredentials'
import type { RuntimeModelCatalog, RuntimeModelCatalogRefresh } from '../shared/runtimeModelCatalog'
import type { AiFunctionsBackendStatus } from '../shared/aiFunctions'
import type { ChatModeRuntime } from '../shared/chatModeRuntime'
import type { DevelopmentContext } from '../shared/developmentSession'
import type { AgentEngine } from '../shared/engine'
import type { JobExecuteResult } from '../shared/jobs'
import { isRunWatchMessage, type RunWatchMessage } from '../shared/runWatch'
import type { AutonomousTaskStart } from '../shared/taskRuntime'
import { isSpeechStreamEvent, SPEECH_STATUS_CHANGED_CHANNEL, type SpeechRelayUsageResult, type SpeechStatus, type SpeechStreamCommand, type SpeechStreamEvent, type SpeechStreamHandle, type SpeechStreamOptions, type TranscribeRequest, type TranscribeResult } from '../shared/speech'
import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron'
import type { MessagePart } from '../shared/messageParts'
import type {
  DetectedTool,
  OpenInRequest,
  ToolInstallPlan,
  ToolInstallProgress
} from '../shared/localTools'
import { TOOL_INSTALL_CHANNEL } from '../shared/localTools'
import { STARTUP_SPLASH_FAST_ARG } from '../shared/startupSplash'
import type { AiSourceDetection, EngineConnectResult, EngineConnectRunning } from '../shared/aiSources'
import type { GitDetail, GitStatus, GitUpdateResult } from '../shared/agentGit'
import type {
  AddAgentFolderInput,
  AddAgentFolderResult,
  AgentCredentialBinding,
  AgentRootDto,
  AgentsHomeAccess,
  AgentsHomeState,
  CreateLocalAgentInput,
  DeleteLocalAgentInput,
  DeleteLocalAgentResult,
  PickAgentFolderResult,
  DraftLocalAgentResult,
  LocalAgentChangedPayload,
  LocalAgentDocDto,
  LocalAgentDto,
  LocalAgentOutcome,
  LocalAgentValidation,
  OpenLocalAgentCredentialsResult,
  LocalAgentCredentialState,
  OpenLocalAgentPathInput,
  ReadLocalAgentDocInput,
  RenameKitAgentInput,
  RescanResult,
  ResolveRuntimeConflictInput,
  RuntimeConflictOutcome,
  UpdateLocalAgentFieldInput
} from '../shared/localAgents'
import { LOCAL_AGENT_CHANGED_CHANNEL } from '../shared/localAgents'
import type { StoredPermissionGrant } from '../shared/localAgentRequests'
import type {
  AgentFileActionResult,
  AgentFilePathInput,
  AuthorizeAgentFileInput,
  AuthorizeAgentFileResult,
  DownloadAgentFileResult,
  ListPinnedAgentFilesInput,
  ListPinnedAgentFilesResult,
  MovePinnedAgentFileInput,
  ReadAgentFileImageResult,
  ReadAgentFilePreviewResult,
  ReadAgentFileTextInput,
  ReadAgentFileTextResult,
  ResolveAgentFileRefsInput,
  ResolveAgentFileRefsResult,
  SetPinnedAgentFileInput,
  SetPinnedAgentFileResult
} from '../shared/agentFiles'
import type { AgentRepositoryDto } from '../shared/agentRepositories'
import type {
  FilesOpenInBrowserInput,
  FilesOpenInBrowserResult,
  HtmlPreviewOpenInput,
  HtmlPreviewOpenResult
} from '../shared/htmlPreview'
import type {
  FilesPasteFromClipboardResult,
  FilesReadImageInput,
  FilesReadImageResult,
  FilesReadPreviewPathResult
} from '../shared/filePreview'
import type {
  AntigravityAuthStatus,
  ClaudeApproval,
  CodexAuthStatus,
  ClaudeAuthStatus,
  DefaultEngineDto,
  EngineBinaryState,
  EngineLoginId,
  EngineLoginResult,
  EngineLoginRunning,
  RuntimeSetupEvent,
  RuntimeSetupResult,
  RuntimeSetupRunning,
  LocalAgentRuntimeInput
} from '../shared/engine'
import { ENGINE_LOGIN_CHANGED_CHANNEL, type EngineLoginChangedPayload, ANTIGRAVITY_BINARY_CHANNEL, CLAUDE_BINARY_CHANNEL, CODEX_BINARY_CHANNEL, ENGINE_BINARY_CHANNEL, RUNTIME_SETUP_CHANNEL } from '../shared/engine'
import { CINNA_REAUTH_REQUIRED_CHANNEL, type ReauthRequiredEvent } from '../shared/cinnaErrors'
import { CONNECT_INTENT_CHANNEL, type ConnectIntent } from '../shared/connectIntent'
import {
  SKILL_LINK_INTENT_CHANNEL,
  type SkillLinkIntent,
  type SkillLinkResolution,
  type SkillLinkResolveInput
} from '../shared/skillLink'
import { PATH_MENTION_CHANNEL, type PathMentionTake } from '../shared/pathMentions'
import type { FinderQuickActionResult, FinderQuickActionStatus } from '../shared/finderQuickAction'
import { NOTIFICATION_OPEN_CHAT_CHANNEL, type NotificationOpenChat } from '../shared/desktopNotifications'
import { EXTERNAL_CONTROLLER_LINK_CHANNEL, isExternalControllerLinkMessage, type ExternalControllerLinkMessage, type ExternalControllerLinkMeta, type ExternalControllerLinkPort, type ExternalControllerStatus } from '../shared/externalController/link'
import { LOCAL_DEV_STATE_CHANNEL, type LocalDevState, type ManagedLocalDevCli } from '../shared/localDevState'
import { SYNC_OVERVIEW_CHANNEL, type SyncedAgentActionResult, type SyncedAgentsResult, type SyncOverview, type SyncStopResult } from '../shared/syncOverview'
import type { CinnaCliUpdate } from '../shared/cinnaCli'
import {
  CREDENTIALS_LOCK_CHANGED,
  type CredentialsLockAfterMs,
  type CredentialsLockChangedEvent,
  type CredentialsLockOnPreviewResult,
  type CredentialsLockResult,
  type CredentialsLockStatusDto,
  type CredentialsProtectedResult,
  type CredentialsRevealResult
} from '../shared/credentialsLock'
import { GITHUB_CHANGED, type GithubDeviceFlowDto, type GithubRepoListDto, type GithubResult, type GithubStatusDto, type GithubUrlTarget } from '../shared/github'
import type { PluginNeedsDto, PluginNeedsResult, RepoPreview, RepoPreviewInput } from '../shared/pluginNeeds'
import {
  VAULT_MOVE_PROGRESS_CHANNEL,
  VAULT_CHAT_FILES_SWEPT_CHANNEL,
  VAULT_STATE_CHANNEL,
  VAULT_UNLOCK_PROGRESS_CHANNEL,
  type VaultAvailabilityDto,
  type VaultChatFilesSweptEvent,
  type VaultEngineAuthDto,
  type VaultAgentDetailsDto,
  type VaultEngineChoiceDto,
  type VaultFileEntryDto,
  type VaultHostCopyDto,
  type VaultMoveOptions,
  type VaultMoveProgressEvent,
  type VaultPrecheckDto,
  type VaultResult,
  type VaultRuntimeDto,
  type VaultSecretListDto,
  type VaultStateEvent,
  type VaultStatusDto,
  type VaultSwitchEngineOptions,
  type VaultRunsWithOptions,
  type VaultUnlockProgressEvent,
  type VaultTerminalCommand,
  type VaultTerminalEvent,
  type VaultTerminalHandle
} from '../shared/vault/types'
import {
  BRAND_THEME_CHANGED_CHANNEL,
  BRAND_THEME_GET_CHANNEL,
  BRAND_THEME_GET_FOR_PROFILE_CHANNEL,
  type BrandThemeChangedPayload,
  type ResolvedBrandTheme
} from '../shared/brandTheme/roles'
import {
  SHARING_CHANGED_CHANNEL,
  type AdoptionBeginResult,
  type AdoptionFinishResult,
  type AgentPeopleDto,
  type AgentShareResult,
  type AgentShareStatus,
  type AgentVersionDto,
  type LibraryGrantInput,
  type LibraryListingDto,
  type PersonSearchResult,
  type SetPeopleResult,
  type ShareWithTeamDraft,
  type ShareWithTeamInput,
  type SharingOutcome
} from '../shared/agentSharing'
import { AGENT_DETAILS_ESCAPE_CHANNEL } from '../shared/agentDetails'
import type { RemoteAgentMetadata, BundleVersionInfo } from '../shared/agentMetadata'
import type { CliCommand } from '../shared/cliCommands'
import {
  AGENT_READINESS_CHANGED_CHANNEL,
  type AgentCapabilities,
  type AgentReadiness,
  type AgentReadinessChangedPayload
} from '../shared/agentDrivers'
import {
  RUN_QUEUE_CHANGED_CHANNEL,
  type RunQueueTakenItem,
  type RunQueueView,
  type RunSendPayload,
  type RunStartResult
} from '../shared/ipcPayloads'
import {
  SESSION_ACTIVITY_CHANGED_CHANNEL,
  type SessionActivityChangedPayload,
  type SessionActivityGetResult,
  type SessionActivityStopResult
} from '../shared/sessionActivity'
import {
  isUserCommandOutputFrame,
  type UserCommandDismissResult,
  type UserCommandOutputFileResult,
  type UserCommandOutputFrame,
  type UserCommandOutputTextResult,
  type UserCommandRunInput,
  type UserCommandRunResult,
  type UserCommandInspectInput,
  type UserCommandInspectResult,
  type UserCommandChooseArgPathResult,
  type UserCommandForFileInput,
  type UserCommandForFileResult
} from '../shared/userCommands'
import {
  SESSION_TELEMETRY_CHANGED_CHANNEL,
  type SessionTelemetryChangedPayload,
  type SessionTelemetryGetResult,
  type SessionTelemetryMeasureResult
} from '../shared/sessionTelemetry'
import type { MessageTelemetry } from '../shared/sessionTelemetry'
import { LIVE_SESSIONS_CHANGED_CHANNEL, type LiveSessionsSnapshot } from '../shared/liveSessions'
import type { ChatRouter } from '../shared/chatRouting'
import { isRunEvent, type RunEvent } from '../shared/runEvents'
import type { MessageAttachment, PendingAttachment } from '../shared/attachments'
import type {
  JobData,
  JobDetailData,
  JobRunData,
  JobRunOrigin,
  JobCreateInputDto,
  JobPatchDto,
  JobFolderData,
  JobFolderCreateInputDto,
  JobFolderPatchDto,
  LocalJobFormInput
} from '../shared/jobs'
import type {
  NoteData,
  NoteCreateInputDto,
  NotePatchDto,
  NoteFolderData,
  NoteFolderCreateInputDto,
  NoteFolderPatchDto,
  NoteAttachAsFilesInputDto,
  NoteAttachAsFilesResultDto
} from '../shared/notes'
import type { CinnaTaskViewDto } from '../shared/cinnaTaskView'
import type { TaskDeletePreview, TaskDeleteResult, TaskDto, TaskListQuery } from '../shared/tasks'
import type { TaskStatus } from '../shared/taskStatus'
import type { AskAnswerPayload, InboxAnswerResult, InboxSnapshot, SkillDisconnectedDismissal, TaskDispatchGateAction, TaskDispatchGateResult } from '../shared/inbox'
import {
  TASK_DISPATCH_CHANGED_CHANNEL,
  type AgentDispatchState,
  type TaskDispatchChangedPayload,
  type TaskDispatchMode,
  type TaskDispatchRunResult,
  type TaskDispatchUpdateResult
} from '../shared/taskDispatch'
import { AGENT_SESSIONS_CHANGED_CHANNEL, type AgentActiveSessionsResult, type AgentBackgroundWorkResult, type ChatLastRunResult } from '../shared/agentSessions'
import type { TaskDelegationsDto } from '../shared/delegations'
import type { HandoverDto, HandoverIgnoreCheck, HandoverSetting } from '../shared/handovers'
import type {
  CatalogInstallResultDto,
  CatalogOutcome,
  InstallContextDto,
  SetupCredentialSummaryDto,
  SetupStatusDto
} from '../shared/catalog'
import type { CatalogItemDetail, CatalogItemsListing } from '../shared/catalogItems'
import { CATALOG_ITEMS_CHANGED_CHANNEL } from '../shared/catalogItems'
import type {
  McpRegistryInfo,
  McpRegistrySearchAllResult
} from '../shared/mcpRegistries'
import {
  UPDATER_BROADCAST_CHANNEL,
  type UpdaterState
} from '../shared/updaterState'
import {
  APP_SETTINGS_CHANGED_CHANNEL,
  CHAT_TITLE_UPDATED_CHANNEL,
  type AppSettingsChangedPayload,
  type AppSettingsSchema,
  type ChatTitleUpdatedPayload
} from '../shared/appSettings'
import type {
  SyncState,
  SyncInitResult,
  SyncUnlockRequest,
  PairingOffer,
  PairingPollResult,
  IncomingPairing,
  SyncEvent,
  JobDependencyStatus
} from '../shared/sync'
import type { CatalogSkillEnsureResult, CatalogSkillOutcome } from '../shared/catalogSkills'
import type {
  MarketplaceSkillEnsureResult,
  MarketplaceSkillOutcome,
  MarketplaceSkillStatusResult
} from '../shared/marketplaceSkills'
import type { SkillGetLatestOutcome, SkillPublishInput, SkillPublishOutcome, SkillPublishPreviewOutcome } from '../shared/skillPublish'
import type {
  AddonActionResult,
  AddonDirectoryResult,
  AddonMcpRequirementsResult,
  AddonPolicy,
  AddonRef,
  AddonSearchResult
} from '../shared/addons/directory'
import {
  CAPABILITIES_IPC,
  type CapabilityActionResult,
  type CapabilityCardAction,
  type CapabilityProposalDto,
  type CapabilitySimpleResult,
  type CapabilityTrustedSourceDto
} from '../shared/capabilityDiscovery'
import type { PluginActionResult, PluginDisabledInput, PluginRevealResult, PluginStatusResult, RecheckRuntimesResult } from '../shared/addons/plugins'
import type { AddonContextEstimateResult, AgentAddonOffResult, SetAgentAddonOffResult } from '../shared/addons/agentOff'
import {
  ARTIFACTS_APPROVALS_CHANNEL,
  ARTIFACTS_CHANGED_CHANNEL,
  ARTIFACTS_PROGRESS_CHANNEL,
  ARTIFACTS_SUPPORT_CHANGED_CHANNEL,
  type ArtifactApprovalAnswer,
  type ArtifactApprovalAnswerInput,
  type ArtifactApprovalSummary,
  type PublishedArtifact,
  type ArtifactCardDto,
  type ArtifactPathInput,
  type ArtifactsChangedPayload,
  type ArtifactsDetailOutcome,
  type ArtifactsInspectOutcome,
  type ArtifactsLinkOutcome,
  type ArtifactsProgressPayload,
  type ArtifactsPublishOutcome,
  type ArtifactsSupport,
  type ArtifactsSupportChangedPayload,
  type ArtifactVisibility,
  type PublishArtifactInput
} from '../shared/artifacts'
import {
  MESSAGES_APPROVALS_CHANNEL,
  MESSAGES_CHANGED_CHANNEL,
  MESSAGES_DRAFT_CHANGED_CHANNEL,
  MESSAGES_SUPPORT_CHANGED_CHANNEL,
  type MessageActionOutcome,
  type MessageDraftChangedPayload,
  type MessageDraftOutcome,
  type MessageDraftSendEdits,
  type MessageAgentChoice,
  type MessageDelegationChat,
  type MessageFilePreview,
  type MessageFilePreviewInput,
  type MessageDraftFilePreviewInput,
  type MessageReplyInput,
  type MessageResendInput,
  type MessagesChangedPayload,
  type OpenWithAgentInput,
  type OpenWithAgentResult,
  type UserMessageFull,
  type UserMessagesHistory,
  type MessageApprovalAnswer,
  type MessageApprovalAnswerInput,
  type MessageApprovalSummary,
  type MessageSearchOutcome,
  type MessagesSupport,
  type MessagesSupportChangedPayload
} from '../shared/messages'
import {
  DASHBOARDS_TILE_CHANGED_CHANNEL,
  DASHBOARDS_TILE_HIGHLIGHT_CHANNEL,
  type AddTileInput,
  type ComponentInfo,
  type ComponentPlacement,
  type DashboardDto,
  type DashboardFrameOutcome,
  type DashboardFrameTarget,
  type DashboardRefreshReason,
  type DashboardsOutcome,
  type DashboardsTileChangedPayload,
  type DashboardsTileHighlightPayload,
  type TileDto,
  type TileResultDto,
  type ResolveReferenceInput,
  type PanelChatInput,
  type DashboardCallInput,
  type DashboardCallOutcome,
  type SetTileParamsInput,
  type PanelChatOutcome,
  type ResolveReferenceOutcome,
  type CloudComponentsOutcome,
  type TileView,
  type UpdateTileInput
} from '../shared/dashboards'
import type {
  ImprovementContext,
  ImprovementOutcome,
  ImprovementRequestCreated,
  ImprovementRequestInput,
  ImprovementTarget
} from '../shared/improvementRequests'

export type { MessageAttachment }

export interface ChatData {
  id: string
  /** Ephemeral main-owned turn; present on list and detail reads. */
  activeRunId?: string | null
  /** An autonomous task runner holds this chat (main's `taskRunnersByChat`); present on list and detail reads. */
  taskHeld?: boolean
  lastRunResult?: import('../shared/chatRunResult').ChatRunResult | null
  title: string
  modelId: string | null
  providerId: string | null
  modeId: string | null
  agentId: string | null
  /** Who answers a message here — see `src/shared/chatRouting.ts`. */
  router: ChatRouter
  /** The job run that spawned this chat, if any (drives the chat-page job-origin banner). */
  originatingJobRunId: string | null
  /** The dashboard whose panel started this chat (the "From dashboard" pill); null otherwise. */
  originDashboardId?: string | null
  /**
   * Kept out of the Chats list — a job spawns its chats this way until one is
   * moved into it. On the wire since the column existed (the row is spread);
   * declared for the task page's "Show in the Chats list".
   */
  hiddenFromList?: boolean
  /** Place in the sidebar's Pinned block, higher first; null when not pinned. */
  pinnedRank?: number | null
  /** A place the user dragged the chat to inside its Chats-list group; null when never dragged. */
  sortKey?: number | null
  /** A blank kit agent's guided first build, fixed when main bound the chat. */
  guidedBuild?: boolean
  /** The Agent Vault this chat's transcript lives in; null for an ordinary chat. On the wire (the row is spread). */
  vaultId?: string | null
  /**
   * Detail reads only (`chat:get`): `vault_other_chat` when the chat's agent is
   * in a vault and this chat is not (it started before the agent moved in).
   * Shown and refused in place of the agent's own readiness; null otherwise.
   */
  vaultReadiness?: AgentReadiness | null
  deletedAt: Date | null
  createdAt: Date
  updatedAt: Date
}

export interface MessageData {
  id: string
  chatId: string
  role: string
  content: string
  toolCallId?: string
  toolName?: string
  toolInput?: Record<string, unknown>
  toolError?: boolean
  toolProvider?: string
  /** Agent id backing an agent tool call — drives the sub-thread hash color. */
  toolAgentId?: string | null
  parts?: MessagePart[] | null
  /** Agent a user turn was routed to in a direct-A2A chat (null for LLM root). */
  addressedAgentId?: string | null
  /** Agent that produced an assistant turn in a direct-A2A chat (null for LLM root). */
  sourceAgentId?: string | null
  /** File attachments persisted on user turns (badges below the bubble). */
  attachments?: MessageAttachment[] | null
  /** What the runtime reported an assistant turn used (ACP agents); on the turn's last row. */
  telemetry?: MessageTelemetry | null
  /** The `/` command a user message was sent with (its command card); null for any other. */
  command?: CliCommand | null
  sortOrder: number
  createdAt: Date
}

export interface ProviderData {
  id: string
  type: string
  name: string
  enabled: boolean
  defaultModelId: string | null
  hasApiKey: boolean
  /**
   * Gateway URL of an `openai_compatible` credential, or the Ollama host.
   * Null for the first-party providers, which have a fixed endpoint.
   */
  baseUrl: string | null
  /** True for account-provisioned (Cinna-managed) providers — read-only in the UI. */
  managed: boolean
  /** For managed rows: provisioned by an admin vs the user's own Cinna credential. */
  adminManaged: boolean
  /** Managed credential that can't make API calls (e.g. anthropic oauth token). */
  unsupported: boolean
  createdAt: Date
}

export interface ModelData {
  id: string
  name: string
  providerId: string
  providerType: string
}

/** What a probe for a local Ollama found — see `main/services/ollamaService`. */
export interface OllamaDetectionData {
  running: boolean
  host: string
  version: string | null
  models: { id: string; parameterSize: string | null }[]
  /** A credential row for this host already exists. */
  alreadyConfigured: boolean
}

export interface ChatModeData extends ChatModeRuntime {
  id: string
  name: string
  providerId: string | null
  modelId: string | null
  mcpProviderIds: string[]
  colorPreset: string
  isDefault: boolean
  /** True for account-provisioned (Cinna-managed) modes — read-only in the UI. */
  managed: boolean
  /** For managed rows: provisioned by an admin vs the user's own Cinna credential. */
  adminManaged: boolean
  /** Effective local enable state (managed modes can be toggled off per profile). */
  enabled: boolean
  /** Runtime modes only: the engine and whether it can start a chat now. */
  runtime?: import('../shared/chatModeRuntime').ChatModeRuntimeStatus
  createdAt: Date
}

export interface AgentData {
  /** Internal root owned by one chat, never a selectable participant. */
  conductor?: boolean
  /** A chat runtime's engine (with `conductor`). */
  conductorEngine?: AgentEngine
  /** Internal account-bound builder, configured through Local Development. */
  development?: boolean
  /** Saved runtime for an account-bound builder. */
  developmentEngine?: AgentEngine
  id: string
  name: string
  description: string | null
  protocol: string
  cardUrl: string | null
  endpointUrl: string | null
  protocolInterfaceUrl: string | null
  protocolInterfaceVersion: string | null
  hasAccessToken: boolean
  cardData: Record<string, unknown> | null
  skills: Array<{ id: string; name: string; description?: string }> | null
  enabled: boolean
  source: string // 'local' | 'remote' | 'folder' — who owns the row, not how it runs
  remoteTargetType: string | null // 'agent' | 'app_mcp_route' | 'identity'
  remoteTargetId: string | null
  remoteMetadata: RemoteAgentMetadata | null
  /** Folder agents only: the agent folder's absolute path on this machine. */
  localPath?: string | null
  /** Which driver runs this agent. */
  acpTransport?: 'stdio' | 'websocket'
  driver: string | null
  /** What the agent can do — ask this, not `source`, to decide behaviour. */
  capabilities: AgentCapabilities
  /**
   * Whether the agent can take a turn right now — its driver's last answer, or
   * null when not checked yet. The composer warns on any non-`ok` answer and
   * refuses a send only where `readinessBlocksTurn` says so; null never blocks.
   */
  readiness: AgentReadiness | null
  createdAt: Date
}

export type { AgentStatusSeverity, AgentStatusSnapshot } from '../shared/agentStatus'
import { AGENT_STATUS_MUTES_CHANNEL, type AgentStatusSnapshot, type StatusRefreshIntent } from '../shared/agentStatus'
import type { HourCycle } from '../shared/hourCycle'

export interface UserData {
  id: string
  type: string // 'local_user' | 'cinna_user'
  username: string
  displayName: string
  hasPassword: boolean
  createdAt: Date
  cinnaFullName?: string
  cinnaHostingType?: 'cloud' | 'self_hosted'
  cinnaServerUrl?: string
  hasCinnaTokens?: boolean
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

export interface LogEntry {
  id: number
  timestamp: number
  level: LogLevel
  scope: string
  source: 'main' | 'renderer'
  message: string
  data?: unknown
}

export interface McpProviderData {
  id: string
  name: string
  transportType: string
  command?: string
  args?: string[]
  url?: string
  env?: Record<string, string>
  enabled: boolean
  hasAuth: boolean
  authType: string
  status: string
  tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>
  error?: string
  /** A connect is in flight (`status` reads `disconnected` meanwhile). */
  connecting?: boolean
  /** A pinned plugin owns it (`plugin:<entry_uuid>@<sha>`): only its env values, sign-in and on/off can change. */
  managedBy?: string
  /** The owning plugin’s title (its cached manifest’s display name), for the “From <plugin>” badge; for the plugins’ shared remote connector, see `managedByTitles`. */
  managedByTitle?: string
  /** The plugins’ shared remote connector: the titles of the plugins that use it. */
  managedByTitles?: string[]
  /** The plugins’ shared remote connector (one sign-in for every plugin with that server): the names of the agents that use it. */
  managedByAgents?: string[]
  /** The user’s own connector that plugins use for their server (attached by a plugin sync): those plugins’ titles. */
  usedByTitles?: string[]
  /** The same: the names of the agents whose plugin attached it. */
  usedByAgents?: string[]
  /** Its last connect ended because the server needs the user to sign in; absent otherwise. */
  needsUser?: boolean
  /** A managed connector’s or a local directory connector’s (`registry_ref`) settings and whether each has a value (never the value); `env` lists the same names as `''`. */
  envSlots?: Array<{ name: string; hasValue: boolean }>
}

const api = {
  /**
   * Credentials Lock for a folder agent: no credential file on disk, scripts read from
   * Cinna's broker, and the first read in each unlock window needs the user's presence.
   * Failures are data with a code (`denied` = the user did not confirm).
   */
  credentialsLock: {
    status: (agentId: string): Promise<CredentialsLockStatusDto> => ipcRenderer.invoke('credentials-lock:status', agentId),
    /** On, or a new window; null turns it off. Off and a longer window prompt first. */
    set: (agentId: string, value: { lockAfterMs: CredentialsLockAfterMs } | null): Promise<CredentialsLockResult> =>
      ipcRenderer.invoke('credentials-lock:set', agentId, value),
    lockNow: (agentId: string): Promise<CredentialsLockResult> => ipcRenderer.invoke('credentials-lock:lock-now', agentId),
    /** Prompts: unlocks for the window and answers any read waiting for it. */
    unlock: (agentId: string): Promise<CredentialsLockResult> => ipcRenderer.invoke('credentials-lock:unlock', agentId),
    /** Credentials Lock Phase 2: unseal the records still sealed for an agent without the lock (prompts). */
    unseal: (agentId: string): Promise<CredentialsLockResult> => ipcRenderer.invoke('credentials-lock:unseal', agentId),
    /** The agent's protected records (Security tab): names, types and field names, never a value. */
    listProtected: (agentId: string): Promise<CredentialsProtectedResult> => ipcRenderer.invoke('credentials-lock:protected', agentId),
    /** Replace…: write-only, merged over the stored fields; the record must stay complete. No prompt. */
    replace: (agentId: string, ref: string, values: Record<string, string>): Promise<CredentialsLockResult> =>
      ipcRenderer.invoke('credentials-lock:replace', agentId, ref, values),
    /**
     * Reveal: prompts first (`denied` when not confirmed). `kind: 'values'` a value record's fields
     * as text; a Secret file `kind: 'text'` (its text) or `kind: 'binary'` (size and SHA-256 only).
     */
    reveal: (agentId: string, ref: string): Promise<CredentialsRevealResult> => ipcRenderer.invoke('credentials-lock:reveal', agentId, ref),
    /** Replace… for a Secret file: main opens the file picker (`cancelled` when closed). No prompt. */
    replaceFile: (agentId: string, ref: string): Promise<CredentialsLockResult> => ipcRenderer.invoke('credentials-lock:replace-file', agentId, ref),
    /** Save a copy… of a Secret file: prompts, then main's save dialog writes it (0600). The content never reaches the window. */
    saveCopy: (agentId: string, ref: string): Promise<CredentialsLockResult> => ipcRenderer.invoke('credentials-lock:save-copy', agentId, ref),
    /** Remove: detach from this agent; the record is deleted when no other agent attaches it. */
    remove: (agentId: string, ref: string): Promise<CredentialsLockResult> => ipcRenderer.invoke('credentials-lock:remove', agentId, ref),
    /** Dismiss the composer's notice of an automatic protection (`protectedNotice.id`). */
    dismissProtected: (agentId: string, id: string): Promise<CredentialsLockResult> =>
      ipcRenderer.invoke('credentials-lock:dismiss-protected', agentId, id),
    /** What turning the lock on would move: credentials/.env names and files in credentials/ (names only), for its confirmation. */
    lockOnPreview: (agentId: string): Promise<CredentialsLockOnPreviewResult> => ipcRenderer.invoke('credentials-lock:lock-on-preview', agentId),
    /** Dismiss the Inbox's "credentials stayed locked during a scheduled run" item. */
    dismissInbox: (id: string): Promise<CredentialsLockResult> => ipcRenderer.invoke('credentials-lock:dismiss-inbox', id),
    onChanged: (cb: (event: CredentialsLockChangedEvent) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, payload: CredentialsLockChangedEvent): void => cb(payload)
      ipcRenderer.on(CREDENTIALS_LOCK_CHANGED, listener)
      return () => { ipcRenderer.removeListener(CREDENTIALS_LOCK_CHANGED, listener) }
    }
  },
  /**
   * Agent Vault. Every call answers a `VaultResult` (failures as data with a
   * code; `denied` = the helper's prompt was cancelled), except
   * `availability`, which always answers.
   */
  vault: {
    availability: (): Promise<VaultAvailabilityDto> => ipcRenderer.invoke('vault:availability'),
    list: (): Promise<VaultResult<VaultStatusDto[]>> => ipcRenderer.invoke('vault:list'),
    status: (agentId: string): Promise<VaultResult<VaultStatusDto>> => ipcRenderer.invoke('vault:status', agentId),
    /** Raises the helper's own presence prompt. */
    unlock: (agentId: string): Promise<VaultResult<VaultStatusDto>> => ipcRenderer.invoke('vault:unlock', agentId),
    lock: (agentId: string): Promise<VaultResult<VaultStatusDto>> => ipcRenderer.invoke('vault:lock', agentId),
    /** Gated: prompts. Grows the disk at the next unlock; never below what is used. */
    setSize: (agentId: string, sizeBytes: number): Promise<VaultResult<VaultStatusDto>> => ipcRenderer.invoke('vault:set-size', agentId, sizeBytes),
    /** Gated: prompts. The whole allowlist, host names (`*.example.com` for subdomains). */
    setEgress: (agentId: string, hosts: string[]): Promise<VaultResult<VaultStatusDto>> => ipcRenderer.invoke('vault:set-egress', agentId, hosts),
    /** 30 000, 300 000 or 0 (until Cinna quits). Shorter: no prompt; longer: the helper prompts. */
    setLockTimeout: (agentId: string, lockAfterMs: number): Promise<VaultResult<VaultStatusDto>> => ipcRenderer.invoke('vault:set-lock-timeout', agentId, lockAfterMs),
    /** Typing to a vault agent: restarts its unlocked vault's idle window. Fire-and-forget. */
    touch: (agentId: string): void => { void ipcRenderer.invoke('vault:touch', agentId).catch(() => {}) },
    /** Gated: prompts. Deletes the vault and the agent with it (no backup). */
    destroy: (agentId: string): Promise<VaultResult<void>> => ipcRenderer.invoke('vault:destroy', agentId),
    onState: (cb: (event: VaultStateEvent) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, payload: VaultStateEvent): void => cb(payload)
      ipcRenderer.on(VAULT_STATE_CHANNEL, listener)
      return () => { ipcRenderer.removeListener(VAULT_STATE_CHANNEL, listener) }
    },
    /** An unlock downloading the pinned guest image first (percent; null when done). */
    onUnlockProgress: (cb: (event: VaultUnlockProgressEvent) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, payload: VaultUnlockProgressEvent): void => cb(payload)
      ipcRenderer.on(VAULT_UNLOCK_PROGRESS_CHANNEL, listener)
      return () => { ipcRenderer.removeListener(VAULT_UNLOCK_PROGRESS_CHANNEL, listener) }
    },
    /** A lock deleted the copies of these not-yet-sent attachments (by chat): drafts drop the chips. */
    onChatFilesSwept: (cb: (event: VaultChatFilesSweptEvent) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, payload: VaultChatFilesSweptEvent): void => cb(payload)
      ipcRenderer.on(VAULT_CHAT_FILES_SWEPT_CHANNEL, listener)
      return () => { ipcRenderer.removeListener(VAULT_CHAT_FILES_SWEPT_CHANNEL, listener) }
    },
    /** Move to vault… step 1: lists what will not work inside. Changes nothing. */
    precheck: (agentId: string): Promise<VaultResult<VaultPrecheckDto>> => ipcRenderer.invoke('vault:precheck', agentId),
    /** Starts the move; progress arrives on `onMoveProgress`. Prompts twice (unlock, move-in). */
    moveIn: (agentId: string, options: VaultMoveOptions): Promise<VaultResult<{ moveId: string }>> => ipcRenderer.invoke('vault:move-in', agentId, options),
    cancelMove: (moveId: string): Promise<VaultResult<void>> => ipcRenderer.invoke('vault:cancel-move', moveId),
    onMoveProgress: (cb: (event: VaultMoveProgressEvent) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, payload: VaultMoveProgressEvent): void => cb(payload)
      ipcRenderer.on(VAULT_MOVE_PROGRESS_CHANNEL, listener)
      return () => { ipcRenderer.removeListener(VAULT_MOVE_PROGRESS_CHANNEL, listener) }
    },
    /** The host folder left behind by a finished move, or null once deleted. */
    hostCopy: (agentId: string): Promise<VaultResult<VaultHostCopyDto | null>> => ipcRenderer.invoke('vault:host-copy', agentId),
    /** Deletes the host folder; `typedName` must equal the agent name. Not reversible. */
    deleteHostCopy: (agentId: string, typedName: string): Promise<VaultResult<void>> => ipcRenderer.invoke('vault:delete-host-copy', agentId, typedName),
    /** Gated: prompts. Exports the whole folder back to the workshop root as a normal local agent and destroys the vault. */
    moveOut: (agentId: string): Promise<VaultResult<{ folderPath: string }>> => ipcRenderer.invoke('vault:move-out', agentId),
    secrets: (agentId: string): Promise<VaultResult<VaultSecretListDto>> => ipcRenderer.invoke('vault:secrets', agentId),
    /** The value goes into the vault; Cinna keeps nothing. */
    setSecret: (agentId: string, name: string, value: string): Promise<VaultResult<void>> => ipcRenderer.invoke('vault:set-secret', agentId, name, value),
    deleteSecret: (agentId: string, name: string): Promise<VaultResult<void>> => ipcRenderer.invoke('vault:delete-secret', agentId, name),
    /** Manifest, status, prompts, credential names and launch settings, read from inside the vault (needs it unlocked). */
    agentDetails: (agentId: string): Promise<VaultResult<VaultAgentDetailsDto>> => ipcRenderer.invoke('vault:agent-details', agentId),
    /** The agent's *Always allow* grants, kept in the vault (needs it unlocked). */
    grants: (agentId: string): Promise<VaultResult<StoredPermissionGrant[]>> => ipcRenderer.invoke('vault:grants', agentId),
    /** Revokes one grant, or all of them for a null key; answers with what is left. */
    forgetGrant: (agentId: string, key: string | null): Promise<VaultResult<StoredPermissionGrant[]>> => ipcRenderer.invoke('vault:forget-grant', agentId, key),
    engineAuth: (agentId: string): Promise<VaultResult<VaultEngineAuthDto>> => ipcRenderer.invoke('vault:engine-auth', agentId),
    runtimes: (agentId: string): Promise<VaultResult<VaultRuntimeDto[]>> => ipcRenderer.invoke('vault:runtimes', agentId),
    /** Every vault engine, set up in this vault or not (needs it unlocked). */
    engines: (agentId: string): Promise<VaultResult<VaultEngineChoiceDto[]>> => ipcRenderer.invoke('vault:engines', agentId),
    /**
     * Changes the engine; progress on `onMoveProgress` (steps runtime, egress,
     * credentials, engine). Prompts to set up an engine and to allow its hosts.
     */
    switchEngine: (agentId: string, options: VaultSwitchEngineOptions): Promise<VaultResult<{ moveId: string }>> => ipcRenderer.invoke('vault:switch-engine', agentId, options),
    /** Model, effort and work complexity inside the vault (not OpenCode, whose model a switch sets); needs it unlocked. */
    setRunsWith: (agentId: string, options: VaultRunsWithOptions): Promise<VaultResult<void>> => ipcRenderer.invoke('vault:set-runs-with', agentId, options),
    /** Gated: prompts. Installs the pinned runtimes and runs uv sync with the install hosts open. Output on onMoveProgress-like stream: `vault:move-progress` with step 'rebuild'. */
    updateDependencies: (agentId: string): Promise<VaultResult<{ moveId: string }>> => ipcRenderer.invoke('vault:update-dependencies', agentId),
    listFiles: (agentId: string, path: string): Promise<VaultResult<VaultFileEntryDto[]>> => ipcRenderer.invoke('vault:list-files', agentId, path),
    /** Gated: prompts. Saves a file or folder from the vault through a save dialog; resolves with where it went, or null if cancelled. */
    exportFile: (agentId: string, path: string): Promise<VaultResult<{ savedTo: string } | null>> => ipcRenderer.invoke('vault:export-file', agentId, path),
    /**
     * Gated: prompts. A shell inside the vault over a MessagePort: `onEvent`
     * gets `open`, the shell's output, then one `exit` or `error`, after which
     * the handle is inert. `resize(cols, rows)` sizes the shell's pty (send it
     * as soon as the terminal is laid out: the shell starts at the last one).
     * `close()` ends the shell.
     */
    openTerminal: (agentId: string, onEvent: (event: VaultTerminalEvent) => void): VaultTerminalHandle => {
      const channel = new MessageChannel()
      let ended = false
      const end = (): void => {
        ended = true
        channel.port1.onmessage = null
        channel.port1.close()
      }
      channel.port1.onmessage = (event) => {
        if (ended) return
        const frame = event.data as VaultTerminalEvent
        if (!frame || typeof frame !== 'object' || typeof frame.type !== 'string') return
        if (frame.type === 'exit' || frame.type === 'error') end()
        onEvent(frame)
      }
      ipcRenderer.postMessage('vault:open-terminal', agentId, [channel.port2])
      return {
        write: (data) => { if (!ended) channel.port1.postMessage({ type: 'input', data } satisfies VaultTerminalCommand) },
        resize: (cols, rows) => { if (!ended) channel.port1.postMessage({ type: 'resize', cols, rows } satisfies VaultTerminalCommand) },
        close: () => {
          if (ended) return
          channel.port1.postMessage({ type: 'close' } satisfies VaultTerminalCommand)
          end()
        }
      }
    }
  },
  serviceCredentials: {
    helper: (id: string): Promise<ServiceCredentialResult<{ needsUpdate: boolean; stamp: { mtimeMs: number; size: number; hash: string } | null } | null>> => ipcRenderer.invoke('service-credentials:helper', id),
    updateHelper: (id: string, stamp: { mtimeMs: number; size: number; hash: string }): Promise<ServiceCredentialResult<void>> => ipcRenderer.invoke('service-credentials:update-helper', id, stamp),
    list: (userId: string, serverUrl: string | null): Promise<ServiceCredentialResult<{ items: ServiceCredentialDto[]; lastSync: number | null; error: string | null; secureStorage: boolean }>> => ipcRenderer.invoke('service-credentials:list', userId, serverUrl),
    save: (input: ServiceCredentialInput): Promise<ServiceCredentialResult<ServiceCredentialDto>> => ipcRenderer.invoke('service-credentials:save', input),
    remove: (id: string): Promise<ServiceCredentialResult<void>> => ipcRenderer.invoke('service-credentials:remove', id),
    sync: (userId: string, serverUrl: string): Promise<ServiceCredentialResult<void>> => ipcRenderer.invoke('service-credentials:sync', userId, serverUrl),
    attachments: (id: string): Promise<ServiceCredentialResult<ServiceCredentialAttachmentDto[]>> => ipcRenderer.invoke('service-credentials:attachments', id),
    attachOptions: (id: string): Promise<ServiceCredentialResult<ServiceCredentialAttachOptions>> => ipcRenderer.invoke('service-credentials:attach-options', id),
    /** `group` is `'local'` or an eligible account key from `attachOptions`. */
    setAttachments: (id: string, group: string, refs: string[]): Promise<ServiceCredentialResult<ServiceCredentialAttachmentDto[]>> => ipcRenderer.invoke('service-credentials:set-attachments', id, group, refs),
    /** Add one record to the agent's `group`, keeping what is attached there (Finish setup's Use this). */
    attach: (id: string, group: string, ref: string): Promise<ServiceCredentialResult<ServiceCredentialAttachmentDto[]>> => ipcRenderer.invoke('service-credentials:attach', id, group, ref),
    /** Each credential slot's state and the active account's records that fit it, for the Finish setup dialog. */
    setupState: (id: string): Promise<ServiceCredentialResult<CredentialSetupDto>> => ipcRenderer.invoke('service-credentials:setup-state', id),
    /**
     * The Cinna accounts the agent's credentials come from (attached Core credentials, its provisioned AI credential)
     * that cannot supply them now: signed out, locked, session expired, removed, or not the current profile. Counts only.
     */
    unavailableAccounts: (id: string): Promise<ServiceCredentialResult<AgentCredentialAccounts>> => ipcRenderer.invoke('service-credentials:unavailable-accounts', id),
    /** Fill the agent's skill slots exactly one record fits, after `provision-local` (Finish setup opening). Answers what it attached. */
    setupSkills: (id: string): Promise<ServiceCredentialResult<AutoAttachedCredential[]>> => ipcRenderer.invoke('service-credentials:setup-skills', id),
    /**
     * New in Attach credential: create an OAuth record of `type` in account `group` on Core, open the provider's consent
     * page in the browser, and attach the record to the agent once Core reports it ready. Replaces the agent's previous flow.
     * An `oauth2_app` record needs `oauthAppId` (one of `oauthApps`); a Google one ignores it.
     */
    createOAuth: (id: string, group: string, type: OAuthAuthorizableType, oauthAppId?: string | null): Promise<ServiceCredentialResult<OAuthConnectFlow>> => ipcRenderer.invoke('service-credentials:create-oauth', id, group, type, oauthAppId ?? null),
    /** The enabled OAuth applications of account `group` (default: the active profile's account), cached in main for a minute. */
    oauthApps: (id: string, group?: string | null): Promise<ServiceCredentialResult<OAuthAppDto[]>> => ipcRenderer.invoke('service-credentials:oauth-apps', id, group ?? null),
    /**
     * The OAuth applications for one slot (`slotKey` as `authorizeSlot` takes it), in the active profile's account: for an
     * `oauth2_app` skill or plugin slot (`skill:<slot>`) those Core matches to its Service URI, in Core's order (`matched: true`,
     * possibly none); otherwise, or on a Core that cannot match, the account's whole list (`matched: false`). Cached for a minute.
     */
    slotOAuthApps: (id: string, slotKey: string): Promise<ServiceCredentialResult<SlotOAuthAppsDto>> => ipcRenderer.invoke('service-credentials:slot-oauth-apps', id, slotKey),
    /** Reconnect an attached Google OAuth record (`ref` = Core id) whose grant is pending or rejected; same flow as `createOAuth`. */
    reconnectOAuth: (id: string, group: string, ref: string): Promise<ServiceCredentialResult<OAuthConnectFlow>> => ipcRenderer.invoke('service-credentials:reconnect-oauth', id, group, ref),
    /**
     * Authorize one missing OAuth slot (`slotKey`: an agent slot's name, or `skill:<slot>`): main reads the
     * type and Service URI from its own scan, reconnects an owned record that fits it or creates one, opens the
     * consent page, and attaches the record once Core reports it ready. Same one-per-agent flow as `createOAuth`.
     * `oauthAppId`: an `oauth2_app` slot's chosen application when the account has several (ignored on a reconnect).
     * Without one, an `oauth2_app` skill or plugin slot takes the only application Core matches to its Service URI, and
     * is refused with `no_matching_oauth_app` when none serves it (`oauth_app_choice` when several do).
     */
    authorizeSlot: (id: string, slotKey: string, oauthAppId?: string | null): Promise<ServiceCredentialResult<OAuthConnectFlow>> => ipcRenderer.invoke('service-credentials:authorize-slot', id, slotKey, oauthAppId ?? null),
    /** The agent's current connect flow, or null. Changes are announced through `onChanged`. */
    oauthFlow: (id: string): Promise<ServiceCredentialResult<OAuthConnectFlow | null>> => ipcRenderer.invoke('service-credentials:oauth-flow', id),
    /** Open the flow's consent page again (`waiting` only). */
    reopenOAuth: (id: string, flowId: string): Promise<ServiceCredentialResult<void>> => ipcRenderer.invoke('service-credentials:reopen-oauth', id, flowId),
    /** Stop polling and forget the flow (Cancel, or dismissing a `failed`/`attached` one). The record on Core is kept. */
    cancelOAuth: (id: string, flowId: string): Promise<ServiceCredentialResult<void>> => ipcRenderer.invoke('service-credentials:cancel-oauth', id, flowId),
    /** `payload.autoAttached` names skill slots main filled without asking, in the background. */
    onChanged: (cb: (payload: ServiceCredentialsChangedPayload) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, payload?: ServiceCredentialsChangedPayload): void => cb(payload ?? {})
      ipcRenderer.on('service-credentials:changed', listener)
      return () => { ipcRenderer.removeListener('service-credentials:changed', listener) }
    }
  },
  app: {
    /** The E2E harness's fast startup splash: main passes it to an unpackaged build only. */
    startupSplashFast: process.argv.includes(STARTUP_SPLASH_FAST_ARG),
    setTheme: (theme: 'dark' | 'light'): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('app:set-theme', theme),
    /** ⌘N, ⇧⌘N and ⌘1–⌘9 from the application menu. Returns an unsubscribe. */
    onShortcut: (
      handler: (shortcut: import('../shared/appShortcuts').AppShortcut) => void
    ): (() => void) => {
      const listener = (
        _event: IpcRendererEvent,
        shortcut: import('../shared/appShortcuts').AppShortcut
      ): void => handler(shortcut)
      ipcRenderer.on('app:shortcut', listener)
      return () => ipcRenderer.off('app:shortcut', listener)
    }
  },

  auth: {
    listUsers: (): Promise<UserData[]> => ipcRenderer.invoke('auth:list-users'),
    getCurrent: (): Promise<UserData | null> => ipcRenderer.invoke('auth:get-current'),
    getStartup: (): Promise<{
      needsLogin: boolean
      user?: UserData
      pendingUser?: UserData
    }> => ipcRenderer.invoke('auth:get-startup'),
    register: (data: {
      username?: string
      displayName?: string
      password?: string
      accountType: 'local' | 'cinna'
      cinnaHostingType?: 'cloud' | 'self_hosted'
      cinnaServerUrl?: string
    }): Promise<{ success: boolean; user?: UserData; error?: string }> =>
      ipcRenderer.invoke('auth:register', data),
    login: (data: {
      userId: string
      password?: string
    }): Promise<{ success: boolean; user?: UserData; error?: string }> =>
      ipcRenderer.invoke('auth:login', data),
    /**
     * No argument: the session-only logout. `{ userId }`: Sign Out that keeps
     * this device's data; refused (as data) unless it names the current Cinna profile.
     */
    logout: (data?: { userId: string }): Promise<{ success: boolean; error?: string }> =>
      data === undefined ? ipcRenderer.invoke('auth:logout') : ipcRenderer.invoke('auth:logout', data),
    cinnaOAuthAbort: (): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('auth:cinna-oauth-abort'),
    cinnaReauth: (): Promise<{ success: boolean; user?: UserData; error?: string }> =>
      ipcRenderer.invoke('auth:cinna-reauth'),
    updateUser: (data: {
      userId: string
      displayName?: string
      password?: string
      removePassword?: boolean
      currentPassword?: string
    }): Promise<{ success: boolean; user?: UserData; error?: string }> =>
      ipcRenderer.invoke('auth:update-user', data),
    deleteUser: (data: {
      userId: string
      password?: string
      signOut?: boolean
      removeDevice?: boolean
    }): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke('auth:delete-user', data),
    /**
     * Fired by the main process whenever an IPC handler signals the active
     * Cinna session is gone (token revoked/expired → 401/403), whether the
     * handler threw or returned an error shape. Drives the global reauth modal;
     * the payload names the account/connection. Returns an unsubscribe function.
     */
    onReauthRequired: (handler: (event: ReauthRequiredEvent) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, payload: ReauthRequiredEvent): void =>
        handler(payload)
      ipcRenderer.on(CINNA_REAUTH_REQUIRED_CHANNEL, listener)
      return () => ipcRenderer.off(CINNA_REAUTH_REQUIRED_CHANNEL, listener)
    }
  },

  chat: {
    list: (): Promise<ChatData[]> => ipcRenderer.invoke('chat:list'),
    /** Per-chat tooltip data, keyed by chat id. Not polled: it scans messages. */
    listSummaries: (): Promise<Record<string, import('../shared/chatListSummary').ChatListSummary>> =>
      ipcRenderer.invoke('chat:list-summaries'),
    /** All-chats search over the listed chats' user and assistant messages, limited to `filter`'s agents or modes when given. */
    search: (
      query: string,
      filter?: import('../shared/chatSearch').ChatSearchFilter
    ): Promise<import('../shared/chatSearch').ChatSearchResult> =>
      ipcRenderer.invoke('chat:search', query, filter),
    markResultRead: (chatId: string, runId: string): Promise<void> =>
      ipcRenderer.invoke('chat:mark-result-read', chatId, runId),
    /** `workspace`: the chat's own runtime works in its folder (the policy it captured, not its mode's current one). */
    get: (chatId: string): Promise<(ChatData & { messages: MessageData[]; workspace?: boolean }) | null> =>
      ipcRenderer.invoke('chat:get', chatId),
    create: (): Promise<ChatData> => ipcRenderer.invoke('chat:create'),
    delete: (chatId: string): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('chat:delete', chatId),
    /** Open a Workspace chat's folder; main resolves the path from the chat id. */
    openFolder: (chatId: string): Promise<{ success: true } | { success: false; error: string }> =>
      ipcRenderer.invoke('chat:open-folder', chatId),
    trashList: (): Promise<ChatData[]> => ipcRenderer.invoke('chat:trash-list'),
    restore: (chatId: string): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('chat:restore', chatId),
    permanentDelete: (chatId: string): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('chat:permanent-delete', chatId),
    emptyTrash: (): Promise<{ success: boolean }> => ipcRenderer.invoke('chat:empty-trash'),
    showInList: (chatId: string): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('chat:show-in-list', chatId),
    update: (
      chatId: string,
      updates: {
        title?: string
        modelId?: string
        providerId?: string
        modeId?: string | null
        agentId?: string | null
        router?: ChatRouter
        /** Ask for a guided first build; main stores it only when the bound agent qualifies. */
        guidedBuild?: boolean
        /** Ask to start in building mode (Start building's chat); stored only for an empty chat bound to an agent. */
        buildingMode?: boolean
      }
    ): Promise<{ success: boolean }> => ipcRenderer.invoke('chat:update', chatId, updates),
    /** Rename without bumping `updatedAt`: the chat keeps its place in the list. */
    rename: (chatId: string, title: string): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('chat:rename', chatId, title),
    /** Pin to the top of the Pinned block, or unpin. Resolves to the new rank, null once unpinned. */
    setPinned: (chatId: string, pinned: boolean): Promise<{ pinnedRank: number | null }> =>
      ipcRenderer.invoke('chat:set-pinned', chatId, pinned),
    /** A drop inside Pinned or inside a Chats-list group, at a rank computed from the new neighbours. */
    move: (chatId: string, target: { list: 'pinned' | 'chats'; rank: number }): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('chat:move', chatId, target),
    addMessage: (
      chatId: string,
      message: {
        role: string
        content: string
        toolCallId?: string
        toolName?: string
        toolInput?: Record<string, unknown>
      }
    ): Promise<MessageData> => ipcRenderer.invoke('chat:add-message', chatId, message),
    setMcpProviders: (
      chatId: string,
      mcpProviderIds: string[]
    ): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('chat:set-mcp-providers', chatId, mcpProviderIds),
    getMcpProviders: (
      chatId: string
    ): Promise<Array<{ chatId: string; mcpProviderId: string }>> =>
      ipcRenderer.invoke('chat:get-mcp-providers', chatId),
    listOnDemandMcps: (
      chatId: string
    ): Promise<Array<{ mcpProviderId: string; pendingAnnounce: boolean }>> =>
      ipcRenderer.invoke('chat:on-demand-mcp-list', chatId),
    addOnDemandMcp: (
      chatId: string,
      mcpProviderId: string
    ): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('chat:on-demand-mcp-add', chatId, mcpProviderId),
    removeOnDemandMcp: (
      chatId: string,
      mcpProviderId: string
    ): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('chat:on-demand-mcp-remove', chatId, mcpProviderId),
    listOnDemandAgents: (
      chatId: string
    ): Promise<Array<{ agentId: string; pendingAnnounce: boolean }>> =>
      ipcRenderer.invoke('chat:on-demand-agent-list', chatId),
    addOnDemandAgent: (
      chatId: string,
      agentId: string
    ): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('chat:on-demand-agent-add', chatId, agentId),
    removeOnDemandAgent: (
      chatId: string,
      agentId: string
    ): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('chat:on-demand-agent-remove', chatId, agentId),
    /**
     * Move a chat onto a router — who answers a message here.
     *
     * Replaced `promoteToOrchestrated`, which could only ever go one way and
     * only to one value. Rejects on `not_configured` when the local model is
     * asked to coordinate and none is resolvable.
     */
    setRouter: (chatId: string, router: ChatRouter): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('chat:set-router', chatId, router),
    /**
     * Make `agentId` (already in the chat as root or attached) the chat's
     * coordinator. Moves a `direct`/`human` chat onto `coordinator`, or swaps
     * the conductor of a `coordinator` chat. Rejects with a user-readable
     * message when the agent is not in the chat, cannot conduct, a turn runs,
     * or an autonomous task holds the chat.
     */
    setCoordinator: (chatId: string, agentId: string): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('chat:set-coordinator', chatId, agentId),
    /**
     * Subscribe to background chat-title autogeneration completions. Fires
     * once per chat (when the auto-title feature is enabled and a first
     * user message triggers a successful title rewrite). Returns an
     * unsubscribe function.
     */
    onTitleUpdated: (
      handler: (payload: ChatTitleUpdatedPayload) => void
    ): (() => void) => {
      const listener = (
        _event: IpcRendererEvent,
        payload: ChatTitleUpdatedPayload
      ): void => handler(payload)
      ipcRenderer.on(CHAT_TITLE_UPDATED_CHANNEL, listener)
      return () => ipcRenderer.off(CHAT_TITLE_UPDATED_CHANNEL, listener)
    }
  },

  providers: {
    list: (): Promise<ProviderData[]> => ipcRenderer.invoke('provider:list'),
    upsert: (data: {
      id?: string
      type: string
      name: string
      apiKey?: string
      enabled?: boolean
      defaultModelId?: string | null
      /** Gateway / Ollama host. Omitted leaves the stored value alone. */
      baseUrl?: string | null
    }): Promise<{ id: string; success: boolean }> => ipcRenderer.invoke('provider:upsert', data),
    delete: (providerId: string): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('provider:delete', providerId),
    test: (
      providerId: string
    ): Promise<{ success: boolean; models?: ModelData[]; error?: string }> =>
      ipcRenderer.invoke('provider:test', providerId),
    /**
     * Probe a credential the user is still entering. `apiKey` for the types
     * that have one; `baseUrl` alone for a keyless type (Ollama), whose host
     * *is* the credential.
     */
    testKey: (data: {
      type: string
      apiKey?: string
      baseUrl?: string | null
    }): Promise<{ success: boolean; models?: ModelData[]; error?: string }> =>
      ipcRenderer.invoke('provider:test-key', data),
    /**
     * Look for an Ollama server on this machine. Resolves either way — a host
     * that answers nothing comes back as `running: false`, not a rejection.
     * Pass a host to probe only that one (the Host field's own Test).
     */
    detectOllama: (host?: string | null): Promise<OllamaDetectionData> =>
      ipcRenderer.invoke('provider:detect-ollama', host ?? null),
    listModels: (): Promise<ModelData[]> => ipcRenderer.invoke('provider:list-models'),
    /** On-demand live model fetch for one provider (scope-aware → managed too). */
    fetchModels: (providerId: string): Promise<ModelData[]> =>
      ipcRenderer.invoke('provider:fetch-models', providerId),
    /** Manual "Sync now" for account-provisioned providers/modes. */
    syncAccountConfig: (): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('provider:sync-account-config'),
    /**
     * Fires after every account-config sync (activation, 5-min tick, manual
     * sync, managed toggle). Both `useProviders` and `useChatModes` subscribe to
     * invalidate their caches — mirrors `agents.onRemoteSyncComplete`.
     */
    onAccountConfigSynced: (
      handler: (payload: { error?: 'reauth_required' | 'sync_failed' }) => void
    ): (() => void) => {
      const listener = (
        _event: IpcRendererEvent,
        payload: { error?: 'reauth_required' | 'sync_failed' }
      ): void => handler(payload ?? {})
      ipcRenderer.on('providers:account-config-synced', listener)
      return () => ipcRenderer.off('providers:account-config-synced', listener)
    }
  },

  chatModes: {
    list: (): Promise<ChatModeData[]> => ipcRenderer.invoke('chatmode:list'),
    get: (id: string): Promise<ChatModeData | null> => ipcRenderer.invoke('chatmode:get', id),
    /** Toggle an account-provisioned (managed) chat mode on/off locally. */
    setManagedEnabled: (id: string, enabled: boolean): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('chatmode:set-managed-enabled', { id, enabled }),
    /** Set the local model for a managed chat mode (null reverts to default). */
    setManagedModel: (id: string, modelId: string | null): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('chatmode:set-managed-model', { id, modelId }),
    upsert: (data: {
      id?: string
      name: string
      providerId?: string | null
      modelId?: string | null
      engine?: AgentEngine | null
      systemPrompt?: string
      toolPolicy?: import('../shared/chatModeRuntime').ChatToolPolicy
      complexity?: import('../shared/modelFamilies').WorkComplexity | null
      mcpProviderIds?: string[]
      colorPreset?: string
      isDefault?: boolean
    }): Promise<{ id: string; success: boolean }> => ipcRenderer.invoke('chatmode:upsert', data),
    /** Restore a runtime mode's defaults; whether it is the default is kept. */
    reset: (id: string): Promise<{ success: boolean }> => ipcRenderer.invoke('chatmode:reset', id),
    delete: (id: string): Promise<{ success: boolean }> => ipcRenderer.invoke('chatmode:delete', id)
  },

  customAgents: {
    configuration: (id: string): Promise<{ name: string; config: import('../shared/customAgents').CustomAgentConfig; hasAccessToken: boolean; grants: import('../shared/localAgentRequests').StoredPermissionGrant[] }> => ipcRenderer.invoke('custom-agent:configuration', id),
    test: (input: { id?: string; config: import('../shared/customAgents').CustomAgentConfig; accessToken?: string }): Promise<import('../shared/customAgents').CustomAgentTestResult> => ipcRenderer.invoke('custom-agent:test', input),
    save: (input: { id?: string; name?: string; config: import('../shared/customAgents').CustomAgentConfig; accessToken?: string; testToken: string }): Promise<{ id: string }> => ipcRenderer.invoke('custom-agent:save', input),
    revokeGrant: (input: { id: string; key: string }): Promise<void> => ipcRenderer.invoke('custom-agent:revoke-grant', input)
  },

  managedAgents: {
    configuration: (id: string): Promise<{ name: string; config: import('../shared/managedAgents').ManagedAgentConfig }> => ipcRenderer.invoke('managed-agent:configuration', id),
    choices: (input: { credentialId: string; workspaceId?: string }): Promise<import('../shared/managedAgents').ManagedAgentChoices> => ipcRenderer.invoke('managed-agent:choices', input),
    save: (input: { id?: string; name?: string; config: import('../shared/managedAgents').ManagedAgentConfig }): Promise<{ id: string }> => ipcRenderer.invoke('managed-agent:save', input)
  },

  agents: {
    list: (): Promise<AgentData[]> => ipcRenderer.invoke('agent:list'),
    upsert: (data: {
      id?: string
      name: string
      description?: string
      protocol: string
      cardUrl?: string
      endpointUrl?: string
      protocolInterfaceUrl?: string
      protocolInterfaceVersion?: string
      accessToken?: string
      cardData?: Record<string, unknown>
      skills?: Array<{ id: string; name: string; description?: string }>
      enabled?: boolean
    }): Promise<{ id?: string; success: boolean; error?: string }> =>
      ipcRenderer.invoke('agent:upsert', data),
    delete: (agentId: string): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke('agent:delete', agentId),
    setEnabled: (
      agentId: string,
      enabled: boolean
    ): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke('agent:set-enabled', { agentId, enabled }),
    /** The active profile's ⌘1–⌘9 bindings. */
    listShortcuts: (): Promise<import('../shared/appShortcuts').AgentShortcutDto[]> =>
      ipcRenderer.invoke('agent:list-shortcuts'),
    /** Bind an agent to a digit (a taken one moves), or clear it with `null`. */
    setShortcut: (
      agentId: string,
      slot: number | null
    ): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke('agent:set-shortcut', { agentId, slot }),
    /** The active profile's chosen agent color presets. */
    listColors: (): Promise<import('../shared/agentColors').AgentColorDto[]> =>
      ipcRenderer.invoke('agent:list-colors'),
    /** Give an agent a color preset, or clear it back to None with `null`. */
    setColor: (
      agentId: string,
      preset: string | null
    ): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke('agent:set-color', { agentId, preset }),
    syncRemote: (): Promise<{
      success: boolean
      synced?: number
      removed?: number
      code?: string
      error?: string
    }> => ipcRenderer.invoke('agent:sync-remote'),
    applyBundleUpdate: (
      installId: string
    ): Promise<{
      success: boolean
      bundleVersion?: BundleVersionInfo
      code?: string
      error?: string
    }> => ipcRenderer.invoke('agent:apply-bundle-update', installId),
    fetchCard: (data: {
      cardUrl: string
      accessToken?: string
    }): Promise<{
      success: boolean
      card?: Record<string, unknown>
      protocol?: { url: string; version: string }
      error?: string
    }> => ipcRenderer.invoke('agent:fetch-card', data),
    test: (
      agentId: string
    ): Promise<{ success: boolean; card?: Record<string, unknown>; error?: string }> =>
      ipcRenderer.invoke('agent:test', agentId),
    listCliCommands: (
      agentId: string
    ): Promise<{ success: boolean; commands: CliCommand[]; error?: string }> =>
      ipcRenderer.invoke('agent:list-cli-commands', agentId),
    cancelMessage: (requestId: string): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('agent:cancel-message', requestId),
    /**
     * Answer a permission or question a **local** agent is parked on mid-turn.
     *
     * Deliberately not on the turn's MessagePort: the port exists only for a
     * direct chat, and the same request can be raised by a folder agent running
     * as an orchestrated tool, where there is none. The engine's own request id
     * (`per_*` / `que_*`) is the address, and it reaches the renderer as the
     * tool part's `toolId`.
     *
     * Returns an outcome **as data**. A thrown rejection loses its code across
     * `ipcMain.handle` and again across `contextBridge`, so a renderer branch on
     * `err.code` would silently never fire.
     */
    // The same payload and the same result as `inbox.answer`, because both
    // land in the same delivery function: the block answers an ask while the
    // chat is open, the inbox answers it when the chat is closed.
    //
    // `remembered` on the result comes back only for a permission answered
    // `always`: main writes the grant while the user waits and says whether it
    // landed, so the block can avoid claiming a rule the store refused. `code`
    // is the refusal, for a branch that must not be written against copy.
    answerRequest: (data: AskAnswerPayload): Promise<InboxAnswerResult> =>
      ipcRenderer.invoke('agent:answer-request', data),
    replyUncertainty: (requestId: string): Promise<string | null> =>
      ipcRenderer.invoke('agent:reply-uncertainty', requestId),
    pendingRequests: (
      chatId: string
    ): Promise<{ requestId: string; kind: 'permission' | 'question' }[]> =>
      ipcRenderer.invoke('agent:pending-requests', chatId),
    getSession: (
      chatId: string
    ): Promise<{
      id: string
      chatId: string
      agentId: string
      contextId: string | null
      taskId: string | null
      taskState: string | null
    } | null> => ipcRenderer.invoke('agent:get-session', chatId),
    /** Whether this profile's first remote agent sync of the launch has finished (either way). */
    remoteSyncedOnce: (): Promise<boolean> => ipcRenderer.invoke('agent:remote-synced-once'),
    onRemoteSyncComplete: (
      handler: (payload: { error?: 'reauth_required' | 'sync_failed' }) => void
    ): (() => void) => {
      const listener = (
        _event: IpcRendererEvent,
        payload: { error?: 'reauth_required' | 'sync_failed' }
      ): void => handler(payload ?? {})
      ipcRenderer.on('agents:remote-sync-complete', listener)
      return () => ipcRenderer.off('agents:remote-sync-complete', listener)
    },
    /**
     * Ask one agent's driver whether it can take a turn, now, and return the
     * answer. Null when the agent is not found or the check could not run —
     * the same "not known" the list reports, which never blocks a send.
     */
    checkReadiness: (agentId: string): Promise<AgentReadiness | null> =>
      ipcRenderer.invoke('agent:check-readiness', agentId),
    /** An agent's readiness changed; re-read the list to see it. */
    onReadinessChanged: (
      handler: (payload: AgentReadinessChangedPayload) => void
    ): (() => void) => {
      const listener = (_event: IpcRendererEvent, payload: AgentReadinessChangedPayload): void =>
        handler(payload)
      ipcRenderer.on(AGENT_READINESS_CHANGED_CHANNEL, listener)
      return () => ipcRenderer.off(AGENT_READINESS_CHANGED_CHANNEL, listener)
    }
  },

  agentStatus: {
    list: (): Promise<{
      success: boolean
      items?: AgentStatusSnapshot[]
      code?: string
      error?: string
      /**
       * A *partial* success: `items` carries the folder agents, which are read
       * from local disk, while the Cinna leg failed. The renderer re-raises it
       * as the same typed error a total failure produces — see
       * `useAgentStatus` — so a degraded panel is never a quiet one.
       */
      remoteError?: { code: string; message: string } | null
      /** Agents this profile muted; `items` still carries them. */
      mutedAgentIds?: string[]
    }> => ipcRenderer.invoke('agent-status:list'),
    get: (data: {
      agentId: string
      intent?: StatusRefreshIntent
    }): Promise<{
      success: boolean
      item?: AgentStatusSnapshot | null
      mutedAgentIds?: string[]
      code?: string
      error?: string
    }> => ipcRenderer.invoke('agent-status:get', data),
    /** Local to this computer and profile. Answers the new list of muted ids. */
    setMuted: (data: {
      agentId: string
      muted: boolean
    }): Promise<{ success: boolean; mutedAgentIds?: string[]; code?: string; error?: string }> =>
      ipcRenderer.invoke('agent-status:set-muted', data),
    onMutesChanged: (cb: (mutedAgentIds: string[]) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, mutedAgentIds: string[]): void => cb(mutedAgentIds)
      ipcRenderer.on(AGENT_STATUS_MUTES_CHANNEL, listener)
      return () => { ipcRenderer.removeListener(AGENT_STATUS_MUTES_CHANNEL, listener) }
    }
  },

  mcp: {
    list: (): Promise<McpProviderData[]> => ipcRenderer.invoke('mcp:list'),
    upsert: (data: {
      id?: string
      name: string
      transportType: string
      command?: string
      args?: string[]
      url?: string
      env?: Record<string, string>
      enabled?: boolean
      authType?: 'oauth' | 'bearer'
      bearerToken?: string
      /**
       * The MCP registry entry a new connector is made from (written on insert only).
       * A new connector with none is the user's own: refused as data (`code: 'policy'`) while the admin forbids them.
       */
      registryRef?: { source: string; id: string }
    }): Promise<{ id: string; success: boolean; ok?: false; code?: 'managed' | 'policy'; message?: string }> => ipcRenderer.invoke('mcp:upsert', data),
    /** A plugin's connector is refused as data: `{ ok: false, code: 'managed', message }`. */
    delete: (providerId: string): Promise<{ success: boolean; ok?: boolean; code?: 'managed'; message?: string }> =>
      ipcRenderer.invoke('mcp:delete', providerId),
    connect: (
      providerId: string
    ): Promise<{ success: boolean; tools?: unknown[]; error?: string }> =>
      ipcRenderer.invoke('mcp:connect', providerId),
    disconnect: (providerId: string): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('mcp:disconnect', providerId),
    listTools: (providerId: string): Promise<unknown[]> =>
      ipcRenderer.invoke('mcp:list-tools', providerId),
    /** The folder agents this connector is attached to as an addon, oldest first. */
    agentsUsing: (mcpProviderId: string): Promise<{ id: string; name: string }[]> =>
      ipcRenderer.invoke('mcp:agents-using', mcpProviderId),
    registryList: (): Promise<McpRegistryInfo[]> =>
      ipcRenderer.invoke('mcp:registry-list'),
    registrySearchAll: (data: {
      query?: string
      limit?: number
    }): Promise<McpRegistrySearchAllResult> =>
      ipcRenderer.invoke('mcp:registry-search-all', data),
    /**
     * Subscribe to MCP connection state transitions. The main process emits
     * one event per transition; the renderer typically reacts by invalidating
     * its `mcp-providers` cache so cards and chips reflect the new status.
     * Returns an unsubscribe function.
     */
    onStatusChanged: (
      handler: (payload: { providerId: string; status: string }) => void
    ): (() => void) => {
      const listener = (
        _event: IpcRendererEvent,
        payload: { providerId: string; status: string }
      ): void => handler(payload)
      ipcRenderer.on('mcp:status-changed', listener)
      return () => ipcRenderer.off('mcp:status-changed', listener)
    }
  },

  logger: {
    getAll: (): Promise<LogEntry[]> => ipcRenderer.invoke('logger:get-all'),
    clear: (): Promise<{ success: boolean }> => ipcRenderer.invoke('logger:clear'),
    log: (payload: {
      level: LogLevel
      scope: string
      message: string
      data?: unknown
    }): Promise<{ success: boolean }> => ipcRenderer.invoke('logger:log', payload),
    onEntry: (handler: (entry: LogEntry) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, entry: LogEntry): void => handler(entry)
      ipcRenderer.on('logger:entry', listener)
      return () => ipcRenderer.off('logger:entry', listener)
    },
    onToggleOverlay: (handler: () => void): (() => void) => {
      const listener = (): void => handler()
      ipcRenderer.on('logger:toggle-overlay', listener)
      return () => ipcRenderer.off('logger:toggle-overlay', listener)
    }
  },

  /**
   * Main resolves the recipient from chats.router. The composer starts a run
   * and independently watches its replayable events; send retains the generic
   * single-port interface for callers that own the whole turn subscription.
   */
  run: {
    /**
     * Send a message. With no turn running it starts one; with one running it
     * is taken into that turn where the engine can, and otherwise queued in
     * main until the turn ends. Files are refused while a turn runs.
     */
    start: (payload: RunSendPayload): Promise<RunStartResult> => ipcRenderer.invoke('run:start', payload),
    /** The messages main is holding for this chat until its turn ends. */
    queueList: (chatId: string): Promise<RunQueueView> => ipcRenderer.invoke('run:queue-list', chatId),
    /** Every queued message's text and files, in order; the queue is empty afterwards. */
    queueTake: (chatId: string): Promise<RunQueueTakenItem[]> => ipcRenderer.invoke('run:queue-take', chatId),
    queueRemove: (chatId: string, id: string): Promise<boolean> =>
      ipcRenderer.invoke('run:queue-remove', chatId, id),
    /**
     * Stop the chat's running turn and send the queue now, from its head, the
     * message `id` included. False when it is no longer queued or the queue is
     * held; a turn that fails on its way out still holds the queue.
     */
    queueSendNow: (chatId: string, id: string): Promise<boolean> =>
      ipcRenderer.invoke('run:queue-send-now', chatId, id),
    /** Replace a queued message's text; false when it is no longer queued. */
    queueEdit: (chatId: string, id: string, content: string): Promise<boolean> =>
      ipcRenderer.invoke('run:queue-edit', chatId, id, content),
    /** Fires whenever a chat's queue changes, with the queue as it now stands. Returns an unsubscribe function. */
    onQueueChanged: (handler: (payload: { chatId: string; view: RunQueueView }) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, payload: { chatId: string; view: RunQueueView }): void => handler(payload)
      ipcRenderer.on(RUN_QUEUE_CHANGED_CHANNEL, listener)
      return () => ipcRenderer.off(RUN_QUEUE_CHANGED_CHANNEL, listener)
    },
    watch: (chatId: string, onMessage: (message: RunWatchMessage) => void): (() => void) => {
      const channel = new MessageChannel()
      channel.port1.onmessage = (event) => {
        if (isRunWatchMessage(event.data)) onMessage(event.data)
      }
      ipcRenderer.postMessage('run:watch', chatId, [channel.port2])
      return () => { channel.port1.onmessage = null; channel.port1.close() }
    },
    cancelChat: (chatId: string): Promise<void> => ipcRenderer.invoke('run:cancel-chat', chatId),
    send: (
      chatId: string,
      content: string,
      onEvent: (event: RunEvent) => void,
      extras?: { attachments?: MessageAttachment[]; addressedAgentId?: string | null }
    ): void => {
      const channel = new MessageChannel()
      channel.port1.onmessage = (event) => {
        // Guard at the IPC trust boundary: drop messages that don't match the
        // contract instead of casting blindly. Logged so a regression surfaces
        // in dev tools rather than as a silent no-op.
        if (!isRunEvent(event.data)) {
          console.warn('[preload] dropped off-contract run event', event.data)
          return
        }
        onEvent(event.data)
      }
      const payload: RunSendPayload = {
        chatId,
        content,
        attachments: extras?.attachments,
        addressedAgentId: extras?.addressedAgentId
      }
      ipcRenderer.postMessage('run:send', payload, [channel.port2])
    },
    /**
     * Stop the turn running in this chat, whoever is answering it. Both cancels
     * go out because one request id belongs to exactly one of them and the
     * other is a no-op — cheaper than asking who is answering first.
     */
    cancel: (requestId: string): void => {
      void ipcRenderer.invoke('llm:cancel', requestId)
      void ipcRenderer.invoke('agent:cancel-message', requestId)
    }
  },

  /** The subagents and background processes a chat's agent session is running. */
  sessionActivity: {
    /** The chat's activity as it stands; `ok: false` for a chat this profile does not own. */
    get: (chatId: string): Promise<SessionActivityGetResult> => ipcRenderer.invoke('sessionActivity:get', chatId),
    /** Stop one running item. Every refusal is `ok: false` with a sentence to show. */
    stop: (chatId: string, itemId: string): Promise<SessionActivityStopResult> =>
      ipcRenderer.invoke('sessionActivity:stop', chatId, itemId),
    /** Fires whenever a chat's activity changes, with its new snapshot. Returns an unsubscribe function. */
    onChanged: (handler: (payload: SessionActivityChangedPayload) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, payload: SessionActivityChangedPayload): void => handler(payload)
      ipcRenderer.on(SESSION_ACTIVITY_CHANGED_CHANNEL, listener)
      return () => ipcRenderer.off(SESSION_ACTIVITY_CHANGED_CHANNEL, listener)
    }
  },

  /** Commands the user runs from an agent's message, in its folder. Stop is `sessionActivity.stop`. */
  userCommands: {
    /** Start one. `reviewed: false` is checked against the own-command rule first (`needs_review`). */
    run: (input: UserCommandRunInput): Promise<UserCommandRunResult> => ipcRenderer.invoke('userCommands:run', input),
    /** The parameters of the script a command names, read from its source (never run); `spec: null` when none can be read. */
    inspect: (input: UserCommandInspectInput): Promise<UserCommandInspectResult> => ipcRenderer.invoke('userCommands:inspect', input),
    /** The file preview's Run…: the command for a script in the agent's folder, built by main; nothing runs. */
    commandForFile: (input: UserCommandForFileInput): Promise<UserCommandForFileResult> =>
      ipcRenderer.invoke('userCommands:commandForFile', input),
    /**
     * A native open dialog at the agent's folder; the path relative to the
     * folder when inside it. The message, or with none the chat's agent.
     */
    chooseArgPath: (chatId: string, messageId: string | null, agentId?: string | null): Promise<UserCommandChooseArgPathResult> =>
      ipcRenderer.invoke('userCommands:chooseArgPath', chatId, messageId, agentId ?? null),
    /**
     * Follow a run's output: `start` with the log's tail, live `chunk`s, then
     * `end` (or one `missing`). Returns the unsubscribe; closing never stops the run.
     */
    output: (chatId: string, itemId: string, onFrame: (frame: UserCommandOutputFrame) => void): (() => void) => {
      const channel = new MessageChannel()
      channel.port1.onmessage = (event) => {
        if (isUserCommandOutputFrame(event.data)) onFrame(event.data)
      }
      ipcRenderer.postMessage('userCommands:output', { chatId, itemId }, [channel.port2])
      return () => { channel.port1.onmessage = null; channel.port1.close() }
    },
    /** An ended run's output as attachment text (ANSI stripped, the last 200 KB, with a header). */
    outputText: (chatId: string, itemId: string): Promise<UserCommandOutputTextResult> =>
      ipcRenderer.invoke('userCommands:outputText', chatId, itemId),
    /** The same text written to a file, for the composer to attach like a dropped one. */
    outputFile: (chatId: string, itemId: string): Promise<UserCommandOutputFileResult> =>
      ipcRenderer.invoke('userCommands:outputFile', chatId, itemId),
    /** Remove an ended run's row and delete its log. */
    dismiss: (chatId: string, itemId: string): Promise<UserCommandDismissResult> =>
      ipcRenderer.invoke('userCommands:dismiss', chatId, itemId),
    /** The home folder, for showing a folder as `~/…` the way main does. */
    home: (): Promise<string> => ipcRenderer.invoke('userCommands:home')
  },

  /** What a chat's agent session reports it used: model, tokens, cost, context, login kind. */
  sessionTelemetry: {
    /** The chat's telemetry, `null` when it has none yet; `ok: false` for a chat this profile does not own. */
    get: (chatId: string): Promise<SessionTelemetryGetResult> => ipcRenderer.invoke('sessionTelemetry:get', chatId),
    /**
     * Measure the chat's context by category now (Claude, between turns). The
     * result arrives through `onChanged`; this answers whether it was taken,
     * or why not (`busy`, `not_ready`, `not_running`, `unsupported`, `failed`).
     */
    measureContext: (chatId: string): Promise<SessionTelemetryMeasureResult> => ipcRenderer.invoke('sessionTelemetry:measureContext', chatId),
    /** Fires whenever a chat's telemetry changes, with its new state. Returns an unsubscribe function. */
    onChanged: (handler: (payload: SessionTelemetryChangedPayload) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, payload: SessionTelemetryChangedPayload): void => handler(payload)
      ipcRenderer.on(SESSION_TELEMETRY_CHANGED_CHANNEL, listener)
      return () => ipcRenderer.off(SESSION_TELEMETRY_CHANGED_CHANNEL, listener)
    }
  },

  /** Which chats work right now and the plan usage limits, for the external controller. */
  liveSessions: {
    /** Empty while the experimental controller API is off. */
    get: (): Promise<LiveSessionsSnapshot> => ipcRenderer.invoke('liveSessions:get'),
    /** Ask for the plan usage limits (at most once a minute); what came of it arrives through `onChanged`. */
    refreshPlan: (): Promise<void> => ipcRenderer.invoke('liveSessions:refreshPlan'),
    /** Fires with the new state, only while the experimental controller API is on. Returns an unsubscribe function. */
    onChanged: (handler: (snapshot: LiveSessionsSnapshot) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, snapshot: LiveSessionsSnapshot): void => handler(snapshot)
      ipcRenderer.on(LIVE_SESSIONS_CHANGED_CHANNEL, listener)
      return () => ipcRenderer.off(LIVE_SESSIONS_CHANGED_CHANNEL, listener)
    }
  },

  llm: {
    cancel: (requestId: string): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('llm:cancel', requestId),
    /**
     * Reports what MIME types + size envelope the given (provider, model)
     * accepts. Drives the renderer's attach-button gating and the picker's
     * file-type filter. Empty `acceptedMimeTypes` ⇒ hide the button.
     */
    getModelCapability: (data: {
      providerId: string
      modelId: string
    }): Promise<{
      acceptedMimeTypes: string[]
      maxFileSizeBytes: number
      maxFilesPerMessage: number
    }> => ipcRenderer.invoke('llm:get-model-capability', data)
  },

  files: {
    /**
     * Opens the native file picker and routes the upload based on `scope`:
     *
     *  - `cinna` (default for back-compat) — pushes bytes to the user's
     *    Cinna backend; required for remote-agent (A2A) sends.
     *  - `local` — copies bytes into the per-user local store; required
     *    for raw LLM chats that ship images inline. Needs a `chatId` so
     *    the store can scope and clean up alongside the chat row.
     *
     * Cancellation is a successful `canceled: true` response.
     */
    pickAndUpload: (opts?: {
      scope?: 'cinna' | 'local'
      chatId?: string | null
    }): Promise<
      | { success: true; canceled?: false; files: MessageAttachment[] }
      | { success: true; canceled: true; files: [] }
      | { success: false; canceled?: false; error: string; code?: string }
    > => ipcRenderer.invoke('files:pick-and-upload', opts),
    /**
     * Ingest pre-resolved paths into the same backing store the picker
     * uses. Used by the drag-drop flow — the picker has no role there
     * because the OS already handed us the file. Paths come from
     * {@link getPathForFile} (which wraps Electron's `webUtils`).
     */
    ingestPaths: (data: {
      scope?: 'cinna' | 'local'
      chatId?: string | null
      paths: string[]
    }): Promise<
      | { success: true; files: MessageAttachment[] }
      | { success: false; error: string; code?: string }
    > => ipcRenderer.invoke('files:ingest-paths', data),
    /**
     * Deferred-ingest picker. Opens the file dialog and returns metadata
     * for each picked file as `source: 'pending'` attachments — bytes
     * stay on disk. The new-chat composer uses this so the scope (Cinna
     * vs local) is chosen at send time, after the user picks a
     * destination.
     */
    pickPaths: (): Promise<
      | { success: true; canceled?: false; files: PendingAttachment[] }
      | { success: true; canceled: true; files: [] }
      | { success: false; canceled?: false; error: string; code?: string }
    > => ipcRenderer.invoke('files:pick-paths'),
    /**
     * Resolve drag-dropped paths to badge-ready metadata without
     * ingesting. Same deferred semantics as {@link pickPaths} but for
     * the drop flow.
     */
    resolvePaths: (data: {
      paths: string[]
    }): Promise<
      | { success: true; files: PendingAttachment[] }
      | { success: false; error: string; code?: string }
    > => ipcRenderer.invoke('files:resolve-paths', data),
    /**
     * Resolve the OS path of a dropped File. Renderers can't read paths
     * off File objects directly under the contextIsolated + sandboxed
     * config; this wraps Electron's `webUtils.getPathForFile`.
     *
     * As a side-effect, every resolved path is reported to the main
     * process via `files:track-path` so the path-guard allowlist
     * picks it up before the renderer round-trips it through
     * `resolvePaths` / `ingestPaths`. A path the renderer can't
     * legitimately get a File handle for never goes through this
     * function, and therefore never reaches the allowlist.
     */
    getPathForFile: (file: File): string => {
      const path = webUtils.getPathForFile(file)
      if (path) ipcRenderer.send('files:track-path', path)
      return path
    },
    /**
     * Remove a pending or persisted attachment from its backing store.
     * The legacy single-string signature (Cinna only) is preserved for
     * older callers that don't carry a `source`.
     */
    remove: (
      arg: string | { id: string; source?: 'cinna' | 'local' }
    ): Promise<{ success: true } | { success: false; error: string; code?: string }> =>
      ipcRenderer.invoke('files:remove', arg),
    /**
     * Save-as for a previously-attached file. Streams from whichever store
     * owns the attachment (Cinna backend for `source: 'cinna'`, local
     * disk-to-disk for `source: 'local'`), then reveals the file in
     * Finder/Explorer.
     */
    download: (data: {
      fileId: string
      filename: string
      source?: 'cinna' | 'local'
    }): Promise<
      | { success: true; canceled?: false; savedPath: string }
      | { success: true; canceled: true }
      | { success: false; canceled?: false; error: string; code?: string }
    > => ipcRenderer.invoke('files:download', data),
    /**
     * Read a small text attachment's content for in-app preview. Returns the
     * decoded UTF-8 (capped main-side) and a `truncated` flag the modal
     * surfaces. Only the preview-supported text formats should call this —
     * the renderer gates on `previewKindFor`.
     */
    readPreview: (data: {
      fileId: string
      source?: 'cinna' | 'local'
    }): Promise<
      | { success: true; text: string; truncated: boolean }
      | { success: false; error: string; code?: string }
    > => ipcRenderer.invoke('files:read-preview', data),
    /** An HTML attachment in the default web browser, from a temp copy. */
    openInBrowser: (data: FilesOpenInBrowserInput): Promise<FilesOpenInBrowserResult> =>
      ipcRenderer.invoke('files:open-in-browser', data),
    /**
     * An image as a `data:` URL for the preview and the inline thumbnails: an
     * attachment by id, or a composer file not sent yet by its path (main reads
     * only paths the user picked, dropped or pasted).
     */
    readImage: (data: FilesReadImageInput): Promise<FilesReadImageResult> =>
      ipcRenderer.invoke('files:read-image', data),
    /** `readImage` scaled down for an inline thumbnail (a small `data:` URL). */
    readThumbnail: (data: FilesReadImageInput): Promise<FilesReadImageResult> =>
      ipcRenderer.invoke('files:read-thumbnail', data),
    /** `readPreview` for a composer file not sent yet, by its path. */
    readPreviewPath: (data: { path: string }): Promise<FilesReadPreviewPathResult> =>
      ipcRenderer.invoke('files:read-preview-path', data),
    /**
     * Paste into the composer: the files the clipboard references, or its
     * image saved as a PNG. Paths come back ready for `resolvePaths` /
     * `ingestPaths`; empty when the clipboard holds neither.
     */
    pasteFromClipboard: (): Promise<FilesPasteFromClipboardResult> =>
      ipcRenderer.invoke('files:paste-from-clipboard'),
    /**
     * Whether the clipboard references files. Asked by the composer only when a
     * paste carries both files and text; it holds the paste's own text while
     * this answers (Electron 44+ reads the clipboard asynchronously).
     */
    clipboardHasFileRefs: (): Promise<boolean> =>
      ipcRenderer.invoke('files:clipboard-has-file-refs').then((answer: unknown) => answer === true),
    /**
     * Save-as for a TaskAttachment (cinna task-scoped). Distinct from
     * `download` above because these are not FileUpload rows — their
     * download URL is task-scoped.
     */
    downloadTaskAttachment: (data: {
      taskId: string
      attachmentId: string
      filename: string
    }): Promise<
      | { success: true; canceled?: false; savedPath: string }
      | { success: true; canceled: true }
      | { success: false; canceled?: false; error: string; code?: string }
    > => ipcRenderer.invoke('files:download-task-attachment', data)
  },

  jobs: {
    list: (): Promise<JobData[]> => ipcRenderer.invoke('job:list'),
    get: (jobId: string): Promise<JobDetailData> => ipcRenderer.invoke('job:get', jobId),
    create: (input: JobCreateInputDto): Promise<JobData> =>
      ipcRenderer.invoke('job:create', input),
    update: (jobId: string, patch: JobPatchDto): Promise<JobData> =>
      ipcRenderer.invoke('job:update', jobId, patch),
    /**
     * Create a local job from its form — text, ordered agents, connectors and
     * an optional inline schedule — in one transaction. Rejects with a
     * user-ready message; nothing is written on a refusal.
     */
    createLocal: (input: LocalJobFormInput): Promise<JobDetailData> =>
      ipcRenderer.invoke('job:create-local', input),
    /**
     * Save the form over a local job. `schedule`: an object turns the inline
     * schedule on (adopting the job as saved), null turns it off, omitted
     * leaves schedules alone. A mobile Assistant job takes text only.
     */
    saveLocal: (jobId: string, input: LocalJobFormInput): Promise<JobDetailData> =>
      ipcRenderer.invoke('job:save-local', jobId, input),
    delete: (jobId: string): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('job:delete', jobId),
    /** Brings a deleted job back (the toast's Undo). */
    restore: (jobId: string): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('job:restore', jobId),
    setMcpProviders: (
      jobId: string,
      mcpProviderIds: string[]
    ): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('job:set-mcp-providers', jobId, mcpProviderIds),
    setAgents: (jobId: string, agentIds: string[]): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('job:set-agents', jobId, agentIds),
    listRuns: (jobId: string): Promise<JobRunData[]> =>
      ipcRenderer.invoke('job:list-runs', jobId),
    /** Marks the job's latest run result read — only if it is still `runId`. */
    markResultRead: (jobId: string, runId: string): Promise<void> =>
      ipcRenderer.invoke('job:mark-result-read', jobId, runId),
    depStatus: (jobId: string): Promise<JobDependencyStatus[]> =>
      ipcRenderer.invoke('job:dep-status', jobId),
    runOrigin: (runId: string): Promise<JobRunOrigin | null> =>
      ipcRenderer.invoke('job:run-origin', runId),
    execute: (jobId: string): Promise<JobExecuteResult> => ipcRenderer.invoke('job:execute', jobId),
    cancelRun: (runId: string): Promise<JobRunData> =>
      ipcRenderer.invoke('job:cancel-run', runId),
    deleteRun: (
      runId: string
    ): Promise<{ success: true; chatId: string | null; chatDeleted: boolean }> =>
      ipcRenderer.invoke('job:delete-run', runId),
    refreshRun: (
      runId: string,
      options?: { force?: boolean }
    ): Promise<JobRunData> => ipcRenderer.invoke('job:refresh-run', runId, options),
    cinnaServerUrl: (): Promise<string> => ipcRenderer.invoke('job:cinna-server-url'),
    reorder: (
      targetFolderId: string | null,
      orderedJobIds: string[]
    ): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('job:reorder', targetFolderId, orderedJobIds)
  },

  jobFolders: {
    list: (): Promise<JobFolderData[]> => ipcRenderer.invoke('jobFolder:list'),
    create: (input: JobFolderCreateInputDto): Promise<JobFolderData> =>
      ipcRenderer.invoke('jobFolder:create', input),
    update: (
      folderId: string,
      patch: JobFolderPatchDto
    ): Promise<JobFolderData> =>
      ipcRenderer.invoke('jobFolder:update', folderId, patch),
    delete: (folderId: string): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('jobFolder:delete', folderId),
    reorder: (orderedIds: string[]): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('jobFolder:reorder', orderedIds)
  },

  notes: {
    list: (): Promise<NoteData[]> => ipcRenderer.invoke('note:list'),
    get: (noteId: string): Promise<NoteData> => ipcRenderer.invoke('note:get', noteId),
    create: (input?: NoteCreateInputDto): Promise<NoteData> =>
      ipcRenderer.invoke('note:create', input ?? {}),
    update: (noteId: string, patch: NotePatchDto): Promise<NoteData> =>
      ipcRenderer.invoke('note:update', noteId, patch),
    delete: (noteId: string): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('note:delete', noteId),
    trashList: (): Promise<NoteData[]> => ipcRenderer.invoke('note:trash-list'),
    restore: (noteId: string): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('note:restore', noteId),
    permanentDelete: (noteId: string): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('note:permanent-delete', noteId),
    emptyTrash: (): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('note:empty-trash'),
    reorder: (
      targetFolderId: string | null,
      orderedNoteIds: string[]
    ): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('note:reorder', targetFolderId, orderedNoteIds),
    /**
     * Materialize selected notes as real {@link MessageAttachment}s by
     * writing each note's body to a synthetic `.md` file routed through
     * the file ingest pipeline. Used by the composer when the user
     * attaches notes via the `?` mention popup.
     */
    attachAsFiles: (
      data: NoteAttachAsFilesInputDto
    ): Promise<NoteAttachAsFilesResultDto> =>
      ipcRenderer.invoke('note:attach-as-files', data)
  },

  noteFolders: {
    list: (): Promise<NoteFolderData[]> => ipcRenderer.invoke('noteFolder:list'),
    create: (input: NoteFolderCreateInputDto): Promise<NoteFolderData> =>
      ipcRenderer.invoke('noteFolder:create', input),
    update: (folderId: string, patch: NoteFolderPatchDto): Promise<NoteFolderData> =>
      ipcRenderer.invoke('noteFolder:update', folderId, patch),
    delete: (folderId: string): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('noteFolder:delete', folderId),
    reorder: (orderedIds: string[]): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('noteFolder:reorder', orderedIds)
  },

  jobSchedules: {
    list: (jobId: string): Promise<import('../shared/localJobSchedules').LocalJobScheduleSnapshot> => ipcRenderer.invoke('job-schedule:list', jobId),
    save: (input: import('../shared/localJobSchedules').JobScheduleSaveInput): Promise<import('../shared/localJobSchedules').LocalJobScheduleSnapshot> => ipcRenderer.invoke('job-schedule:save', input),
    enable: (input: import('../shared/localJobSchedules').JobScheduleEnableInput): Promise<import('../shared/localJobSchedules').LocalJobScheduleSnapshot> => ipcRenderer.invoke('job-schedule:enable', input),
    disable: (input: import('../shared/localJobSchedules').JobScheduleMutationInput): Promise<void> => ipcRenderer.invoke('job-schedule:disable', input),
    delete: (input: import('../shared/localJobSchedules').JobScheduleMutationInput): Promise<void> => ipcRenderer.invoke('job-schedule:delete', input),
    history: (input: import('../shared/localSchedules').LocalScheduleHistoryInput): Promise<import('../shared/localSchedules').LocalScheduleHistoryPage> => ipcRenderer.invoke('job-schedule:history', input),
    stop: (input: import('../shared/localSchedules').LocalScheduleStopInput): Promise<void> => ipcRenderer.invoke('job-schedule:stop', input),
  },
  localSchedules: {
    editor: (agentId: string): Promise<import('../shared/localSchedules').LocalScheduleEditorSnapshot> => ipcRenderer.invoke('local-schedule:editor', agentId),
    save: (input: import('../shared/localSchedules').LocalScheduleSaveInput): Promise<import('../shared/localSchedules').LocalScheduleEditorSnapshot> => ipcRenderer.invoke('local-schedule:save', input),
    delete: (input: import('../shared/localSchedules').LocalScheduleDeleteInput): Promise<import('../shared/localSchedules').LocalScheduleEditorSnapshot> => ipcRenderer.invoke('local-schedule:delete', input),
    preview: (input: {cron: string; timezone: string; agentId?: string; command?: string; profileUserId?: string}): Promise<{nextDueAt: number; resolvedCommand?: string; commandRevision?: string}> => ipcRenderer.invoke('local-schedule:preview', input),
    history: (input: import('../shared/localSchedules').LocalScheduleHistoryInput): Promise<import('../shared/localSchedules').LocalScheduleHistoryPage> => ipcRenderer.invoke('local-schedule:history', input),
    stop: (input: import('../shared/localSchedules').LocalScheduleStopInput): Promise<void> => ipcRenderer.invoke('local-schedule:stop', input),
    list: (agentId: string): Promise<import('../shared/localSchedules').LocalScheduleItem[]> => ipcRenderer.invoke('local-schedule:list', agentId),
    enable: (review: import('../shared/localSchedules').LocalScheduleReview): Promise<import('../shared/localSchedules').LocalScheduleItem[]> => ipcRenderer.invoke('local-schedule:enable', review),
    disable: (id: string): Promise<void> => ipcRenderer.invoke('local-schedule:disable', id)
  },

  /** Tasks: browse, continue locally, hand off, and recover an executor claim. */
  tasks: {
    handoffReceipt: (taskId: string): Promise<import('../shared/taskHandoff').TaskHandoffReceipt | null> =>
      ipcRenderer.invoke('task:handoff-receipt', taskId),
    pendingChatHandoff: (chatId: string): Promise<import('../shared/taskHandoff').TaskHandoffReceipt | null> =>
      ipcRenderer.invoke('task:chat-handoff', chatId),
    resolveHandoff: (taskId: string): Promise<void> => ipcRenderer.invoke('task:resolve-handoff', taskId),
    handoffOptions: (taskId: string): Promise<import('../shared/taskHandoff').TaskHandoffOptions> =>
      ipcRenderer.invoke('task:handoff-options', taskId),
    handOff: (taskId: string, target: import('../shared/taskHandoff').TaskHandoffTarget, note: string | null): Promise<import('../shared/taskHandoff').TaskHandoffOutcome> =>
      ipcRenderer.invoke('task:hand-off', taskId, target, note),
    children: (taskId: string): Promise<import('../shared/tasks').TaskListSnapshot> =>
      ipcRenderer.invoke('task:children', taskId),
    list: (query?: TaskListQuery): Promise<TaskDto[]> =>
      ipcRenderer.invoke('task:list', query),
    get: (taskId: string): Promise<TaskDto> => ipcRenderer.invoke('task:get', taskId),
    /** The chats that worked on a task in this profile, newest first, and where it started. */
    sessions: (taskId: string): Promise<import('../shared/tasks').TaskSessionsDto> => ipcRenderer.invoke('task:sessions', taskId),
    runAutonomously: (input: AutonomousTaskStart): Promise<{ taskId: string; chatId: string }> => ipcRenderer.invoke('task:run-autonomously', input),
    resumeRuntime: (taskId: string): Promise<void> => ipcRenderer.invoke('task:resume-runtime', taskId),
    stopRuntime: (taskId: string): Promise<void> => ipcRenderer.invoke('task:stop-runtime', taskId),
    /** `input`: the task page composer's message (after the task prompt) and attachments. */
    start: (taskId: string, target: import('../shared/tasks').DesktopTaskTarget, input?: import('../shared/tasks').TaskStartInput): Promise<import('../shared/tasks').TaskStartOutcome> =>
      ipcRenderer.invoke('task:start', taskId, target, input),
    /** A task the user writes down by hand; main fills in everything but the title. */
    create: (input: import('../shared/tasks').TaskCreateInput): Promise<TaskDto> =>
      ipcRenderer.invoke('task:create', input),
    /** Fields a person edits; the assignee is refused once a run could have started from it. */
    update: (taskId: string, patch: import('../shared/tasks').TaskUpdateInput): Promise<TaskDto> =>
      ipcRenderer.invoke('task:update', taskId, patch),
    /** A person's move to a user column (`manualTargets`; on a folder board also its Cancelled words, sent with `label`); main refuses anything else, and when the task runs elsewhere. */
    setStatus: (taskId: string, status: TaskStatus, label?: string | null): Promise<TaskDto> =>
      ipcRenderer.invoke('task:set-status', taskId, status, label ?? null),
    /**
     * A bare agent's folder board: its own status words as ordered columns
     * (`_board.yaml`, then default words in use, then unmapped words). Null
     * when the agent's tasks are not kept in its folder. A drop on a column
     * sends that column's `status` and `label` to `setStatus`.
     */
    folderBoard: (agentId: string): Promise<import('../shared/folderTasks').TaskBoardColumn[] | null> =>
      ipcRenderer.invoke('task:folder-board', agentId),
    /** A task's comments, oldest first (read-only; agents write them with `tasks_comment`). */
    comments: (taskId: string): Promise<import('../shared/tasks').TaskCommentDto[]> =>
      ipcRenderer.invoke('task:comments', taskId),
    /** Re-run from the last message: reopen the task, and the job run it belongs to. */
    reopenForRerun: (taskId: string): Promise<TaskDto> =>
      ipcRenderer.invoke('task:reopen-for-rerun', taskId),
    /**
     * Is something working on this task in the service running it, right now?
     *
     * `null` means nobody can say — an unreachable service, or one this build
     * has no adapter for — and it is a real answer the caller renders rather
     * than an error. `false` for a task no service holds.
     */
    remoteLive: (taskId: string): Promise<boolean | null> =>
      ipcRenderer.invoke('task:remote-live', taskId),
    /**
     * Continue the task on this device.
     *
     * `force` answers the `null` from {@link remoteLive}: §5.10 confirms rather
     * than refuses when nobody can tell whether an agent is working on it, so
     * the confirmation the user gave travels with the second attempt. A task an
     * agent **is** working on is refused whatever this says.
     */
    takeOver: (taskId: string, force?: boolean): Promise<TaskDto> =>
      ipcRenderer.invoke('task:take-over', taskId, force === true),
    /** What `delete` would remove — the run, the chat, whether the job stays — for the confirm dialog. */
    deletePreview: (taskId: string): Promise<TaskDeletePreview> =>
      ipcRenderer.invoke('task:delete-preview', taskId),
    /** Deletes the task, and the job run and chat that produced it when it came from one. */
    delete: (taskId: string): Promise<TaskDeleteResult> =>
      ipcRenderer.invoke('task:delete', taskId)
  },

  /**
   * The inbox — every ask waiting on a human, answerable with its chat closed.
   *
   * `answer` takes the same payload the transcript's own block sends through
   * `agents.answerRequest`, and lands in the same place; the difference is only
   * that this one does not need the turn's chat to be on screen.
   */
  inbox: {
    list: (): Promise<InboxSnapshot> => ipcRenderer.invoke('inbox:list'),
    answer: (data: AskAnswerPayload): Promise<InboxAnswerResult> =>
      ipcRenderer.invoke('inbox:answer', data),
    /** Approve (trust and run) or skip a dispatcher approval of outside content (`snapshot.dispatch`). */
    answerDispatchGate: (gateId: string, action: TaskDispatchGateAction): Promise<TaskDispatchGateResult> =>
      ipcRenderer.invoke('inbox:dispatch-gate', gateId, action),
    /** Hide a "Disconnected" skill card (`snapshot.disconnected`) until that pin is connected again. */
    dismissDisconnected: (input: SkillDisconnectedDismissal): Promise<{ ok: true }> =>
      ipcRenderer.invoke('inbox:dismiss-disconnected', input)
  },

  /**
   * An agent's task queue (the task dispatcher): its run mode, its pause and
   * Run next. Refusals come back as data with a `code`.
   */
  taskDispatch: {
    list: (): Promise<AgentDispatchState[]> => ipcRenderer.invoke('taskDispatch:list'),
    get: (agentId: string): Promise<AgentDispatchState | null> => ipcRenderer.invoke('taskDispatch:get', agentId),
    /** `maxRuns` is N for `up_to` (2–8); the other modes ignore it. */
    setMode: (agentId: string, mode: TaskDispatchMode, maxRuns?: number): Promise<TaskDispatchUpdateResult> =>
      ipcRenderer.invoke('taskDispatch:set-mode', agentId, mode, maxRuns),
    resume: (agentId: string): Promise<TaskDispatchUpdateResult> => ipcRenderer.invoke('taskDispatch:resume', agentId),
    /**
     * `input` goes with the named task's start only; a result without `chatId` did not start it.
     * `approveContent`: the start comes from that task's own page, which approves its file's content.
     */
    runNext: (agentId: string, taskId?: string, input?: import('../shared/tasks').TaskStartInput, options?: { approveContent?: boolean }): Promise<TaskDispatchRunResult> =>
      ipcRenderer.invoke('taskDispatch:run-next', agentId, taskId, input, options),
    /** Told whenever a queue's state may have changed; invalidate on it. Returns an unsubscribe function. */
    onChanged: (handler: (payload: TaskDispatchChangedPayload) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, payload: TaskDispatchChangedPayload): void => handler(payload)
      ipcRenderer.on(TASK_DISPATCH_CHANGED_CHANNEL, listener)
      return () => ipcRenderer.off(TASK_DISPATCH_CHANGED_CHANNEL, listener)
    }
  },

  /**
   * Which agents are already running a session (a chat whose turn is running,
   * typed or dispatched), for the warning before starting one more on the
   * same agent. `ok: false` before a profile is active.
   */
  agentSessions: {
    active: (): Promise<AgentActiveSessionsResult> => ipcRenderer.invoke('agentSessions:active'),
    /** What the chat's last run used beside what its agent uses now. */
    lastRun: (chatId: string, agentId: string): Promise<ChatLastRunResult> => ipcRenderer.invoke('agentSessions:last-run', chatId, agentId),
    /** Whether a message to the agent, in this chat (null: a new one), restarts it and stops its background work. */
    backgroundWork: (agentId: string, chatId: string | null): Promise<AgentBackgroundWorkResult> => ipcRenderer.invoke('agentSessions:background-work', agentId, chatId),
    /** Told whenever a turn takes or lets go of a chat; re-read on it. Returns an unsubscribe function. */
    onChanged: (handler: () => void): (() => void) => {
      const listener = (): void => handler()
      ipcRenderer.on(AGENT_SESSIONS_CHANGED_CHANNEL, listener)
      return () => ipcRenderer.off(AGENT_SESSIONS_CHANGED_CHANNEL, listener)
    }
  },

  /**
   * File handovers — a `.cinna/handovers/<id>/` folder in a project, as the
   * desktop recorded it. Read-only from here: the requester owns `brief.md`,
   * the executor owns `report.md`, and Cinna writes neither.
   */
  delegations: {
    forTask: (taskId: string): Promise<TaskDelegationsDto> =>
      ipcRenderer.invoke('delegation:for-task', { taskId })
  },

  handovers: {
    forTask: (taskId: string): Promise<HandoverDto | null> =>
      ipcRenderer.invoke('handover:for-task', { taskId })
  },

  cinna: {
    listAgents: (): Promise<
      Array<{ id: string; name: string; description: string | null }>
    > => ipcRenderer.invoke('cinna:list-agents'),
    getTaskView: (taskId: string): Promise<CinnaTaskViewDto> =>
      ipcRenderer.invoke('cinna:get-task-view', taskId)
  },

  catalog: {
    // Both resolve with a `CatalogOutcome`; the renderer unwraps it, since a
    // code thrown from here would not survive contextBridge.
    quickInstall: (bundleId: string): Promise<CatalogOutcome<CatalogInstallResultDto>> =>
      ipcRenderer.invoke('catalog:quick-install', bundleId),
    installContext: (bundleId: string): Promise<InstallContextDto> =>
      ipcRenderer.invoke('catalog:install-context', bundleId),
    uninstall: (installId: string): Promise<{ success: true }> =>
      ipcRenderer.invoke('catalog:uninstall', installId),
    setupStatus: (installId: string): Promise<SetupStatusDto> =>
      ipcRenderer.invoke('catalog:setup-status', installId),
    setupCredentials: (installId: string): Promise<SetupCredentialSummaryDto[]> =>
      ipcRenderer.invoke('catalog:setup-credentials', installId),
    serverUrl: (): Promise<string> => ipcRenderer.invoke('catalog:server-url'),
    /**
     * Every catalog item of every kind (cloud agents, desktop agents, skills)
     * from main's cached listing; `refresh` lists again first. Null for a
     * profile that is not a Cinna one.
     */
    items: (refresh?: boolean): Promise<CatalogOutcome<CatalogItemsListing | null>> =>
      ipcRenderer.invoke('catalog:items', { refresh }),
    /** One item with its versions, newest first. */
    item: (uuid: string): Promise<CatalogOutcome<CatalogItemDetail>> =>
      ipcRenderer.invoke('catalog:item', { uuid }),
    /** Fires when main's cached listing moved in a way only the catalog's items show (not team sharing). */
    onItemsChanged: (handler: () => void): (() => void) => {
      const listener = (): void => handler()
      ipcRenderer.on(CATALOG_ITEMS_CHANGED_CHANNEL, listener)
      return () => ipcRenderer.off(CATALOG_ITEMS_CHANGED_CHANNEL, listener)
    }
  },

  /**
   * The system clipboard, written by main. `navigator.clipboard` can reject
   * once a native dialog (the file consent prompt) has taken the window's
   * focus; main's clipboard does not depend on it.
   */
  clipboard: {
    writeText: (text: string): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('clipboard:write-text', text)
  },

  system: {
    /**
     * The device's 12/24-hour override for displayed times: `h23` / `h12`, or
     * null to follow the locale (always null off macOS). Read fresh per call.
     */
    getHourCycle: (): Promise<HourCycle | null> => ipcRenderer.invoke('app:get-hour-cycle'),
    openExternal: (
      url: string
    ): Promise<{ success: true } | { success: false; error: string }> =>
      ipcRenderer.invoke('app:open-external', url)
  },

  updater: {
    getState: (): Promise<UpdaterState> => ipcRenderer.invoke('updater:get-state'),
    promptInstall: (): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('updater:prompt-install'),
    onState: (handler: (state: UpdaterState) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, state: UpdaterState): void => handler(state)
      ipcRenderer.on(UPDATER_BROADCAST_CHANNEL, listener)
      return () => ipcRenderer.off(UPDATER_BROADCAST_CHANNEL, listener)
    }
  },

  /**
   * The `cinna://connect?server=…` deep link a landing page fired.
   *
   * What crosses is an **origin and nothing else**, already validated in main.
   * There is no `connect()` here and there never will be: the renderer's job is
   * to show the host and get a confirmation, and the connection itself goes
   * through the ordinary `auth:register` path, so a component cannot be written
   * that authorizes against a link-supplied server without the confirm step.
   */
  connect: {
    /** The buffered intent, for a renderer that mounted after it arrived. */
    getPending: (): Promise<ConnectIntent | null> => ipcRenderer.invoke('connect:get-pending'),
    /**
     * Confirmed, declined, or switched to — either way, drop the buffer. With
     * `receivedAt`, main drops it only if it still holds that intent.
     */
    consume: (receivedAt?: number): Promise<{ success: true }> =>
      ipcRenderer.invoke('connect:consume', receivedAt),
    /**
     * First-run only: a connect link the download page left on the clipboard,
     * buffered without a push; null otherwise — including when an intent is
     * already pending, which arrives through `getPending`/`onIntent` instead.
     * Main reads the clipboard at most once per process.
     */
    checkClipboard: (): Promise<ConnectIntent | null> =>
      ipcRenderer.invoke('connect:check-clipboard'),
    /**
     * A `cinna://` link pasted into the Server URL field, parsed in main. The
     * accepted intent is also pushed, like a clicked link; null when refused.
     */
    deliverPasted: (text: string): Promise<ConnectIntent | null> =>
      ipcRenderer.invoke('connect:deliver-pasted', text),
    /** Fires when a link arrives while the app is running. Returns an unsubscribe. */
    onIntent: (handler: (intent: ConnectIntent) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, intent: ConnectIntent): void => handler(intent)
      ipcRenderer.on(CONNECT_INTENT_CHANNEL, listener)
      return () => ipcRenderer.off(CONNECT_INTENT_CHANNEL, listener)
    }
  },

  /**
   * Skill links (`https://<origin>/get/skill/<package_id>`, `cinna://skill/…`).
   * The renderer parses a paste or a transcript click itself
   * (`parseSkillLink`); main buffers the deep link the OS delivered, and
   * answers what a link offers. Add is `catalogSkills.add`, unchanged.
   */
  skillLinks: {
    /** The buffered `cinna://skill/…` deep link, for a renderer that mounted after it arrived. */
    getPending: (): Promise<SkillLinkIntent | null> => ipcRenderer.invoke('skill-link:get-pending'),
    /** The offer took it. With `receivedAt`, main drops it only if it still holds that intent. */
    consume: (receivedAt?: number): Promise<{ success: true }> =>
      ipcRenderer.invoke('skill-link:consume', receivedAt),
    /** What the link offers on `agentId` (README §4), read from a fresh listing. Always data, never a thrown code. */
    resolve: (input: SkillLinkResolveInput): Promise<SkillLinkResolution> =>
      ipcRenderer.invoke('skill-link:resolve', input),
    /**
     * The origin Copy install link names: the active server's web app, else its stored origin. Always data.
     * `fromDiscovery` false: a fallback after a failed discovery, worth asking again later.
     */
    installOrigin: (): Promise<{ origin: string | null; fromDiscovery: boolean }> => ipcRenderer.invoke('skill-link:install-origin'),
    /** Fires when a skill deep link arrives while the app is running. Returns an unsubscribe. */
    onIntent: (handler: (intent: SkillLinkIntent) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, intent: SkillLinkIntent): void => handler(intent)
      ipcRenderer.on(SKILL_LINK_INTENT_CHANNEL, listener)
      return () => ipcRenderer.off(SKILL_LINK_INTENT_CHANNEL, listener)
    }
  },

  /**
   * Files and folders sent from Finder ("Mention in Cinna"). Main buffers them;
   * the signed-in shell takes them and puts them in the new-chat composer as
   * reference chips. Only realpaths and kinds cross — nothing is read.
   */
  pathMention: {
    /** Drain the buffer, resolved for the active profile; empty before sign-in. */
    take: (): Promise<PathMentionTake> => ipcRenderer.invoke('path-mention:take'),
    /** Fires when paths are waiting. Returns an unsubscribe. */
    onPending: (handler: () => void): (() => void) => {
      const listener = (): void => handler()
      ipcRenderer.on(PATH_MENTION_CHANNEL, listener)
      return () => ipcRenderer.off(PATH_MENTION_CHANNEL, listener)
    }
  },

  /** The "Mention in Cinna" Finder Quick Action in `~/Library/Services` (macOS). */
  finderQuickAction: {
    status: (): Promise<FinderQuickActionStatus> => ipcRenderer.invoke('finder-quick-action:status'),
    /** Failures are data (`success: false`, `error`), with the status after the attempt. */
    install: (): Promise<FinderQuickActionResult> => ipcRenderer.invoke('finder-quick-action:install'),
    uninstall: (): Promise<FinderQuickActionResult> => ipcRenderer.invoke('finder-quick-action:uninstall')
  },

  /**
   * Local development: the managed toolchain (uv, cinna-cli, Mutagen) and the
   * cinna-cli account workspace under the Agents Home.
   *
   * Every verb acts on the **active profile**, which main resolves itself —
   * there is no `userId` parameter here and there should not be one. What
   * crosses back is always a {@link LocalDevState}: a refused install, a
   * rejected token and a missing role are all things the UI renders, and a
   * rejection would lose the reason on the way over.
   */
  localDev: {
    sessionContext: (fresh = false): Promise<DevelopmentContext> => ipcRenderer.invoke('localdev:session-context', fresh),
    prepareSession: (context: Pick<DevelopmentContext, 'profileId' | 'workspacePath' | 'serverUrl' | 'runtime' | 'complexity'>): Promise<{ agentId: string }> => ipcRenderer.invoke('localdev:prepare-session', context),
    getState: (): Promise<LocalDevState> => ipcRenderer.invoke('localdev:get-state'),
    getManagedCli: (): Promise<ManagedLocalDevCli | null> => ipcRenderer.invoke('localdev:get-managed-cli'),
    checkCliUpdate: (): Promise<CinnaCliUpdate> => ipcRenderer.invoke('localdev:check-cli-update'),
    updateCli: (): Promise<void> => ipcRenderer.invoke('localdev:update-cli'),
    /** Answer the per-host consent prompt. `false` is remembered too. */
    consent: (host: string, accepted: boolean): Promise<LocalDevState> =>
      ipcRenderer.invoke('localdev:consent', host, accepted),
    /** Forget the answer for a host so the prompt returns. */
    resetConsent: (host: string): Promise<LocalDevState> =>
      ipcRenderer.invoke('localdev:reset-consent', host),
    /** Re-run everything, overriding a remembered decline. Backs Repair. */
    repair: (): Promise<LocalDevState> => ipcRenderer.invoke('localdev:repair'),
    /**
     * Move a workspace that belongs to another Cinna account aside and set a
     * fresh one up. The only exit from `attention/account_mismatch`.
     */
    reconnectWorkspace: (): Promise<LocalDevState> =>
      ipcRenderer.invoke('localdev:reconnect-workspace'),
    /** The recorded per-host answers, for Settings. */
    getConsent: (): Promise<Record<string, boolean>> =>
      ipcRenderer.invoke('localdev:get-consent'),
    openWorkspace: (): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('localdev:open-workspace'),
    /** Opt in to a `~/.local/bin/cinna` symlink. Never done automatically. */
    addToPath: (): Promise<{ ok: boolean; path?: string; reason?: string }> =>
      ipcRenderer.invoke('localdev:add-to-path'),
    /** Fires on every state transition. Returns an unsubscribe. */
    onState: (handler: (state: LocalDevState) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, state: LocalDevState): void => handler(state)
      ipcRenderer.on(LOCAL_DEV_STATE_CHANNEL, listener)
      return () => ipcRenderer.off(LOCAL_DEV_STATE_CHANNEL, listener)
    },
    /** What syncs on this computer, machine-wide: Mutagen sessions and running build turns, by profile. */
    getSyncOverview: (): Promise<SyncOverview> => ipcRenderer.invoke('localdev:get-sync-overview'),
    /** Read the sessions again now (the footer popover opened). */
    refreshSyncOverview: (): Promise<SyncOverview> => ipcRenderer.invoke('localdev:refresh-sync-overview'),
    /** Fires when the overview changes. Returns an unsubscribe. */
    onSyncOverview: (handler: (overview: SyncOverview) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, overview: SyncOverview): void => handler(overview)
      ipcRenderer.on(SYNC_OVERVIEW_CHANNEL, listener)
      return () => ipcRenderer.off(SYNC_OVERVIEW_CHANNEL, listener)
    },
    /** Pause one listed Mutagen session. A failure is data. */
    stopSyncSession: (identifier: string): Promise<SyncStopResult> => ipcRenderer.invoke('localdev:stop-sync-session', identifier),
    /** The signed-in profile's synced agents; `sizes` measures them (slower). */
    syncedAgents: (sizes: boolean): Promise<SyncedAgentsResult> => ipcRenderer.invoke('localdev:synced-agents', sizes),
    freeSyncedAgentSpace: (agentId: string): Promise<SyncedAgentActionResult> => ipcRenderer.invoke('localdev:free-synced-agent-space', agentId),
    /** Unsync with `--delete-files`: the local copy goes, the cloud agent stays. */
    removeSyncedAgentCopy: (agentId: string): Promise<SyncedAgentActionResult> => ipcRenderer.invoke('localdev:remove-synced-agent-copy', agentId),
    openSyncedAgentFolder: (agentId: string): Promise<SyncStopResult> => ipcRenderer.invoke('localdev:open-synced-agent-folder', agentId)
  },

  /**
   * GitHub (the OpenCinna app) for the **active profile**, which main resolves itself. Every verb
   * answers a {@link GithubResult}: a refusal is data. No token ever crosses here.
   */
  github: {
    status: (): Promise<GithubResult<GithubStatusDto>> => ipcRenderer.invoke('github:status'),
    /** Starts (or rejoins) the device flow; main opens github.com/login/device. */
    signIn: (): Promise<GithubResult<GithubDeviceFlowDto>> => ipcRenderer.invoke('github:sign-in'),
    cancelSignIn: (): Promise<GithubResult<null>> => ipcRenderer.invoke('github:cancel-sign-in'),
    signOut: (): Promise<GithubResult<null>> => ipcRenderer.invoke('github:sign-out'),
    /** Reads the installations again (at most once per 10 s per profile reaches GitHub). */
    checkAgain: (): Promise<GithubResult<GithubStatusDto>> => ipcRenderer.invoke('github:check-again'),
    dismiss: (key: string): Promise<GithubResult<null>> => ipcRenderer.invoke('github:dismiss', key),
    /** Opens the install or configure page main stored for that need. */
    openInstall: (key: string): Promise<GithubResult<null>> => ipcRenderer.invoke('github:open-install', key),
    openUrl: (target: GithubUrlTarget): Promise<GithubResult<null>> => ipcRenderer.invoke('github:open-url', target),
    /** The repositories the app may reach, `owner`'s or everyone's (null); at most once per 10 s reaches GitHub. */
    listRepos: (owner: string | null): Promise<GithubResult<GithubRepoListDto>> => ipcRenderer.invoke('github:list-repos', owner),
    /** Opens the page where the app is let into more repositories: `owner`'s configure page, else the install page. */
    openAccess: (owner: string | null): Promise<GithubResult<null>> => ipcRenderer.invoke('github:open-access', owner),
    /** Fires on any change to a profile's GitHub state. Returns an unsubscribe. */
    onChanged: (handler: (payload: { userId: string }) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, payload: { userId: string }): void => handler(payload)
      ipcRenderer.on(GITHUB_CHANGED, listener)
      return () => ipcRenderer.off(GITHUB_CHANGED, listener)
    }
  },

  /**
   * The brand theme of the active profile's Cinna server (stock Cinna: null).
   * `get` answers before activation too, for the profile the app is starting
   * into; `onChanged` says which revision is current now, without the theme,
   * so a window calls `get` only when it is not the one it shows.
   */
  brandTheme: {
    get: (): Promise<ResolvedBrandTheme | null> => ipcRenderer.invoke(BRAND_THEME_GET_CHANNEL),
    /** The cached theme of one profile's server (its password lock); null when it has none. Never fetches. */
    getForProfile: (userId: string): Promise<ResolvedBrandTheme | null> =>
      ipcRenderer.invoke(BRAND_THEME_GET_FOR_PROFILE_CHANNEL, userId),
    onChanged: (handler: (payload: BrandThemeChangedPayload) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, payload: BrandThemeChangedPayload): void => handler(payload)
      ipcRenderer.on(BRAND_THEME_CHANGED_CHANNEL, listener)
      return () => ipcRenderer.off(BRAND_THEME_CHANGED_CHANNEL, listener)
    }
  },

  settings: {
    getAll: (): Promise<AppSettingsSchema> => ipcRenderer.invoke('settings:get-all'),
    set: <K extends keyof AppSettingsSchema>(
      key: K,
      value: AppSettingsSchema[K]
    ): Promise<{ success: true }> => ipcRenderer.invoke('settings:set', key, value),
    /** Where AI Functions will run right now, and why it falls back when it does. */
    aiFunctionsBackend: (): Promise<AiFunctionsBackendStatus> =>
      ipcRenderer.invoke('settings:ai-functions-backend'),
    /** Main saved a setting with a new value, whoever wrote it. */
    onChanged: (handler: (payload: AppSettingsChangedPayload) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, payload: AppSettingsChangedPayload): void => handler(payload)
      ipcRenderer.on(APP_SETTINGS_CHANGED_CHANNEL, listener)
      return () => ipcRenderer.off(APP_SETTINGS_CHANGED_CHANNEL, listener)
    }
  },

  /**
   * Developer tools installed on this machine, and the "Open in…" launchers
   * for a local agent folder. The folder path is validated against the
   * registered agents roots in the main process — the renderer cannot open an
   * arbitrary directory.
   */
  localTools: {
    list: (): Promise<DetectedTool[]> => ipcRenderer.invoke('local-tools:list'),
    /** Drop the cached PATH lookups and detect again (Settings → Refresh). */
    refresh: (): Promise<DetectedTool[]> => ipcRenderer.invoke('local-tools:refresh'),
    /**
     * Whether the detected `claude` is logged in, and which account pays for it
     * — see `ClaudeAuthStatus`. The CLI's organisation id and name are never
     * read on the other side of this call; the email is, because a plan tier
     * alone cannot say *which* login on a machine holding more than one.
     */
    codexAuth: (): Promise<CodexAuthStatus> => ipcRenderer.invoke('local-tools:codex-auth'),
    /** Whether the user's Antigravity home is signed in — a state only, never the token. */
    antigravityAuth: (): Promise<AntigravityAuthStatus> => ipcRenderer.invoke('local-tools:antigravity-auth'),
    claudeAuth: (): Promise<ClaudeAuthStatus> => ipcRenderer.invoke('local-tools:claude-auth'),
    /**
     * Run the engine's own login (`claude auth login` / `codex login`) on the
     * binary the turns use; resolves when it ends, with the outcome as data.
     * Only the engine id crosses — main owns the command. A second call while
     * one runs joins it.
     */
    engineLogin: (engine: EngineLoginId): Promise<EngineLoginResult> =>
      ipcRenderer.invoke('local-tools:engine-login', engine),
    /** Stop a running login; false when none was running. */
    engineLoginCancel: (engine: EngineLoginId): Promise<boolean> =>
      ipcRenderer.invoke('local-tools:engine-login-cancel', engine),
    /** Which engine logins are running now (`preparing` / `waiting`, or null), for a surface mounted mid-login. */
    engineLoginRunning: (): Promise<EngineLoginRunning> =>
      ipcRenderer.invoke('local-tools:engine-login-running'),
    /**
     * Set up one runtime — install its pinned binary (only with `install: true`),
     * ask whether it is signed in, and start the in-app login on a definite
     * "signed out" (or unless signed in, with `login: 'force'` — the user's
     * own Log in). Runs in main; a second call for the engine joins it.
     */
    runtimeSetup: (engine: EngineLoginId, options: { install: boolean; login?: 'auto' | 'force' }): Promise<RuntimeSetupResult> =>
      ipcRenderer.invoke('local-tools:runtime-setup', engine, options),
    /** Which runtime setups are running now and in which phase. */
    runtimeSetupRunning: (): Promise<RuntimeSetupRunning> => ipcRenderer.invoke('local-tools:runtime-setup-running'),
    /** Cancel one engine's setup (its login, if one runs); false when nothing ran. */
    runtimeSetupCancel: (engine: EngineLoginId): Promise<boolean> =>
      ipcRenderer.invoke('local-tools:runtime-setup-cancel', engine),
    /** Fires on every setup phase change and when a run ends. Returns an unsubscribe. */
    onRuntimeSetup: (handler: (event: RuntimeSetupEvent) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, event: RuntimeSetupEvent): void => handler(event)
      ipcRenderer.on(RUNTIME_SETUP_CHANNEL, listener)
      return () => ipcRenderer.off(RUNTIME_SETUP_CHANNEL, listener)
    },
    /** Which AI sources this machine has (a flag per login engine, plus Ollama) — cheap facts only. */
    aiSources: (): Promise<AiSourceDetection> => ipcRenderer.invoke('local-tools:ai-sources'),
    /**
     * Install the engine if needed, sign in if needed and make it the default
     * runtime. Only the id crosses; the outcome comes back as data. A second
     * call for the same engine joins the running one.
     */
    engineConnect: (engine: EngineLoginId): Promise<EngineConnectResult> =>
      ipcRenderer.invoke('local-tools:engine-connect', engine),
    /** The connect main is running now and its phase, or null. */
    engineConnectRunning: (): Promise<EngineConnectRunning | null> =>
      ipcRenderer.invoke('local-tools:engine-connect-running'),
    openIn: (request: OpenInRequest): Promise<{ success: true }> =>
      ipcRenderer.invoke('local-tools:open-in', request),
    /**
     * What this machine would run to install each runtime — the command the
     * confirm dialog shows before anything runs.
     *
     * The command comes *back* across the bridge; it never goes across it.
     * {@link install} takes an id and main looks the command up in its own
     * table, so a renderer cannot ask this app to run a string it chose.
     */
    installPlans: (): Promise<ToolInstallPlan[]> => ipcRenderer.invoke('local-tools:install-plans'),
    /**
     * Run the vendor's installer for one runtime. Resolves with the outcome,
     * failure included, rather than rejecting — the dialog renders it.
     */
    install: (toolId: string): Promise<ToolInstallProgress> =>
      ipcRenderer.invoke('local-tools:install', toolId),
    /** Fires with an installer's last output line while it runs. Unsubscribes. */
    onInstallProgress: (handler: (progress: ToolInstallProgress) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, progress: ToolInstallProgress): void =>
        handler(progress)
      ipcRenderer.on(TOOL_INSTALL_CHANNEL, listener)
      return () => ipcRenderer.off(TOOL_INSTALL_CHANNEL, listener)
    }
  },

  /**
   * Inline file references in a folder agent's chat. The renderer names paths
   * it was given by `resolve`; main locates the agent folder itself and
   * re-checks containment or the user's approval on every call. Failures come
   * back as `{ success: false, code }`.
   */
  agentFiles: {
    /** Which inline code spans and link `href`s (in transcript order) name a real file or folder. */
    resolve: (input: ResolveAgentFileRefsInput): Promise<ResolveAgentFileRefsResult> =>
      ipcRenderer.invoke('agent-files:resolve', input),
    /**
     * May the renderer act on this path? Inside the agent folder, or approved
     * before, answers at once; otherwise main asks with a native dialog.
     */
    authorize: (input: AuthorizeAgentFileInput): Promise<AuthorizeAgentFileResult> =>
      ipcRenderer.invoke('agent-files:authorize', input),
    /** Capped UTF-8 text for the preview modal. Refuses credential files. */
    readPreview: (input: AgentFilePathInput): Promise<ReadAgentFilePreviewResult> =>
      ipcRenderer.invoke('agent-files:read-preview', input),
    /** The whole file as UTF-8 text, up to 4 MB for a note or 25 MB to copy — refused, never truncated. Refuses credential and binary files. */
    readText: (input: ReadAgentFileTextInput): Promise<ReadAgentFileTextResult> =>
      ipcRenderer.invoke('agent-files:read-text', input),
    /** Open with the default editor, the default app or a text editor — never executed. */
    open: (input: AgentFilePathInput): Promise<AgentFileActionResult> =>
      ipcRenderer.invoke('agent-files:open', input),
    /** Select the file or folder in Finder / Explorer. */
    reveal: (input: AgentFilePathInput): Promise<AgentFileActionResult> =>
      ipcRenderer.invoke('agent-files:reveal', input),
    /** An HTML file in the default web browser, not the `.html` default app. */
    openInBrowser: (input: AgentFilePathInput): Promise<AgentFileActionResult> =>
      ipcRenderer.invoke('agent-files:open-in-browser', input),
    /** An image, whole, as a `data:` URL typed by its bytes — for a reference whose `actions.previewImages` is set. */
    readImage: (input: AgentFilePathInput): Promise<ReadAgentFileImageResult> =>
      ipcRenderer.invoke('agent-files:read-image', input),
    /**
     * **Download** — for a reference whose `actions.download` is set: a copy
     * saved where the user says, behind the source's own prompt. `savedTo: null`
     * when the save dialog was cancelled.
     */
    download: (input: AgentFilePathInput): Promise<DownloadAgentFileResult> =>
      ipcRenderer.invoke('agent-files:download', input),
    /** The active profile's pinned files for a folder agent, in order; a missing file has `exists: false`. */
    listPins: (input: ListPinnedAgentFilesInput): Promise<ListPinnedAgentFilesResult> =>
      ipcRenderer.invoke('agent-files:pins-list', input),
    /** Pin (`pinned: true`) or unpin a file for the agent; a repeat is a no-op. A folder is refused. */
    setPin: (input: SetPinnedAgentFileInput): Promise<SetPinnedAgentFileResult> =>
      ipcRenderer.invoke('agent-files:pins-set', input),
    /** Give a pinned file a new rank (drag reorder). */
    movePin: (input: MovePinnedAgentFileInput): Promise<AgentFileActionResult> =>
      ipcRenderer.invoke('agent-files:pins-move', input)
  },

  /**
   * The HTML preview frame. `open` returns a `cinna-preview://<token>/<name>`
   * URL main serves the page (and, for an agent file, the files beside it)
   * from, after the text preview's checks; `release` ends it.
   */
  htmlPreview: {
    open: (input: HtmlPreviewOpenInput): Promise<HtmlPreviewOpenResult> =>
      ipcRenderer.invoke('html-preview:open', input),
    release: (token: string): Promise<{ success: true }> => ipcRenderer.invoke('html-preview:release', token),
    /** A published artifact's revision, served under `cinna-preview://<token>/`; `release` ends it too. */
    openArtifact: (artifactId: string): Promise<import('../shared/artifacts').ArtifactPreviewOpenResult> =>
      ipcRenderer.invoke('html-preview:open-artifact', artifactId),
    /** One file's text from an open artifact preview (`openArtifact`'s token), read by main. */
    readArtifactText: (token: string, path: string): Promise<import('../shared/artifacts').ArtifactPreviewTextResult> =>
      ipcRenderer.invoke('html-preview:read-artifact-text', token, path)
  },

  /**
   * Agent Details: the view (markdown and the generated summary; never the
   * publisher's HTML), a `cinna-preview://det-…/` frame for the HTML, and its release.
   */
  agentDetails: {
    get: (target: import('../shared/agentDetails').AgentDetailsTarget): Promise<import('../shared/agentDetails').AgentDetailsResult> =>
      ipcRenderer.invoke('agent-details:get', target),
    /** `theme`: the app's resolved theme; a new theme is a new frame (C6). */
    openFrame: (
      target: import('../shared/agentDetails').AgentDetailsTarget,
      theme: import('../shared/agentDetails').AgentDetailsTheme
    ): Promise<import('../shared/agentDetails').AgentDetailsFrameResult> => ipcRenderer.invoke('agent-details:open-frame', target, theme),
    releaseFrame: (token: string): Promise<{ success: true }> => ipcRenderer.invoke('agent-details:release-frame', token),
    /** Escape pressed inside a Details frame, whose keys the app's document never sees. */
    onEscape: (handler: () => void): (() => void) => {
      const listener = (): void => handler()
      ipcRenderer.on(AGENT_DETAILS_ESCAPE_CHANNEL, listener)
      return () => ipcRenderer.off(AGENT_DETAILS_ESCAPE_CHANNEL, listener)
    }
  },

  /**
   * Folder agents — agents that are a folder on disk. Everything here reads or
   * writes files through the main process; the renderer never touches a path
   * itself, and the only path it may send is agent-relative (`openPath`), which
   * main re-resolves inside the agent folder before using it.
   */
  localAgents: {
    /**
     * Every registered root and every agent scanned from them.
     *
     * `homeAccess` rides along because the answer decides what the sidebar
     * shows: an empty list is either "no agents yet" or "the folder has not
     * been created", and those want different words and a different button.
     * Never creates the home; `homeMissing` says it does not exist yet, which
     * with `homeAccess: 'ready'` is the Agents tab's cue to call `homeGrant`.
     */
    list: (): Promise<{
      roots: AgentRootDto[]
      agents: LocalAgentDto[]
      homeAccess: AgentsHomeAccess
      homeMissing: boolean
      /** The configured home's path, which the tab's creation is keyed on. */
      homePath: string
    }> => ipcRenderer.invoke('local-agent:list'),
    /** Where the agents home is and whether it can be used. Creates nothing. */
    homeState: (): Promise<AgentsHomeState> => ipcRenderer.invoke('local-agent:home-state'),
    /**
     * Create the agents home. On macOS this is where the system's
     * Documents-folder prompt appears for a guarded home, so call it from a
     * button while `homeAccess` is `needs_consent`. The one mount-time caller
     * is the Agents tab, and only while the home is missing and `ready` — no
     * prompt can follow. `denied` is the system having said no.
     */
    homeGrant: (): Promise<AgentsHomeState> => ipcRenderer.invoke('local-agent:home-grant'),
    /** Pick a different home and create it there. Opens the OS folder picker. */
    homeChoose: (): Promise<{ cancelled: true } | { cancelled: false; state: AgentsHomeState }> =>
      ipcRenderer.invoke('local-agent:home-choose'),
    /** Which AI credential each agent's runtime resolves to — see the type. */
    credentialBindings: (): Promise<AgentCredentialBinding[]> =>
      ipcRenderer.invoke('local-agent:credential-bindings'),
    /** One agent, re-read from its folder. */
    /**
     * One agent, re-read from its folder — as an outcome, not a rejection.
     *
     * A failure **code** cannot reach the renderer on an error object. Two
     * boundaries drop non-standard properties: `ipcMain.handle` serialises a
     * rejection as `{message, stack}`, and `contextBridge` then clones it into
     * the main world as a fresh `Error`. Rebuilding the error here would put it
     * on the wrong side of the second one — the renderer still receives a plain
     * `Error` with no `code`. So the failure travels as **data** the whole way
     * and `useLocalAgents` unwraps it, where the error it throws stays put.
     */
    get: (agentId: string): Promise<LocalAgentOutcome<LocalAgentDto>> =>
      ipcRenderer.invoke('local-agent:get', agentId),
    /** Scaffold a new agent folder from the bundled kit contract. */
    create: (input: CreateLocalAgentInput): Promise<LocalAgentDto> =>
      ipcRenderer.invoke('local-agent:create', input),
    /**
     * Draft the workflow prompt, example prompts and router trigger with one
     * AI call. Resolves `skipped` — not a rejection — when no AI credential is
     * configured, so the create flow never depends on one.
     */
    draft: (agentId: string): Promise<DraftLocalAgentResult> =>
      ipcRenderer.invoke('local-agent:draft', agentId),
    /**
     * Save one field back to the folder. `expectedStamp` is the stamp the
     * editor read (from `LocalAgentDto.stamps`); a save over a file that
     * changed underneath is refused so an assistant's edit is never clobbered.
     */
    /** Save one field. An outcome, so `manifest_modified` / `file_modified` /
     *  `turn_in_progress` survive the crossing — see `get` above. */
    updateField: (
      input: UpdateLocalAgentFieldInput
    ): Promise<LocalAgentOutcome<LocalAgentDto>> =>
      ipcRenderer.invoke('local-agent:update-field', input),
    /**
     * Answer the agent's runtime conflict — Update file, Use / Keep the file's
     * engine, Use Default runtime. An outcome, so `turn_in_progress`,
     * `manifest_modified` and `no_conflict` survive the crossing.
     */
    resolveRuntimeConflict: (input: ResolveRuntimeConflictInput): Promise<RuntimeConflictOutcome> =>
      ipcRenderer.invoke('local-agent:resolve-runtime-conflict', input),
    /**
     * Move the folder to the Trash and forget the agent. An outcome, so
     * `turn_in_progress` survives the crossing — see `get` above.
     */
    delete: (input: DeleteLocalAgentInput): Promise<LocalAgentOutcome<DeleteLocalAgentResult>> =>
      ipcRenderer.invoke('local-agent:delete', input),
    /** Re-read one root, or every root. */
    rescan: (rootId?: string): Promise<RescanResult[]> =>
      ipcRenderer.invoke('local-agent:rescan', rootId),
    /**
     * One prompt document. The stamp comes back from the same read as the
     * text, which is what the editor hands to `updateField`.
     */
    readDoc: (input: ReadLocalAgentDocInput): Promise<LocalAgentDocDto> =>
      ipcRenderer.invoke('local-agent:read-doc', input),
    /** Run the kit validator over one folder on demand. */
    validate: (agentId: string): Promise<LocalAgentValidation> =>
      ipcRenderer.invoke('local-agent:validate', agentId),
    /**
     * The briefing for a coding assistant Cinna cannot launch: where the folder
     * is and which file to read first. Main names the entry document it can
     * actually see in the folder.
     */
    initPrompt: (agentId: string): Promise<string> =>
      ipcRenderer.invoke('local-agent:init-prompt', agentId),
    /** Reveal a file inside the agent folder in Finder / Explorer. */
    openPath: (input: OpenLocalAgentPathInput): Promise<{ success: true }> =>
      ipcRenderer.invoke('local-agent:open-path', input),
    /** Open the folder the agent's chat attachments are copied to, once there is one. */
    openUploads: (agentId: string): Promise<{ success: true }> =>
      ipcRenderer.invoke('local-agent:open-uploads', agentId),
    /** The GitHub clones in a kit agent's `app-data/repos/`; a bare agent has none. */
    listRepositories: (agentId: string): Promise<AgentRepositoryDto[]> =>
      ipcRenderer.invoke('local-agent:list-repositories', agentId),
    /** Reveal one of those clones in Finder / Explorer; refused when it is gone. */
    openRepository: (agentId: string, relPath: string): Promise<{ success: true }> =>
      ipcRenderer.invoke('local-agent:open-repository', agentId, relPath),
    /**
     * Open the agent's `credentials/.env` for editing, creating it from the
     * declared variable names when it does not exist yet. Says whether it had
     * to create the file, and whether nothing could open it and it was
     * revealed in the file manager instead.
     */
    openCredentials: (agentId: string): Promise<OpenLocalAgentCredentialsResult> =>
      ipcRenderer.invoke('local-agent:open-credentials', agentId),
    /**
     * Write credential values into `credentials/.env` — only the names the
     * manifest declares. Answers the slots' states (names only, never a
     * value). An outcome, so `turn_in_progress` survives the crossing.
     */
    setEnvValues: (
      agentId: string,
      values: Record<string, string>
    ): Promise<LocalAgentOutcome<LocalAgentCredentialState[]>> =>
      ipcRenderer.invoke('local-agent:set-env-values', agentId, values),
    /**
     * What this agent may do without asking again — the decisions the user
     * made with *Always allow*, newest first. Each mutation answers with the
     * list it leaves, so the card never has to refetch to stop showing a row
     * that is gone.
     */
    grantsList: (agentId: string): Promise<StoredPermissionGrant[]> =>
      ipcRenderer.invoke('local-agent:grants-list', agentId),
    /** Revoke one grant. The agent will ask again next time it needs it. */
    grantForget: (agentId: string, key: string): Promise<StoredPermissionGrant[]> =>
      ipcRenderer.invoke('local-agent:grant-forget', { agentId, key }),
    /** Revoke every grant this agent holds. */
    grantsClear: (agentId: string): Promise<StoredPermissionGrant[]> =>
      ipcRenderer.invoke('local-agent:grants-clear', agentId),
    /** MCP connectors attached to this agent as addons (provider ids), oldest first. */
    listMcpProviders: (agentId: string): Promise<string[]> =>
      ipcRenderer.invoke('local-agent:mcp-list', agentId),
    /** Attach a connector; attaching one already attached is a no-op. */
    attachMcpProvider: (agentId: string, mcpProviderId: string): Promise<{ success: true }> =>
      ipcRenderer.invoke('local-agent:mcp-attach', { agentId, mcpProviderId }),
    detachMcpProvider: (agentId: string, mcpProviderId: string): Promise<{ success: true }> =>
      ipcRenderer.invoke('local-agent:mcp-detach', { agentId, mcpProviderId }),
    rootsList: (): Promise<AgentRootDto[]> => ipcRenderer.invoke('local-agent:roots-list'),
    /** Opens the OS directory picker; the renderer never supplies the path. */
    rootAdd: (): Promise<{ cancelled: true } | { cancelled: false; root: AgentRootDto }> =>
      ipcRenderer.invoke('local-agent:root-add'),
    /** Forget a root. The folder on disk is left untouched. */
    rootRemove: (rootId: string): Promise<{ pruned: number }> =>
      ipcRenderer.invoke('local-agent:root-remove', rootId),
    /**
     * Ask for a folder and report the agent folders in it (`AGENT.md`,
     * `AGENTS.md` or `CLAUDE.md`), up to two
     * levels deep. Reads only — nothing is registered until `folderAdd`.
     */
    folderPick: (): Promise<PickAgentFolderResult> =>
      ipcRenderer.invoke('local-agent:folder-pick'),
    /**
     * Adopt the folder just picked, with the agents the user ticked. An
     * outcome: a stale pick and an empty selection are both recoverable in the
     * dialog rather than reasons to close it.
     */
    folderAdd: (input: AddAgentFolderInput): Promise<LocalAgentOutcome<AddAgentFolderResult>> =>
      ipcRenderer.invoke('local-agent:folder-add', input),
    /** Rename a bare agent. Kit agents rename through `updateField`. */
    rename: (agentId: string, name: string | null): Promise<LocalAgentOutcome<LocalAgentDto>> =>
      ipcRenderer.invoke('local-agent:rename', { agentId, name }),
    /**
     * Rename a kit agent, and its folder when asked. An outcome, so
     * `manifest_modified` and `turn_in_progress` survive the crossing.
     */
    renameKit: (input: RenameKitAgentInput): Promise<LocalAgentOutcome<LocalAgentDto>> =>
      ipcRenderer.invoke('local-agent:rename-kit', input),
    /**
     * Save which credential and model a bare agent runs on. Kit agents save
     * their runtime through `updateField`, into the manifest and under its
     * stamp; a bare folder has no manifest, so the choice is kept beside the
     * rest of that agent's local state and needs no stamp.
     */
    setRuntime: (
      agentId: string,
      runtime: LocalAgentRuntimeInput
    ): Promise<LocalAgentOutcome<LocalAgentDto>> =>
      ipcRenderer.invoke('local-agent:set-runtime', { agentId, runtime }),
    /**
     * Who answers a Claude agent's permission asks before the desktop does.
     * Either kind of folder: the value is the desktop's own and sits beside the
     * grants, never in a manifest. Null clears the choice back to the default.
     */
    setClaudeApproval: (
      agentId: string,
      approval: ClaudeApproval | null
    ): Promise<LocalAgentOutcome<LocalAgentDto>> =>
      ipcRenderer.invoke('local-agent:set-claude-approval', { agentId, approval }),
    setCodexApproval: (
      agentId: string,
      approval: ClaudeApproval | null
    ): Promise<LocalAgentOutcome<LocalAgentDto>> =>
      ipcRenderer.invoke('local-agent:set-codex-approval', { agentId, approval }),
    setAntigravityApproval: (
      agentId: string,
      approval: ClaudeApproval | null
    ): Promise<LocalAgentOutcome<LocalAgentDto>> =>
      ipcRenderer.invoke('local-agent:set-antigravity-approval', { agentId, approval }),
    /** Guided first build done (Start building) or dismissed (Skip guidance). */
    markGuidedBuildDone: (agentId: string): Promise<LocalAgentOutcome<LocalAgentDto>> =>
      ipcRenderer.invoke('local-agent:mark-guided-build-done', { agentId }),
    setDelegationPermission: (
      agentId: string,
      field: 'delegations' | 'cloudDelegations',
      setting: HandoverSetting | null
    ): Promise<LocalAgentOutcome<LocalAgentDto>> =>
      ipcRenderer.invoke('local-agent:set-delegation-permission', { agentId, field, setting }),
    /**
     * Whether briefs dropped into this folder's `.cinna/handovers/` run without
     * asking. `auto` may come back refused (`handovers_not_ignored`) when git
     * tracks that directory — ask {@link handoversCheck} first to say so before
     * the click rather than after it.
     */
    setHandovers: (
      agentId: string,
      handovers: HandoverSetting | null
    ): Promise<LocalAgentOutcome<LocalAgentDto>> =>
      ipcRenderer.invoke('local-agent:set-handovers', { agentId, handovers }),
    handoversCheck: (agentId: string): Promise<LocalAgentOutcome<HandoverIgnoreCheck>> =>
      ipcRenderer.invoke('local-agent:handovers-check', { agentId }),
    /**
     * The agent list of a root that is **already registered**, so its selection
     * can be changed without sending the user back through the OS picker. Only
     * a root id crosses; main resolves the path from the user's own root row.
     */
    rootManage: (rootId: string): Promise<PickAgentFolderResult> =>
      ipcRenderer.invoke('local-agent:root-manage', rootId),
    /**
     * A root's git state. `fetch` reaches the network, so it is the caller's
     * explicit choice — the settings screen renders cached counts on open.
     */
    gitStatus: (rootId: string, fetch?: boolean): Promise<GitStatus> =>
      ipcRenderer.invoke('local-agent:git-status', { rootId, fetch }),
    /**
     * Remotes, branches and the head commit — what the Repository dialog shows.
     * Read on the click, not per row: the settings list renders one `gitStatus`
     * per root and none of this is needed until someone opens the detail.
     */
    gitDetail: (rootId: string, fetch?: boolean): Promise<GitDetail> =>
      ipcRenderer.invoke('local-agent:git-detail', { rootId, fetch }),
    /** Fast-forward a root and rescan it. Never merges, rebases or resolves. */
    gitUpdate: (rootId: string): Promise<GitUpdateResult> =>
      ipcRenderer.invoke('local-agent:git-update', rootId),
    /** Fires when a watched folder changed on disk. Returns an unsubscribe. */
    onChanged: (handler: (payload: LocalAgentChangedPayload) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, payload: LocalAgentChangedPayload): void =>
        handler(payload)
      ipcRenderer.on(LOCAL_AGENT_CHANGED_CHANNEL, listener)
      return () => ipcRenderer.off(LOCAL_AGENT_CHANGED_CHANNEL, listener)
    }
  },

  /**
   * Catalog skills pinned in a kit agent's `catalog_skills[]`: add the latest
   * version of a skill package, move a pin to the latest version, drop one,
   * turn one into an editable copy linked to its package, and fetch every
   * pinned revision this computer lacks. Every answer is data,
   * refusals included. See `src/shared/catalogSkills.ts`.
   */
  catalogSkills: {
    add: (agentId: string, packageUuid: string): Promise<CatalogSkillOutcome> =>
      ipcRenderer.invoke('catalog-skills:add', { agentId, packageUuid }),
    update: (agentId: string, name: string): Promise<CatalogSkillOutcome> =>
      ipcRenderer.invoke('catalog-skills:update', { agentId, name }),
    remove: (agentId: string, name: string): Promise<CatalogSkillOutcome> =>
      ipcRenderer.invoke('catalog-skills:remove', { agentId, name }),
    /** Edit skill: the pin becomes `skills/<name>/` at the package's latest version, linked to it. */
    makeEditable: (agentId: string, name: string): Promise<CatalogSkillOutcome> =>
      ipcRenderer.invoke('catalog-skills:make-editable', { agentId, name }),
    ensure: (agentId: string): Promise<CatalogSkillEnsureResult> =>
      ipcRenderer.invoke('catalog-skills:ensure', { agentId })
  },

  /**
   * Marketplace skills pinned in a kit agent's `marketplace_skills[]`: list the
   * skills the connected skills marketplaces offer, add one's current
   * snapshot, move a pin to its entry's current snapshot, drop one, fetch
   * every pinned snapshot this computer lacks, and where each pin stands.
   * Every answer is data, refusals included. See `src/shared/marketplaceSkills.ts`.
   */
  marketplaceSkills: {
    update: (agentId: string, name: string): Promise<MarketplaceSkillOutcome> =>
      ipcRenderer.invoke('marketplace-skills:update', { agentId, name }),
    remove: (agentId: string, name: string): Promise<MarketplaceSkillOutcome> =>
      ipcRenderer.invoke('marketplace-skills:remove', { agentId, name }),
    ensure: (agentId: string): Promise<MarketplaceSkillEnsureResult> =>
      ipcRenderer.invoke('marketplace-skills:ensure', { agentId }),
    status: (agentId: string): Promise<MarketplaceSkillStatusResult> =>
      ipcRenderer.invoke('marketplace-skills:status', { agentId })
  },

  /** What a folder agent's plugins need besides credentials: MCP servers and repositories. */
  pluginNeeds: {
    /** The delivered plugins that declare any, with where each need stands now. */
    list: (agentId: string): Promise<PluginNeedsResult<PluginNeedsDto[]>> => ipcRenderer.invoke('plugin-needs:list', agentId),
    /** Where repositories stand before a plugin is added, in the order asked (at most 10). */
    preview: (repos: RepoPreviewInput[]): Promise<PluginNeedsResult<RepoPreview[]>> => ipcRenderer.invoke('plugin-needs:preview', repos),
    /** Choose the repository a plugin (by its pin name) works with as `role`; null forgets it. */
    setRepository: (agentId: string, plugin: string, role: string, url: string | null): Promise<PluginActionResult> =>
      ipcRenderer.invoke('plugin-needs:set-repository', agentId, plugin, role, url)
  },

  /**
   * The addon directory of one folder agent: every skill and MCP connector
   * it could add from every source (Cinna's catalog and marketplaces, this
   * computer's connectors, the MCP registries), each with its state for the
   * agent; a search over the sources too large to list; one entry; and one
   * Add / Remove that dispatches to the per-kind paths. Every answer is data,
   * refusals included. See `src/shared/addons/directory.ts`.
   */
  addons: {
    /** `refresh`: re-read the sources' caches (the picker's once-per-opening read). */
    directory: (agentId: string, options: { refresh?: boolean } = {}): Promise<AddonDirectoryResult> =>
      ipcRenderer.invoke('addons:directory', { agentId, ...(options.refresh ? { refresh: true } : {}) }),
    search: (agentId: string, query: string): Promise<AddonSearchResult> =>
      ipcRenderer.invoke('addons:search', { agentId, query }),
    add: (agentId: string, ref: AddonRef): Promise<AddonActionResult> => ipcRenderer.invoke('addons:add', { agentId, ref }),
    remove: (agentId: string, ref: AddonRef): Promise<AddonActionResult> =>
      ipcRenderer.invoke('addons:remove', { agentId, ref }),
    /** The agent's pinned marketplace plugins, part by part. */
    pluginStatus: (agentId: string): Promise<PluginStatusResult> => ipcRenderer.invoke('addons:plugin-status', { agentId }),
    /** Turn a pinned plugin's skills, connectors or hooks off or on; each key given replaces the pin's. */
    setPluginDisabled: (agentId: string, name: string, disabled: PluginDisabledInput): Promise<PluginActionResult> =>
      ipcRenderer.invoke('addons:set-plugin-disabled', { agentId, name, disabled }),
    updatePlugin: (agentId: string, name: string): Promise<PluginActionResult> =>
      ipcRenderer.invoke('addons:update-plugin', { agentId, name }),
    /** Show a pinned plugin's cached folder in the file manager. */
    revealPlugin: (agentId: string, name: string): Promise<PluginRevealResult> => ipcRenderer.invoke('addons:reveal-plugin', { agentId, name }),
    /** Look for Node.js and Docker again (Check again), re-reading the login shell's PATH first. */
    recheckRuntimes: (): Promise<RecheckRuntimesResult> => ipcRenderer.invoke('addons:recheck-runtimes'),
    /** The kit agent's `mcp_servers[]` requirements, each with where it stands on this computer. */
    mcpRequirements: (agentId: string): Promise<AddonMcpRequirementsResult> => ipcRenderer.invoke('addons:mcp-requirements', { agentId }),
    /** Remove the requirement `name` from the kit agent's `mcp_servers[]`; refusals (read-only team agent, not a kit agent) are data. */
    removeRequirement: (agentId: string, name: string): Promise<AddonActionResult> =>
      ipcRenderer.invoke('addons:remove-requirement', { agentId, name }),
    /** The active account's stored admin policy (everything allowed without one): what Settings → MCP offers. */
    policy: (): Promise<AddonPolicy> => ipcRenderer.invoke('addons:policy'),
    /** The addons the agent turned off on this computer: `plugin:<name>` and `mcp:<id>` keys. */
    agentOff: (agentId: string): Promise<AgentAddonOffResult> => ipcRenderer.invoke('addons:agent-off', { agentId }),
    /** Turn one of the agent's addons (a pinned plugin, a connector the user attached) off on this computer, or back on. */
    setAgentOff: (agentId: string, key: string, off: boolean): Promise<SetAgentAddonOffResult> =>
      ipcRenderer.invoke('addons:set-agent-off', { agentId, key, off }),
    /** What each of the agent's plugins and attached connectors puts in front of the model up front, estimated in tokens. */
    contextEstimate: (agentId: string): Promise<AddonContextEstimateResult> => ipcRenderer.invoke('addons:context-estimate', { agentId })
  },

  /**
   * Capability discovery (`src/shared/capabilityDiscovery.ts`): the proposals an
   * agent's `capabilities_propose` made, the card's actions, the chat's
   * building flag and the trusted auto-install sources. Every answer is data.
   */
  capabilities: {
    list: (chatId: string): Promise<CapabilityProposalDto[]> => ipcRenderer.invoke(CAPABILITIES_IPC.list, { chatId }),
    install: (proposalId: string, rememberSource?: 'agent' | 'user'): Promise<CapabilityActionResult> =>
      ipcRenderer.invoke(CAPABILITIES_IPC.install, { proposalId, ...(rememberSource ? { rememberSource } : {}) }),
    dismiss: (proposalId: string): Promise<CapabilityActionResult> => ipcRenderer.invoke(CAPABILITIES_IPC.dismiss, { proposalId }),
    retry: (proposalId: string): Promise<CapabilityActionResult> => ipcRenderer.invoke(CAPABILITIES_IPC.retry, { proposalId }),
    skipSignin: (proposalId: string): Promise<CapabilityActionResult> => ipcRenderer.invoke(CAPABILITIES_IPC.skipSignin, { proposalId }),
    signin: (proposalId: string, slot: string): Promise<CapabilityActionResult> =>
      ipcRenderer.invoke(CAPABILITIES_IPC.signin, { proposalId, slot }),
    undo: (proposalId: string): Promise<CapabilityActionResult> => ipcRenderer.invoke(CAPABILITIES_IPC.undo, { proposalId }),
    /** The card's action by name (`open` changes nothing; `install`/`connect` are Install). */
    act: (proposalId: string, action: CapabilityCardAction): Promise<CapabilityActionResult> =>
      ipcRenderer.invoke(CAPABILITIES_IPC.act, { proposalId, action }),
    switchToBuilding: (chatId: string): Promise<CapabilitySimpleResult> => ipcRenderer.invoke(CAPABILITIES_IPC.switchToBuilding, { chatId }),
    buildingMode: (chatId: string): Promise<boolean> => ipcRenderer.invoke(CAPABILITIES_IPC.buildingMode, { chatId }),
    trustedSources: (): Promise<CapabilityTrustedSourceDto[]> => ipcRenderer.invoke(CAPABILITIES_IPC.trustedSources),
    revokeTrustedSource: (id: string): Promise<CapabilitySimpleResult> => ipcRenderer.invoke(CAPABILITIES_IPC.revokeTrustedSource, { id }),
    onUpdated: (cb: (proposal: CapabilityProposalDto) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, payload: CapabilityProposalDto): void => cb(payload)
      ipcRenderer.on(CAPABILITIES_IPC.updated, listener)
      return () => { ipcRenderer.removeListener(CAPABILITIES_IPC.updated, listener) }
    },
    onBuildingChanged: (cb: (event: { chatId: string; building: boolean }) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, payload: { chatId: string; building: boolean }): void => cb(payload)
      ipcRenderer.on(CAPABILITIES_IPC.buildingChanged, listener)
      return () => { ipcRenderer.removeListener(CAPABILITIES_IPC.buildingChanged, listener) }
    }
  },

  /**
   * Share a kit agent's own skill (`skills/<name>/`) to the catalog: what it
   * would become, then the share itself; and bring a linked skill's newer
   * version into its folder. Every answer is data, refusals
   * included. See `src/shared/skillPublish.ts`.
   */
  skillPublish: {
    preview: (agentId: string, name: string): Promise<SkillPublishPreviewOutcome> =>
      ipcRenderer.invoke('skill-publish:preview', { agentId, name }),
    publish: (input: SkillPublishInput): Promise<SkillPublishOutcome> =>
      ipcRenderer.invoke('skill-publish:publish', input),
    /** Get Version N: the linked package's latest version into `skills/<name>/`; `replace` keeps unshared changes in a backup folder. */
    getLatest: (agentId: string, name: string, replace = false): Promise<SkillGetLatestOutcome> =>
      ipcRenderer.invoke('skill-publish:get-latest', { agentId, name, replace })
  },

  /**
   * Artifacts: publish a file or folder from an agent's folder to the active
   * profile's cinna-core, the chat cards that show it, and Share. Paths cross
   * as `{agentId, path}` and main re-checks them; every answer, refusals
   * included, is data. See `src/shared/artifacts.ts`.
   */
  artifacts: {
    /** Whether the active profile can publish; false hides every artifact surface. */
    support: (): Promise<ArtifactsSupport> => ipcRenderer.invoke('artifacts:support'),
    inspect: (input: ArtifactPathInput & { entry?: string | null }): Promise<ArtifactsInspectOutcome> =>
      ipcRenderer.invoke('artifacts:inspect', input),
    publish: (input: PublishArtifactInput): Promise<ArtifactsPublishOutcome> =>
      ipcRenderer.invoke('artifacts:publish', input),
    /** A chat's artifact cards, from the local memory. */
    cards: (chatId: string): Promise<ArtifactCardDto[]> => ipcRenderer.invoke('artifacts:cards', chatId),
    detail: (artifactId: string): Promise<ArtifactsDetailOutcome> => ipcRenderer.invoke('artifacts:detail', artifactId),
    setVisibility: (artifactId: string, visibility: ArtifactVisibility): Promise<ArtifactsDetailOutcome> =>
      ipcRenderer.invoke('artifacts:set-visibility', { artifactId, visibility }),
    /** The link's URL comes back this once; it is never stored. */
    createLink: (artifactId: string, options: { withCode?: boolean } = {}): Promise<ArtifactsLinkOutcome> =>
      ipcRenderer.invoke('artifacts:create-link', { artifactId, withCode: options.withCode === true }),
    revokeLink: (artifactId: string, linkId: string): Promise<ArtifactsDetailOutcome> =>
      ipcRenderer.invoke('artifacts:revoke-link', { artifactId, linkId }),
    /** One artifact from the local memory, or null. */
    local: (artifactId: string): Promise<PublishedArtifact | null> => ipcRenderer.invoke('artifacts:local', artifactId),
    /** A chat's pending agent publishes, for the approval card. */
    approvals: (chatId: string): Promise<ArtifactApprovalSummary[]> => ipcRenderer.invoke('artifacts:approvals', chatId),
    answerApproval: (input: ArtifactApprovalAnswerInput): Promise<ArtifactApprovalAnswer> =>
      ipcRenderer.invoke('artifacts:answer-approval', input),
    /** A pending agent publish opened or settled in this chat. */
    onApprovalsChanged: (handler: (payload: { chatId: string }) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, payload: { chatId: string }): void => handler(payload)
      ipcRenderer.on(ARTIFACTS_APPROVALS_CHANNEL, listener)
      return () => ipcRenderer.off(ARTIFACTS_APPROVALS_CHANNEL, listener)
    },
    /** Packing / uploading / sharing, for the publish with this `operationId`. */
    onProgress: (handler: (payload: ArtifactsProgressPayload) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, payload: ArtifactsProgressPayload): void => handler(payload)
      ipcRenderer.on(ARTIFACTS_PROGRESS_CHANNEL, listener)
      return () => ipcRenderer.off(ARTIFACTS_PROGRESS_CHANNEL, listener)
    },
    /** An artifact was published, or its sharing changed: cards read again. */
    onChanged: (handler: (payload: ArtifactsChangedPayload) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, payload: ArtifactsChangedPayload): void => handler(payload)
      ipcRenderer.on(ARTIFACTS_CHANGED_CHANNEL, listener)
      return () => ipcRenderer.off(ARTIFACTS_CHANGED_CHANNEL, listener)
    },
    /** Main's support answer for a profile changed (core became reachable, or dropped artifacts). */
    onSupportChanged: (handler: (payload: ArtifactsSupportChangedPayload) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, payload: ArtifactsSupportChangedPayload): void => handler(payload)
      ipcRenderer.on(ARTIFACTS_SUPPORT_CHANGED_CHANNEL, listener)
      return () => ipcRenderer.off(ARTIFACTS_SUPPORT_CHANGED_CHANNEL, listener)
    }
  },

  /**
   * User messages, part A: an agent's `messages_send` waits on a card for the
   * person's Send / Edit / Cancel. No token crosses; every answer, refusals
   * included, is data. See `src/shared/messages.ts`.
   */
  messages: {
    /** Whether the active profile can send messages; false hides every message surface. */
    support: (): Promise<MessagesSupport> => ipcRenderer.invoke('messages:support'),
    /** A chat's pending sends, for the transcript card. */
    approvals: (chatId: string): Promise<MessageApprovalSummary[]> => ipcRenderer.invoke('messages:approvals', chatId),
    /** One pending send by its Inbox address (`msg_…`), or null once it no longer waits. */
    approval: (requestId: string): Promise<MessageApprovalSummary | null> => ipcRenderer.invoke('messages:approval', requestId),
    answerApproval: (input: MessageApprovalAnswerInput): Promise<MessageApprovalAnswer> =>
      ipcRenderer.invoke('messages:answer-approval', input),
    /** People on the active profile's Cinna by name or email (≥ 2 characters). */
    searchUsers: (query: string): Promise<MessageSearchOutcome> => ipcRenderer.invoke('messages:search-users', query),
    /** A pending send opened, changed or settled in this chat. */
    onApprovalsChanged: (handler: (payload: { chatId: string }) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, payload: { chatId: string }): void => handler(payload)
      ipcRenderer.on(MESSAGES_APPROVALS_CHANNEL, listener)
      return () => ipcRenderer.off(MESSAGES_APPROVALS_CHANNEL, listener)
    },
    /** Main's support answer for a profile changed. */
    onSupportChanged: (handler: (payload: MessagesSupportChangedPayload) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, payload: MessagesSupportChangedPayload): void => handler(payload)
      ipcRenderer.on(MESSAGES_SUPPORT_CHANGED_CHANNEL, listener)
      return () => ipcRenderer.off(MESSAGES_SUPPORT_CHANGED_CHANNEL, listener)
    },

    // Part B: received messages (waiting ones come with `inbox.list`).
    /** A window took focus: main reads what changed. */
    refresh: (): Promise<void> => ipcRenderer.invoke('messages:refresh'),
    /** The folder agents on this computer a message can go to, with their recent chats. */
    agents: (): Promise<MessageAgentChoice[]> => ipcRenderer.invoke('messages:agents'),
    markRead: (messageId: string): Promise<MessageActionOutcome> => ipcRenderer.invoke('messages:mark-read', messageId),
    archive: (messageId: string, archived: boolean): Promise<MessageActionOutcome> => ipcRenderer.invoke('messages:archive', { messageId, archived }),
    mute: (userId: string, muted: boolean): Promise<MessageActionOutcome> => ipcRenderer.invoke('messages:mute', { userId, muted }),
    history: (): Promise<UserMessagesHistory> => ipcRenderer.invoke('messages:history'),
    thread: (threadId: string): Promise<MessageActionOutcome<{ messages: UserMessageFull[] }>> => ipcRenderer.invoke('messages:thread', threadId),
    /** The message and its files attached to a chat with the agent; the renderer prefills the composer. Never sends. */
    openWithAgent: (input: OpenWithAgentInput): Promise<MessageActionOutcome<OpenWithAgentResult>> => ipcRenderer.invoke('messages:open-with-agent', input),
    /** The chats a received message was delegated to (Open with agent), newest first. */
    delegations: (messageId: string): Promise<MessageActionOutcome<{ chats: MessageDelegationChat[] }>> => ipcRenderer.invoke('messages:delegations', messageId),
    makeTask: (input: { messageId: string; agentId: string }): Promise<MessageActionOutcome<{ taskId: string | null }>> => ipcRenderer.invoke('messages:make-task', input),
    reply: (input: MessageReplyInput): Promise<MessageActionOutcome> => ipcRenderer.invoke('messages:reply', input),
    /** Re-send a sent message (the Messages history) with edits; refusals as data. */
    resend: (input: MessageResendInput): Promise<MessageActionOutcome> => ipcRenderer.invoke('messages:resend', input),
    saveFile: (input: { messageId: string; fileId: string; name: string }): Promise<MessageActionOutcome<{ saved: boolean }>> => ipcRenderer.invoke('messages:save-file', input),
    /** A file chip's in-app preview: text (capped) or an image `data:` URL; refusals as data. */
    readFilePreview: (input: MessageFilePreviewInput): Promise<MessageActionOutcome<MessageFilePreview>> => ipcRenderer.invoke('messages:read-file-preview', input),
    /** A draft file's in-app preview (`messages >= 2`): text (capped) or an image `data:` URL; refusals as data. */
    readDraftFilePreview: (input: MessageDraftFilePreviewInput): Promise<MessageActionOutcome<MessageFilePreview>> => ipcRenderer.invoke('messages:read-draft-file-preview', input),
    /** A file of a draft still on core (`messages >= 2`). */
    saveDraftFile: (input: { draftId: string; fileId: string; name: string }): Promise<MessageActionOutcome<{ saved: boolean }>> => ipcRenderer.invoke('messages:save-draft-file', input),
    /** Main's copy of the profile's messages changed. */
    onChanged: (handler: (payload: MessagesChangedPayload) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, payload: MessagesChangedPayload): void => handler(payload)
      ipcRenderer.on(MESSAGES_CHANGED_CHANNEL, listener)
      return () => ipcRenderer.off(MESSAGES_CHANGED_CHANNEL, listener)
    },
    // Step 2 (`messages >= 2`): drafts a cloud agent or the CLI prepared on core. Every answer is data.
    draft: (draftId: string): Promise<MessageDraftOutcome> => ipcRenderer.invoke('messages:draft', draftId),
    pickDraftRecipient: (draftId: string, recipientId: string): Promise<MessageDraftOutcome> =>
      ipcRenderer.invoke('messages:draft-recipient', { draftId, recipientId }),
    sendDraft: (draftId: string, edits?: MessageDraftSendEdits): Promise<MessageDraftOutcome> => ipcRenderer.invoke('messages:draft-send', { draftId, edits }),
    declineDraft: (draftId: string): Promise<MessageDraftOutcome> => ipcRenderer.invoke('messages:draft-decline', draftId),
    /** A draft was created or changed (core's event, or an action here). */
    onDraftChanged: (handler: (payload: MessageDraftChangedPayload) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, payload: MessageDraftChangedPayload): void => handler(payload)
      ipcRenderer.on(MESSAGES_DRAFT_CHANGED_CHANNEL, listener)
      return () => ipcRenderer.off(MESSAGES_DRAFT_CHANGED_CHANNEL, listener)
    }
  },

  /**
   * Dashboards: the active profile's grids of tiles, each showing a component
   * an agent built in its folder. The renderer names dashboards, tiles,
   * agents and components, never paths; every answer, refusals included, is
   * data. See `src/shared/dashboards.ts`.
   */
  dashboards: {
    list: (): Promise<DashboardDto[]> => ipcRenderer.invoke('dashboards:list'),
    create: (name: string): Promise<DashboardsOutcome<{ dashboard: DashboardDto }>> => ipcRenderer.invoke('dashboards:create', name),
    rename: (dashboardId: string, name: string): Promise<DashboardsOutcome<{ dashboard: DashboardDto }>> =>
      ipcRenderer.invoke('dashboards:rename', { dashboardId, name }),
    delete: (dashboardId: string): Promise<DashboardsOutcome<object>> => ipcRenderer.invoke('dashboards:delete', dashboardId),
    reorder: (orderedIds: string[]): Promise<DashboardsOutcome<{ dashboards: DashboardDto[] }>> => ipcRenderer.invoke('dashboards:reorder', orderedIds),
    /** A dashboard's tiles, each with whether its component can be drawn. */
    tiles: (dashboardId: string): Promise<DashboardsOutcome<{ dashboard: DashboardDto; tiles: TileView[] }>> =>
      ipcRenderer.invoke('dashboards:tiles', dashboardId),
    addTile: (input: AddTileInput): Promise<DashboardsOutcome<{ tile: TileDto; dashboard: DashboardDto }>> => ipcRenderer.invoke('dashboards:add-tile', input),
    updateTile: (input: UpdateTileInput): Promise<DashboardsOutcome<{ tile: TileDto }>> => ipcRenderer.invoke('dashboards:update-tile', input),
    moveTile: (tileId: string, toIndex: number): Promise<DashboardsOutcome<object>> => ipcRenderer.invoke('dashboards:move-tile', { tileId, toIndex }),
    removeTile: (tileId: string): Promise<DashboardsOutcome<object>> => ipcRenderer.invoke('dashboards:remove-tile', tileId),
    /** One agent's components (or every kit agent's), valid or not. Reading runs nothing. */
    components: (agentId?: string): Promise<ComponentInfo[]> => ipcRenderer.invoke('dashboards:components', agentId),
    /** A cloud agent's components from its Cinna server (D6), with this profile's tiles of them; refusals are data. */
    cloudComponents: (agentId: string): Promise<CloudComponentsOutcome> => ipcRenderer.invoke('dashboards:cloud-components', agentId),
    /** Where an agent's components sit on this profile's dashboards. */
    placements: (agentId: string): Promise<ComponentPlacement[]> => ipcRenderer.invoke('dashboards:placements', agentId),
    /** A tile's cached data and state; runs nothing. */
    tileResult: (tileId: string): Promise<DashboardsOutcome<{ result: TileResultDto }>> => ipcRenderer.invoke('dashboards:tile-result', tileId),
    /** Recompute a tile if it is stale (`visible`) or always (`manual`); answers at once. */
    ensureFresh: (tileId: string, reason: DashboardRefreshReason): Promise<DashboardsOutcome<{ result: TileResultDto }>> =>
      ipcRenderer.invoke('dashboards:ensure-fresh', { tileId, reason }),
    /** Run a component once for a preview; never cached. */
    preview: (agentId: string, component: string, skill: string | null = null, params?: Record<string, unknown>): Promise<DashboardsOutcome<{ result: TileResultDto }>> =>
      ipcRenderer.invoke('dashboards:preview', { agentId, component, skill, params }),
    /** `cinna.call` from a component page: one of its own endpoints, run once, never cached. */
    call: (input: DashboardCallInput): Promise<DashboardCallOutcome> => ipcRenderer.invoke('dashboards:call', input),
    /** A tile's params from a native filter or `cinna.setParams`: validated, persisted, recomputed. */
    setParams: (input: SetTileParamsInput): Promise<DashboardsOutcome<{ tile: TileDto }>> => ipcRenderer.invoke('dashboards:set-params', input),
    /** The panel's chat for (dashboard, agent): the latest one, or a new one with `fresh`. */
    panelChat: (input: PanelChatInput): Promise<PanelChatOutcome> => ipcRenderer.invoke('dashboards:panel-chat', input),
    /** A component reference from a message, resolved against this machine's agents; reading runs nothing. */
    resolveReference: (input: ResolveReferenceInput): Promise<ResolveReferenceOutcome> =>
      ipcRenderer.invoke('dashboards:resolve-reference', input),
    /** These tiles are on screen; renewed every 20 s. */
    lease: (tileIds: string[]): Promise<DashboardsOutcome<object>> => ipcRenderer.invoke('dashboards:lease', tileIds),
    /** None (or none of these) is on screen any more: hidden, blurred or closed. */
    dropLease: (tileIds?: string[]): Promise<DashboardsOutcome<object>> => ipcRenderer.invoke('dashboards:drop-lease', tileIds),
    /** A frame URL for an html component; release the token on unmount. */
    openFrame: (target: DashboardFrameTarget): Promise<DashboardFrameOutcome> => ipcRenderer.invoke('dashboards:open-frame', target),
    releaseFrame: (token: string): Promise<boolean> => ipcRenderer.invoke('dashboards:release-frame', token),
    /** The ids an agent highlighted on this tile that it still holds; [] when none. */
    highlight: (tileId: string): Promise<string[]> => ipcRenderer.invoke('dashboards:highlight', tileId),
    /** The owner selected something on the tile: the agent's highlight is over. */
    clearHighlight: (tileId: string): Promise<boolean> => ipcRenderer.invoke('dashboards:clear-highlight', tileId),
    /** The tile's page sent `cinna/highlight-ready` (true), or loaded again and has not yet (false). */
    highlightReady: (tileId: string, ready = true): Promise<boolean> => ipcRenderer.invoke('dashboards:highlight-ready', tileId, ready),
    /** An agent set or cleared a tile's highlight (`ids: []`). */
    onTileHighlight: (handler: (payload: DashboardsTileHighlightPayload) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, payload: DashboardsTileHighlightPayload): void => handler(payload)
      ipcRenderer.on(DASHBOARDS_TILE_HIGHLIGHT_CHANNEL, listener)
      return () => ipcRenderer.off(DASHBOARDS_TILE_HIGHLIGHT_CHANNEL, listener)
    },
    /** A tile's data or refresh state changed in main. */
    onTileChanged: (handler: (payload: DashboardsTileChangedPayload) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, payload: DashboardsTileChangedPayload): void => handler(payload)
      ipcRenderer.on(DASHBOARDS_TILE_CHANGED_CHANNEL, listener)
      return () => ipcRenderer.off(DASHBOARDS_TILE_CHANGED_CHANNEL, listener)
    }
  },

  /**
   * Improvement Request: send a cloud bundle agent's conversation in a chat to
   * the bundle's publisher. The renderer names `{chatId, agentId}`; main finds
   * the core session itself. Every answer, refusals included, is data. See
   * `src/shared/improvementRequests.ts`.
   */
  improvementRequests: {
    /** The chat's agents whose cloud session can be sent; empty hides the action. */
    targets: (chatId: string): Promise<ImprovementTarget[]> => ipcRenderer.invoke('improvement:targets', chatId),
    /** core's pre-flight: recipient, message count, whether it can be sent. */
    context: (chatId: string, agentId: string): Promise<ImprovementOutcome<{ context: ImprovementContext }>> =>
      ipcRenderer.invoke('improvement:context', { chatId, agentId }),
    create: (input: ImprovementRequestInput): Promise<ImprovementOutcome<{ request: ImprovementRequestCreated }>> =>
      ipcRenderer.invoke('improvement:create', input)
  },

  /**
   * Sharing folder agents with a team: the Team library, and the four verbs on
   * a `Local/<slug>/` agent — Get, Update, Share changes, and Share with the
   * team. Only ids cross; main resolves every folder itself and mints any
   * token immediately before the git child that needs it. See
   * `src/shared/agentSharing.ts`.
   */
  sharing: {
    /** Every shared agent on this machine, without reaching the network. */
    statuses: (): Promise<SharingOutcome<AgentShareStatus[]>> =>
      ipcRenderer.invoke('sharing:statuses'),
    /** One agent's status; null when it is not shared. `fetch` reaches the network. */
    status: (agentId: string, fetch?: boolean): Promise<SharingOutcome<AgentShareStatus | null>> =>
      ipcRenderer.invoke('sharing:status', { agentId, fetch }),
    /** An AI summary of what would be shared, for the Share changes field. '' when none could be written. */
    draftMessage: (agentId: string): Promise<SharingOutcome<string>> =>
      ipcRenderer.invoke('sharing:draft-message', { agentId }),
    /** Record everything unshared under `message` and send it to the team. */
    shareChanges: (agentId: string, message: string): Promise<SharingOutcome<AgentShareResult>> =>
      ipcRenderer.invoke('sharing:share-changes', { agentId, message }),
    /** Bring in the team's changes when they apply cleanly; rescan. */
    update: (agentId: string): Promise<SharingOutcome<AgentShareResult>> =>
      ipcRenderer.invoke('sharing:update', { agentId }),
    /**
     * The two-button answer to `diverged_conflict`: this folder becomes the
     * team's version, and what was here is kept as `<slug>-mine` with a fresh
     * id and no team version. `agentId` in the result is the copy.
     */
    useTeamVersion: (agentId: string): Promise<SharingOutcome<AgentShareResult>> =>
      ipcRenderer.invoke('sharing:use-team-version', { agentId }),
    /**
     * Bring together: record this machine's loose edits, combine the team's
     * versions with this folder's, and answer the brief for the session's
     * chat. Nothing moves until this is called; a collision answers
     * `diverged_conflict` with the folder as it was.
     */
    beginAdoption: (agentId: string): Promise<SharingOutcome<AdoptionBeginResult>> =>
      ipcRenderer.invoke('sharing:begin-adoption', { agentId }),
    /** Record which chat the session runs in, for the "Open the session" link and for Finish's summary. */
    setAdoptionChat: (agentId: string, chatId: string): Promise<SharingOutcome<AgentShareResult>> =>
      ipcRenderer.invoke('sharing:adoption-chat', { agentId, chatId }),
    /** Finish: record what the session changed, with the agent's summary, and leave the session. Sends nothing. */
    finishAdoption: (agentId: string): Promise<SharingOutcome<AdoptionFinishResult>> =>
      ipcRenderer.invoke('sharing:finish-adoption', { agentId }),
    /** Discard: put the folder back as it was when the session began; this machine's own recorded changes stay. */
    discardAdoption: (agentId: string): Promise<SharingOutcome<AgentShareResult>> =>
      ipcRenderer.invoke('sharing:discard-adoption', { agentId }),
    /** Not now: remember the team version Bring together was declined for, so the chat banner waits for the next one. */
    dismissTeamChanges: (agentId: string): Promise<SharingOutcome<AgentShareResult>> =>
      ipcRenderer.invoke('sharing:dismiss-team-changes', { agentId }),
    /** Name and description from the manifest, for the Share with the team dialog. */
    shareWithTeamDraft: (agentId: string): Promise<SharingOutcome<ShareWithTeamDraft>> =>
      ipcRenderer.invoke('sharing:share-with-team-draft', { agentId }),
    /**
     * Create the agent in the active profile's team library, give the chosen
     * people access, and send this folder there.
     */
    shareWithTeam: (
      agentId: string,
      input: ShareWithTeamInput
    ): Promise<SharingOutcome<AgentShareResult>> =>
      ipcRenderer.invoke('sharing:share-with-team', { agentId, ...input }),
    /** Who has access to a shared agent; null when the active account cannot speak for its library entry. */
    people: (agentId: string): Promise<SharingOutcome<AgentPeopleDto | null>> =>
      ipcRenderer.invoke('sharing:people', { agentId }),
    /** Replace who has access with this whole list. */
    setPeople: (agentId: string, people: LibraryGrantInput[]): Promise<SharingOutcome<SetPeopleResult>> =>
      ipcRenderer.invoke('sharing:set-people', { agentId, people }),
    /** Who has access to a catalog skill, by its package uuid; null when the active account's listing does not carry it. */
    itemPeople: (itemUuid: string): Promise<SharingOutcome<AgentPeopleDto | null>> =>
      ipcRenderer.invoke('sharing:item-people', { itemUuid }),
    /** Replace who has access to a catalog skill with this whole list. */
    setItemPeople: (itemUuid: string, people: LibraryGrantInput[]): Promise<SharingOutcome<SetPeopleResult>> =>
      ipcRenderer.invoke('sharing:set-item-people', { itemUuid, people }),
    /** People on the active account's server, by name or email (two characters at least). */
    searchPeople: (query: string): Promise<SharingOutcome<PersonSearchResult[]>> =>
      ipcRenderer.invoke('sharing:search-people', { query }),
    /** This folder's versions, newest first, at most 30. */
    history: (agentId: string): Promise<SharingOutcome<AgentVersionDto[]>> =>
      ipcRenderer.invoke('sharing:history', { agentId }),
    /** Disconnect this folder from the team; optionally delete it from the team library first. */
    unshare: (agentId: string, deleteFromLibrary: boolean): Promise<SharingOutcome<AgentShareResult>> =>
      ipcRenderer.invoke('sharing:unshare', { agentId, deleteFromLibrary }),
    /** The active Cinna profile's team library; null for a profile that is not a Cinna one. */
    library: (refresh?: boolean): Promise<SharingOutcome<LibraryListingDto | null>> =>
      ipcRenderer.invoke('sharing:library', { refresh }),
    /** Get a library agent into `Local/<slug>/`. `agentId` in the result is the new row. */
    get: (repoId: string): Promise<SharingOutcome<AgentShareResult>> =>
      ipcRenderer.invoke('sharing:get', { repoId }),
    /** Fires when main learns the team library or a shared agent's state moved. */
    onChanged: (handler: () => void): (() => void) => {
      const listener = (): void => handler()
      ipcRenderer.on(SHARING_CHANGED_CHANNEL, listener)
      return () => ipcRenderer.off(SHARING_CHANGED_CHANNEL, listener)
    }
  },

  /**
   * The local engine — the `opencode` binary folder agents run on.
   *
   * There is nothing to start or stop here any more, and no address: since
   * phase 3 of the agent runtime plan a turn spawns its own child and speaks
   * the Agent Client Protocol to it over stdio, so the per-agent processes come
   * and go between turns and the only lasting question is whether this machine
   * has a binary at all. What crosses is the state Settings renders — a path as
   * text, never a handle.
   */
  engine: {
    /** `vaultAgentId`: the list of that agent's vault, which signs in by itself, instead of this computer's. */
    modelCatalog: (engine: import('../shared/engine').AgentEngine, vaultAgentId?: string): Promise<RuntimeModelCatalog> =>
      ipcRenderer.invoke('engine:model-catalog', engine, vaultAgentId),
    /**
     * Ask a CLI runtime for its models now: main opens a session with no
     * prompt and closes it. Resolves with the catalogue and a failure sentence
     * (null on success) — never rejects for a runtime that could not answer.
     */
    refreshModelCatalog: (engine: import('../shared/engine').AgentEngine): Promise<RuntimeModelCatalogRefresh> =>
      ipcRenderer.invoke('engine:refresh-model-catalog', engine),
    binary: (): Promise<EngineBinaryState> => ipcRenderer.invoke('engine:binary'),
    /**
     * Resolve one now, downloading and verifying the pinned build if this
     * machine has none. Resolves with the resulting state — including a failed
     * one — rather than rejecting, because a failure here is something the UI
     * renders, and a rejection would lose its code crossing the bridge.
     */
    resolve: (): Promise<EngineBinaryState> => ipcRenderer.invoke('engine:resolve'),
    /**
     * This machine's Default Runtime — what a folder agent that names no engine
     * of its own runs on, resolved in main from the setting and what is
     * installed. One value, so no surface has to do that sum itself.
     */
    defaultRuntime: (): Promise<DefaultEngineDto> => ipcRenderer.invoke('engine:default-runtime'),
    /** An engine's login was found gone (refused request, rejected verify); re-read what shows it. Returns an unsubscribe. */
    onLoginChanged: (handler: (payload: EngineLoginChangedPayload) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, payload: EngineLoginChangedPayload): void => handler(payload)
      ipcRenderer.on(ENGINE_LOGIN_CHANGED_CHANNEL, listener)
      return () => ipcRenderer.off(ENGINE_LOGIN_CHANGED_CHANNEL, listener)
    },
    /** Fires whenever that state changes. Returns an unsubscribe. */
    onState: (handler: (state: EngineBinaryState) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, state: EngineBinaryState): void => handler(state)
      ipcRenderer.on(ENGINE_BINARY_CHANNEL, listener)
      return () => ipcRenderer.off(ENGINE_BINARY_CHANNEL, listener)
    },
    /**
     * The **managed Codex CLI** — the pinned copy Cinna downloads and verifies,
     * or the explicit path from Settings. The same state shape as `binary`, a
     * path as text and never a handle. A copy already on disk reads `ready`
     * without anything being downloaded to find out.
     */
    codexBinary: (): Promise<EngineBinaryState> => ipcRenderer.invoke('engine:codex-binary'),
    /**
     * Install or re-check it now. Resolves with the resulting state — a failed
     * install included — rather than rejecting, for the reason `resolve` does.
     */
    resolveCodex: (): Promise<EngineBinaryState> => ipcRenderer.invoke('engine:codex-resolve'),
    /** Fires on every transition, download progress included. Returns an unsubscribe. */
    onCodexState: (handler: (state: EngineBinaryState) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, state: EngineBinaryState): void => handler(state)
      ipcRenderer.on(CODEX_BINARY_CHANNEL, listener)
      return () => ipcRenderer.off(CODEX_BINARY_CHANNEL, listener)
    },
    /**
     * The **pinned Claude Code CLI**, on the same terms as `codexBinary`: the
     * copy Cinna verifies (its own download, or the user's install when that is
     * exactly the pinned version), or the explicit path from Settings. A path
     * as text, never a handle; reading it downloads nothing.
     */
    claudeBinary: (): Promise<EngineBinaryState> => ipcRenderer.invoke('engine:claude-binary'),
    /** Install or re-check it now. Resolves with the state, a failed install included. */
    resolveClaude: (): Promise<EngineBinaryState> => ipcRenderer.invoke('engine:claude-resolve'),
    /** Fires on every transition, download progress included. Returns an unsubscribe. */
    onClaudeState: (handler: (state: EngineBinaryState) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, state: EngineBinaryState): void => handler(state)
      ipcRenderer.on(CLAUDE_BINARY_CHANNEL, listener)
      return () => ipcRenderer.off(CLAUDE_BINARY_CHANNEL, listener)
    },
    /**
     * The **pinned Antigravity ACP server**, on the same terms: the copy Cinna
     * downloads and verifies, or the explicit path from Settings. Its version is
     * never probed, so a configured path reports no version. Reading it
     * downloads nothing.
     */
    antigravityBinary: (): Promise<EngineBinaryState> => ipcRenderer.invoke('engine:antigravity-binary'),
    /** Install or re-check it now. Resolves with the state, a failed install included. */
    resolveAntigravity: (): Promise<EngineBinaryState> => ipcRenderer.invoke('engine:antigravity-resolve'),
    /** Fires on every transition, download progress included. Returns an unsubscribe. */
    onAntigravityState: (handler: (state: EngineBinaryState) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, state: EngineBinaryState): void => handler(state)
      ipcRenderer.on(ANTIGRAVITY_BINARY_CHANNEL, listener)
      return () => ipcRenderer.off(ANTIGRAVITY_BINARY_CHANNEL, listener)
    }
  },

  speech: {
    /** Whether voice input works here, and through which engine. Probed once in main. */
    status: (): Promise<SpeechStatus> => ipcRenderer.invoke('speech:status'),
    /** Main's relay availability changed: refetch `status()`. Returns an unsubscribe. */
    onStatusChanged: (handler: () => void): (() => void) => {
      const listener = (): void => handler()
      ipcRenderer.on(SPEECH_STATUS_CHANGED_CHANNEL, listener)
      return () => ipcRenderer.off(SPEECH_STATUS_CHANGED_CHANNEL, listener)
    },
    /** This month's dictation on the profile's Cinna server. Failures are data (`ok: false`). */
    relayUsage: (): Promise<SpeechRelayUsageResult> => ipcRenderer.invoke('speech:relay-usage'),
    /** A 16-bit PCM mono WAV → text. Failures are data (`success: false`, `code`). */
    transcribe: (request: TranscribeRequest): Promise<TranscribeResult> =>
      ipcRenderer.invoke('speech:transcribe', request),
    /**
     * Live dictation over a MessagePort: push 16 kHz mono 16-bit PCM while the
     * user speaks, then `stop`; `onEvent` gets the partial and final text and
     * exactly one terminal event (`stop`, or an `error` that is not
     * recoverable), after which the port is closed and the handle is inert.
     * Failures are events, never a throw.
     */
    stream: (options: SpeechStreamOptions, onEvent: (event: SpeechStreamEvent) => void): SpeechStreamHandle => {
      const channel = new MessageChannel()
      let ended = false
      let stopped = false
      const end = (): void => {
        ended = true
        channel.port1.onmessage = null
        channel.port1.close()
      }
      channel.port1.onmessage = (event) => {
        if (ended) return
        if (!isSpeechStreamEvent(event.data)) {
          console.warn('[preload] dropped off-contract speech event', event.data)
          return
        }
        const frame = event.data
        if (frame.type === 'stop' || (frame.type === 'error' && !frame.recoverable)) end()
        onEvent(frame)
      }
      const post = (command: SpeechStreamCommand): void => {
        if (!ended) channel.port1.postMessage(command)
      }
      ipcRenderer.postMessage('speech:stream', {
        locale: options?.locale,
        ...(options?.engine ? { engine: options.engine } : {}),
        ...(typeof options?.replaySeconds === 'number' ? { replaySeconds: options.replaySeconds } : {})
      }, [channel.port2])
      return {
        push: (pcm) => { if (!stopped) post({ type: 'audio', pcm }) },
        stop: () => {
          if (stopped) return
          stopped = true
          post({ type: 'stop' })
        },
        cancel: () => {
          if (ended) return
          post({ type: 'cancel' })
          end()
        }
      }
    }
  },

  tray: {
    /**
     * Push a PNG data URL (rendered in the renderer) as the menu-bar icon.
     * `template` marks a single-colour glyph that macOS tints to the menu bar.
     */
    setImage: (dataUrl: string, tooltip: string, template: boolean): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('tray:set-image', { dataUrl, tooltip, template }),
    /** From the tray popup: raise the main window and open a chat with this agent. */
    startChat: (agentId: string): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('tray:start-chat', { agentId }),
    /** From the tray popup: raise the main window and open this agent's status detail. */
    openStatusDetail: (agentId: string): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('tray:open-status', { agentId }),
    closePopup: (): Promise<{ success: boolean }> => ipcRenderer.invoke('tray:close-popup'),
    /**
     * Main-window listener for the tray popup's "Start Chat" action. Fires with
     * the agent id so the renderer can drive its `pendingAgentId` preselect flow.
     * Returns an unsubscribe function.
     */
    onFocusChat: (handler: (data: { agentId: string }) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, data: { agentId: string }): void =>
        handler(data)
      ipcRenderer.on('tray:focus-chat', listener)
      return () => ipcRenderer.off('tray:focus-chat', listener)
    },
    /** Main-window listener for the tray popup's "view details" action. */
    onFocusStatus: (handler: (data: { agentId: string }) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, data: { agentId: string }): void =>
        handler(data)
      ipcRenderer.on('tray:focus-status', listener)
      return () => ipcRenderer.off('tray:focus-status', listener)
    },
    /**
     * Main fires this after (re-)creating the Tray so the renderer can
     * re-push the canvas-rendered icon — otherwise a freshly-created tray
     * sits on the placeholder image until the next severity/theme change.
     */
    onRequestIcon: (handler: () => void): (() => void) => {
      const listener = (): void => handler()
      ipcRenderer.on('tray:request-icon', listener)
      return () => ipcRenderer.off('tray:request-icon', listener)
    }
  },

  /**
   * The experimental external controller API. `status` is main's side (no
   * token, ever); `onLink` hands over each loopback socket main relays, as a
   * wrapped MessagePort (a port cannot cross the context bridge itself).
   */
  externalController: {
    status: (): Promise<ExternalControllerStatus> => ipcRenderer.invoke('external-controller:status'),
    onLink: (handler: (meta: ExternalControllerLinkMeta, link: ExternalControllerLinkPort) => void): (() => void) => {
      const listener = (event: IpcRendererEvent, meta: ExternalControllerLinkMeta): void => {
        const port = event.ports[0]
        if (!port) return
        let closed = false
        const messageListeners = new Set<(message: Exclude<ExternalControllerLinkMessage, { kind: 'close' }>) => void>()
        const closeListeners = new Set<() => void>()
        const end = (): void => {
          if (closed) return
          closed = true
          port.onmessage = null
          port.close()
          for (const l of [...closeListeners]) l()
          closeListeners.clear()
          messageListeners.clear()
        }
        port.onmessage = (message) => {
          if (closed || !isExternalControllerLinkMessage(message.data)) return
          const data = message.data
          if (data.kind === 'close') { end(); return }
          for (const l of [...messageListeners]) l(data)
        }
        port.addEventListener('close', end)
        handler(meta, {
          send: (message) => {
            if (closed) return
            if (message.kind === 'close') {
              port.postMessage(message)
              end()
              return
            }
            port.postMessage(message)
          },
          onMessage: (l) => { messageListeners.add(l); return () => { messageListeners.delete(l) } },
          onClose: (l) => {
            if (closed) { l(); return () => {} }
            closeListeners.add(l)
            return () => { closeListeners.delete(l) }
          },
          close: () => {
            if (closed) return
            port.postMessage({ kind: 'close' })
            end()
          }
        })
      }
      ipcRenderer.on(EXTERNAL_CONTROLLER_LINK_CHANNEL, listener)
      // Tell main the renderer is listening (it refuses loopback sockets otherwise).
      void ipcRenderer.invoke('external-controller:ready', true).catch(() => {})
      return () => {
        ipcRenderer.off(EXTERNAL_CONTROLLER_LINK_CHANNEL, listener)
        void ipcRenderer.invoke('external-controller:ready', false).catch(() => {})
      }
    }
  },

  /** OS desktop notifications, which main shows on its own; the renderer only answers a click. */
  notifications: {
    /** The chat a click asked for before this renderer was mounted to hear it; null when none. Clears it. */
    takePendingOpenChat: (): Promise<NotificationOpenChat | null> =>
      ipcRenderer.invoke('notifications:take-pending-open-chat'),
    /**
     * Main-window listener: the user clicked a notification, and main has
     * raised the window. Open this chat. Returns an unsubscribe.
     */
    onOpenChat: (handler: (data: NotificationOpenChat) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, data: NotificationOpenChat): void => handler(data)
      ipcRenderer.on(NOTIFICATION_OPEN_CHAT_CHANNEL, listener)
      return () => ipcRenderer.off(NOTIFICATION_OPEN_CHAT_CHANNEL, listener)
    }
  },

  sync: {
    getState: (): Promise<SyncState> => ipcRenderer.invoke('sync:get-state'),
    init: (): Promise<SyncInitResult> => ipcRenderer.invoke('sync:init'),
    unlock: (req: SyncUnlockRequest): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('sync:unlock', req),
    lock: (): Promise<{ success: boolean }> => ipcRenderer.invoke('sync:lock'),
    syncNow: (): Promise<{ success: boolean }> => ipcRenderer.invoke('sync:sync-now'),
    addPassphrase: (passphrase: string): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('sync:add-passphrase', passphrase),
    pairingStart: (): Promise<PairingOffer> => ipcRenderer.invoke('sync:pairing-start'),
    pairingPoll: (code: string): Promise<PairingPollResult> =>
      ipcRenderer.invoke('sync:pairing-poll', code),
    /** Sealer: list the active profile's pending incoming pairing requests. */
    pairingInbox: (): Promise<IncomingPairing[]> => ipcRenderer.invoke('sync:pairing-inbox'),
    /** Sealer step 1: drive the handshake + verify the commitment for one row. */
    pairingBeginVerify: (id: string): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('sync:pairing-begin-verify', id),
    /** Sealer step 2: match the transcribed SAS, then seal + relay the UMK. */
    pairingConfirmVerify: (id: string, sas: string): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('sync:pairing-confirm-verify', id, sas),
    /** Sealer: abandon a verification begun but not confirmed. */
    pairingCancelVerify: (id: string): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('sync:pairing-cancel-verify', id),
    revokeDevice: (deviceId: string): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('sync:device-revoke', deviceId),
    /** Disconnect THIS device from online sync (revoke + local teardown; keeps
     *  the account + all other devices + all local data). `deviceRemoved` is
     *  false if the server-side revoke couldn't complete (offline). */
    disconnect: (): Promise<{ deviceRemoved: boolean }> => ipcRenderer.invoke('sync:disconnect'),
    /** Undo a prior disconnect on this device. */
    reconnect: (): Promise<{ success: boolean }> => ipcRenderer.invoke('sync:reconnect'),
    /** Subscribe to engine status/state/needs-unlock/quota events. */
    onEvent: (handler: (event: SyncEvent) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, event: SyncEvent): void => handler(event)
      ipcRenderer.on('sync:event', listener)
      return () => ipcRenderer.off('sync:event', listener)
    }
  }
}

export type API = typeof api

if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('api', api)
  } catch (error) {
    console.error(error)
  }
} else {
  // @ts-ignore
  window.api = api
}
