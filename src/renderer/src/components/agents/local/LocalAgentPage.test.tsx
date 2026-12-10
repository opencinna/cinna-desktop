import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup as cleanupPage, render, screen, fireEvent, within } from '@testing-library/react'
import { createElement, useEffect } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { LocalAgentDto } from '../../../../../shared/localAgents'

/**
 * The page's own decisions: which controls sit above the fold, and what the
 * tabs show. Everything under the header — the runtime panel, the menus, the
 * cards — is its own component with its own hooks and IPC, and each is stubbed
 * to a labelled marker so this file pins the *page*, not half the app.
 *
 * "Start chat" is here because it is the page's primary action and because it
 * was once a hard-coded `disabled` button: the runner could serve a turn since
 * Phase 6 and nothing in the renderer could reach it. It uses the mechanism
 * `AgentStatusOverlay`'s own "Start chat" already proves — `setActiveView('chat')`
 * + `setPendingAgentId` — plus the sidebar move the sidebar row's chat button
 * already makes, so only those three calls are pinned.
 */

let pageMode: 'chat' | 'settings' = 'settings'
let draftingAgentIds: string[] = []
let tabRequest: string | null = null
const setAgentPageTabRequest = vi.fn((tab: string | null) => { tabRequest = tab })
const setAgentPageMode = vi.fn((mode: 'chat' | 'settings') => { pageMode = mode })
beforeEach(() => { pageMode = 'settings'; draftingAgentIds = []; listedShare = null; tabRequest = null; vi.clearAllMocks() })
const setActiveView = vi.fn()
const setPendingAgentId = vi.fn()
const setSidebarTab = vi.fn()
vi.mock('../../../stores/ui.store', () => ({
  useUIStore: Object.assign((selector: (s: Record<string, unknown>) => unknown) =>
    selector({
      activeLocalAgentId: 'folder:alpha',
      agentPageMode: pageMode,
      setAgentPageMode,
      agentPageTabRequest: tabRequest,
      setAgentPageTabRequest,
      setActiveLocalAgentId: vi.fn(),
      pendingDraftAgentId: null,
      setPendingDraftAgentId: vi.fn(),
      draftingAgentIds,
      setActiveView,
      setPendingAgentId,
      setSidebarTab
    }), { getState: () => ({ pendingRuntimeModelFocusId: null }) })
}))

let AGENT: LocalAgentDto

vi.mock('../../../hooks/useLocalAgents', () => ({
  // `useAgentGrants` (useVault) builds on these for any agent, vault or not.
  LOCAL_AGENTS_KEY: ['local-agents'],
  localAgentKey: (id: string) => ['local-agents', id],
  localAgentGrantsKey: (id: string) => ['local-agent-grants', id],
  useForgetAgentGrants: () => ({ mutate: vi.fn(), isPending: false }),
  useLocalAgent: () => ({ data: AGENT, isLoading: false, error: null }),
  // The page's empty placeholder branches on whether there is an agents folder
  // at all; with one, it reads as it always did.
  useAgentsHomeQuestion: () => 'ready',
  useDraftLocalAgent: () => ({ isPending: false, data: undefined, mutate: vi.fn() }),
  useOpenAgentPath: () => ({ mutate: vi.fn() }),
  useRescanLocalAgents: () => ({ mutate: vi.fn(), isPending: false }),
  useStampAgentIdentity: () => ({ mutate: vi.fn(), isPending: false, error: null }),
  // Two standing grants, so the tab's count badge has something to render. The
  // card itself is a marker here; its own behaviour is in `PermissionsCard.test.tsx`.
  useLocalAgentGrants: () => ({
    data: [
      { key: 'bash::make test', action: 'bash', pattern: 'make test', decidedAt: 1 },
      {
        key: 'webfetch::https://x.test/*',
        action: 'webfetch',
        pattern: 'https://x.test/*',
        decidedAt: 2
      }
    ]
  })
}))

