/// <reference types="vite/client" />
import { create } from 'zustand'
import { readThemePreference, resolveTheme, type Theme, type ThemePreference } from '../utils/theme'
export type { Theme, ThemePreference } from '../utils/theme'
import type { SkillLink } from '../../../shared/skillLink'

export type ActiveView =
  | 'chat'
  | 'settings'
  /** The one list of asks waiting on a human — reachable from every tab. */
  | 'inbox'
  /**
   * Every root task, as a list grouped by category or a board — opened from
   * the top bar's Tasks button, so like the Inbox it belongs to no tab.
   */
  | 'tasks'
  /**
   * One task: what the work is, where it stands, and the way back into it.
   * Reached from a job's run rows and from an inbox entry, so — like the inbox
   * — it belongs to no sidebar tab.
   */
  | 'task'
  | 'job-detail'
  | 'job-edit'
  /** An unsaved local job's form; nothing is written until Create job. */
  | 'job-new'
  | 'cinna-task-run'
  | 'note-detail'
  | 'local-agent'
  | 'local-development'
  | 'external-agent'
  /** One dashboard's grid of tiles (the Dashboards tab). */
  | 'dashboard'
export type SidebarTab = 'chats' | 'jobs' | 'notes' | 'agents' | 'dashboards'
/**
 * How the sidebar sits beside the chat. `fixed` docks it in the layout and the
 * TopBar button opens and closes it; `hover` hides it and floats it over the
 * chat while the pointer is at the window's left edge (`sidebarPeek`).
 */
export type SidebarDocking = 'fixed' | 'hover'
/** Quick Navigation's columns, left to right: recent sessions (the default focus), then tasks. */
export type QuickNavColumn = 'recent' | 'tasks'
export type SettingsMenu =
  | 'chats'
  | 'llm'
  | 'credentials'
  | 'mcp'
  | 'local-agents'
  | 'local-dev'
  | 'accounts'
  | 'features'
  | 'development'
  | 'profile-local-dev'
  | 'profile-agents'
  | 'profile-chats'
  | 'profile-llm'
  | 'profile-credentials'
  | 'profile-catalog'
  | 'profile-sync'
  | 'trash'

/**
 * Tabs that live in the "Profile" sidebar group — only valid when the active
 * profile renders that group (currently: Cinna users). Switching to a profile
 * without them should snap the sidebar back to a default-scope tab.
 */
export const PROFILE_SCOPE_TABS: readonly SettingsMenu[] = [
  'profile-local-dev',
  'profile-agents',
  'profile-chats',
  'profile-llm',
  'profile-credentials',
  'profile-catalog',
  'profile-sync'
]
const VERBOSE_KEY = 'cinna-verbose-mode'
const ANIMATION_KEY = 'cinna-extra-ui-animation'
const STICKY_TABLE_HEADERS_KEY = 'cinna-sticky-table-headers'
// Only the sidebar's open state is remembered; the view, tab and chat are not,
// so the app always starts on the new-chat screen.
const SIDEBAR_KEY = 'cinna-sidebar-open'
const SIDEBAR_DOCKING_KEY = 'cinna-sidebar-docking'
// The microphone voice input records from; absent means the system default.
const VOICE_INPUT_DEVICE_KEY = 'cinna-voice-input-device'
const VOICE_INPUT_SHOWN_KEY = 'cinna-show-voice-input'
const VOICE_MEDIA_CONTROLS_KEY = 'cinna-voice-media-controls'
// Whether a long markdown preview opens with its Contents panel showing.
const PREVIEW_CONTENTS_KEY = 'cinna-preview-contents-open'
// How the Chats list is grouped, and which of its groups are collapsed.
const CHAT_GROUP_BY_AGENT_KEY = 'cinna-chat-group-by-agent'
const CHAT_GROUP_BY_DATE_KEY = 'cinna-chat-group-by-date'
const CHAT_SHOW_ACTIVE_KEY = 'cinna-chat-show-active'
const CHAT_SHOW_DRAFTS_KEY = 'cinna-chat-show-drafts'
const CHAT_GROUPS_COLLAPSED_KEY = 'cinna-chat-groups-collapsed'
// The top bar's Tasks button (on unless turned off), and the Tasks view's
// last Agents | Recent | Board | List choice.
const TASKS_BUTTON_KEY = 'cinna-show-tasks-button'
const TASKS_VIEW_MODE_KEY = 'cinna-tasks-view-mode'

/**
 * A page holding unsaved work registers a leave guard. While one is set,
 * `setActiveView` / `setActiveJobId` (and anything wrapped in `navigate`) do
 * not apply at once: the guard is asked, and everything the same click asked
 * for is replayed together on `proceed`, or dropped on `cancel`.
 */
export interface LeaveGuard {
  (decision: { proceed: () => void; cancel: () => void }): void
}
let leaveGuard: LeaveGuard | null = null
let held: (() => void)[] | null = null
let passing = false

