import { createLogger, setLogValueRedactor } from '../logger/logger'
import { redactCredentialValues } from '../security/serviceCredentialRedaction'
import { installCredentialReadiness } from '../services/localAgents/scannerService'
import { installCommandCredentialPreparation } from '../services/localAgents/commandService'
/** Shared runtime composition. Desktop calls this in process; the Phase 0
 * Node spike exercises the same boot without importing any desktop transport.
 */
import { serviceCredentialService } from '../services/serviceCredentials/service'
import { credentialsLockService } from '../services/credentialsLock/credentialsLockService'
import { credentialsSealing } from '../services/credentialsLock/sealing'
import { autoProtect } from '../services/credentialsLock/autoProtect'
import { runtimeHost } from '../host/runtimeHost'
import { stopPeriodicSync } from '../agents/remote-sync'
import { liveSessionsService } from '../services/liveSessionsService'
import { libraryService } from '../services/libraryService'
import { stopAccountConfigPeriodicSync } from '../services/account-config-sync'
import { initDatabase } from '../db/client'
import { getCurrentUserId, initSession } from '../auth/session'
import { userActivation } from '../auth/activation'
import { onCinnaTokensCleared } from '../auth/cinna-tokens'
import { getProfileScopeUserId, getSettingsScopeUserId } from '../auth/scope'
import { taskRuntimeService } from '../services/taskRuntimeService'
import { interruptedTurnService } from '../services/interruptedTurnService'
import { installCapabilityDiscovery } from '../services/capabilityDiscovery'
import { registerRecoverer, remoteTurnRecoveryService } from '../services/remoteTurnRecoveryService'
import { a2aTurnRecoverer, managedTurnRecoverer, acpProcessPool, shutdownEngineLogins, agentCommandWorkspace, installClaudeAuthFollow } from '../agents/drivers'
import { installUserCommandWorkspace, userCommandService } from '../services/userCommands'
import { installFolderMovedListener, localAgentService } from '../services/localAgents/localAgentService'
import { catalogSkillService } from '../services/catalogSkillService'
import { skillPublishService } from '../services/skillPublishService'
import { marketplaceSkillService } from '../services/marketplaceSkillService'
import { marketplacePluginService } from '../services/marketplacePluginService'
import { pinnedSkillAutoFetch } from '../services/pinnedSkillAutoFetch'
import { a2aStreamingService } from '../services/a2aStreamingService'
import { localScheduleScheduler } from '../services/localScheduleScheduler'
import { handoverScheduler } from '../services/handoverScheduler'
import { taskSyncScheduler } from '../services/taskSyncScheduler'
import { taskDispatchService } from '../services/taskDispatchService'
import { toolInstallService } from '../services/localAgents/toolInstallService'
import { aiSourceDetectionService } from '../services/localAgents/aiSourceDetectionService'
import { watcherService } from '../services/localAgents/watcherService'
import { conductorBridge } from '../services/conductorBridge'
import { artifactService } from '../services/artifacts/artifactService'
import { messagesSupport, onMessagesSupportChanged } from '../services/messages/messageService'
import { followActiveProfileMessages, messageSync } from '../services/messages/messageInbox'
import { draftFollowUp } from '../services/messages/draftFollowUpService'
import { onPublishedEvent } from '../host/events'
import { MESSAGES_DRAFT_CHANGED_CHANNEL, type MessageDraftChangedPayload } from '../../shared/messages'
import { dashboardRefreshService } from '../services/dashboards/dashboardRefreshService'
import { coreEvents } from '../services/dashboards/remote/coreEvents'
import { cloudFrames } from '../services/dashboards/remote/cloudFrames'
import { capabilityService } from '../services/capabilityService'
import { onRunClosed } from '../services/runExecutionState'
import { onScheduleRunCompleted } from '../services/localScheduleEvents'
import { mcpManager } from '../mcp/manager'
import { installAgentReadiness } from './agentReadiness'
import { installBackgroundWorkWatch } from '../services/agentBackgroundWork'
import { chatModeService } from '../services/chatModeService'
import { shutdownOpencodeBootstraps } from '../agents/drivers/acp/acpLaunchers'
import { installCloudUpdateFollow } from '../agents/cloudUpdateFollow'
import { installAddonPolicyFollow } from '../services/addonDirectory/policyFollow'
import { installScaffoldPrewarm } from '../services/localAgents/scaffoldService'
import { prewarm, prewarmState, uvPrewarm } from '../services/localAgents/uvPrewarm'
import { agentsHomeService } from '../services/localAgents/agentsHomeService'
import { agentRepo, installAgentsRemovedListener } from '../db/agents'
import { vaultService } from '../vault/vaultService'
import { prepareReposFile, removeReposFiles } from '../services/pluginNeeds/reposFile'
import { githubAuthService, setGithubGhMissingHook, setGithubSignedInHook } from '../services/github/githubAuthService'
import { homedir } from 'node:os'
import { managedGh } from '../shell/managedGh'
import { getShellEnv, which } from '../shell/env'
import { githubHolderOf, githubLoopbackRoutes } from '../services/github/githubLoopback'
import { githubIdentityDir, prepareGithubGitConfig } from '../services/skillRuntime'
import { writeGithubIdentity } from '../shell/githubGitConfig'
import { userRepo } from '../db/users'
import { turnLock } from '../services/localAgents/turnLock'
import { activatedProfileUserId, installActivatedCheck } from '../auth/activatedProfile'