vi.mock('../../layout/ChatWorkspace', () => ({
  ChatWorkspace: ({ agentId }: { agentId: string }) =>
    createElement('textarea', { 'aria-label': `Chat with ${agentId}` })
}))

const marker = (name: string) => () => createElement('div', { 'data-marker': name }, name)
// The compact row renders what it is given after the runtime badges — the
// sharing badge — so the marker does too.
vi.mock('./RuntimePanel', () => ({
  RuntimePanel: ({ leading }: { leading?: unknown }) =>
    createElement('div', { 'data-marker': 'runtime' }, leading as never, 'runtime')
}))
vi.mock('./ReadinessStrip', () => ({
  ReadinessStrip: ({ drafting }: { drafting: boolean }) =>
    createElement('div', { 'data-marker': 'readiness-strip', 'data-drafting': String(drafting) })
}))
vi.mock('./QuickActionsMenu', () => ({
  QuickActionsMenu: ({ onAdd }: { onAdd: (target: string) => void }) =>
    createElement('div', { 'data-marker': 'add-menu' }, 'add-menu',
      ...['credentials', 'addons', 'schedules'].map((target) =>
        createElement('button', { key: target, type: 'button', onClick: () => onAdd(target) }, `add ${target}`)))
}))
vi.mock('./AgentActionsMenu', () => ({ AgentActionsMenu: marker('actions') }))
vi.mock('./sharing/AgentShareBadge', () => ({
  AgentShareBadge: ({ onOpenSharing }: { onOpenSharing: () => void }) =>
    createElement('button', { type: 'button', 'data-marker': 'share-badge', onClick: onOpenSharing }, 'share-badge')
}))
/** The tab registers its own error line while mounted, as the real one does. */
vi.mock('./sharing/SharingTab', () => ({
  SharingTab: ({ bindActionErrors }: { bindActionErrors: (sink: ((m: string | null) => void) | null) => void }) => {
    useEffect(() => {
      bindActionErrors(() => {})
      return () => bindActionErrors(null)
    }, [bindActionErrors])
    return createElement('div', { 'data-marker': 'sharing-tab' }, 'sharing-tab')
  }
}))
// Rendered only when offered, as the real banner returns null otherwise.
vi.mock('./sharing/BringTogetherBanner', () => ({
  BringTogetherBanner: ({ initialOffered }: { initialOffered: boolean }) =>
    initialOffered ? createElement('div', { 'data-marker': 'bring-together-banner' }, 'bring-together-banner') : null
}))
/** What the page handed the share actions: its refusal route. */
let shareOptions: { onError: (message: string | null) => void } | null = null
vi.mock('./sharing/useShareActions', () => ({
  useShareActions: (_id: string, options: { onError: (message: string | null) => void }) => {
    shareOptions = options
    return {
    update: vi.fn(),
    updatePending: false,
    openShareChanges: vi.fn(),
    bringTogether: vi.fn(),
    bringTogetherPending: false,
    finish: vi.fn(),
    finishPending: false,
    discard: vi.fn(),
    discardPending: false,
    notNow: vi.fn(),
    dialogs: null
    }
  }
}))
/** The agent's entry in the statuses list: null = not shared. */
let listedShare: unknown = null
vi.mock('../../../hooks/useSharing', () => ({ useListedShareStatus: () => listedShare }))
vi.mock('./ManifestCards', () => ({
  DescriptionCard: marker('description-card'),
  ExamplePromptsCard: marker('prompts-card')
}))
vi.mock('./PromptDocCard', () => ({
  KIT_PROMPT_CARDS: [{ prompt: 'workflow' }, { prompt: 'entrypoint' }, { prompt: 'refiner' }],
  PromptDocCard: ({ prompt }: { prompt: string }) =>
    createElement('div', { 'data-marker': `doc-${prompt}` }, `doc-${prompt}`)
}))
vi.mock('./BareAgentCards', () => ({
  BareNameCard: marker('bare-name-card'),
  BareReadmeCard: marker('bare-readme-card')
}))
vi.mock('./ReadOnlyCards', () => ({
  CommandsCard: marker('commands-card'),
  StatusCard: marker('status-card')
}))
vi.mock('./FolderTab', () => ({ FolderTab: marker('folder-tab') }))
vi.mock('./ServiceCredentialsTab', () => ({
  ServiceCredentialsTab: marker('credentials-tab'),
  VaultCredentialsTab: marker('vault-credentials-tab')
}))
// Its locked / reading / read branches are pinned in `security/VaultLockedCard.test.tsx`.
vi.mock('./VaultOverview', () => ({ VaultOverview: marker('vault-overview') }))
vi.mock('./PermissionsCard', () => ({ PermissionsCard: marker('permissions-card') }))
vi.mock('./security/AgentVaultSection', () => ({ AgentVaultSection: marker('agent-vault-section') }))
const addonsBadge: { count: number; problems: number; skills?: number } = { count: 0, problems: 0 }
vi.mock('./AgentAddonsTab', () => ({
  AgentAddonsTab: ({ addRequested, onAddHandled }: { addRequested?: boolean; onAddHandled?: () => void }) =>
    createElement('div', { 'data-marker': 'addons-tab', 'data-add': String(addRequested), onClick: onAddHandled }, 'addons-tab'),
  useAddonsBadge: () => addonsBadge
}))