export function setLeaveGuard(guard: LeaveGuard | null): void {
  leaveGuard = guard
  if (!guard) held = null
}

/** Run a navigation unless a leave guard holds it. */
export function navigate(go: () => void): void {
  if (passing || !leaveGuard) {
    go()
    return
  }
  if (held) {
    held.push(go)
    return
  }
  const queue: (() => void)[] = [go]
  held = queue
  leaveGuard({
    proceed: () => {
      if (held === queue) held = null
      passing = true
      try { queue.forEach((fn) => fn()) } finally { passing = false }
    },
    cancel: () => {
      if (held === queue) held = null
    }
  })
}

/** Navigate past the guard: the page itself is leaving (saved, deleted, discarded). */
export function navigateUnguarded(go: () => void): void {
  const was = passing
  passing = true
  try { go() } finally { passing = was }
}

/** The sidebar tabs a user can turn off, each with the one center it owns. */
export type CapabilityTab = Extract<SidebarTab, 'notes' | 'dashboards'>
export const CAPABILITY_VIEWS: Record<CapabilityTab, ActiveView> = {
  notes: 'note-detail',
  dashboards: 'dashboard'
}

/**
 * Whether the optional capabilities are on — main's app settings
 * (`notesCapability` / `dashboardsCapability`), read through `useCapabilities`.
 * Undecided or not loaded yet reads as off.
 */
export interface CapabilityFlags {
  notesEnabled: boolean
  dashboardsEnabled: boolean
}

/** A card per agent (the default), the list by last change (Recent), the board, or the list grouped by category. */
export type TasksViewMode = 'agents' | 'recent' | 'board' | 'list'

function readTasksViewMode(): TasksViewMode {
  const stored = localStorage.getItem(TASKS_VIEW_MODE_KEY)
  return stored === 'board' || stored === 'recent' || stored === 'list' ? stored : 'agents'
}

/** How far back the Tasks view reaches for work nobody holds open (`withinTaskPeriod`). */
export type TasksPeriod = 'week' | 'month' | 'all'

/** `pendingModeId` for a new chat with no chat mode at all. */
export const NO_CHAT_MODE = '__none__'

/**
 * The user's own open/closed choice per Chats-list group key (true = closed).
 * A key with no entry follows the group's default (`chatGroupCollapsedByDefault`).
 */
function readChatGroupCollapsed(): Record<string, boolean> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(CHAT_GROUPS_COLLAPSED_KEY) ?? '{}')
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return Object.fromEntries(Object.entries(parsed).filter(([, v]) => typeof v === 'boolean')) as Record<string, boolean>
  } catch {
    return {}
  }
}

function writeChatGroupCollapsed(state: Record<string, boolean>): void {
  localStorage.setItem(CHAT_GROUPS_COLLAPSED_KEY, JSON.stringify(state))
}

function readSidebarDocking(): SidebarDocking {
  return localStorage.getItem(SIDEBAR_DOCKING_KEY) === 'hover' ? 'hover' : 'fixed'
}

function applyTheme(theme: Theme): void {
  document.documentElement.setAttribute('data-theme', theme)
  void window.api?.app?.setTheme(theme)?.catch(() => {})
}

/** The task page's body tabs (`TaskView`). */
export type TaskPageTab = 'overview' | 'subtasks' | 'comments'

/** A local agent page's Settings tabs (`LocalAgentPage`). */
export type AgentPageTab = 'overview' | 'addons' | 'commands' | 'repositories' | 'schedules' | 'tasks' | 'dashboards' | 'security' | 'folder' | 'credentials' | 'interface' | 'sharing'

/**
 * A tab another surface may ask for: every {@link AgentPageTab}, plus the
 * name the Security tab had before it held Agent Vault (D9). An old deep link
 * or a caller written before the rename still lands on the same tab.
 */
export type AgentPageTabRequest = AgentPageTab | 'permissions'

/** The tab a request opens: `permissions` is the Security tab's old name. */
export function normalizeAgentPageTab(tab: AgentPageTabRequest): AgentPageTab {
  return tab === 'permissions' ? 'security' : tab
}

/** Where the Add an agent dialog opens — see `NewLocalAgentModal`'s steps. */
export type AddAgentDialogStep = 'choose' | 'name' | 'advanced'
/** The skill a new agent is created with (`newAgentSkill`). */
export interface NewAgentSkill {
  packageUuid: string
  /** The skill's catalog title: the suggested agent name. */
  title: string
  link: SkillLink
  /** The composer the offer was on: closing the dialog without creating raises it there again. */
  chatKey?: string
  /** The sidebar tab before the dialog switched it to Agents, put back on a cancel; null when it was not switched. */
  previousSidebarTab?: SidebarTab | null
}

