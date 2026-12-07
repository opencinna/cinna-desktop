import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { LockOpen, MessageSquare } from 'lucide-react'
import { SafeIcon } from '../../ui/SafeIcon'
import { useUIStore } from '../../../stores/ui.store'
import { useAgentsHomeStore } from '../../../stores/agentsHome.store'
import {
  useAgentsHomeQuestion,
  useAgentsHomeSettling,
  useCreateAgentsHomeOnOpen,
  useDeleteLocalAgent,
  useLocalAgents,
  useRenameKitAgent,
  useRenameLocalAgent
} from '../../../hooks/useLocalAgents'
import { useAppSettings } from '../../../hooks/useAppSettings'
import { groupAgentsByRoot } from '../../../utils/localAgents'
import { folderReadinessBlocksTurn, type LocalAgentDto } from '../../../../../shared/localAgents'
import { NewLocalAgentModal } from './NewLocalAgentModal'
import { closeAddAgentDialog } from '../../chat/skillLinkNewAgent'
import { ManagedAgentModal } from '../ManagedAgentModal'
import { CustomAgentModal } from '../CustomAgentModal'
import { useSidebarExternalAgents } from './useSidebarExternalAgents'
import { AgentsListHeader } from './AgentsListHeader'
import { AgentGroupHeader } from './AgentGroupHeader'
import { AgentGroupRows } from './AgentGroupRows'
import { useAgentGroupsStore } from '../../../stores/agentGroups.store'
import { NO_AGENT_FILTER, externalAgentPlace, isAgentFilterOn, matchesAgentFilter } from './agentListFilter'
import { A2AAgentForm } from '../../settings/A2AAgentForm'
import { serverLabel } from '../../../utils/agentNavigation'
import { AgentTypeIcon } from '../AgentTypeIcon'
import { useChosenAgentColor } from '../../../utils/agentColors'
import { useAuthStore } from '../../../stores/auth.store'
import { CatalogBrowserModal } from '../CatalogBrowserModal'
import { useCatalogActions } from '../../../hooks/useCatalogActions'
import { useListedShareStatus, useShareStatuses } from '../../../hooks/useSharing'
import { AgentRowMenu } from './AgentRowMenu'
import { DeleteAgentDialog, RenameAgentDialog, hasTeamVersion } from './AgentDialogs'
import { VaultAgentRowMenu, type VaultRowAction } from './VaultAgentRowMenu'
import { DeleteVaultDialog, MoveOutVaultDialog } from './security/LeaveVaultDialogs'
import { VaultTerminalDialog } from './security/VaultTerminalDialog'
import { VaultError, useVaultDestroy, useVaultLock, useVaultMoveOut, useVaultStatus, useVaultUnlock, vaultErrorText } from '../../../hooks/useVault'
import { useToastStore } from '../../../stores/toast.store'
import { useCredentialsUnlocked } from '../../../hooks/useCredentialsLock'
import { openAgentTab } from '../../../utils/agentNavigation'

/** A row's right-click: where it opened and on which agent. */
interface RowMenuRequest {
  x: number
  y: number
  anchor: HTMLElement
  agent: LocalAgentDto
}

/** A dialog the row menu opened, by agent id — the DTO is re-read from the list. */
interface RowDialog {
  /** `vault-*`: a vault agent's row menu (the terminal and the two ways out of the vault). */
  kind: 'rename' | 'delete' | 'vault-terminal' | 'vault-move-out' | 'vault-destroy'
  agentId: string
}

/**
 * A failed vault call from the row menu, as a toast naming the agent and the
 * action ("Couldn't unlock Ledger: …"): the menu, or the dialog, is gone by
 * then. A cancelled prompt is the user's answer, not a failure.
 */
function toastVaultFailure(error: Error, lead: string): void {
  if (error instanceof VaultError && error.code === 'denied') return
  useToastStore.getState().show(`${lead}: ${vaultErrorText(error)}`, { kind: 'error', link: null })
}

/**
 * Delete vault for a row: the build that made it from the fresher status when
 * it has one (the list's copy can predate the helper's flavor), else the list's.
 */