let repositories: string[] = []
const listRepositories = vi.fn(async (_agentId: string) => repositories.map((repo) => ({ repo })))
// The real hook and count, over a fake bridge; the tab's own behaviour is in `AgentRepositoriesTab.test.tsx`.
window.api = {
  ...window.api, localAgents: { listRepositories },
  agentSessions: { active: async () => ({ ok: true, sessions: [] }), onChanged: () => () => undefined },
  taskDispatch: { onChanged: () => () => undefined },
  chat: { onTitleUpdated: () => () => undefined }
} as never
vi.mock('./AgentRepositoriesTab', async (original) => ({
  ...(await original<typeof import('./AgentRepositoriesTab')>()),
  AgentRepositoriesTab: marker('repositories-tab')
}))

const tasksBadge = { paused: false }
vi.mock('./AgentTasksTab', () => ({
  AgentTasksTab: marker('tasks-tab'),
  useTasksTabBadge: () => tasksBadge
}))

const { LocalAgentPage } = await import('./LocalAgentPage')

function agent(overrides: Partial<LocalAgentDto> = {}): LocalAgentDto {
  return {
    id: 'folder:alpha',
    name: 'Alpha',
    description: 'Watches the alpha feed.',
    path: '/tmp/agents/alpha',
    rootId: 'root-1',
    readiness: 'ok',
    readinessReason: null,
    validation: { errors: [], warnings: [], infos: [] },
    commands: [],
    stamps: {},
    ...overrides
  } as LocalAgentDto
}

function renderPage(a: LocalAgentDto = agent()): ReturnType<typeof render> {
  AGENT = a
  const client = new QueryClient()
  return render(createElement(QueryClientProvider, { client }, createElement(LocalAgentPage)))
}