interface UIStore {
  activeView: ActiveView
  agentPageMode: 'chat' | 'settings'
  /**
   * A tab some other surface asked the agent page to open on (the brief
   * card's Add in Credentials). One-shot: the page takes it on mount or when
   * it changes, then clears it, and its own tab state goes on from there.
   */
  agentPageTabRequest: AgentPageTab | null
  /**
   * A catalog item (uuid) some other surface asked Settings → Catalog to open
   * on (a component card's bundle that is not installed). One-shot, like
   * `agentPageTabRequest`.
   */
  catalogItemRequest: string | null
  settingsTab: SettingsMenu
  sidebarTab: SidebarTab
  activeJobId: string | null
  /** Cinna task run currently being viewed (when activeView === 'cinna-task-run'). */
  activeCinnaRunId: string | null
  /** The task whose page is open (when activeView === 'task'). */
  activeTaskId: string | null
  /**
   * The open task page was reached from the Tasks view (directly, or through
   * its parent/subtask links), so its back arrow returns there rather than to
   * the Inbox. Set by `useOpenTask` from the view it is called in.
   */
  taskOpenedFromTasks: boolean
  /**
   * The task page's selected body tab, per task id (default Overview). Kept for
   * the session only, never persisted.
   */
  taskPageTabs: Record<string, TaskPageTab>
  /**
   * Tasks whose composer's Start went to a dispatcher approval in the Inbox
   * instead of starting: task id → the approval's gate id, and whether that
   * start carried a message or files (the row says "not sent" only then). The
   * composer's row "waits for your approval" reads it, so it
   * survives the page remounting. Session-only; cleared on the next start or
   * when the task leaves its queue.
   */
  taskQueueGates: Record<string, { gateId: string; withMessage: boolean }>
  /** The top bar's Tasks button; on by default (Settings → Features → Interface). */
  showTasksButton: boolean
  /** The Tasks view's last Agents | Recent | Board | List choice. */
  tasksViewMode: TasksViewMode
  /**
   * The Tasks view's Agent filter, kept while the window lives so a task opened
   * from the view returns to the same list or folder board. Not persisted:
   * an agent id is profile-scoped and may be gone by the next launch.
   */
  tasksAgentFilter: string
  /**
   * The Tasks view's period filter, Last week until changed. Kept while the
   * window lives, like the Agent filter; every launch starts at a week.
   */
  tasksPeriod: TasksPeriod
  activeNoteId: string | null
  /**
   * A note whose sidebar row should scroll into view once, when it renders
   * active. One-shot intent from a note opened outside the list (Save to
   * Notes), so a row remounting — a folder re-expanded — does not scroll.
   */
  revealNoteId: string | null
  /**
   * The Notes list's tag filter (a tag key; a parent matches its nested tags),
   * or null for all notes. Kept across sidebar tab switches, never persisted.
   */
  notesTagFilter: string | null
  /**
   * A chat whose Chats-list row should scroll into view and flash once, without
   * the chat being opened. One-shot intent from the task page's "Show in the
   * Chats list"; the row clears it when it has shown itself.
   */
  revealChatId: string | null
  /**
   * A dispatcher approval (`dispatch_gate`) the Inbox should scroll to and
   * mark once. One-shot intent from Run next answering `{ gate }`; the Inbox
   * clears it when the card has shown itself.
   */
  revealInboxGateId: string | null
  activeExternalAgentId: string | null
  /** Folder agent whose page is open (when activeView === 'local-agent'). */
  activeLocalAgentId: string | null
  /** The dashboard on screen (when activeView === 'dashboard'). Profile-scoped, so not persisted. */
  activeDashboardId: string | null
  /** The dashboard's chat panel is open (README D12). This window's session only. */
  dashboardPanelOpen: boolean
  /** The chat panel's width, px. This window's session only. */
  dashboardPanelWidth: number
  /**
   * The Chats view's own selection while the dashboard chat panel shows its
   * chat in the chat store: the Chats tab opens it instead of the panel's
   * chat. Null while no panel holds the store's selection.
   */
  dashboardChatsStash: { chatId: string | null } | null
  /**
   * A folder agent that was just scaffolded and still wants its one-shot AI
   * draft. One-shot intent, handed from the new-agent form to the agent page
   * — the same shape as `pendingAgentId` — so the page owns the request and
   * can show its progress, rather than a modal firing it as it unmounts.
   */
  pendingDraftAgentId: string | null
  /**
   * The Add an agent dialog, open at this step, or `null` while it is closed.
   * In the store rather than in the sidebar list that renders it, because two
   * places open it: the sidebar's `+` (at `choose`) and the empty agent pane's
   * "Create a local agent" card (`name`) and "Other types of agents" link
   * (`advanced`). The list keeps rendering it, with the catalog, A2A, ACP and
   * managed dialogs it hands off to.
   */
  addAgentDialog: AddAgentDialogStep | null
  /**
   * The Add an agent dialog was opened by the end of first run: its name step
   * greets a new user ("Welcome to Cinna!") instead of reading "New agent".
   * Same dialog, same create. Cleared whenever the dialog closes.
   */
  addAgentWelcome: boolean
  /**
   * New agent with this skill (skill links): the catalog skill the Add an agent
   * dialog adds to the agent it creates, and the link it came from (the offer
   * is raised again with it if that add fails). Set only while the dialog is
   * open; closing the dialog, for any reason, clears it.
   */
  newAgentSkill: NewAgentSkill | null
  /**
   * A folder agent whose Runs with Model select should take focus once its page
   * shows it — one-shot, from the composer's "no longer offered" row. Consumed
   * by the panel when the select is there and enabled.
   */
  pendingRuntimeModelFocusId: string | null
  /**
   * Folder agents whose one-shot AI draft is running now. Kept here rather
   * than in the page's mutation instance so leaving the agent page and coming
   * back still knows — the call in main keeps running either way. The agent's
   * new-chat composer holds sends while its id is listed.
   */
  draftingAgentIds: string[]
  /** Fixed mode's open/closed state; hover mode leaves it as it was. */
  sidebarOpen: boolean
  sidebarDocking: SidebarDocking
  /** The composer's voice-input microphone (`MediaDeviceInfo.deviceId`); null is the system default. */
  voiceInputDeviceId: string | null
  /** The composer's voice input button; Settings → Interface or its own menu turn it off. */
  showVoiceInput: boolean
  /**
   * The headphone button (EarPods click, the play/pause media key) drives voice
   * input while a composer is focused. Off by default: while on, Cinna holds
   * Now Playing, so other apps' media controls do not get the key.
   */
  voiceMediaControls: boolean
  /** Hover mode only: the sidebar is floating over the chat now. Not persisted. */
  sidebarPeek: boolean
  /**
   * Minimal view: an open chat with only its transcript on screen — the
   * sidebar, the top bar's buttons and the full composer animate away, and a
   * cloud input takes the composer's place. Session-only, never persisted;
   * leaving the chat view ends it (`setActiveView`).
   */
  minimalView: boolean
  /**
   * The file preview's Contents panel, as the user last left it. Only long
   * markdown files offer the panel, so it starts open.
   */
  previewContentsOpen: boolean
  /** The file preview fills the window. One choice for every preview, until the app restarts. */
  previewFullWindow: boolean
  togglePreviewFullWindow: () => void
  theme: Theme
  themePreference: ThemePreference
  extraUIAnimation: boolean
  /** A long table in the chat keeps its header row in view while it scrolls past. On by default. */
  stickyTableHeaders: boolean
  logsOpen: boolean
  agentStatusOpen: boolean
  /** Agent whose status detail the overlay should show (null = grid view). */
  agentStatusDetailId: string | null
  /**
   * Quick Navigation (the external controller's overlay): open, and the focus
   * — a column and a row in it. Shared by the overlay's keyboard and the
   * controller's router. Never persisted.
   */
  quickNavOpen: boolean
  quickNavColumn: QuickNavColumn
  quickNavIndex: number
  pendingAgentId: string | null
  /**
   * A chat mode to start the new-chat screen in — or `NO_CHAT_MODE` for none.
   * One-shot, like `pendingAgentId`; from a Chats-list group's start button.
   */
  pendingModeId: string | null
  verboseMode: boolean
  /** Chats list grouping; either, both or neither. */
  chatGroupByAgent: boolean
  chatGroupByDate: boolean
  /** Running and unread chats drawn in their own block above Pinned; off by default. */
  chatShowActive: boolean
  /** Chats left with an unsent message drawn in their own block below Pinned; on unless turned off. */
  chatShowDrafts: boolean
  /**
   * The user's open/closed choice per Chats-list group key (`chatGroups.ts`),
   * true = closed. A key with no entry follows the group's default.
   */
  chatGroupCollapsed: Record<string, boolean>
  setAgentPageMode: (mode: 'chat' | 'settings') => void
  setAgentPageTabRequest: (tab: AgentPageTabRequest | null) => void
  setCatalogItemRequest: (uuid: string | null) => void
  setActiveView: (view: ActiveView) => void
  setSettingsMenu: (tab: SettingsMenu) => void
  setSidebarTab: (tab: SidebarTab) => void
  setActiveJobId: (id: string | null) => void
  setActiveCinnaRunId: (id: string | null) => void
  setActiveTaskId: (id: string | null) => void
  setTaskOpenedFromTasks: (fromTasks: boolean) => void
  setTaskPageTab: (taskId: string, tab: TaskPageTab) => void
  /** Record (`gateId`) or clear (null) the approval a task's start is waiting on. */
  setTaskQueueGate: (taskId: string, gateId: string | null, withMessage?: boolean) => void
  /** Turning it off while the Tasks view is open leaves the view for the chats. */
  setShowTasksButton: (show: boolean) => void
  setTasksViewMode: (mode: TasksViewMode) => void
  setTasksAgentFilter: (filter: string) => void
  setTasksPeriod: (period: TasksPeriod) => void
  setActiveNoteId: (id: string | null) => void
  setRevealNoteId: (id: string | null) => void
  setNotesTagFilter: (key: string | null) => void
  setRevealChatId: (id: string | null) => void
  setRevealInboxGateId: (id: string | null) => void
  setActiveExternalAgentId: (id: string | null) => void
  setActiveLocalAgentId: (id: string | null) => void
  setActiveDashboardId: (id: string | null) => void
  setDashboardPanelOpen: (open: boolean) => void
  setDashboardPanelWidth: (width: number) => void
  setDashboardChatsStash: (stash: { chatId: string | null } | null) => void
  setPendingDraftAgentId: (id: string | null) => void
  setAddAgentDialog: (step: AddAgentDialogStep | null) => void
  /** Open the dialog at its name step as first run's welcome. */
  openFirstAgentWelcome: () => void
  setNewAgentSkill: (skill: NewAgentSkill | null) => void
  setPendingRuntimeModelFocusId: (id: string | null) => void
  addDraftingAgentId: (id: string) => void
  removeDraftingAgentId: (id: string) => void
  toggleSidebar: () => void
  setSidebarDocking: (docking: SidebarDocking) => void
  setVoiceInputDeviceId: (deviceId: string | null) => void
  setShowVoiceInput: (show: boolean) => void
  setVoiceMediaControls: (on: boolean) => void
  setSidebarPeek: (peek: boolean) => void
  setMinimalView: (on: boolean) => void
  /** Show the sidebar from code: opens it in fixed mode, peeks it in hover mode. */
  revealSidebar: () => void
  togglePreviewContents: () => void
  toggleTheme: () => void
  setThemePreference: (preference: ThemePreference) => void
  setExtraUIAnimation: (enabled: boolean) => void
  setStickyTableHeaders: (enabled: boolean) => void
  setLogsOpen: (open: boolean) => void
  setAgentStatusOpen: (open: boolean) => void
  setAgentStatusDetailId: (id: string | null) => void
  /** Opening puts the focus on the first recent session. */
  setQuickNavOpen: (open: boolean) => void
  setQuickNavFocus: (column: QuickNavColumn, index: number) => void
  setPendingAgentId: (id: string | null) => void
  setPendingModeId: (id: string | null) => void
  toggleVerboseMode: () => void
  toggleChatGroupByAgent: () => void
  toggleChatGroupByDate: () => void
  toggleChatShowActive: () => void
  toggleChatShowDrafts: () => void
  setChatGroupCollapsed: (key: string, collapsed: boolean) => void
  expandChatGroups: (keys: string[]) => void
}