function DeleteVaultDialogFor({ agent, ...rest }: { agent: LocalAgentDto } & Omit<Parameters<typeof DeleteVaultDialog>[0], 'agentName' | 'otherBuild'>): React.JSX.Element {
  const status = useVaultStatus(agent.id).data
  const state = status?.state ?? agent.vault?.state
  const otherBuild = state === 'tampered' ? (status?.otherBuild ?? agent.vault?.otherBuild ?? null) : null
  return <DeleteVaultDialog agentName={agent.name} otherBuild={otherBuild} {...rest} />
}

/** Same rule as the ⋯ menu: only a kit folder has a team version. */
function useSharedKit(agent: LocalAgentDto | null): boolean {
  const listed = useListedShareStatus(agent?.id ?? null)
  return agent !== null && hasTeamVersion(listed, agent)
}

function RowMenu({ request, onRename, onDelete, onClose }: {
  request: RowMenuRequest
  onRename: () => void
  onDelete: () => void
  onClose: () => void
}): React.JSX.Element {
  const shared = useSharedKit(request.agent)
  return (
    <AgentRowMenu x={request.x} y={request.y} anchor={request.anchor} agent={request.agent}
      shared={shared} onRename={onRename} onDelete={onDelete} onClose={onClose} />
  )
}

function AgentChatShortcut({ agentId, name, available = true }: {
  agentId: string
  name: string
  available?: boolean
}): React.JSX.Element {
  const setActiveView = useUIStore((s) => s.setActiveView)
  const setPendingAgentId = useUIStore((s) => s.setPendingAgentId)
  const setSidebarTab = useUIStore((s) => s.setSidebarTab)
  return (
    <span className="inline-flex items-center justify-center w-4 h-4 shrink-0 ml-1.5 mr-2.5 my-1.5">
      {available && <button
        type="button"
        onClick={(event) => {
          event.stopPropagation()
          setActiveView('chat')
          setPendingAgentId(agentId)
          setSidebarTab('chats')
        }}
        className="inline-flex items-center justify-center w-4 h-4 rounded
          opacity-0 group-hover:opacity-100 focus-visible:opacity-100
          bg-[var(--color-accent)] hover:bg-[var(--color-accent-hover)] text-white
          transition-opacity shrink-0"
        title={`Start a new chat with ${name}`}
        aria-label={`Start a new chat with ${name}`}
      >
        <MessageSquare size={10} />
      </button>}
    </span>
  )
}