describe('LocalAgentPage — an agent in a vault', () => {
  const vaulted = (): LocalAgentDto =>
    agent({ path: '', vault: { vaultId: 'v1', state: 'locked', engine: 'claude' } })

  it('shows a lock in the title and offers none of the folder actions', () => {
    renderPage(vaulted())
    const title = screen.getByRole('heading', { level: 1 })
    expect(within(title).getByRole('img', { name: 'In a vault' })).toBeTruthy()
    // Add, the ⋯ menu (reveal, terminal, rename, trash) and the path's
    // Reveal all act on a folder that is inside the vault, not on this Mac.
    expect(screen.queryByText('add-menu')).toBeNull()
    expect(screen.queryByText('actions')).toBeNull()
    expect(screen.queryByRole('button', { name: /reveal/i })).toBeNull()
  })

  it('shows no runtime panel in settings, whose manifest is inside the vault', () => {
    renderPage(vaulted())
    expect(screen.queryByText('runtime')).toBeNull()
    cleanupPage()
    renderPage(agent())
    expect(screen.getByText('runtime')).toBeTruthy()
  })

  it('shows no runtime chips in chat mode either: the vault’s engine is not this Mac’s choice', () => {
    pageMode = 'chat'
    renderPage(vaulted())
    expect(screen.getByRole('textbox', { name: 'Chat with folder:alpha' })).toBeTruthy()
    expect(screen.queryByText('runtime')).toBeNull()
  })

  it('keeps Security and drops the tabs that read the folder on disk', () => {
    renderPage(vaulted())
    // The text without the count badges ('Security2' carries the grants).
    const names = screen.getAllByRole('tab').map((tab) => (tab.textContent ?? '').replace(/\d+$/, ''))
    expect(names).toContain('Security')
    for (const gone of ['Commands', 'Schedules', 'Dashboards', 'Folder']) expect(names).not.toContain(gone)
  })

  it('drops Addons and Tasks too: no connectors and no task queue run for an agent in a vault', () => {
    renderPage(vaulted())
    const names = screen.getAllByRole('tab').map((tab) => (tab.textContent ?? '').replace(/\d+$/, ''))
    expect(names).toEqual(expect.arrayContaining(['Overview', 'Credentials', 'Security']))
    expect(names).not.toContain('Addons')
    expect(names).not.toContain('Tasks')
    cleanupPage()
    renderPage(agent())
    const host = screen.getAllByRole('tab').map((tab) => (tab.textContent ?? '').replace(/\d+$/, ''))
    expect(host).toEqual(expect.arrayContaining(['Addons', 'Tasks']))
  })

  it('reads Overview and Credentials from the vault, never the folder cards', () => {
    renderPage(agent({ path: '', description: '', vault: { vaultId: 'v1', state: 'locked', engine: 'claude' } } as Partial<LocalAgentDto>))
    expect(screen.getByText('vault-overview')).toBeTruthy()
    for (const card of ['status-card', 'description-card', 'prompts-card', 'doc-workflow']) expect(screen.queryByText(card)).toBeNull()
    // Its Overview is read-only, so the header carries no new-agent nudge either.
    expect(screen.queryByText(/A new agent — tell it/)).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: 'Credentials' }))
    expect(screen.getByText('vault-credentials-tab')).toBeTruthy()
    expect(screen.queryByText('credentials-tab')).toBeNull()
  })

  it('draws a host agent without the lock and with its folder actions', () => {
    renderPage(agent())
    expect(screen.queryByRole('img', { name: 'In a vault' })).toBeNull()
    expect(screen.getByText('add-menu')).toBeTruthy()
    expect(screen.getByText('actions')).toBeTruthy()
  })
})