export const useUIStore = create<UIStore>((set, get) => ({
  activeView: 'chat',
  agentPageMode: 'chat',
  agentPageTabRequest: null,
  catalogItemRequest: null,
  settingsTab: 'chats',
  sidebarTab: 'chats',
  activeJobId: null,
  activeCinnaRunId: null,
  activeTaskId: null,
  taskOpenedFromTasks: false,
  taskPageTabs: {},
  taskQueueGates: {},
  showTasksButton: localStorage.getItem(TASKS_BUTTON_KEY) !== '0',
  tasksViewMode: readTasksViewMode(),
  tasksAgentFilter: 'all',
  tasksPeriod: 'week',
  activeNoteId: null,
  revealNoteId: null,
  notesTagFilter: null,
  revealChatId: null,
  revealInboxGateId: null,
  activeExternalAgentId: null,
  activeLocalAgentId: null,
  activeDashboardId: null,
  dashboardPanelOpen: false,
  dashboardPanelWidth: 400,
  dashboardChatsStash: null,
  pendingDraftAgentId: null,
  addAgentDialog: null,
  addAgentWelcome: false,
  newAgentSkill: null,
  pendingRuntimeModelFocusId: null,
  draftingAgentIds: [],
  sidebarOpen: localStorage.getItem(SIDEBAR_KEY) !== '0',
  sidebarDocking: readSidebarDocking(),
  voiceInputDeviceId: localStorage.getItem(VOICE_INPUT_DEVICE_KEY) || null,
  showVoiceInput: localStorage.getItem(VOICE_INPUT_SHOWN_KEY) === '1',
  voiceMediaControls: localStorage.getItem(VOICE_MEDIA_CONTROLS_KEY) === '1',
  sidebarPeek: false,
  minimalView: false,
  previewContentsOpen: localStorage.getItem(PREVIEW_CONTENTS_KEY) !== '0',
  theme: resolveTheme(readThemePreference()),
  themePreference: readThemePreference(),
  extraUIAnimation: localStorage.getItem(ANIMATION_KEY) !== '0',
  stickyTableHeaders: localStorage.getItem(STICKY_TABLE_HEADERS_KEY) !== '0',
  logsOpen: false,
  agentStatusOpen: false,
  agentStatusDetailId: null,
  quickNavOpen: false,
  quickNavColumn: 'recent',
  quickNavIndex: 0,
  pendingAgentId: null,
  pendingModeId: null,
  verboseMode: localStorage.getItem(VERBOSE_KEY) === '1',
  chatGroupByAgent: localStorage.getItem(CHAT_GROUP_BY_AGENT_KEY) === '1',
  chatGroupByDate: localStorage.getItem(CHAT_GROUP_BY_DATE_KEY) === '1',
  chatShowActive: localStorage.getItem(CHAT_SHOW_ACTIVE_KEY) === '1',
  chatShowDrafts: localStorage.getItem(CHAT_SHOW_DRAFTS_KEY) !== '0',
  chatGroupCollapsed: readChatGroupCollapsed(),
  setAgentPageMode: (mode) => set({ agentPageMode: mode }),
  setAgentPageTabRequest: (tab) => set({ agentPageTabRequest: tab === null ? null : normalizeAgentPageTab(tab) }),
  setCatalogItemRequest: (uuid) => set({ catalogItemRequest: uuid }),
  // Minimal view belongs to the chat view: any other view (a deep link, Inbox,
  // Settings) ends it, so it is never waiting there on the way back.
  setActiveView: (view) => navigate(() => set(view === 'chat' ? { activeView: view } : { activeView: view, minimalView: false })),
  setSettingsMenu: (tab) => set({ settingsTab: tab }),
  setSidebarTab: (tab) => set({ sidebarTab: tab }),
  setActiveJobId: (id) => navigate(() => set({ activeJobId: id })),
  setActiveCinnaRunId: (id) => set({ activeCinnaRunId: id }),
  setActiveTaskId: (id) => set({ activeTaskId: id }),
  setTaskOpenedFromTasks: (taskOpenedFromTasks) => set({ taskOpenedFromTasks }),
  setTaskPageTab: (taskId, tab) => set((s) => ({ taskPageTabs: { ...s.taskPageTabs, [taskId]: tab } })),
  setTaskQueueGate: (taskId, gateId, withMessage = true) => set((s) => {
    if (gateId === null) {
      if (!(taskId in s.taskQueueGates)) return s
      const { [taskId]: _gone, ...rest } = s.taskQueueGates
      return { taskQueueGates: rest }
    }
    const held = s.taskQueueGates[taskId]
    return held?.gateId === gateId && held.withMessage === withMessage ? s
      : { taskQueueGates: { ...s.taskQueueGates, [taskId]: { gateId, withMessage } } }
  }),
  setShowTasksButton: (showTasksButton) => {
    localStorage.setItem(TASKS_BUTTON_KEY, showTasksButton ? '1' : '0')
    set((state) => (!showTasksButton && state.activeView === 'tasks'
      ? { showTasksButton, activeView: 'chat' }
      : { showTasksButton }))
  },
  setTasksViewMode: (tasksViewMode) => {
    localStorage.setItem(TASKS_VIEW_MODE_KEY, tasksViewMode)
    set({ tasksViewMode })
  },
  setTasksAgentFilter: (tasksAgentFilter) => set({ tasksAgentFilter }),
  setTasksPeriod: (tasksPeriod) => set({ tasksPeriod }),
  setActiveNoteId: (id) => set({ activeNoteId: id }),
  setRevealNoteId: (id) => set({ revealNoteId: id }),
  setNotesTagFilter: (key) => set({ notesTagFilter: key }),
  setRevealChatId: (id) => set({ revealChatId: id }),
  setRevealInboxGateId: (id) => set({ revealInboxGateId: id }),
  setActiveExternalAgentId: (id) => set({ activeExternalAgentId: id, activeLocalAgentId: null }),
  setActiveLocalAgentId: (id) => set({ activeLocalAgentId: id, activeExternalAgentId: null }),
  setActiveDashboardId: (id) => set({ activeDashboardId: id }),
  setDashboardPanelOpen: (open) => set({ dashboardPanelOpen: open }),
  setDashboardPanelWidth: (width) => set({ dashboardPanelWidth: width }),
  setDashboardChatsStash: (dashboardChatsStash) => set({ dashboardChatsStash }),
  setPendingDraftAgentId: (id) => set({ pendingDraftAgentId: id }),
  // Closed (created, cancelled, handed off, or the list unmounted): no skill stays queued for the next opening.
  setAddAgentDialog: (step) => set(step === null ? { addAgentDialog: null, newAgentSkill: null, addAgentWelcome: false } : { addAgentDialog: step }),
  openFirstAgentWelcome: () => set({ addAgentDialog: 'name', addAgentWelcome: true }),
  setNewAgentSkill: (skill) => set({ newAgentSkill: skill }),
  setPendingRuntimeModelFocusId: (id) => set({ pendingRuntimeModelFocusId: id }),
  addDraftingAgentId: (id) =>
    set((state) =>
      state.draftingAgentIds.includes(id) ? state : { draftingAgentIds: [...state.draftingAgentIds, id] }
    ),
  removeDraftingAgentId: (id) =>
    set((state) =>
      state.draftingAgentIds.includes(id)
        ? { draftingAgentIds: state.draftingAgentIds.filter((entry) => entry !== id) }
        : state
    ),
  toggleSidebar: () =>
    set((state) => {
      const next = !state.sidebarOpen
      localStorage.setItem(SIDEBAR_KEY, next ? '1' : '0')
      return { sidebarOpen: next }
    }),
  // Into hover: hidden until the pointer reaches the edge. Back to fixed: docked
  // open, since the user just asked for the sidebar to stay.
  // The open key is written first, so another window reading the docking
  // change never sees the old closed state beside it.
  setSidebarDocking: (docking) => {
    if (docking === 'fixed') localStorage.setItem(SIDEBAR_KEY, '1')
    localStorage.setItem(SIDEBAR_DOCKING_KEY, docking)
    set(docking === 'fixed' ? { sidebarDocking: docking, sidebarOpen: true, sidebarPeek: false } : { sidebarDocking: docking, sidebarPeek: false })
  },
  setSidebarPeek: (sidebarPeek) => set({ sidebarPeek }),
  setMinimalView: (minimalView) => set({ minimalView }),
  setVoiceInputDeviceId: (voiceInputDeviceId) => {
    if (voiceInputDeviceId) localStorage.setItem(VOICE_INPUT_DEVICE_KEY, voiceInputDeviceId)
    else localStorage.removeItem(VOICE_INPUT_DEVICE_KEY)
    set({ voiceInputDeviceId })
  },
  setShowVoiceInput: (showVoiceInput) => {
    localStorage.setItem(VOICE_INPUT_SHOWN_KEY, showVoiceInput ? '1' : '0')
    set({ showVoiceInput })
  },
  setVoiceMediaControls: (voiceMediaControls) => {
    localStorage.setItem(VOICE_MEDIA_CONTROLS_KEY, voiceMediaControls ? '1' : '0')
    set({ voiceMediaControls })
  },
  revealSidebar: () => {
    const state = get()
    if (state.sidebarDocking === 'hover') {
      if (!state.sidebarPeek) set({ sidebarPeek: true })
    } else if (!state.sidebarOpen) {
      state.toggleSidebar()
    }
  },
  previewFullWindow: false,
  togglePreviewFullWindow: () => set((state) => ({ previewFullWindow: !state.previewFullWindow })),
  togglePreviewContents: () =>
    set((state) => {
      const next = !state.previewContentsOpen
      localStorage.setItem(PREVIEW_CONTENTS_KEY, next ? '1' : '0')
      return { previewContentsOpen: next }
    }),
  // The footer always chooses a fixed theme, including when following System.
  toggleTheme: () => get().setThemePreference(get().theme === 'dark' ? 'light' : 'dark'),
  setThemePreference: (themePreference) => {
    localStorage.setItem('cinna-theme', themePreference)
    const theme = resolveTheme(themePreference)
    applyTheme(theme)
    set({ themePreference, theme })
  },
  setExtraUIAnimation: (extraUIAnimation) => {
    localStorage.setItem(ANIMATION_KEY, extraUIAnimation ? '1' : '0')
    set({ extraUIAnimation })
  },
  setStickyTableHeaders: (stickyTableHeaders) => {
    localStorage.setItem(STICKY_TABLE_HEADERS_KEY, stickyTableHeaders ? '1' : '0')
    set({ stickyTableHeaders })
  },
  setLogsOpen: (open) => set({ logsOpen: open }),
  setAgentStatusOpen: (open) => set({ agentStatusOpen: open }),
  setAgentStatusDetailId: (id) => set({ agentStatusDetailId: id }),
  setQuickNavOpen: (open) => set(open ? { quickNavOpen: true, quickNavColumn: 'recent', quickNavIndex: 0 } : { quickNavOpen: false }),
  setQuickNavFocus: (column, index) => set({ quickNavColumn: column, quickNavIndex: index }),
  setPendingAgentId: (id) => set({ pendingAgentId: id }),
  setPendingModeId: (id) => set({ pendingModeId: id }),
  toggleVerboseMode: () =>
    set((state) => {
      const next = !state.verboseMode
      localStorage.setItem(VERBOSE_KEY, next ? '1' : '0')
      return { verboseMode: next }
    }),
  toggleChatGroupByAgent: () =>
    set((state) => {
      const next = !state.chatGroupByAgent
      localStorage.setItem(CHAT_GROUP_BY_AGENT_KEY, next ? '1' : '0')
      return { chatGroupByAgent: next }
    }),
  toggleChatGroupByDate: () =>
    set((state) => {
      const next = !state.chatGroupByDate
      localStorage.setItem(CHAT_GROUP_BY_DATE_KEY, next ? '1' : '0')
      return { chatGroupByDate: next }
    }),
  toggleChatShowActive: () =>
    set((state) => {
      const next = !state.chatShowActive
      localStorage.setItem(CHAT_SHOW_ACTIVE_KEY, next ? '1' : '0')
      return { chatShowActive: next }
    }),
  toggleChatShowDrafts: () =>
    set((state) => {
      const next = !state.chatShowDrafts
      localStorage.setItem(CHAT_SHOW_DRAFTS_KEY, next ? '1' : '0')
      return { chatShowDrafts: next }
    }),
  setChatGroupCollapsed: (key, collapsed) =>
    set((state) => {
      const next = { ...state.chatGroupCollapsed, [key]: collapsed }
      writeChatGroupCollapsed(next)
      return { chatGroupCollapsed: next }
    }),
  // An explicit "open", so a group closed only by default opens too.
  expandChatGroups: (keys) =>
    set((state) => {
      if (keys.every((key) => state.chatGroupCollapsed[key] === false)) return state
      const next = { ...state.chatGroupCollapsed }
      for (const key of keys) next[key] = false
      writeChatGroupCollapsed(next)
      return { chatGroupCollapsed: next }
    })
}))

