import { getDevelopmentSessionContext, prepareDevelopmentSession } from '../localdev/developmentSessionService'
import { developmentRuntimeBlocker } from '../agents/drivers'
import type { DevelopmentContext } from '../../shared/developmentSession'
import { userActivation } from '../auth/activation'
import { getProfileScopeUserId } from '../auth/scope'
import { localDevService } from '../localdev/localDevService'
import { toolchain } from '../localdev/toolchain'
import type { LocalDevState } from '../../shared/localDevState'
import { ipcHandle } from './_wrap'
import { checkCinnaCliUpdate, updateCinnaCli } from '../localdev/cliUpdateService'
import { syncOverviewService } from '../localdev/syncOverviewService'
import type { SyncOverview } from '../../shared/syncOverview'

/**
 * Active-profile local development and shared desktop tool inspection.
 *
 * Every verb resolves the **active** profile itself rather than taking a
 * `userId` from the renderer. The reconciler mints account setup tokens with
 * that profile's OAuth bearer and writes into that profile's agents home, so a
 * renderer-supplied id would be a confused deputy — the same rule
 * `authService.reauthCinna` follows.
 *
 * Nothing here throws for an ordinary failure. A refused install, a rejected
 * token and a missing role all come back as {@link LocalDevState}, because a
 * thrown `DomainError`'s code does not survive the IPC boundary and every one
 * of these is something the UI renders rather than something it catches.
 */
export function registerLocalDevHandlers(): void {
  ipcHandle('localdev:session-context', async (_event, fresh?: boolean): Promise<DevelopmentContext> => {
    userActivation.requireActivated()
    return getDevelopmentSessionContext(developmentRuntimeBlocker, fresh === true)
  })
  ipcHandle('localdev:prepare-session', async (_event, expected: Pick<DevelopmentContext, 'profileId' | 'workspacePath' | 'serverUrl' | 'runtime' | 'complexity'>) => {
    userActivation.requireActivated()
    if (!expected || typeof expected.profileId !== 'string' || typeof expected.workspacePath !== 'string' || typeof expected.serverUrl !== 'string' || typeof expected.runtime?.launcher !== 'string') throw new Error('Reopen Local Development before sending.')
    return prepareDevelopmentSession(expected)
  })

  /**
   * Readiness is available before `requireActivated()`, deliberately.
   *
   * It is read from a mount effect that runs during onboarding — before any
   * account exists — and what it returns then is `{ phase: 'idle' }`, a
   * process-global constant. Gating it would trade nothing for a first-run
   * screen that has to handle a rejection to learn there is nothing to show.
   * Every channel that *acts* is gated.
   */
  ipcHandle('localdev:get-state', async (): Promise<LocalDevState> => localDevService.getState())
  // Installed desktop tools belong to the machine, even without an active account.
  ipcHandle('localdev:get-managed-cli', async () => toolchain.installedCli())
  ipcHandle('localdev:check-cli-update', async () => {
    userActivation.requireActivated()
    return checkCinnaCliUpdate()
  })
  ipcHandle('localdev:update-cli', async () => {
    userActivation.requireActivated()
    return updateCinnaCli()
  })

  ipcHandle('localdev:consent', async (_event, host: string, accepted: boolean) => {
    userActivation.requireActivated()
    return localDevService.setConsent(getProfileScopeUserId(), String(host), accepted === true)
  })

  ipcHandle('localdev:reset-consent', async (_event, host: string) => {
    userActivation.requireActivated()
    return localDevService.resetConsent(getProfileScopeUserId(), String(host))
  })

  // Repair is `reconcile(force)`: the same single entry point, told to redo the
  // installs and to override a remembered decline. There is deliberately no
  // separate repair path that could drift from the normal one.
  ipcHandle('localdev:repair', async (): Promise<LocalDevState> => {
    userActivation.requireActivated()
    return localDevService.reconcile(getProfileScopeUserId(), true)
  })

  /**
   * The one thing Repair cannot do. Exit `11` means the workspace on disk
   * belongs to another account, so the folder is moved aside and set up again
   * from scratch. Like every other verb here it answers with a state and never
   * throws — a rename the filesystem refused comes back as attention with the
   * refusal in its detail, which is a thing the UI renders rather than a thing
   * two different callers have to remember to catch.
   */
  ipcHandle('localdev:reconnect-workspace', async (): Promise<LocalDevState> => {
    userActivation.requireActivated()
    return localDevService.reconnectWorkspace(getProfileScopeUserId())
  })

  ipcHandle('localdev:get-consent', async (): Promise<Record<string, boolean>> => {
    userActivation.requireActivated()
    return localDevService.consent()
  })

  ipcHandle('localdev:open-workspace', async () => {
    userActivation.requireActivated()
    return localDevService.openWorkspace()
  })

  ipcHandle('localdev:add-to-path', async () => {
    userActivation.requireActivated()
    return localDevService.addToPath()
  })

  // What syncs on this computer, machine-wide. Reads are ungated like
  // `get-state` (the footer icon mounts before activation); every action is gated.
  ipcHandle('localdev:get-sync-overview', async (): Promise<SyncOverview> => syncOverviewService.get())
  ipcHandle('localdev:refresh-sync-overview', async (): Promise<SyncOverview> => syncOverviewService.refresh())
  ipcHandle('localdev:stop-sync-session', async (_event, identifier: unknown) => {
    userActivation.requireActivated()
    if (typeof identifier !== 'string') return { ok: false, error: 'This sync session is no longer listed.' }
    return syncOverviewService.stop(identifier)
  })
  ipcHandle('localdev:synced-agents', async (_event, sizes: unknown) => {
    userActivation.requireActivated()
    return syncOverviewService.syncedAgents(sizes === true)
  })
  ipcHandle('localdev:free-synced-agent-space', async (_event, agentId: unknown) => {
    userActivation.requireActivated()
    return syncOverviewService.freeSpace(typeof agentId === 'string' ? agentId : '')
  })
  ipcHandle('localdev:remove-synced-agent-copy', async (_event, agentId: unknown) => {
    userActivation.requireActivated()
    return syncOverviewService.removeLocalCopy(typeof agentId === 'string' ? agentId : '')
  })
  ipcHandle('localdev:open-synced-agent-folder', async (_event, agentId: unknown) => {
    userActivation.requireActivated()
    return syncOverviewService.openFolder(typeof agentId === 'string' ? agentId : '')
  })
}