describe('LocalAgentPage — Repositories', () => {
  const names = (): string[] => screen.getAllByRole('tab').map((tab) => (tab.textContent ?? '').replace(/\d+$/, ''))
  beforeEach(() => { repositories = [] })

  it('comes right after Commands, with a neutral count once there is one', async () => {
    repositories = ['acme/web', 'acme/api']
    renderPage()
    expect(names()[names().indexOf('Commands') + 1]).toBe('Repositories')
    const tab = await screen.findByRole('tab', { name: /^Repositories ?2$/ })
    expect(within(tab).getByText('2').className).toContain('text-[var(--color-text-muted)]')
    fireEvent.click(tab)
    expect(screen.getByText('repositories-tab')).toBeTruthy()
    expect(listRepositories).toHaveBeenCalledWith('folder:alpha')
  })

  it('wears no count for none, and is not there (nor asked for) on a bare agent or one in a vault', async () => {
    renderPage()
    await act(async () => {})
    expect(screen.getByRole('tab', { name: 'Repositories' }).textContent).toBe('Repositories')
    for (const hidden of [agent({ kind: 'bare' }), agent({ path: '', vault: { vaultId: 'v1', state: 'locked', engine: 'claude' } })]) {
      cleanupPage()
      listRepositories.mockClear()
      renderPage(hidden)
      await act(async () => {})
      expect(names()).not.toContain('Repositories')
      expect(listRepositories).not.toHaveBeenCalled()
    }
  })

  it('reads the folder again when the page goes from the chat to the settings', async () => {
    pageMode = 'chat'
    const client = new QueryClient()
    AGENT = agent()
    const page = () => createElement(QueryClientProvider, { client }, createElement(LocalAgentPage))
    const view = render(page())
    await act(async () => {})
    expect(listRepositories).toHaveBeenCalledTimes(1)
    // The agent cloned one during the chat; nothing announces it.
    repositories = ['acme/web']
    pageMode = 'settings'
    view.rerender(page())
    expect(await screen.findByRole('tab', { name: /^Repositories ?1$/ })).toBeTruthy()
    expect(listRepositories).toHaveBeenCalledTimes(2)
  })
})