function AgentRow({ agent, color, menuOpen, onMenu }: {
  agent: LocalAgentDto
  color: string | null
  /** This row's right-click menu is open: it keeps the hover tint. */
  menuOpen: boolean
  onMenu: (request: RowMenuRequest) => void
}): React.JSX.Element {
  const activeLocalAgentId = useUIStore((s) => s.activeLocalAgentId)
  const setAgentPageMode = useUIStore((s) => s.setAgentPageMode)
  const activeView = useUIStore((s) => s.activeView)
  const setActiveLocalAgentId = useUIStore((s) => s.setActiveLocalAgentId)
  const setActiveView = useUIStore((s) => s.setActiveView)
  const isActive = activeLocalAgentId === agent.id && activeView === 'local-agent'
  // No chat button on a row the chat could not attach to. A duplicate-id
  // folder is listed but never indexed, so the new-chat screen would look the
  // agent up, find nothing and show nothing — the click would fail silently.
  // An unparseable manifest or a contract this build does not know cannot run
  // either; validation findings alone do not stop a chat. The agent page
  // explains its readiness.
  const canChat = !folderReadinessBlocksTurn(agent)
  const credentialsUnlocked = useCredentialsUnlocked(agent.vault ? null : agent.id)

  const openPage = (): void => {
    setAgentPageMode('chat')
    setActiveLocalAgentId(agent.id)
    setActiveView('local-agent')
  }

  // The row and its chat button are siblings under one hover group, not a
  // button inside a button. Nesting would have made the row a `div`, and an
  // `aria-label`led button inside a `role="button"` joins the row's accessible
  // name while it is rendered — the row would be "Alpha" at rest and "Alpha
  // Start a new chat with Alpha" under the pointer, which is where every E2E
  // locator finds it. As a sibling the button lends the row nothing and can
  // stay in the tree, so a keyboard user reaches it by Tab.
  return (
    <div
      // The click lives on the wrapper so the whole highlighted row opens the
      // page, gap and trailing slot included, as the jobs row does. The inner
      // `<button>` is the accessible control; its own clicks — from the
      // pointer or from Enter — bubble up here.
      onClick={openPage}
      onContextMenu={(event) => {
        event.preventDefault()
        // A vault agent has no folder here (D6): the list opens its own menu.
        onMenu({ x: event.clientX, y: event.clientY, anchor: event.currentTarget, agent })
      }}
      className={`group flex items-start rounded-md cursor-pointer transition-colors ${
        isActive
          ? 'app-nav-active text-[var(--color-text)]'
          : `text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)] ${menuOpen ? 'bg-[var(--color-bg-hover)]' : ''}`
      }`}
    >
      <button
        type="button"
        className="min-w-0 flex-1 text-left flex items-start gap-1.5 pl-2.5 py-1.5 rounded-md"
      >
        <AgentTypeIcon agent={{ source: 'folder' }} color={color} className="mt-0.5" />
        <span className="min-w-0 flex-1 truncate text-xs">{agent.name}</span>
        {agent.vault && (
          <span role="img" aria-label="In a vault" title="In a vault" className="mt-0.5 shrink-0 text-[var(--color-text-muted)]">
            <SafeIcon size={11} aria-hidden="true" />
          </span>
        )}
        {/* Credentials Lock: nothing at rest (locked is normal), an open lock while the window runs. */}
        {credentialsUnlocked && (
          <span role="img" aria-label="Credentials unlocked" title="Credentials unlocked" data-credentials-unlocked
            className="mt-0.5 shrink-0 text-[var(--color-text-muted)]">
            <LockOpen size={11} aria-hidden="true" />
          </span>
        )}
      </button>
      {/*
        A trailing 16x16 slot the row always has, so the name truncates at the
        same point whether or not the chat button is in it: nothing shifts under
        the pointer that just arrived (ux_rules rule 1). It mirrors the jobs
        row's run-now button and does what the page's "Start chat" does.
      */}
      <AgentChatShortcut agentId={agent.id} name={agent.name} available={canChat} />
    </div>
  )
}

function ExternalAgentRow({ agent, color, active, onClick }: {
  agent: Awaited<ReturnType<typeof window.api.agents.list>>[number]
  color: string | null
  active: boolean
  onClick: () => void
}): React.JSX.Element {
  return (
    <div onClick={onClick}
      className={`group flex w-full min-w-0 items-start rounded-md cursor-pointer transition-colors ${
        active
          ? 'app-nav-active text-[var(--color-text)]'
          : 'text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)]'
      }`}>
      <button type="button" className="flex min-w-0 flex-1 items-start gap-1.5 rounded-md pl-2.5 py-1.5 text-left">
        <AgentTypeIcon agent={agent} color={color} className="mt-0.5" />
        <span className="min-w-0 flex-1 truncate text-xs">{agent.name}</span>
      </button>
      <AgentChatShortcut agentId={agent.id} name={agent.name} available={agent.enabled} />
    </div>
  )
}

/**
 * The Agents tab's sidebar list: every folder agent, grouped by the root it
 * lives in — the default home first, then any folder the user added, followed
 * by ACP and managed agents. The default home is labelled "Local".
 */
