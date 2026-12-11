import { registerServiceCredentialHandlers } from './service_credentials.ipc'
import { registerAppHandlers } from './app.ipc'
import { registerChatHandlers } from './chat.ipc'
import { registerProviderHandlers } from './provider.ipc'
import { registerMcpHandlers } from './mcp.ipc'
import { registerLlmHandlers } from './llm.ipc'
import { registerRunHandlers } from './run.ipc'
import { registerSessionActivityHandlers } from './session_activity.ipc'
import { registerUserCommandHandlers } from './user_commands.ipc'
import { registerLiveSessionsHandlers } from './live_sessions.ipc'
import { registerSessionTelemetryHandlers } from './session_telemetry.ipc'
import { registerChatModeHandlers } from './chatmode.ipc'
import { registerAgentHandlers } from './agent.ipc'
import { registerAgentStatusHandlers } from './agent_status.ipc'
import { registerAuthHandlers } from './auth.ipc'
import { registerLoggerHandlers } from './logger.ipc'
import { registerUpdaterHandlers } from './updater.ipc'
import { registerFilesHandlers } from './files.ipc'
import { registerJobHandlers } from './job.ipc'
import { registerNoteHandlers } from './note.ipc'
import { registerTaskHandlers } from './task.ipc'
import { registerTaskDispatchHandlers } from './taskDispatch.ipc'
import { registerAgentSessionHandlers } from './agent_sessions.ipc'
import { registerLocalScheduleHandlers } from './localSchedule.ipc'
import { registerCinnaHandlers } from './cinna.ipc'
import { registerCatalogHandlers } from './catalog.ipc'
import { registerSettingsHandlers } from './settings.ipc'
import { registerTrayHandlers } from './tray.ipc'
import { registerExternalControllerHandlers } from './external_controller.ipc'
import { registerNotificationHandlers } from './notifications.ipc'
import { registerSpeechHandlers } from './speech.ipc'
import { registerSyncHandlers } from './sync.ipc'
import { registerLocalToolsHandlers } from './local_tools.ipc'
import { registerLocalAgentHandlers } from './local_agent.ipc'
import { registerAgentFileHandlers } from './agent_files.ipc'
import { registerArtifactHandlers } from './artifacts.ipc'
import { registerMessageHandlers } from './messages.ipc'
import { registerImprovementRequestHandlers } from './improvementRequests.ipc'
import { registerHtmlPreviewHandlers } from './html_preview.ipc'
import { registerAgentDetailsHandlers } from './agent_details.ipc'
import { registerDashboardHandlers } from './dashboards.ipc'
import { registerEngineHandlers } from './engine.ipc'
import { registerConnectHandlers } from './connect.ipc'
import { registerSkillLinkHandlers } from './skillLink.ipc'
import { registerPathMentionHandlers } from './path_mention.ipc'
import { registerLocalDevHandlers } from './localdev.ipc'
import { registerSharingHandlers } from './sharing.ipc'
import { registerCatalogSkillHandlers } from './catalogSkills.ipc'
import { registerPluginNeedsHandlers } from './pluginNeeds.ipc'
import { registerMarketplaceSkillHandlers } from './marketplaceSkills.ipc'
import { registerAddonHandlers } from './addons.ipc'
import { registerCapabilityDiscoveryHandlers } from './capabilityDiscovery.ipc'
import { registerSkillPublishHandlers } from './skillPublish.ipc'
import { registerBrandThemeHandlers } from './brandTheme.ipc'
import { registerVaultHandlers } from './vault.ipc'
import { registerCredentialsLockHandlers } from './credentials_lock.ipc'
import { registerGithubHandlers } from './github.ipc'

export function registerAllIpcHandlers(): void {
  registerLoggerHandlers()
  registerAppHandlers()
  registerAuthHandlers()
  // The active profile's server brand, asked for before a window's first paint.
  registerBrandThemeHandlers()
  registerChatHandlers()
  registerProviderHandlers()
  registerMcpHandlers()
  registerLlmHandlers()
  // The one send channel, plus the two it replaced (kept as forwards for one phase).
  registerRunHandlers()
  // What a chat's agent session runs beside its turns: subagents, background work.
  registerSessionActivityHandlers()
  // Commands the user runs from a message, in the agent's folder.
  registerUserCommandHandlers()
  registerSessionTelemetryHandlers()
  // Which sessions work right now, for the external controller.
  registerLiveSessionsHandlers()
  registerChatModeHandlers()
  registerAgentHandlers()
  registerAgentStatusHandlers()
  registerUpdaterHandlers()
  registerFilesHandlers()
  registerJobHandlers()
  registerNoteHandlers()
  // Tasks, and the inbox that is a view over them.
  registerTaskHandlers()
  // An agent's task queue: run mode, pause, Run next.
  registerTaskDispatchHandlers()
  // Which agents already run a session, for the warning before starting one more.
  registerAgentSessionHandlers()
  registerLocalScheduleHandlers()
  registerCinnaHandlers()
  registerCatalogHandlers()
  registerSettingsHandlers()
  registerTrayHandlers()
  // The experimental external controller API: main's status (serial on/off, loopback port).
  registerExternalControllerHandlers()
  registerNotificationHandlers()
  // Voice input in the composer: speech-to-text on this machine.
  registerSpeechHandlers()
  registerSyncHandlers()
  registerLocalToolsHandlers()
  registerLocalAgentHandlers()
  // Team sharing of folder agents: Get, Update, Share changes, the team library.
  registerSharingHandlers()
  // Catalog skills pinned in folder agents: add, update, remove, fetch.
  registerCatalogSkillHandlers()
  // Marketplace skills pinned in folder agents: discover, add, update, remove, fetch, status.
  registerMarketplaceSkillHandlers()
  // The addon directory of a folder agent: one list and one Add / Remove over every source.
  registerAddonHandlers()
  // What an agent's plugins need besides credentials: MCP servers and repositories.
  registerPluginNeedsHandlers()
  // Capability discovery: an agent's proposals in a chat, their actions, building mode, trusted sources.
  registerCapabilityDiscoveryHandlers()
  registerSkillPublishHandlers()
  registerServiceCredentialHandlers()
  // Agent Vault: availability, state, unlock/lock and the gated settings.
  registerVaultHandlers()
  // Credentials Lock: status, the setting, Lock now and Unlock.
  registerCredentialsLockHandlers()
  // GitHub (OpenCinna) sign-in for the active profile, and the composer's GitHub rows.
  registerGithubHandlers()
  registerAgentFileHandlers()
  // Artifacts: publish a file or folder from an agent's folder to cinna-core, and share it.
  registerArtifactHandlers()
  registerMessageHandlers()
  // Improvement Request: send a cloud bundle agent's conversation to its publisher.
  registerImprovementRequestHandlers()
  registerHtmlPreviewHandlers()
  // An agent's Details page: core's answer or a folder agent's own file, the HTML in a det- frame.
  registerAgentDetailsHandlers()
  registerDashboardHandlers()
  registerEngineHandlers()
  registerConnectHandlers()
  // Skill links: the buffered `cinna://skill` deep link and the composer offer's resolve.
  registerSkillLinkHandlers()
  // "Mention in Cinna": Finder paths waiting for the composer, and the Quick Action.
  registerPathMentionHandlers()
  registerLocalDevHandlers()
}