describe('LocalAgentPage — chat and settings modes', () => {
  it('opens the preselected composer below the header and runtime in chat mode', () => {
    pageMode = 'chat'
    renderPage()
    expect(screen.getByText('runtime')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Settings' })).toBeTruthy()
    expect(screen.getByRole('textbox', { name: 'Chat with folder:alpha' })).toBeTruthy()
    expect(screen.queryByRole('tablist')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    expect(setAgentPageMode).toHaveBeenCalledWith('settings')
  })

  it('returns from settings to the agent composer without switching to Chats', () => {
    renderPage()
    fireEvent.click(screen.getByRole('button', { name: /start chat/i }))
    expect(setAgentPageMode).toHaveBeenCalledWith('chat')
    expect(setActiveView).not.toHaveBeenCalled()
    expect(setPendingAgentId).not.toHaveBeenCalled()
    expect(setSidebarTab).not.toHaveBeenCalled()
  })
})

describe('LocalAgentPage — switching agents', () => {
  it('keeps one Bring together banner and one composer while the sidebar switches agents', () => {
    pageMode = 'chat'
    listedShare = { state: 'diverged', teamChangesDeclined: false }
    const page = (): ReturnType<typeof createElement> =>
      createElement(QueryClientProvider, { client: new QueryClient() }, createElement(LocalAgentPage))
    const { rerender } = renderPage()
    for (const id of ['beta', 'gamma', 'alpha', 'beta']) {
      AGENT = agent({ id: `folder:${id}`, name: id })
      rerender(page())
      expect(screen.getAllByText('bring-together-banner')).toHaveLength(1)
      expect(screen.getAllByRole('textbox')).toHaveLength(1)
      expect(screen.getByRole('textbox', { name: `Chat with folder:${id}` })).toBeTruthy()
    }
  })
})

describe('LocalAgentPage — a tab asked for from elsewhere', () => {
  it('opens on the requested tab at first paint, then lets go of the request', () => {
    // The brief card's Add in Credentials. Mutation: ignore the request and
    // the page stays on Overview.
    tabRequest = 'credentials'
    renderPage()
    expect(screen.getByRole('tab', { name: /credentials/i }).getAttribute('aria-selected')).toBe('true')
    expect(screen.getByText('credentials-tab')).toBeTruthy()
    expect(setAgentPageTabRequest).toHaveBeenCalledWith(null)
  })
})

describe('LocalAgentPage — sharing', () => {
  const SHARED = { agentId: 'folder:alpha', state: 'up_to_date', remote: { kind: 'cinna' } }

  it('has a Sharing tab only for a shared agent, from the first paint', () => {
    renderPage()
    expect(screen.queryByRole('tab', { name: 'Sharing' })).toBeNull()
    cleanupPage()
    listedShare = SHARED
    renderPage()
    fireEvent.click(screen.getByRole('tab', { name: 'Sharing' }))
    expect(screen.getByText('sharing-tab')).toBeTruthy()
    expect(screen.queryByText('status-card')).toBeNull()
  })

  it('falls back to Overview once the agent is no longer shared', () => {
    listedShare = SHARED
    const { rerender } = renderPage()
    fireEvent.click(screen.getByRole('tab', { name: 'Sharing' }))
    expect(screen.getByText('sharing-tab')).toBeTruthy()
    listedShare = null
    rerender(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(LocalAgentPage)))
    expect(screen.queryByRole('tab', { name: 'Sharing' })).toBeNull()
    expect(screen.queryByText('sharing-tab')).toBeNull()
    expect(screen.getByText('status-card')).toBeTruthy()
  })

  it('puts the sharing badge in the chat header’s runtime row, and its click opens Settings', () => {
    pageMode = 'chat'
    renderPage()
    const runtime = document.querySelector('[data-marker="runtime"]')!
    const badge = runtime.querySelector('[data-marker="share-badge"]') as HTMLElement
    expect(badge).not.toBeNull()
    // No separate share line under the header any more.
    expect(document.querySelector('[data-share-line]')).toBeNull()
    fireEvent.click(badge)
    expect(setAgentPageMode).toHaveBeenCalledWith('settings')
  })

  it('clears a share refusal from the page’s slot once the Sharing tab’s own line takes over', () => {
    listedShare = SHARED
    renderPage()
    act(() => shareOptions!.onError('The team’s version couldn’t be reached.'))
    expect(screen.getByRole('alert').textContent).toContain('couldn’t be reached')
    fireEvent.click(screen.getByRole('tab', { name: 'Sharing' }))
    expect(screen.getByText('sharing-tab')).toBeTruthy()
    // The tab's line shows what comes next; the page's slot no longer repeats the old one.
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('moves focus to the Sharing tab after the badge opened it', () => {
    listedShare = SHARED
    pageMode = 'chat'
    const { rerender } = renderPage()
    fireEvent.click(document.querySelector('[data-marker="share-badge"]') as HTMLElement)
    // The store mock is not reactive; render the mode the click asked for.
    rerender(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(LocalAgentPage)))
    expect(document.activeElement?.id).toBe('agent-tab-sharing')
    expect(screen.getByText('sharing-tab')).toBeTruthy()
  })
})

describe('LocalAgentPage — drafting', () => {
  // The draft runs in main and outlives this page, so whether it is running is
  // read from the store by agent id, not from the page's own mutation instance
  // (which reports idle here). The composer's hold reads the same store, in
  // ChatWorkspace. Mutation: pass `draft.isPending` instead and the first fails.
  it('marks the strip while the store lists the agent as drafting', () => {
    pageMode = 'chat'
    draftingAgentIds = ['folder:alpha']
    const { container } = renderPage()
    expect(container.querySelector('[data-marker="readiness-strip"]')?.getAttribute('data-drafting')).toBe('true')
  })

  it('does not mark the strip for an agent that is not drafting', () => {
    pageMode = 'chat'
    draftingAgentIds = ['folder:other']
    const { container } = renderPage()
    expect(container.querySelector('[data-marker="readiness-strip"]')?.getAttribute('data-drafting')).toBe('false')
  })
})

describe('LocalAgentPage — layout', () => {
  it('Add opens the settings tab with a one-shot request, dropped when the user leaves the tab first', () => {
    renderPage()
    fireEvent.click(screen.getByRole('button', { name: 'add addons' }))
    expect(screen.getByText('addons-tab').dataset.add).toBe('true')
    // The tab opened its dialog.
    fireEvent.click(screen.getByText('addons-tab'))
    expect(screen.getByText('addons-tab').dataset.add).toBe('false')

    fireEvent.click(screen.getByRole('button', { name: 'add addons' }))
    fireEvent.click(screen.getByRole('tab', { name: /overview/i }))
    fireEvent.click(screen.getByRole('tab', { name: /addons/i }))
    expect(screen.getByText('addons-tab').dataset.add).toBe('false')
  })

  it('puts Add, Start chat, the actions menu and the runtime panel above the tabs', () => {
    renderPage()
    expect(screen.getByText('add-menu')).toBeTruthy()
    expect(screen.getByText('actions')).toBeTruthy()
    expect(screen.getByText('runtime')).toBeTruthy()
    expect(screen.getByRole('tablist', { name: /agent details/i })).toBeTruthy()
  })

  it('opens on Overview and switches the panel with the tabs', () => {
    renderPage(agent({ commands: [{ name: 'check' }] as LocalAgentDto['commands'] }))
    // The prompts sit on Overview under the cards that say what the agent is;
    // there is no Prompts tab. Mutation: move them back under a tab of their
    // own and the first half fails.
    expect(screen.getByText('status-card')).toBeTruthy()
    expect(screen.getByText('description-card')).toBeTruthy()
    expect(screen.getByText('doc-workflow')).toBeTruthy()
    expect(screen.getByText('doc-entrypoint')).toBeTruthy()
    expect(screen.getByText('doc-refiner')).toBeTruthy()
    expect(screen.queryByRole('tab', { name: /prompts/i })).toBeNull()

    fireEvent.click(screen.getByRole('tab', { name: /addons/i }))
    expect(screen.getByText('addons-tab')).toBeTruthy()
    expect(screen.queryByText('doc-workflow')).toBeNull()
    expect(screen.queryByText('description-card')).toBeNull()

    // The command count rides on the tab so a catalog is discoverable unopened.
    fireEvent.click(screen.getByRole('tab', { name: /commands/i }))
    expect(screen.getByText('commands-card')).toBeTruthy()

    // Permissions is a tab rather than a card on Overview: in the common case
    // it is a fixed paragraph plus "nothing remembered yet", which is knowledge
    // and not a control (`ux_rules.md` §2). Mutation: render
    // `<PermissionsCard>` under `tab === 'overview'` fails this. Since Agent
    // Vault the tab is Security (D9): the vault section first, then the card.
    expect(screen.queryByText('permissions-card')).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: /security/i }))
    expect(screen.getByText('agent-vault-section')).toBeTruthy()
    expect(screen.getByText('permissions-card')).toBeTruthy()

    fireEvent.click(screen.getByRole('tab', { name: /folder/i }))
    expect(screen.getByText('folder-tab')).toBeTruthy()
  })

  it('counts standing permissions on their tab, the way Commands counts a catalog', () => {
    // The badge is what makes a grant the user made weeks ago discoverable
    // without opening the tab — the same rule the Commands and Folder counts
    // follow. Mutation: drop the badge and a standing rule is invisible until
    // someone goes looking for it.
    renderPage(agent())
    const tab = screen.getByRole('tab', { name: /security/i })
    expect(tab.textContent).toBe('Security2')
  })

  it('counts validation findings on the Folder tab, where a ready folder now keeps them', () => {
    renderPage(
      agent({
        validation: {
          errors: [],
          warnings: [{ code: 'w', message: 'No example prompts', path: null }],
          infos: []
        } as unknown as LocalAgentDto['validation']
      })
    )
    expect(screen.getByRole('tab', { name: /folder/i }).textContent).toContain('1')
  })

  it('puts a bare folder’s name, README and AGENT.md on Overview, and gives it Addons', () => {
    // The README is what the folder tells a *person*; `AGENT.md` is the whole
    // of what the agent is told — both describe the agent, so both are on the
    // tab that does. A bare folder takes MCP connectors like a kit one.
    renderPage(agent({ kind: 'bare' } as Partial<LocalAgentDto>))
    expect(screen.getByText('bare-name-card')).toBeTruthy()
    expect(screen.getByText('bare-readme-card')).toBeTruthy()
    expect(screen.getByText('doc-bare_prompt')).toBeTruthy()
    expect(screen.queryByText('doc-bare_readme')).toBeNull()

    fireEvent.click(screen.getByRole('tab', { name: /addons/i }))
    expect(screen.getByText('addons-tab')).toBeTruthy()
  })

  it('gives kit and bare agents a Tasks tab, badged while the queue is paused', () => {
    renderPage(agent())
    let tab = screen.getByRole('tab', { name: /^tasks/i })
    expect(tab.textContent).toBe('Tasks')
    fireEvent.click(tab)
    expect(screen.getByText('tasks-tab')).toBeTruthy()
    cleanupPage()

    tasksBadge.paused = true
    renderPage(agent({ kind: 'bare' } as Partial<LocalAgentDto>))
    tab = screen.getByRole('tab', { name: /^tasks/i })
    // A warning dot named for what it means, out of the flow so the tab row does not reflow.
    const badge = within(tab).getByRole('img', { name: 'Queue paused' })
    expect(badge.title).toBe('Queue paused')
    expect(badge.textContent).toBe('')
    expect(badge.className).toContain('--color-warning')
    expect(badge.className).toContain('absolute')
    expect(tab.className).toContain('relative')
    tasksBadge.paused = false
  })

  it('counts attached connectors on Addons, warning-toned when one is not connected', () => {
    // The count makes an agent's connectors discoverable unopened; the tone is
    // the only place a disconnected one is mentioned outside its tab.
    // Mutation: drop the problems branch and the second half fails.
    addonsBadge.count = 2
    addonsBadge.problems = 0
    const { unmount } = renderPage(agent())
    let badge = screen.getByRole('tab', { name: /addons/i }).querySelector('span')!
    expect(badge.textContent).toBe('2')
    expect(badge.title).toBe('2 connectors')
    unmount()

    addonsBadge.problems = 1
    renderPage(agent())
    badge = screen.getByRole('tab', { name: /addons/i }).querySelector('span')!
    // Like the Folder tab: the warning count is of what needs attention.
    expect(badge.textContent).toBe('1')
    expect(badge.title).toBe('1 of 2 connectors needs attention')
    expect(badge.className).toContain('--color-warning')
    addonsBadge.count = 0
    addonsBadge.problems = 0
  })

  it('names connectors and skills apart on the Addons badge', () => {
    Object.assign(addonsBadge, { count: 3, problems: 0, skills: 2 })
    const { unmount } = renderPage(agent())
    let badge = screen.getByRole('tab', { name: /addons/i }).querySelector('span')!
    expect(badge.textContent).toBe('3')
    expect(badge.title).toBe('1 connector, 2 skills')
    unmount()

    Object.assign(addonsBadge, { count: 2, problems: 1, skills: 2 })
    renderPage(agent())
    badge = screen.getByRole('tab', { name: /addons/i }).querySelector('span')!
    expect(badge.textContent).toBe('1')
    expect(badge.title).toBe('1 of 2 skills needs attention')
    Object.assign(addonsBadge, { count: 0, problems: 0, skills: undefined })
  })

  it('shows the description in the header, and a nudge when it is only the name', () => {
    renderPage()
    expect(screen.getByText('Watches the alpha feed.')).toBeTruthy()

    // A folder created from a name alone carries the name as its description
    // — the kit schema demands one — and repeating it under the heading would
    // read as a description rather than as the absence of one.
    renderPage(agent({ description: 'Alpha' }))
    expect(screen.getByText('A new agent — tell it what it should do to get started.')).toBeTruthy()
  })
})