export function LocalAgentsList(): React.JSX.Element {
  const { data, isLoading, error } = useLocalAgents()
  const { data: settings } = useAppSettings()
  const showSections = settings?.showAgentSidebarSections !== false
  const activeExternalAgentId = useUIStore((s) => s.activeExternalAgentId)
  const setAgentPageMode = useUIStore((s) => s.setAgentPageMode)
  const activeView = useUIStore((s) => s.activeView)
  const setActiveExternalAgentId = useUIStore((s) => s.setActiveExternalAgentId)
  const setActiveView = useUIStore((s) => s.setActiveView)
  // The color the user chose for an agent tints its icon; None leaves it muted.
  const colorOf = useChosenAgentColor()
  const [addingA2A, setAddingA2A] = useState(false)
  // In the store: the empty agent pane opens the same dialog, at its own step.
  const addAgentDialog = useUIStore((s) => s.addAgentDialog)
  const setAddAgentDialog = useUIStore((s) => s.setAddAgentDialog)
  // Here, not in the store: leaving the Agents tab drops it.
  const [filter, setFilter] = useState(NO_AGENT_FILTER)
  const filtering = isAgentFilterOn(filter)
  // An agent being added must not land in a list that hides it.
  if (filtering && addAgentDialog !== null) setFilter(NO_AGENT_FILTER)
  // Opening this tab is what creates a missing, unguarded agents home; a list
  // read never does. Once per window — see the hook.
  useCreateAgentsHomeOnOpen()
  // Until that has answered, the empty list could still turn into "Folder
  // agents need a home"; say nothing rather than one thing and then the other.
  const homeSettling = useAgentsHomeSettling()
  /**
   * The dialog's step outlives this list in the store, so leaving the Agents
   * tab must close it — or it would open again, empty, on the next visit.
   * Deferred, and only if still unmounted: `<StrictMode>` unmounts and remounts
   * once on mount, and the empty pane may open the dialog in the same tick it
   * switches the sidebar here.
   */
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      setTimeout(() => {
        if (!mounted.current) closeAddAgentDialog()
      }, 0)
    }
  }, [])
  const [managed, setManaged] = useState<string | true | null>(null)
  const [custom, setCustom] = useState<string | true | null>(null)
  const profile = useAuthStore((state) => state.currentUser)
  const profileId = profile?.id
  const isCinna = useAuthStore((s) => s.currentUser?.type === 'cinna_user')
  const [catalogOpen, setCatalogOpen] = useState(false)
  // A catalog opened under one account is not the next account's: close it on
  // a profile switch (adjusting state during render, not in an effect).
  const [catalogProfileId, setCatalogProfileId] = useState(profileId)
  if (catalogProfileId !== profileId) {
    setCatalogProfileId(profileId)
    setCatalogOpen(false)
    setFilter(NO_AGENT_FILTER)
  }
  const openExternalAgent = useCallback(
    (agentId: string): void => {
      setAgentPageMode('chat')
      setActiveExternalAgentId(agentId)
      setActiveView('external-agent')
    },
    [setAgentPageMode, setActiveExternalAgentId, setActiveView]
  )
  /**
   * The catalog's actions run here, not in the dialog: the user may close the
   * dialog, or switch sidebar tabs (which unmounts this list), mid-action, and
   * the landing on the agent must still happen (see `useCatalogActions`).
   * Landing closes the dialog while this list is still mounted.
   */
  const catalogActions = useCatalogActions({ onLanded: () => setCatalogOpen(false) })
  const { clearErrors: clearCatalogErrors } = catalogActions
  /** A stale failure belongs to the last visit, not the next one. */
  const openCatalog = (): void => {
    clearCatalogErrors()
    setCatalogOpen(true)
  }
  const closeCatalog = (): void => {
    setCatalogOpen(false)
    clearCatalogErrors()
  }
  // Read here, though the rows no longer show it: the agent page decides
  // whether its sharing badge and Sharing tab exist from this list at first
  // paint, and the sidebar is what has it loaded before any page opens.
  useShareStatuses()
  const external = useSidebarExternalAgents()
  const shown = (agents: typeof external.remoteAgents): typeof external.remoteAgents =>
    agents.filter((agent) => matchesAgentFilter(filter, agent.name, externalAgentPlace(agent)))
  const remoteAgents = shown(external.remoteAgents)
  const a2aAgents = shown(external.a2aAgents)
  const managedAgents = shown(external.managedAgents)
  const commandAgents = shown(external.commandAgents)
  const externalCount = remoteAgents.length + a2aAgents.length + managedAgents.length + commandAgents.length
  const [remoteAcp, setRemoteAcp] = useState(false)
  const groups = useMemo(
    () => groupAgentsByRoot(data?.roots ?? [], data?.agents ?? []),
    [data]
  )
  // A filter hides a folder with no match, heading included.
  const shownGroups = filtering
    ? groups
        .map((group) => ({ ...group, agents: group.agents.filter((agent) => matchesAgentFilter(filter, agent.name, 'local')) }))
        .filter((group) => group.agents.length > 0)
    : groups
  const total = data?.agents.length ?? 0
  const collapsedGroups = useAgentGroupsStore((s) => s.collapsed)
  const setGroupCollapsed = useAgentGroupsStore((s) => s.setCollapsed)
  const revealAgent = useAgentGroupsStore((s) => s.reveal)
  // A search looks inside collapsed groups too, and a group with no title could not be reopened.
  const isCollapsed = (key: string, titled: boolean): boolean => titled && !filtering && collapsedGroups.includes(key)
  // From the first toggle until the next search, which opens and refolds groups at once.
  const [animateGroups, setAnimateGroups] = useState(false)
  if (filtering && animateGroups) setAnimateGroups(false)
  // A click during a search only ends it: the titles show every group open then.
  const toggleGroup = (key: string): void => {
    if (filtering) return
    setAnimateGroups(true)
    setGroupCollapsed(key, !collapsedGroups.includes(key))
  }
  // An agent selected from anywhere (a new one, a link) is not left inside a collapsed group.
  const activeLocalAgentId = useUIStore((s) => s.activeLocalAgentId)
  const selectedId = activeView === 'local-agent' ? activeLocalAgentId : activeView === 'external-agent' ? activeExternalAgentId : null
  const selectedRoot = groups.find(({ agents }) => agents.some(({ id }) => id === selectedId))?.root.id
  const selectedGroup = selectedRoot !== undefined
    ? `root:${selectedRoot}`
    : (['remote', 'a2a', 'acp', 'managed'] as const).find((key) =>
        ({ remote: external.remoteAgents, a2a: external.a2aAgents, acp: external.commandAgents, managed: external.managedAgents })[key]
          .some(({ id }) => id === selectedId))
  useLayoutEffect(() => {
    if (selectedId && selectedGroup) revealAgent(selectedId, selectedGroup)
  }, [selectedId, selectedGroup, revealAgent])
  const homeAccess = useAgentsHomeQuestion()
  const setActiveLocalAgentId = useUIStore((s) => s.setActiveLocalAgentId)
  const [rowMenu, setRowMenu] = useState<RowMenuRequest | null>(null)
  const closeRowMenu = useCallback(() => setRowMenu(null), [])
  // The whole list is back after a search: keep the picked agent in sight. Not
  // under an open row menu, which a scroll would close.
  const listRef = useRef<HTMLDivElement>(null)
  const wasFiltering = useRef(false)
  useLayoutEffect(() => {
    if (wasFiltering.current && !filtering && !rowMenu) {
      const row = listRef.current?.querySelector('.app-nav-active')
      if (row && !row.closest('[inert]')) row.scrollIntoView?.({ block: 'nearest' })
    }
    wasFiltering.current = filtering
  }, [filtering, rowMenu])
  const [rowDialog, setRowDialog] = useState<RowDialog | null>(null)
  // Re-read from the list, so the dialog holds the stamp of the folder as it
  // stands, and closes if the agent leaves the list.
  const dialogAgent = rowDialog ? (data?.agents.find((agent) => agent.id === rowDialog.agentId) ?? null) : null
  const dialogShared = useSharedKit(dialogAgent)
  /**
   * The row dialogs' mutations live here, not in the dialogs, with hook-level
   * success handlers: TanStack drops a mutate-level callback once its caller
   * has unmounted. This list unmounts on a sidebar tab switch — the hook-level
   * handler still runs then; only the dialog state it clears goes with it.
   */
  const removeAgent = useDeleteLocalAgent({
    onSuccess: (result) => {
      // Only the page on the deleted agent loses its selection.
      if (useUIStore.getState().activeLocalAgentId === result.agentId) setActiveLocalAgentId(null)
      setRowDialog(null)
    }
  })
  const onRenamed = (next: LocalAgentDto, input: { agentId: string }): void => {
    setRowDialog(null)
    if (next.id !== input.agentId && useUIStore.getState().activeLocalAgentId === input.agentId) {
      setActiveLocalAgentId(next.id)
    }
  }
  const renameBare = useRenameLocalAgent({ onSuccess: onRenamed })
  const renameKit = useRenameKitAgent({ onSuccess: onRenamed })
  /**
   * A vault row menu's actions, owned here for the same reason: the menu
   * closes before Unlock's Touch ID (which blurs the window), and the list may
   * unmount before any of these settles. Failures of unlock and lock land in a
   * toast; the dialogs show their own.
   */
  // Read by the hook-level handlers, which outlive this render (and the list):
  // the agent's name at the time of the pick, and the dialog showing now.
  const vaultNames = useRef(new Map<string, string>())
  const rowDialogRef = useRef(rowDialog)
  rowDialogRef.current = rowDialog
  // `mounted` (above) says whether the list, and so any dialog, is still on screen.
  const nameOf = (agentId: string): string => vaultNames.current.get(agentId) ?? 'this agent'
  /** A dialog's own failure line says it while the dialog shows; once it is gone, a toast does. */
  const dialogFailure = (kind: RowDialog['kind'], lead: (name: string) => string) => (error: Error, agentId: string): void => {
    const showing = rowDialogRef.current
    if (mounted.current && showing?.kind === kind && showing.agentId === agentId) return
    toastVaultFailure(error, lead(nameOf(agentId)))
  }
  const vaultUnlock = useVaultUnlock({ onError: (error, agentId) => toastVaultFailure(error, `Couldn't unlock ${nameOf(agentId)}`) })
  const vaultLock = useVaultLock({ onError: (error, agentId) => toastVaultFailure(error, `Couldn't lock ${nameOf(agentId)}`) })
  // Move out keeps the agent's id (it becomes a folder agent again), so its
  // page stays selected; only a deleted vault takes the selection with it.
  const vaultMoveOut = useVaultMoveOut({
    onSuccess: () => setRowDialog(null),
    onError: dialogFailure('vault-move-out', (name) => `Couldn't move ${name} out of its vault`)
  })
  const vaultDestroy = useVaultDestroy({
    onSuccess: (_data, agentId) => {
      if (useUIStore.getState().activeLocalAgentId === agentId) setActiveLocalAgentId(null)
      setRowDialog(null)
    },
    onError: dialogFailure('vault-destroy', (name) => `Couldn't delete the vault of ${name}`)
  })
  const onVaultAction = (agent: LocalAgentDto, action: VaultRowAction): void => {
    vaultNames.current.set(agent.id, agent.name)
    switch (action) {
      case 'unlock':
        vaultUnlock.reset()
        vaultUnlock.mutate(agent.id)
        return
      case 'lock':
        vaultLock.reset()
        vaultLock.mutate(agent.id)
        return
      case 'settings':
        openAgentTab(agent.id, 'security')
        return
      case 'terminal':
        setRowDialog({ kind: 'vault-terminal', agentId: agent.id })
        return
      case 'move-out':
        vaultMoveOut.reset()
        setRowDialog({ kind: 'vault-move-out', agentId: agent.id })
        return
      case 'destroy':
        vaultDestroy.reset()
        setRowDialog({ kind: 'vault-destroy', agentId: agent.id })
    }
  }
  // Folder setup is requested only by the folder creation choice. External
  // agents have no local agents-home prerequisite.

  const renderGroup = ({ root, agents }: ReturnType<typeof groupAgentsByRoot>[number]): React.JSX.Element => {
    const key = `root:${root.id}`
    const titled = showSections && (root.isDefault || groups.length > 1 || !root.exists)
    const collapsed = isCollapsed(key, titled)
    return (
              <div key={root.id}>
                {titled && (
                  <AgentGroupHeader
                    label={`${root.isDefault ? 'Local' : root.label}${root.exists ? '' : ' — missing'}`}
                    title={root.path}
                    collapsed={collapsed}
                    onToggle={() => toggleGroup(key)}
                    className="pl-1 pb-0.5"
                  />
                )}
                <AgentGroupRows collapsed={collapsed} animate={animateGroups}>
                {agents.length === 0 ? (showSections &&
                  <div className="px-2.5 py-1 text-[10px] text-[var(--color-text-muted)] italic">
                    Empty
                  </div>
                ) : (
                  // A row picked from a search opens its group, even if it was already selected.
                  <div className={showSections ? 'space-y-px' : undefined} onClick={() => setGroupCollapsed(key, false)}>
                    {agents.map((agent) => (
                      <AgentRow
                        key={agent.id}
                        agent={agent}
                        color={colorOf(agent.id)}
                        menuOpen={rowMenu?.agent.id === agent.id}
                        onMenu={setRowMenu}
                      />
                    ))}
                  </div>
                )}
                </AgentGroupRows>
              </div>
    )
  }

  const renderExternalGroup = (key: string, label: string, agents: typeof remoteAgents): React.JSX.Element => (
    <div className={showSections ? 'px-1.5 py-1 space-y-px' : 'px-1.5'}>
      {showSections && <AgentGroupHeader label={label} collapsed={isCollapsed(key, true)} onToggle={() => toggleGroup(key)} className="pl-2.5 pb-1" />}
      <AgentGroupRows collapsed={isCollapsed(key, showSections)} animate={animateGroups}>
        <div className={showSections ? 'space-y-px' : undefined}>
      {agents.map((agent) => <ExternalAgentRow key={agent.id} agent={agent} color={colorOf(agent.id)}
        active={activeView === 'external-agent' && activeExternalAgentId === agent.id}
        onClick={() => {
          openExternalAgent(agent.id)
          setGroupCollapsed(key, false)
        }}
      />)}
        </div>
      </AgentGroupRows>
    </div>
  )

  return (
    <div className="flex flex-col h-full">
      <AgentsListHeader filter={filter} onFilter={setFilter} onAdd={() => setAddAgentDialog('choose')} />

      <div ref={listRef} className="app-scroll-fade scroll-py-6 flex-1 overflow-y-auto">
        {isLoading ? (
          <div className="px-2.5 py-2 text-xs text-[var(--color-text-muted)]">Loading...</div>
        ) : error ? (
          <div className="px-2.5 py-2 text-[10px] text-[var(--color-danger)]">
            {error instanceof Error ? error.message : 'Could not read the agents folder.'}
          </div>
        ) : filtering && shownGroups.length + externalCount === 0 ? (
          <div className="px-2.5 py-6 text-center text-xs text-[var(--color-text-muted)]">No agents match</div>
        ) : !filtering && homeAccess && homeAccess !== 'ready' ? (
          /* An empty list here is not "no agents yet" — the folder they would
             live in has not been made. Saying the wrong one of those sends the
             user to a `+` that opens a dialog which cannot finish (ux_rules
             rule 9). The button is the way back from the modal's "Not now". */
          <div className="px-2.5 py-6 text-center text-xs text-[var(--color-text-muted)] space-y-2">
            <div>Folder agents need a home.</div>
            {/* Named for the question it opens, not for the button inside it.
                "Choose folder…" belongs to the control that opens the OS
                picker; a trigger one click away wearing the same name is two
                actions under one name, and one locator matching both
                (ux_rules rule 10). */}
            <button
              onClick={() => useAgentsHomeStore.getState().reopen(homeAccess)}
              className="text-xs font-medium text-[var(--color-accent)] hover:underline"
            >
              {homeAccess === 'denied' ? 'Pick another folder' : 'Set one up'}
            </button>
          </div>
        ) : !filtering && total === 0 && groups.length <= 1 ? (
          !homeSettling && (showSections || externalCount === 0) && <div className="px-2.5 py-6 text-center text-xs text-[var(--color-text-muted)]">
            {externalCount ? 'No folder agents yet' : 'No agents yet'}
          </div>
        ) : (!filtering || shownGroups.some(({ root }) => root.isDefault)) && (
          <div className={showSections ? 'px-1.5 py-1 space-y-2' : 'px-1.5'}>
            {shownGroups.filter(({ root }) => root.isDefault).map(renderGroup)}
          </div>
        )}
        {remoteAgents.length > 0 && renderExternalGroup('remote', serverLabel(profile?.cinnaServerUrl), remoteAgents)}
        {shownGroups.some(({ root }) => !root.isDefault) && <div className={showSections ? 'px-1.5 py-1 space-y-2' : 'px-1.5'}>{shownGroups.filter(({ root }) => !root.isDefault).map(renderGroup)}</div>}
        {a2aAgents.length > 0 && renderExternalGroup('a2a', 'A2A agents', a2aAgents)}
        {commandAgents.length > 0 && renderExternalGroup('acp', 'ACP agents', commandAgents)}
        {managedAgents.length > 0 && renderExternalGroup('managed', 'Managed', managedAgents)}
      </div>

      {rowMenu && rowMenu.agent.vault && (
        <VaultAgentRowMenu
          x={rowMenu.x}
          y={rowMenu.y}
          anchor={rowMenu.anchor}
          agent={rowMenu.agent}
          onAction={(action) => onVaultAction(rowMenu.agent, action)}
          onClose={closeRowMenu}
        />
      )}
      {rowMenu && !rowMenu.agent.vault && (
        <RowMenu
          request={rowMenu}
          onRename={() => setRowDialog({ kind: 'rename', agentId: rowMenu.agent.id })}
          onDelete={() => setRowDialog({ kind: 'delete', agentId: rowMenu.agent.id })}
          onClose={closeRowMenu}
        />
      )}
      {rowDialog?.kind === 'rename' && dialogAgent && (
        <RenameAgentDialog
          key={dialogAgent.id}
          agent={dialogAgent}
          shared={dialogShared}
          renameBare={renameBare}
          renameKit={renameKit}
          onCancel={() => setRowDialog(null)}
        />
      )}
      {rowDialog?.kind === 'delete' && dialogAgent && (
        <DeleteAgentDialog
          key={dialogAgent.id}
          agent={dialogAgent}
          remove={removeAgent}
          shared={dialogShared}
          onCancel={() => setRowDialog(null)}
        />
      )}
      {rowDialog?.kind === 'vault-terminal' && dialogAgent && (
        <VaultTerminalDialog key={dialogAgent.id} agentId={dialogAgent.id} agentName={dialogAgent.name} onClose={() => setRowDialog(null)} />
      )}
      {rowDialog?.kind === 'vault-move-out' && dialogAgent && (
        <MoveOutVaultDialog
          agentName={dialogAgent.name}
          pending={vaultMoveOut.isPending}
          error={vaultMoveOut.error}
          onCancel={() => setRowDialog(null)}
          onConfirm={() => vaultMoveOut.mutate(dialogAgent.id)}
        />
      )}
      {rowDialog?.kind === 'vault-destroy' && dialogAgent && (
        <DeleteVaultDialogFor
          agent={dialogAgent}
          pending={vaultDestroy.isPending}
          error={vaultDestroy.error}
          onCancel={() => setRowDialog(null)}
          onConfirm={() => vaultDestroy.mutate(dialogAgent.id)}
        />
      )}
      {addAgentDialog !== null && <NewLocalAgentModal initialStep={addAgentDialog} onClose={() => closeAddAgentDialog({ restoreTab: true })} onCatalog={isCinna ? () => { closeAddAgentDialog(); openCatalog() } : undefined} onA2A={() => { closeAddAgentDialog(); setAddingA2A(true) }} onManaged={() => { closeAddAgentDialog(); setManaged(true) }} onCustom={() => { closeAddAgentDialog(); setCustom(true) }} onRemoteAcp={() => { closeAddAgentDialog(); setRemoteAcp(true) }} onCreateFolder={() => {
        if (homeAccess && homeAccess !== 'ready') { closeAddAgentDialog(); useAgentsHomeStore.getState().reopen(homeAccess); return false }
        return true
      }} />}
      {catalogOpen && isCinna && (
        <CatalogBrowserModal
          onClose={closeCatalog}
          installingBundleId={catalogActions.install.installingBundleId}
          installError={catalogActions.installError}
          onInstall={catalogActions.install.onInstall}
          onOpen={catalogActions.install.onOpen}
          cloudUpdate={catalogActions.cloudUpdate}
          desktop={catalogActions.desktop}
          uninstall={catalogActions.uninstall}
        />
      )}
      {addingA2A && <A2AAgentForm key={profileId} onClose={() => setAddingA2A(false)} />}
      {remoteAcp && <CustomAgentModal remote onClose={() => setRemoteAcp(false)} />}
      {custom !== null && <CustomAgentModal key={`${profileId}:${custom}`} agentId={typeof custom === 'string' ? custom : undefined} onClose={() => setCustom(null)} />}
      {managed !== null && <ManagedAgentModal key={`${profileId}:${managed}`} agentId={typeof managed === 'string' ? managed : undefined} onClose={() => setManaged(null)} />}
    </div>
  )
}