/** Whether a sidebar tab is shown: the optional ones only once turned on. */
export const isSidebarTabEnabled = (flags: CapabilityFlags, tab: SidebarTab): boolean =>
  tab === 'notes' ? flags.notesEnabled : tab === 'dashboards' ? flags.dashboardsEnabled : true

/**
 * The capability a sidebar tab or center belongs to when that capability is
 * not on — the screen the sidebar has to leave for Chats — or null.
 */
export function disabledCapabilityOnScreen(
  state: CapabilityFlags & Pick<UIStore, 'sidebarTab' | 'activeView'>
): CapabilityTab | null {
  for (const tab of Object.keys(CAPABILITY_VIEWS) as CapabilityTab[]) {
    if (isSidebarTabEnabled(state, tab)) continue
    if (state.sidebarTab === tab || state.activeView === CAPABILITY_VIEWS[tab]) return tab
  }
  return null
}

/**
 * Whether the sidebar is on screen, in either docking mode. Minimal view hides
 * it without touching `sidebarOpen` / `sidebarDocking`, so leaving minimal
 * returns exactly the state it left.
 */
export const selectSidebarVisible = (state: Pick<UIStore, 'sidebarDocking' | 'sidebarOpen' | 'sidebarPeek' | 'minimalView'>): boolean =>
  !state.minimalView && (state.sidebarDocking === 'fixed' ? state.sidebarOpen : state.sidebarPeek)

