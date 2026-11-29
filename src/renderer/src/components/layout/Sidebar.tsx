import {
  ArrowLeft,
  Plug,
  Trash2,
  MessageSquare,
  Waypoints,
  Users,
  Wrench,
  Sparkles,
  KeyRound,
  Package,
  Cloud,
  FolderCog,
  SlidersHorizontal,
  TerminalSquare
} from 'lucide-react'
import { useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { useUIStore, PROFILE_SCOPE_TABS, selectSidebarVisible } from '../../stores/ui.store'
import { useSidebarHoverDock } from '../../hooks/useSidebarHoverDock'
import type { SettingsMenu } from '../../stores/ui.store'
import { useAuthStore } from '../../stores/auth.store'
import { ChatList } from '../chat/ChatList'
import { JobsList } from '../jobs/JobsList'
import { NotesList } from '../notes/NotesList'
import { DashboardsList } from '../dashboards/DashboardsList'
import { LocalAgentsList } from '../agents/local/LocalAgentsList'
import { SidebarTabs } from './SidebarTabs'
import { UserMenu } from '../auth/UserMenu'
import { UpdateStatusButton } from '../updater/UpdateStatusButton'
import { ControllerStatusButton } from '../../externalController/ControllerStatusButton'
import { LocalDevStatusButton } from '../localdev/LocalDevStatusButton'
import { InterfaceMenu } from './InterfaceMenu'
import { AmbientGrid } from '../ui/AmbientGrid'
import { DEFAULT_USER_ID } from '../../../../shared/userIds'

const defaultMenuItems: { id: SettingsMenu; label: string; icon: typeof Sparkles }[] = [
  { id: 'chats', label: 'Chat Modes', icon: MessageSquare },
  { id: 'local-agents', label: 'Agents Config', icon: FolderCog },
  { id: 'local-dev', label: 'Local Development', icon: TerminalSquare },
  { id: 'credentials', label: 'Credentials', icon: KeyRound },
  { id: 'llm', label: 'AI Credentials', icon: Sparkles },
  { id: 'mcp', label: 'MCP Providers', icon: Plug },
  { id: 'accounts', label: 'User Accounts', icon: Users },
  { id: 'features', label: 'Features', icon: SlidersHorizontal },
  { id: 'development', label: 'Development', icon: Wrench }
]

const profileMenuItems: { id: SettingsMenu; label: string; icon: typeof Sparkles }[] = [
  { id: 'profile-chats', label: 'Chat Modes', icon: MessageSquare },
  { id: 'profile-agents', label: 'Agents', icon: Waypoints },
  { id: 'profile-local-dev', label: 'Local Development', icon: TerminalSquare },
  { id: 'profile-credentials', label: 'Credentials', icon: KeyRound },
  { id: 'profile-llm', label: 'AI Credentials', icon: Sparkles },
  { id: 'profile-catalog', label: 'Catalog', icon: Package },
  { id: 'profile-sync', label: 'Cloud Sync', icon: Cloud }
]

export function Sidebar(): React.JSX.Element {
  const visible = useUIStore(selectSidebarVisible)
  const floating = useUIStore((s) => s.sidebarDocking === 'hover')
  // Minimal view hides the sidebar (`selectSidebarVisible`) and its hover peek.
  const minimal = useUIStore((s) => s.minimalView)
  const wrapRef = useRef<HTMLDivElement>(null)
  const hoverDock = useSidebarHoverDock(wrapRef)
  const activeView = useUIStore((s) => s.activeView)
  const setActiveView = useUIStore((s) => s.setActiveView)
  const settingsTab = useUIStore((s) => s.settingsTab)
  const setSettingsMenu = useUIStore((s) => s.setSettingsMenu)
  const sidebarTab = useUIStore((s) => s.sidebarTab)
  const currentUser = useAuthStore((s) => s.currentUser)
  const isCinnaUser = currentUser?.type === 'cinna_user'
  const profileLabel =
    currentUser && currentUser.id !== DEFAULT_USER_ID
      ? currentUser.displayName || currentUser.username
      : null
  // Account settings are available for the active Cinna profile.
  const showProfileGroup = isCinnaUser && !!profileLabel

  // When the active profile loses the Profile group, snap the selected tab
  // back to the default-scope view so the sidebar doesn't show empty content
  // for a menu item that no longer exists.
  useEffect(() => {
    if (!showProfileGroup && PROFILE_SCOPE_TABS.includes(settingsTab)) {
      setSettingsMenu('chats')
    }
  }, [showProfileGroup, settingsTab, setSettingsMenu])

  const isSettings = activeView === 'settings'

  const renderMenuButton = (item: { id: SettingsMenu; label: string; icon: typeof Sparkles }) => {
    const Icon = item.icon
    const active = settingsTab === item.id
    return (
      <button
        key={item.id}
        onClick={() => setSettingsMenu(item.id)}
        className={`w-full flex items-center gap-2 px-2.5 py-2 rounded-md text-xs font-medium transition-colors ${
          active
            ? 'app-nav-active text-[var(--color-text)]'
            : 'text-[var(--color-text-muted)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-secondary)]'
        }`}
      >
        <Icon size={14} />
        {item.label}
      </button>
    )
  }

  // In hover docking the sidebar floats over the chat instead of taking width
  // from it, shown while the pointer is at the window's left edge or on it.
  return (
    <div
      ref={wrapRef}
      className={`app-sidebar-wrap h-full ${floating ? 'is-floating' : ''} ${visible ? '' : 'is-collapsed'}`}
      inert={minimal || undefined}
      {...hoverDock.sidebar}
    >
      {/* Portaled: the wrap's transform would make `position: fixed` mean "inside the wrap". */}
      {floating && !visible && !minimal && createPortal(
        <div className="app-sidebar-hot-zone" aria-hidden="true" data-testid="sidebar-hot-zone" {...hoverDock.hotZone} />,
        document.body
      )}
      {/* In Settings too, dimmed: the tabs are the way out besides Back, and the
          tinted card says the body is a menu now, not a list (ux rule 17). */}
      <SidebarTabs />
      <div className={`app-sidebar splash-block ambient-grid-surface overflow-hidden flex flex-col ${isSettings ? 'is-menu' : ''}`}>
        <AmbientGrid active={visible} borderGlow />
        {isSettings ? (
          <>
            <div className="px-2 pt-2 pb-1">
              <button
                onClick={() => setActiveView('chat')}
                className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-medium
                  text-[var(--color-text-muted)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-secondary)] transition-colors"
              >
                <ArrowLeft size={14} />
                Back
              </button>
            </div>

            <div className="app-scroll-fade flex-1 px-2 overflow-y-auto">
              <div className="px-2 pt-1 pb-2">
                <h2 className="text-sm font-semibold text-[var(--color-text)]">Default</h2>
              </div>
              <div className="space-y-0.5">
                {defaultMenuItems.map(renderMenuButton)}
              </div>

              {showProfileGroup && (
                <>
                  <div className="mx-0.5 mt-3 mb-2 border-t border-[var(--color-border)]" />
                  <div className="px-2 pb-2">
                    <h2 className="text-sm font-semibold text-[var(--color-text)] truncate">
                      Profile{' '}
                      <span className="font-normal text-[var(--color-text-muted)]">
                        {profileLabel}
                      </span>
                    </h2>
                  </div>
                  <div className="space-y-0.5">
                    {profileMenuItems.map(renderMenuButton)}
                  </div>
                </>
              )}

              <div className="mx-0.5 my-2 border-t border-[var(--color-border)]" />
              <button
                onClick={() => setSettingsMenu('trash')}
                className={`w-full flex items-center gap-2 px-2.5 py-2 rounded-md text-xs font-medium transition-colors ${
                  settingsTab === 'trash'
                    ? 'app-nav-active text-[var(--color-text)]'
                    : 'text-[var(--color-text-muted)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-secondary)]'
                }`}
              >
                <Trash2 size={14} />
                Trash
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="flex-1 overflow-y-auto">
              {sidebarTab === 'chats' ? (
                <ChatList />
              ) : sidebarTab === 'jobs' ? (
                <JobsList />
              ) : sidebarTab === 'notes' ? (
                <NotesList />
              ) : sidebarTab === 'dashboards' ? (
                <DashboardsList />
              ) : (
                <LocalAgentsList />
              )}
            </div>
          </>
        )}

        {/* Footer: profile (left) — development, a linked controller, updates + interface (right) */}
        <div className="px-2 py-2 flex items-center gap-1">
          <UserMenu compact />
          <div className="flex-1" />
          <LocalDevStatusButton />
          <ControllerStatusButton />
          <UpdateStatusButton />
          <InterfaceMenu />
        </div>
      </div>
    </div>
  )
}