/**
 * Whether this computer has local agents to pre-warm uv and Python for: an
 * agents folder is registered and holds at least one folder agent. Read-only;
 * creates nothing.
 */
function hasLocalAgents(userId: string): boolean {
  if (agentsHomeService.rootPaths(userId).length === 0) return false
  return agentRepo.listFolder(userId).length > 0
}

export function initializeHubCore(openDatabase?: Parameters<typeof initDatabase>[0]): void {
  setLogValueRedactor(redactCredentialValues)
  initDatabase(openDatabase)
  // Which agents are in a vault, before any channel can ask; and the vault
  // backend's state events (the backend itself is the composition root's).
  vaultService.init()
  initSession()
  // Packaged: guest images an update left behind (every unlock boots the pinned one).
  void vaultService.pruneGuestImages(getSettingsScopeUserId())
  // Notes and Dashboards nobody has turned on or off yet: decided once, from
  // whether any profile holds a note or a dashboard, before the first window
  // reads its settings and before the dashboard warm-up asks. A failure stays
  // undecided (off) and the next read retries.
  capabilityService.resolveUnset()
  // Every runtime is a chat mode (Claude Code, Codex, Antigravity, OpenCode).
  // Chat modes live in the Default scope; `chatmode:list` makes them too.
  try {
    chatModeService.ensureRuntimeModes(getSettingsScopeUserId())
  } catch (err) {
    createLogger('chatmode').warn('could not create the runtime modes at startup', { error: err instanceof Error ? err.message : String(err) })
  }
  // Which sessions work right now; leaving a profile forgets what was held for it.
  liveSessionsService.start()
  userActivation.onProfileClosing(() => liveSessionsService.reset())
  installCommandCredentialPreparation(id => serviceCredentialService.prepare(id))
  serviceCredentialService.installUnlockCheck((userId) => userActivation.isUnlocked(userId))
  // A refused refresh clears the profile's tokens mid-session: its account stops being eligible now,
  // so its credentials are withdrawn and its slots read as held, as they would after a restart.
  onCinnaTokensCleared(() => { void serviceCredentialService.refreshAccounts() })
  // GitHub (OpenCinna) sign-in: folder agents are shared by every profile, so an agent's loopback
  // request works for the profile of what holds the agent now — the profile a chat's turn runs
  // for, or the one that started a kit command or owns a schedule — and only for a hold that
  // recorded none, the profile active now. A switch of profile mid-turn therefore never hands the
  // turn the new profile's account, and holds working for different profiles at once get nothing
  // (`githubHolderOf`). Runs the app starts on the user's behalf record the activated profile
  // (`activatedProfileUserId`, none before activation). A profile that is not
  // activated, gone, or password protected and not unlocked this session serves no token (the
  // eligible-account rule).
  installActivatedCheck(() => userActivation.isActivated())
  githubAuthService.installProfileAccess({
    agentHolder: (agentId) => githubHolderOf(turnLock.sharedOrigins(agentId), activatedProfileUserId),
    available: (userId) => {
      const user = userRepo.get(userId)
      if (!user) return false
      if (userActivation.isActivated() && userId === getProfileScopeUserId()) return true
      return !user.passwordHash || userActivation.isUnlocked(userId)
    },
    // A profile that exists but cannot serve is locked; one that is gone answers as no profile.
    exists: (userId) => !!userRepo.get(userId)
  })
  // The commit identity a kit agent's git gets (G7b, `githubGitConfig.ts`): the profile's
  // `.identity` file follows its sign-in live (the engine process launched before the sign-in keeps
  // its env and reads the file), and each prepare names the profile the agent is held for now.
  githubAuthService.setOnIdentity((userId, identity) => writeGithubIdentity(githubIdentityDir(), userId, identity))
  githubAuthService.clearStaleIdentities(userRepo.list().map((user) => user.id))
  serviceCredentialService.installGithubIdentityProfile(async (agentId) => {
    const holder = githubAuthService.holderOf(agentId)
    if (!holder || !('userId' in holder)) return null
    await githubAuthService.syncIdentity(holder.userId)
    // HOME and XDG_CONFIG_HOME from main's own view (the login shell's env), not a launch env's,
    // so the profile's one file reads the same for every engine.
    const shell = await getShellEnv().catch(() => process.env)
    prepareGithubGitConfig(holder.userId, { HOME: shell.HOME || homedir(), XDG_CONFIG_HOME: shell.XDG_CONFIG_HOME })
    return holder.userId
  })
  // The repositories a kit agent's plugins need, for its `cinna_repos.py`, as that same profile sees them.
  serviceCredentialService.installPluginRepos(prepareReposFile)
  // Its files go when the agent's row does (delete, root removal, a folder gone from disk).
  installAgentsRemovedListener((ids) => ids.forEach(removeReposFiles))
  // Its loopback routes ride the credential token endpoint (same listener, bearer and held rule).
  for (const [path, handle] of Object.entries(githubLoopbackRoutes(githubAuthService))) serviceCredentialService.registerTokenRoute(path, handle)
  // Credentials Lock: a locked agent's scripts read its credentials from this broker route (same
  // listener, bearer and held rule), and quitting locks every agent and removes its scratch files.
  serviceCredentialService.registerTokenRoute('/credentials/all', serviceCredentialService.brokerRoute)
  runtimeHost.onShutdown(() => credentialsLockService.lockAll('quit'))
  // Round 2 auto-protection: what lands in a locked kit agent's `credentials/.env` for a declared
  // slot moves under the lock once the file holds still (the watcher's credentials hook).
  autoProtect.start(watcherService)
  runtimeHost.onShutdown(() => autoProtect.stop())
  // Phase 2: the vault helper's own system-lock event (screen lock, sleep, user switch, logout)
  // locks every agent too, so a renderer or main listener that missed it cannot keep one open.
  credentialsSealing.onSystemLocked((why) => credentialsLockService.lockAll(why))
  // The managed gh (G5): a completed sign-in starts its background install when the user's PATH
  // has no gh of its own; a gh wrapper call that found no gh starts it outright (the wrapper's PATH
  // is the authority) and is told whether an install is running, so it says "still installing"
  // only then. Nothing waits on the install itself.
  setGithubSignedInHook(() => {
    void which('gh').then((found) => { if (!found) void managedGh.ensureInstalled() })
  })
  setGithubGhMissingHook(async () => {
    void managedGh.ensureInstalled()
    return managedGh.installing()
  })
  taskRuntimeService.recover()
  registerRecoverer('a2a', a2aTurnRecoverer)
  registerRecoverer('managed', managedTurnRecoverer)
  interruptedTurnService.finalizeLeftovers()
  // Capability proposals the last app was installing are failed; waiting sign-ins follow credential changes.
  installCapabilityDiscovery()
  // A dispatched run Cinna quit under: flag its task and pause its queue,
  // before any profile activates and the dispatcher starts waking.
  taskDispatchService.recoverInterrupted()
  userActivation.onProfileReady((userId) => { void remoteTurnRecoveryService.resume(userId) })
  // Whether this profile's instance keeps artifacts, read now rather than when
  // a window first asks: an agent's session offers `artifacts_publish` from it.
  userActivation.onProfileReady(() => { void artifactService.support() })
  // The same for user messages: an agent's session offers `messages_send` from it, and
  // the Inbox follows the profile's messages while its core carries them (part B).
  userActivation.onProfileReady(() => { void messagesSupport.support().then(() => followActiveProfileMessages(), () => {}) })
  onMessagesSupportChanged((profileId) => {
    if (userActivation.isActivated() && getProfileScopeUserId() === profileId) messageSync.follow(profileId)
  })
  userActivation.onProfileClosing(() => messageSync.stop())
  // Step 2: a draft decided (sent, declined, expired) in a cloud agent's session that a chat here is
  // bound to: core's `[Cinna]` row and the agent's answer to it are collected into that chat.
  onPublishedEvent(MESSAGES_DRAFT_CHANGED_CHANNEL, (payload) => {
    const changed = payload as Partial<MessageDraftChangedPayload> | null
    if (!changed || typeof changed.profileId !== 'string' || typeof changed.draftId !== 'string') return
    void draftFollowUp.handle({ profileId: changed.profileId, draftId: changed.draftId, sessionId: changed.sessionId ?? null, status: changed.status ?? null })
  })
  // Leaving a profile stops its dashboards' runs and forgets which tiles were on screen.
  userActivation.onProfileClosing(() => { void dashboardRefreshService.cancelAll() })
  // Core's events for cloud tiles (D6.7): matched to the active profile's tiles by block id; the socket closes with the profile.
  coreEvents.setHandlers({
    tileUpdated: (userId, blockId) => {
      if (userActivation.isActivated() && getProfileScopeUserId() === userId) void dashboardRefreshService.cloudTileUpdated(userId, blockId).catch(() => {})
    },
    tileHighlight: (userId, blockId, ids) => {
      if (userActivation.isActivated() && getProfileScopeUserId() === userId) dashboardRefreshService.cloudTileHighlight(userId, blockId, ids)
    },
    connected: (userId) => {
      if (userActivation.isActivated() && getProfileScopeUserId() === userId) {
        dashboardRefreshService.cloudConnected(userId)
        // Events sent while the socket was down are lost: one delta.
        void messageSync.refresh(userId)
      }
    },
    userMessageReceived: (userId) => {
      if (userActivation.isActivated() && getProfileScopeUserId() === userId) void messageSync.received(userId)
    },
    // Deletions are not in deltas: the full list.
    userMessageUpdated: (userId) => {
      if (userActivation.isActivated() && getProfileScopeUserId() === userId) void messageSync.updated(userId)
    },
    // Step 2: a draft was created or changed: the pending list, the Inbox and the chat's card.
    userMessageDraftChanged: (userId, meta) => {
      if (userActivation.isActivated() && getProfileScopeUserId() === userId) void messageSync.draftChanged(userId, meta)
    }
  })
  userActivation.onProfileClosing(() => {
    coreEvents.closeAll()
    // Frame caps minted for the profile's cloud tiles (D6.3) are forgotten with it.
    cloudFrames.reset()
  })
  // A turn of an agent ended: its on-screen tiles that ask for it re-run (README D3).
  onRunClosed((_chatId, agentId) => {
    if (agentId && userActivation.isActivated()) dashboardRefreshService.afterTurn(getProfileScopeUserId(), agentId)
  })
  // A schedule's run completed: the active profile's tiles it feeds re-read what it wrote (README D4).
  onScheduleRunCompleted(({ userId, agentId, name }) => {
    if (userActivation.isActivated() && getProfileScopeUserId() === userId) dashboardRefreshService.scheduleRan(userId, agentId, name)
  })
  remoteTurnRecoveryService.onRetryDue((userId) => {
    if (userActivation.isActivated() && getCurrentUserId() === userId) void remoteTurnRecoveryService.resume(userId)
  })
  localAgentService.configure(getSettingsScopeUserId)
  // Credentials, account syncs, chat-mode edits and profile switches move what an agent's
  // resolvedRuntime (its credential, the Default runtime, a runtime conflict) is resolved against.
  // Core, not the IPC handlers: a sync on its timer has no handler. Re-scans only when it moved.
  localAgentService.installRuntimeInputsFollow(getSettingsScopeUserId)
  userActivation.onProfileReady(() => localAgentService.runtimeInputsMayHaveMoved(getSettingsScopeUserId()))
  // Leaving a profile forgets what its agents were resolved under, so the next profile's ready re-resolves them.
  userActivation.onProfileClosing(() => localAgentService.runtimeInputsClosed())
  // A kit agent's folder moved: its warm process may sit in the old path, and the
  // Claude spec key does not include the cwd. `retire` lets a running turn finish.
  installFolderMovedListener((agentId) => acpProcessPool.retire(agentId))
  // Claude's auth mode, credential or key changed: idle Claude processes on the old one stop.
  installClaudeAuthFollow()
  installCredentialReadiness(path => serviceCredentialService.metadataForPath(path))
  installAgentReadiness()
  // The composer's "Sending stops this agent’s background work" follows that work.
  installBackgroundWorkWatch()
  // A message's Run resolves the agent's folder where a turn's folder view is built.
  installUserCommandWorkspace(agentCommandWorkspace)
  // Commands run from messages died with the last app; so do their logs.
  userCommandService.sweep()
  // A listing that names a newer version of an installed cloud agent syncs the remote agents once.
  installCloudUpdateFollow()
  // The admin turned local servers off: a directory's and a plugin's running ones stop (never deleted).
  installAddonPolicyFollow()
  // Cached catalog revisions and marketplace snapshots no agent pins: once per start, off the boot
  // path but in one synchronous run before any profile can activate, so no turn or schedule holds a path into it.
  // Pinned skills not on this computer are fetched in the background once a profile is ready (no
  // profile is active yet at this point, and nothing is tried without a Cinna account), and again on
  // renewed credentials: the tried set is forgotten and pins whose download failed are retried too,
  // since a lapsed sign-in is what a renewed session fixes. A turn fetches a missing pin only once.
  setImmediate(() => {
    catalogSkillService.collectGarbage()
    marketplaceSkillService.collectGarbage()
    marketplacePluginService.collectGarbage()
    // A crash mid Get Version N / Edit skill can leave a skill's folder set aside under a dot-name.
    skillPublishService.recoverLeftovers()
  })
  userActivation.onProfileReady(() => { pinnedSkillAutoFetch.retryAllMissing() })
  // The Welcome step waits a few hundred milliseconds at most for which AI sources this machine
  // has; the runtime facts (desktop apps, binaries on disk, PATH) start here so its ask joins work
  // already done. Cheap facts only, no login probe and no Ollama socket on the boot path.
  userActivation.onProfileReady(() => { aiSourceDetectionService.prime() })
  // The managed uv and the template's Python, so a kit agent's first `uv run` does not wait on a
  // download: when an agent is scaffolded, and once a profile with local agents is ready (off the
  // boot path; skipped silently with no agents folder or no agents in it, and once Python is in).
  installScaffoldPrewarm((agentDir) => { void prewarm(agentDir) })
  userActivation.onProfileReady(() => {
    setImmediate(() => {
      try {
        if (prewarmState().python !== 'ready' && hasLocalAgents(getSettingsScopeUserId())) void prewarm()
      } catch (err) {
        createLogger('uv-prewarm').warn('could not check for local agents to pre-warm', { error: err instanceof Error ? err.message : String(err) })
      }
      // Tiles whose component says `on_app_start`, one at a time, off the boot path
      // (README D4); a profile close or quit cancels it. `CINNA_DASHBOARD_WARMUP=off` skips it.
      if (userActivation.isActivated()) void dashboardRefreshService.warmUp(getProfileScopeUserId()).catch(() => {})
    })
  })
}