applyTheme(useUIStore.getState().theme)
const systemTheme = window.matchMedia?.('(prefers-color-scheme: dark)')
const followSystemTheme = (): void => {
  if (useUIStore.getState().themePreference !== 'system') return
  const theme = resolveTheme('system')
  applyTheme(theme)
  useUIStore.setState({ theme })
}
systemTheme?.addEventListener('change', followSystemTheme)
const syncAppearance = (event: StorageEvent): void => {
  if (event.key === 'cinna-theme' || event.key === null) {
    const themePreference = readThemePreference()
    const theme = resolveTheme(themePreference)
    applyTheme(theme)
    useUIStore.setState({ themePreference, theme })
  }
  if (event.key === TASKS_BUTTON_KEY || event.key === null) {
    const show = localStorage.getItem(TASKS_BUTTON_KEY) !== '0'
    if (show !== useUIStore.getState().showTasksButton) useUIStore.getState().setShowTasksButton(show)
  }
  if (event.key === VOICE_INPUT_SHOWN_KEY || event.key === null) {
    useUIStore.setState({ showVoiceInput: localStorage.getItem(VOICE_INPUT_SHOWN_KEY) === '1' })
  }
  if (event.key === VOICE_MEDIA_CONTROLS_KEY || event.key === null) {
    useUIStore.setState({ voiceMediaControls: localStorage.getItem(VOICE_MEDIA_CONTROLS_KEY) === '1' })
  }
  if (event.key === ANIMATION_KEY || event.key === null) {
    useUIStore.setState({ extraUIAnimation: localStorage.getItem(ANIMATION_KEY) !== '0' })
  }
  if (event.key === STICKY_TABLE_HEADERS_KEY || event.key === null) {
    useUIStore.setState({ stickyTableHeaders: localStorage.getItem(STICKY_TABLE_HEADERS_KEY) !== '0' })
  }
  if (event.key === SIDEBAR_DOCKING_KEY || event.key === null) {
    const sidebarDocking = readSidebarDocking()
    if (sidebarDocking !== useUIStore.getState().sidebarDocking) {
      // Switching to fixed docks it open, in every window.
      useUIStore.setState(sidebarDocking === 'fixed' ? { sidebarDocking, sidebarPeek: false, sidebarOpen: true } : { sidebarDocking, sidebarPeek: false })
    }
  }
}
window.addEventListener('storage', syncAppearance)
if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    systemTheme?.removeEventListener('change', followSystemTheme)
    window.removeEventListener('storage', syncAppearance)
  })
}