export { runExecutionService } from '../services/runExecutionService'
export { liveRunHub } from '../services/liveRunHub'
export { inboxService } from '../services/inboxService'
export { taskRuntimeService, userActivation }

/** Persist partial turns and signal every owned process before the first await.
 * Electron does not await will-quit; Node hosts may await process exit before
 * closing their database. Detaching a viewer must never call this function.
 */
export async function shutdownHubCore(reason = 'Execution stopped when the app closed. Review the conversation before resuming.'): Promise<void> {
  // First: a dispatched turn ending under the shutdown must not be settled
  // as a Stop; its in-flight row is the next boot's to flag.
  taskDispatchService.shutdown()
  serviceCredentialService.retire()
  stopPeriodicSync()
  stopAccountConfigPeriodicSync()
  libraryService.stop()
  a2aStreamingService.saveInFlight()
  localScheduleScheduler.stop()
  handoverScheduler.stop()
  taskRuntimeService.interruptAll(reason)
  taskSyncScheduler.stop()
  const processes = acpProcessPool.shutdown()
  // Commands the user ran from messages: every group is signalled now, killed after a grace.
  const userCommands = userCommandService.shutdown()
  const conductor = conductorBridge.shutdown()
  // Dashboard endpoints and refresh commands run in their own process groups: killed now.
  const dashboards = dashboardRefreshService.cancelAll()
  // Core's socket for cloud tiles (D6.7) closes with the app.
  coreEvents.closeAll()
  // The credential token endpoint's loopback listener ends with the app, its bearers with it.
  const credentialTokens = serviceCredentialService.closeTokenServer()
  // A login waiting on a browser sign-in holds a loopback port; it ends with the app.
  const logins = shutdownEngineLogins()
  // Cinna's OpenCode database is created by an engine outside the pool; it ends with the app too.
  const bootstraps = shutdownOpencodeBootstraps()
  toolInstallService.shutdown()
  // A `uv python install` the pre-warm started dies with the app.
  uvPrewarm.shutdown()
  watcherService.stopAll()
  // After `saveInFlight` above: each unlocked vault's queued journal writes
  // (those turns' rows, which exist nowhere else) are delivered first, for at
  // most 3 s, then the helper (or the fake's vaultd processes) stops every
  // vault. The desktop entry holds the quit while that drain runs.
  const vaults = vaultService.shutdown()
  await Promise.all([vaults, processes, userCommands, conductor, dashboards, credentialTokens, logins, bootstraps, mcpManager.disconnectAll()])
}
