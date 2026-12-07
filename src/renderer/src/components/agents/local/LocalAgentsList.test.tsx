import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import { createElement } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentRootDto, LocalAgentDto } from '../../../../../shared/localAgents'
import type { AgentShareStatus } from '../../../../../shared/agentSharing'
import { SHARE_UI_TEXT } from '../../../utils/shareText'

/**
 * The sidebar row's chat action. It is the jobs row's run-now button with a
 * different verb: visible on hover, in a slot the row always reserves, and it
 * starts a chat the way the page's "Start chat" does — `setActiveView('chat')`
 * + `setPendingAgentId` — without also opening the agent page beside it.
 * Unlike the page's button it then moves the sidebar to Chats.
 *
 * The button is a *sibling* of the row, not a child: a labelled button inside
 * a `role="button"` joins the row's accessible name, and the row is found by
 * the agent's name alone in every E2E spec. As a sibling it can stay in the
 * tree (hidden by opacity, like the chat list's delete button), so it is also
 * reachable by keyboard.
 */

const setAgentPageMode = vi.fn()
const setActiveView = vi.fn()
const setPendingAgentId = vi.fn()
const setActiveLocalAgentId = vi.fn()
const setSidebarTab = vi.fn()
const dialogStore = vi.hoisted(() => ({ current: null as null | { setState: (s: { addAgentDialog: string | null }) => void } }))
let externalAgents: Array<Record<string, unknown>> = []
let showAgentSidebarSections = true
vi.mock('../../../hooks/useAppSettings', () => ({ useAppSettings: () => ({ data: { showAgentSidebarSections } }) }))
const setActiveExternalAgentId = vi.fn()
const applyUpdate = vi.hoisted(() => ({
  isPending: false,
  isError: false,
  variables: undefined as string | undefined,
  error: null as (Error & { code?: string }) | null,
  mutate: vi.fn(),
  reset: vi.fn()
}))
vi.mock('../../../hooks/useAgents', () => ({
  useAgents: () => ({ data: externalAgents }),
  useApplyBundleUpdate: () => applyUpdate
}))
vi.mock('../../../stores/ui.store', async () => {
  // The Add an agent dialog's open step is real store state: the `+` and the
  // empty pane both write it, and the list renders the dialog from it.
  const { create } = await import('zustand')
  const dialog = create<{ addAgentDialog: string | null }>(() => ({ addAgentDialog: null }))
  dialogStore.current = dialog
  const state = (): Record<string, unknown> => ({
    addAgentDialog: dialog.getState().addAgentDialog,
    setAddAgentDialog: (step: string | null) => dialog.setState({ addAgentDialog: step }),
    activeLocalAgentId,
    activeView: 'local-agent',
    setActiveLocalAgentId,
    setActiveExternalAgentId,
    setAgentPageMode,
    setActiveView,
    setPendingAgentId,
    setSidebarTab
  })
  // `getState` too: the catalog install lands through the store, not a hook.
  const useUIStore = Object.assign(
    (selector: (s: Record<string, unknown>) => unknown) => {
      dialog()
      return selector(state())
    },
    { getState: state }
  )
  return { useUIStore }
})

const ROOT: AgentRootDto = {
  id: 'root-1',
  path: '/tmp/agents',
  label: 'Agents',
  isDefault: true,
  kind: 'workshop',
  exists: true,
  agentCount: 1,
  truncated: false
} as AgentRootDto

let AGENTS: LocalAgentDto[] = []

const AGENT = {
  id: 'folder:alpha',
  name: 'Alpha',
  description: 'Alpha',
  path: '/tmp/agents/alpha',
  rootId: 'root-1',
  readiness: 'ok',
  readinessReason: null,
  status: null,
  validation: { errors: [], warnings: [], infos: [] },
  commands: [],
  stamps: {}
} as unknown as LocalAgentDto

vi.mock('../../../hooks/useLocalAgents', () => ({
  LOCAL_AGENTS_KEY: ['local-agents'],
  localAgentKey: (id: string) => ['local-agents', id],
  useLocalAgents: () => ({
    data: { roots: [ROOT], agents: AGENTS },
    isLoading: false,
    error: null
  }),
  useAgentCredentialBindings: () => ({ data: [] }),
  useAgentsHomeQuestion: () => 'ready',
  useRaiseAgentsHomeQuestion: () => undefined,
  useCreateAgentsHomeOnOpen: () => createHomeOnOpen(),
  useAgentsHomeSettling: () => homeSettling,
  useDeleteLocalAgent: (options?: { onSuccess?: (result: { agentId: string; trashed: boolean }) => void }) => {
    deleteOptions.current = options
    return { mutate: vi.fn(), isPending: false }
  },
  useRenameKitAgent: () => ({ mutate: vi.fn(), isPending: false }),
  useRenameLocalAgent: () => ({ mutate: vi.fn(), isPending: false }),
  useOpenAgentUploads: () => ({ mutateAsync: openUploads })
}))
const createHomeOnOpen = vi.fn()
let homeSettling = false
const deleteOptions: { current?: { onSuccess?: (result: { agentId: string; trashed: boolean }) => void } } = {}
let activeLocalAgentId: string | null = null
const openUploads = vi.fn(async () => undefined)
const openIn = vi.fn(async () => undefined)
vi.mock('../../../hooks/useLocalTools', () => ({ useOpenIn: () => ({ mutateAsync: openIn }) }))
vi.mock('../../../hooks/useProviders', () => ({ useProviders: () => ({ data: [] }) }))
let shareStatuses: AgentShareStatus[] = []
vi.mock('../../../hooks/useSharing', () => ({
  useShareStatuses: () => ({ data: shareStatuses }),
  useListedShareStatus: (agentId: string | null) =>
    agentId === null ? null : (shareStatuses.find((entry) => entry.agentId === agentId) ?? null),
  useGetFromLibrary: () => ({ mutate: vi.fn(), isPending: false, variables: undefined }),
  useUpdateShared: () => ({ mutate: vi.fn(), isPending: false, variables: undefined })
}))
let newAgentProps: { onCatalog?: () => void; initialStep?: string; onClose?: () => void } | null = null
vi.mock('./NewLocalAgentModal', () => ({
  NewLocalAgentModal: (props: { onCatalog?: () => void; initialStep?: string }) => {
    newAgentProps = props
    return null
  }
}))
let catalogProps: {
  onClose: () => void
  onInstall: (bundleId: string) => void
  onOpen: (agentId: string) => void
  installingBundleId: string | null
  installError: { bundleId: string; message: string } | null
  cloudUpdate?: {
    updatingInstallId: string | null
    error: { installId: string; message: string } | null
    onUpdate: (installId: string) => void
  }
  desktop?: unknown
} | null = null
vi.mock('../CatalogBrowserModal', () => ({
  CatalogBrowserModal: (props: NonNullable<typeof catalogProps>) => {
    catalogProps = props
    return createElement('div', { role: 'dialog', 'aria-label': 'Catalog' })
  }
}))

const openAgentTab = vi.fn()
vi.mock('../../../utils/agentNavigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../utils/agentNavigation')>()),
  openAgentTab: (...args: unknown[]) => openAgentTab(...args)
}))
vi.mock('./security/VaultTerminalDialog', () => ({
  VaultTerminalDialog: (props: { agentName: string }) => createElement('div', { role: 'dialog', 'aria-label': `Terminal ${props.agentName}` })
}))

const { useAuthStore } = await import('../../../stores/auth.store')
const { useToastStore } = await import('../../../stores/toast.store')
const { useAgentGroupsStore } = await import('../../../stores/agentGroups.store')
const { useCatalogInstallStore } = await import('../../../stores/catalogInstall.store')
const { LocalAgentsList } = await import('./LocalAgentsList')

function renderList(): ReturnType<typeof render> {
  const client = new QueryClient()
  return render(createElement(QueryClientProvider, { client }, createElement(LocalAgentsList)))
}

const CHAT = /start a new chat with alpha/i

// The dialog's step lives in a store, which outlives a render: start closed.
beforeEach(() => dialogStore.current?.setState({ addAgentDialog: null }))

describe('LocalAgentsList — the row’s chat button', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    AGENTS = [AGENT]
    externalAgents = []
    showAgentSidebarSections = true
    useAuthStore.setState({ currentUser: null })
  })

  it('groups Cinna agents under the active server immediately after Local', () => {
    useAuthStore.setState({ currentUser: { id: 'p1', type: 'cinna_user', username: 'u', displayName: 'U', hasPassword: false, cinnaServerUrl: 'https://core.example.com/api' } })
    externalAgents = [{ id: 'remote:1', name: 'Cloud helper', source: 'remote', protocol: 'a2a', enabled: true }]
    const view = renderList()
    const local = screen.getByText('Local')
    const server = screen.getByText('core.example.com')
    expect(local.compareDocumentPosition(server) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Cloud helper' }))
    expect(setActiveExternalAgentId).toHaveBeenCalledWith('remote:1')
    expect(setAgentPageMode).toHaveBeenCalledWith('chat')
    // The group titles are buttons too, and go with the sections.
    const titles = screen.getAllByRole('button', { name: / group$/ })
    const orderedButtons = screen.getAllByRole('button').filter((button) => !titles.includes(button)).map((button) => button.textContent)
    view.unmount()
    showAgentSidebarSections = false
    renderList()
    expect(screen.queryByText('Local')).toBeNull()
    expect(screen.queryByText('core.example.com')).toBeNull()
    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual(orderedButtons)
  })

  it.each([
    { protocol: 'a2a', description: 'A2A', driver: 'a2a' },
    { protocol: 'acp', description: 'Remote ACP', driver: 'acp', acpTransport: 'websocket', capabilities: { cwd: false } }
  ])('opens saved $protocol agents from the sidebar', (connection) => {
    externalAgents = [{ id: 'external-1', name: 'Remote helper', source: 'local', enabled: true, ...connection }]
    renderList()
    const local = screen.getByRole('button', { name: 'Alpha' })
    const remote = screen.getByRole('button', { name: /^Remote helper/ })
    expect(local.compareDocumentPosition(remote) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    fireEvent.click(remote)
    expect(setActiveExternalAgentId).toHaveBeenCalledWith('external-1')
    expect(setActiveView).toHaveBeenCalledWith('external-agent')
    expect(setAgentPageMode).toHaveBeenCalledWith('chat')
  })

  it('lends the row nothing: the row is a button named by the agent alone', () => {
    renderList()
    const row = screen.getByRole('button', { name: 'Alpha' })
    expect(row.tagName).toBe('BUTTON')
    expect(row.textContent).toBe('Alpha')
    // Present and reachable, not rendered on hover: no `tabindex="-1"`.
    const chat = screen.getByRole('button', { name: CHAT })
    expect(chat.getAttribute('tabindex')).toBeNull()
    expect(row.contains(chat)).toBe(false)
  })

  it('starts a chat the way the page’s Start chat does, without opening the page', () => {
    renderList()
    fireEvent.click(screen.getByRole('button', { name: CHAT }))
    expect(setActiveView).toHaveBeenCalledTimes(1)
    expect(setActiveView).toHaveBeenCalledWith('chat')
    expect(setPendingAgentId).toHaveBeenCalledWith('folder:alpha')
    // The sidebar follows the chat into the Chats tab.
    expect(setSidebarTab).toHaveBeenCalledWith('chats')
    expect(setActiveLocalAgentId).not.toHaveBeenCalled()
  })

  it('the row itself still opens the agent page', () => {
    renderList()
    fireEvent.click(screen.getByRole('button', { name: 'Alpha' }))
    expect(setActiveLocalAgentId).toHaveBeenCalledWith('folder:alpha')
    expect(setActiveView).toHaveBeenCalledWith('local-agent')
    expect(setPendingAgentId).not.toHaveBeenCalled()
    expect(setSidebarTab).not.toHaveBeenCalled()
  })

  it('is withheld on a row the chat could not attach to', () => {
    // A duplicate-id folder is listed but never indexed: the new-chat screen
    // would look it up, find nothing, and show nothing, and its page offers no
    // Start chat. The gate is `folderReadinessBlocksTurn`, so it also covers
    // an unparseable manifest, which cannot run a turn either.
    AGENTS = [
      {
        ...AGENT,
        id: 'folder:duplicate:alpha',
        readiness: 'invalid',
        readinessReason: 'Another folder already claims this id.',
        validation: { errors: [{ code: 'manifest.id.duplicate', message: 'Another folder already claims this id.', path: null }], warnings: [], infos: [] }
      } as unknown as LocalAgentDto
    ]
    renderList()
    expect(screen.getByRole('button', { name: /^Alpha/ })).toBeTruthy()
    expect(screen.queryByRole('button', { name: CHAT })).toBeNull()
  })

  it('is offered on a folder whose only problem is validation findings', () => {
    AGENTS = [
      {
        ...AGENT,
        readiness: 'invalid',
        readinessReason: '`slug` must equal the folder name.',
        validation: { errors: [{ code: 'manifest.slug.mismatch', message: '`slug` must equal the folder name.', path: null }], warnings: [], infos: [] }
      } as unknown as LocalAgentDto
    ]
    renderList()
    expect(screen.getByRole('button', { name: CHAT })).toBeTruthy()
  })
})

describe('LocalAgentsList — Install from catalog', () => {
  const CINNA = { id: 'p1', type: 'cinna_user', username: 'u', displayName: 'U', hasPassword: false }
  let setupStatus: ReturnType<typeof vi.fn>

  beforeEach(() => {
    vi.clearAllMocks()
    AGENTS = [AGENT]
    externalAgents = []
    newAgentProps = null
    catalogProps = null
    useCatalogInstallStore.setState({ installingBundleId: null, error: null, pendingSetup: null })
    setupStatus = vi.fn().mockResolvedValue({ status: 'ready', missing: [], setupUrl: null })
    window.api = {
      catalog: {
        quickInstall: vi.fn().mockResolvedValue({
          success: true,
          value: { installId: 'inst-1', bundleId: 'b', agentName: 'Invoices' }
        }),
        setupStatus
      },
      agents: {
        syncRemote: vi.fn().mockResolvedValue({ success: true }),
        list: vi.fn().mockResolvedValue([{ id: 'remote:inv', remoteTargetId: 'inst-1' }])
      },
      logger: { log: vi.fn().mockResolvedValue(undefined) }
    } as never
  })

  it('offers the catalog only to a Cinna account', () => {
    useAuthStore.setState({ currentUser: null })
    renderList()
    fireEvent.click(screen.getByRole('button', { name: 'Add an agent' }))
    expect(newAgentProps?.onCatalog).toBeUndefined()
  })

  it('lands on the installed agent, closing the catalog, with no setup when ready', async () => {
    useAuthStore.setState({ currentUser: CINNA as never })
    renderList()
    fireEvent.click(screen.getByRole('button', { name: 'Add an agent' }))
    act(() => newAgentProps!.onCatalog!())
    expect(screen.getByRole('dialog', { name: 'Catalog' })).toBeTruthy()

    act(() => catalogProps!.onInstall('b'))
    await waitFor(() => expect(setActiveExternalAgentId).toHaveBeenCalledWith('remote:inv'))
    expect(setActiveView).toHaveBeenCalledWith('external-agent')
    expect(setAgentPageMode).toHaveBeenCalledWith('chat')
    expect(screen.queryByRole('dialog', { name: 'Catalog' })).toBeNull()
    await waitFor(() => expect(setupStatus).toHaveBeenCalledWith('inst-1'))
    await act(async () => {})
    expect(useCatalogInstallStore.getState().pendingSetup).toBeNull()
  })

  it('raises setup over the agent when its credentials are incomplete, or unknown', async () => {
    setupStatus.mockRejectedValue(new Error('offline'))
    useAuthStore.setState({ currentUser: CINNA as never })
    renderList()
    fireEvent.click(screen.getByRole('button', { name: 'Add an agent' }))
    act(() => newAgentProps!.onCatalog!())
    act(() => catalogProps!.onInstall('b'))
    await waitFor(() =>
      expect(useCatalogInstallStore.getState().pendingSetup).toEqual({
        installId: 'inst-1',
        agentName: 'Invoices',
        profileId: 'p1'
      })
    )
    expect(setActiveExternalAgentId).toHaveBeenCalledWith('remote:inv')
  })

  it('still lands on the agent when the list was unmounted mid-install (a sidebar tab switch)', async () => {
    let finish!: (value: unknown) => void
    ;(window.api.catalog.quickInstall as ReturnType<typeof vi.fn>).mockReturnValue(
      new Promise((resolve) => (finish = resolve))
    )
    setupStatus.mockResolvedValue({ status: 'needs_setup', missing: [], setupUrl: null })
    useAuthStore.setState({ currentUser: CINNA as never })
    const view = renderList()
    fireEvent.click(screen.getByRole('button', { name: 'Add an agent' }))
    act(() => newAgentProps!.onCatalog!())
    act(() => catalogProps!.onInstall('b'))
    view.unmount()
    await act(async () => finish({ success: true, value: { installId: 'inst-1', bundleId: 'b', agentName: 'Invoices' } }))

    await waitFor(() => expect(setActiveExternalAgentId).toHaveBeenCalledWith('remote:inv'))
    expect(setActiveView).toHaveBeenCalledWith('external-agent')
    expect(setAgentPageMode).toHaveBeenCalledWith('chat')
    await waitFor(() =>
      expect(useCatalogInstallStore.getState().pendingSetup?.installId).toBe('inst-1')
    )
  })

  it('clears a stale install error when the catalog opens, and when it closes', () => {
    useAuthStore.setState({ currentUser: CINNA as never })
    useCatalogInstallStore.setState({ error: { bundleId: 'b', message: 'Quota reached.' } })
    renderList()
    fireEvent.click(screen.getByRole('button', { name: 'Add an agent' }))
    act(() => newAgentProps!.onCatalog!())
    expect(catalogProps!.installError).toBeNull()

    act(() => useCatalogInstallStore.setState({ error: { bundleId: 'b', message: 'Again.' } }))
    expect(catalogProps!.installError?.message).toBe('Again.')
    act(() => catalogProps!.onClose())
    expect(screen.queryByRole('dialog', { name: 'Catalog' })).toBeNull()
    expect(useCatalogInstallStore.getState().error).toBeNull()
  })

  it('closes the catalog when the profile changes', () => {
    useAuthStore.setState({ currentUser: CINNA as never })
    renderList()
    fireEvent.click(screen.getByRole('button', { name: 'Add an agent' }))
    act(() => newAgentProps!.onCatalog!())
    expect(screen.getByRole('dialog', { name: 'Catalog' })).toBeTruthy()
    act(() => useAuthStore.setState({ currentUser: { ...CINNA, id: 'p2' } as never }))
    expect(screen.queryByRole('dialog', { name: 'Catalog' })).toBeNull()
    // And it stays closed on the way back.
    act(() => useAuthStore.setState({ currentUser: CINNA as never }))
    expect(screen.queryByRole('dialog', { name: 'Catalog' })).toBeNull()
  })

  it('runs a cloud agent’s Update here, and hands the dialog its busy install and its failure', () => {
    useAuthStore.setState({ currentUser: CINNA as never })
    const client = new QueryClient()
    const tree = (): React.JSX.Element => createElement(QueryClientProvider, { client }, createElement(LocalAgentsList))
    const view = render(tree())
    fireEvent.click(screen.getByRole('button', { name: 'Add an agent' }))
    act(() => newAgentProps!.onCatalog!())
    expect(catalogProps!.desktop).toBeTruthy()
    expect(catalogProps!.cloudUpdate).toMatchObject({ updatingInstallId: null, error: null })
    act(() => catalogProps!.cloudUpdate!.onUpdate('inst-1'))
    expect(applyUpdate.mutate).toHaveBeenCalledWith('inst-1')

    Object.assign(applyUpdate, { isPending: true, variables: 'inst-1' })
    view.rerender(tree())
    expect(catalogProps!.cloudUpdate!.updatingInstallId).toBe('inst-1')

    Object.assign(applyUpdate, { isPending: false, isError: true, error: Object.assign(new Error('Environment busy.'), { code: 'request_failed' }) })
    view.rerender(tree())
    expect(catalogProps!.cloudUpdate!.error).toEqual({ installId: 'inst-1', message: 'Environment busy.' })

    // Closing the catalog forgets the finished update's failure.
    act(() => catalogProps!.onClose())
    expect(applyUpdate.reset).toHaveBeenCalled()
    Object.assign(applyUpdate, { isPending: false, isError: false, variables: undefined, error: null })
  })

  it('opens an installed agent from the catalog', () => {
    useAuthStore.setState({ currentUser: CINNA as never })
    renderList()
    fireEvent.click(screen.getByRole('button', { name: 'Add an agent' }))
    act(() => newAgentProps!.onCatalog!())
    act(() => catalogProps!.onOpen('remote:other'))
    expect(setActiveExternalAgentId).toHaveBeenCalledWith('remote:other')
    expect(setActiveView).toHaveBeenCalledWith('external-agent')
    expect(screen.queryByRole('dialog', { name: 'Catalog' })).toBeNull()
  })
})

/**
 * A shared row is drawn like any other: the sharing state is a badge on the
 * agent's page now, not a glyph in the sidebar.
 */
describe('LocalAgentsList — shared rows', () => {
  it('draws a shared row like any other, named by the agent alone', () => {
    vi.clearAllMocks()
    AGENTS = [AGENT]
    externalAgents = []
    showAgentSidebarSections = true
    useAuthStore.setState({ currentUser: null })
    shareStatuses = [{
      agentId: 'folder:alpha',
      remote: { kind: 'cinna', url: 'u', repoId: 'r', host: 'h', access: 'edit' },
      bundleId: null,
      state: 'unshared',
      headSha: 'a',
      remoteHeadSha: 'a',
      ahead: 1,
      behind: 0,
      changedFiles: 1,
      unshared: true,
      fetched: false,
      refusal: null,
      adoption: null,
      teamChangesDeclined: false
    }]
    renderList()
    expect(screen.getByRole('button', { name: 'Alpha' })).toBeTruthy()
    expect(screen.queryAllByRole('img')).toHaveLength(0)
    shareStatuses = []
  })
})

/**
 * Right-click on a folder-agent row: the page's occasional actions without
 * opening the page. Rename and Delete open their dialogs here, in the list.
 */
describe('LocalAgentsList — the row’s right-click menu', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    AGENTS = [{ ...AGENT, kind: 'kit', identity: 'manifest' } as LocalAgentDto]
    externalAgents = []
    showAgentSidebarSections = true
    shareStatuses = []
    useAuthStore.setState({ currentUser: null })
  })

  it('opens a menu with the six entries, without opening the page', () => {
    renderList()
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Alpha' }))
    const menu = screen.getByRole('menu', { name: 'Agent Alpha' })
    expect(Array.from(menu.querySelectorAll('[role="menuitem"]')).map((el) => el.textContent)).toEqual([
      'Reveal folder',
      'Open uploads folder',
      'Open terminal here',
      'Rename agent…',
      'Delete agent…'
    ])
    expect(menu.querySelectorAll('[role="separator"]')).toHaveLength(1)
    expect(setActiveLocalAgentId).not.toHaveBeenCalled()
  })

  it('reveals the folder and closes; opens the uploads folder by agent id', async () => {
    renderList()
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Alpha' }))
    await act(async () => {
      fireEvent.click(screen.getByRole('menuitem', { name: 'Reveal folder' }))
    })
    expect(openIn).toHaveBeenCalledWith({ folder: '/tmp/agents/alpha', action: 'reveal' })
    expect(screen.queryByRole('menu')).toBeNull()
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Alpha' }))
    await act(async () => {
      fireEvent.click(screen.getByRole('menuitem', { name: 'Open uploads folder' }))
    })
    expect(openUploads).toHaveBeenCalledWith('folder:alpha')
  })

  it('keeps a failed pick open with the reason', async () => {
    openIn.mockRejectedValueOnce(new Error('No terminal found.'))
    renderList()
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Alpha' }))
    await act(async () => {
      fireEvent.click(screen.getByRole('menuitem', { name: 'Open terminal here' }))
    })
    expect(screen.getByRole('menu')).toBeTruthy()
    expect(screen.getByRole('alert').textContent).toBe('No terminal found.')
  })

  it('opens the rename and the delete dialogs from the menu', () => {
    renderList()
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Alpha' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename agent…' }))
    expect(screen.queryByRole('menu')).toBeNull()
    expect(screen.getByRole('dialog', { name: 'Rename agent' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Alpha' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete agent…' }))
    expect(screen.getByRole('dialog', { name: 'Delete agent' })).toBeTruthy()
  })

  it('clears the selection after a delete only when it was the deleted agent', () => {
    renderList()
    activeLocalAgentId = 'folder:other'
    act(() => deleteOptions.current?.onSuccess?.({ agentId: 'folder:alpha', trashed: true }))
    expect(setActiveLocalAgentId).not.toHaveBeenCalled()
    activeLocalAgentId = 'folder:alpha'
    act(() => deleteOptions.current?.onSuccess?.({ agentId: 'folder:alpha', trashed: true }))
    expect(setActiveLocalAgentId).toHaveBeenCalledWith(null)
    activeLocalAgentId = null
  })

  it('names Delete for a bare agent and for a shared one as the page’s menu does', () => {
    AGENTS = [{ ...AGENT, kind: 'bare', identity: 'external' } as LocalAgentDto]
    const { unmount } = renderList()
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Alpha' }))
    expect(screen.getByRole('menuitem', { name: 'Remove agent…' })).toBeTruthy()
    unmount()
    AGENTS = [{ ...AGENT, kind: 'kit', identity: 'manifest' } as LocalAgentDto]
    shareStatuses = [{ agentId: 'folder:alpha' } as AgentShareStatus]
    renderList()
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Alpha' }))
    expect(screen.getByRole('menuitem', { name: SHARE_UI_TEXT.removeFromComputerMenu })).toBeTruthy()
  })
})

describe('LocalAgentsList — Add an agent and the empty list', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    AGENTS = [AGENT]
    externalAgents = []
    newAgentProps = null
    useAuthStore.setState({ currentUser: null })
  })

  it('creates a missing agents home when the tab opens', () => {
    renderList()
    expect(createHomeOnOpen).toHaveBeenCalled()
  })

  it('opens the dialog at its first step from the +, and at the step the store names', () => {
    renderList()
    expect(newAgentProps).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Add an agent' }))
    expect(newAgentProps?.initialStep).toBe('choose')
    act(() => newAgentProps!.onClose!())
    act(() => dialogStore.current!.setState({ addAgentDialog: 'advanced' }))
    expect(newAgentProps?.initialStep).toBe('advanced')
  })

  it('says only "No agents yet" when there is nothing at all', () => {
    AGENTS = []
    renderList()
    expect(screen.getByText('No agents yet')).toBeTruthy()
  })

  it('says nothing about an empty list while the home is still being settled', () => {
    AGENTS = []
    homeSettling = true
    try {
      renderList()
      expect(screen.queryByText('No agents yet')).toBeNull()
    } finally {
      homeSettling = false
    }
  })

  it('closes the dialog when the list unmounts, so it does not re-open on the next visit', async () => {
    const view = renderList()
    fireEvent.click(screen.getByRole('button', { name: 'Add an agent' }))
    expect(newAgentProps?.initialStep).toBe('choose')
    view.unmount()
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    newAgentProps = null
    renderList()
    expect(newAgentProps).toBeNull()
  })
})

describe('LocalAgentsList — a vault agent’s right-click menu', () => {
  type State = 'locked' | 'stopped' | 'booting' | 'unlocked' | 'locking' | 'error' | 'tampered'
  let state: State = 'stopped'
  let otherBuild: string | null = null
  const vault = {
    status: vi.fn(async () => ({ ok: true, data: statusOf() })),
    unlock: vi.fn(async (): Promise<unknown> => ({ ok: true, data: { ...statusOf(), state: 'unlocked' } })),
    lock: vi.fn(async (): Promise<unknown> => ({ ok: true, data: { ...statusOf(), state: 'locked' } })),
    destroy: vi.fn(async (): Promise<unknown> => ({ ok: true, data: undefined })),
    moveOut: vi.fn(async (): Promise<unknown> => ({ ok: true, data: { folderPath: '/tmp/agents/alpha' } }))
  }
  function statusOf(): Record<string, unknown> {
    return {
      agentId: 'folder:alpha', vaultId: 'v1', agentName: 'Alpha', engine: 'claude', state, until: null, lockAfterMs: 300_000,
      sizeBytes: 0, usedBytes: null, egress: { hosts: [] }, createdAt: 0, imageVersion: '', error: null, otherBuild
    }
  }
  function vaultAgent(): LocalAgentDto {
    return { ...AGENT, kind: 'kit', identity: 'manifest', vault: { vaultId: 'v1', state, engine: 'claude', otherBuild } } as LocalAgentDto
  }
  async function openMenu(): Promise<HTMLElement> {
    renderList()
    fireEvent.contextMenu(screen.getByRole('button', { name: /^Alpha/ }))
    const menu = screen.getByRole('menu', { name: 'Agent Alpha' })
    await waitFor(() => expect(vault.status).toHaveBeenCalled())
    return menu
  }
  const items = (menu: HTMLElement): (string | null)[] =>
    Array.from(menu.querySelectorAll('[role="menuitem"]')).map((el) => el.textContent)

  beforeEach(() => {
    vi.clearAllMocks()
    state = 'stopped'
    otherBuild = null
    AGENTS = [vaultAgent()]
    externalAgents = []
    showAgentSidebarSections = true
    shareStatuses = []
    activeLocalAgentId = null
    useAuthStore.setState({ currentUser: null })
    useToastStore.setState({ toast: null })
    ;(window as unknown as { api: unknown }).api = { vault }
  })

  it('offers Unlock, the settings and the ways out of a locked vault, without opening the page', async () => {
    const menu = await openMenu()
    expect(items(menu)).toEqual(['Unlock', 'Vault settings', 'Move out of vault', 'Delete vault'])
    expect(menu.querySelectorAll('[role="separator"]')).toHaveLength(2)
    expect(setActiveLocalAgentId).not.toHaveBeenCalled()
  })

  it('offers Lock now and Open terminal while unlocked, and a disabled Locking… while it locks', async () => {
    state = 'unlocked'
    AGENTS = [vaultAgent()]
    let menu = await openMenu()
    await waitFor(() => expect(items(menu)).toEqual(['Lock now', 'Open terminal', 'Vault settings', 'Move out of vault', 'Delete vault']))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Open terminal' }))
    expect(screen.queryByRole('menu')).toBeNull()
    expect(screen.getByRole('dialog', { name: 'Terminal Alpha' })).toBeTruthy()
    cleanup()
    state = 'locking'
    AGENTS = [vaultAgent()]
    menu = await openMenu()
    const locking = screen.getByRole('menuitem', { name: 'Locking…' }) as HTMLButtonElement
    expect(locking.disabled).toBe(true)
    expect(items(menu)[0]).toBe('Locking…')
  })

  it('says which build made a vault another build made, offers no state action, and keeps Move out off but reachable', async () => {
    state = 'tampered'
    otherBuild = 'dev'
    AGENTS = [vaultAgent()]
    const menu = await openMenu()
    expect(menu.firstElementChild?.textContent).toBe('Made by a development build')
    expect(items(menu)).toEqual(['Vault settings', 'Move out of vault', 'Delete vault'])
    const moveOut = screen.getByRole('menuitem', { name: 'Move out of vault', description: 'Open it in the development build of Cinna to move it out.' }) as HTMLButtonElement
    expect(moveOut.disabled).toBe(false)
    expect(moveOut.getAttribute('aria-disabled')).toBe('true')
    // Reachable from the keyboard, and pressing it does nothing.
    fireEvent.keyDown(menu, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(moveOut)
    fireEvent.click(moveOut)
    expect(screen.getByRole('menu', { name: 'Agent Alpha' })).toBeTruthy()
    expect(screen.queryByRole('dialog', { name: 'Move out of vault' })).toBeNull()
    // Delete vault's confirm says the build that made it can still open it.
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete vault' }))
    expect(within(screen.getByRole('dialog', { name: 'Delete vault' })).getByText('The development build of Cinna made this vault and can still open it.')).toBeTruthy()
  })

  it('says nothing about a build for a genuinely tampered vault, and Move out says it can’t be opened', async () => {
    state = 'tampered'
    AGENTS = [vaultAgent()]
    const menu = await openMenu()
    expect(menu.textContent).not.toMatch(/Made by/)
    expect(screen.getByRole('menuitem', { name: 'Move out of vault', description: "This vault can't be opened, so nothing can be moved out of it." })
      .getAttribute('aria-disabled')).toBe('true')
  })

  it('closes on Unlock and unlocks from the list; a failure is a toast, a cancelled prompt is not', async () => {
    vault.unlock.mockResolvedValueOnce({ ok: false, code: 'unavailable', message: "The vault system image is missing, so the vault can't start." })
    await openMenu()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Unlock' }))
    expect(screen.queryByRole('menu')).toBeNull()
    await waitFor(() => expect(useToastStore.getState().toast).toMatchObject({
      message: "Couldn't unlock Alpha: The vault system image is missing, so the vault can't start.", kind: 'error', link: null
    }))
    expect(vault.unlock).toHaveBeenCalledWith('folder:alpha')

    useToastStore.setState({ toast: null })
    vault.unlock.mockResolvedValueOnce({ ok: false, code: 'denied', message: 'cancelled' })
    fireEvent.contextMenu(screen.getByRole('button', { name: /^Alpha/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Unlock' }))
    await waitFor(() => expect(vault.unlock).toHaveBeenCalledTimes(2))
    await act(async () => {})
    expect(useToastStore.getState().toast).toBeNull()
  })

  it('opens the agent page’s Security tab from Vault settings', async () => {
    await openMenu()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Vault settings' }))
    expect(screen.queryByRole('menu')).toBeNull()
    expect(openAgentTab).toHaveBeenCalledWith('folder:alpha', 'security')
  })

  it('deletes the vault behind the typed-name confirm, and clears the selection when it was this agent', async () => {
    activeLocalAgentId = 'folder:alpha'
    await openMenu()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete vault' }))
    const dialog = screen.getByRole('dialog', { name: 'Delete vault' })
    fireEvent.change(screen.getByRole('textbox', { name: 'Type Alpha to confirm' }), { target: { value: 'Alpha' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete vault' }))
    await waitFor(() => expect(vault.destroy).toHaveBeenCalledWith('folder:alpha'))
    await waitFor(() => expect(setActiveLocalAgentId).toHaveBeenCalledWith(null))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Delete vault' })).toBeNull())
    activeLocalAgentId = null
  })

  it('moves out behind the plain confirm, keeping the selection (the agent keeps its id)', async () => {
    activeLocalAgentId = 'folder:alpha'
    await openMenu()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Move out of vault' }))
    const dialog = screen.getByRole('dialog', { name: 'Move out of vault' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Move out' }))
    await waitFor(() => expect(vault.moveOut).toHaveBeenCalledWith('folder:alpha'))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Move out of vault' })).toBeNull())
    expect(setActiveLocalAgentId).not.toHaveBeenCalledWith(null)
    activeLocalAgentId = null
  })

  it('says a failed Move out in its dialog while it shows, and in a toast naming the agent once it is gone', async () => {
    let fail: (value: unknown) => void = () => {}
    vault.moveOut.mockResolvedValueOnce({ ok: false, code: 'locked', message: 'The vault is locked.' })
    await openMenu()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Move out of vault' }))
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Move out of vault' })).getByRole('button', { name: 'Move out' }))
    expect(await within(screen.getByRole('dialog', { name: 'Move out of vault' })).findByText('The vault is locked.')).toBeTruthy()
    expect(useToastStore.getState().toast).toBeNull()

    vault.moveOut.mockImplementationOnce(() => new Promise((resolve) => { fail = resolve }))
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Move out of vault' })).getByRole('button', { name: 'Move out' }))
    await waitFor(() => expect(vault.moveOut).toHaveBeenCalledTimes(2))
    cleanup()
    await act(async () => fail({ ok: false, code: 'locked', message: 'The vault is locked.' }))
    await waitFor(() => expect(useToastStore.getState().toast).toMatchObject({
      message: "Couldn't move Alpha out of its vault: The vault is locked.", kind: 'error'
    }))
  })

  it('toasts a failed Delete vault once its dialog is closed', async () => {
    let fail: (value: unknown) => void = () => {}
    vault.destroy.mockImplementationOnce(() => new Promise((resolve) => { fail = resolve }))
    await openMenu()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete vault' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Type Alpha to confirm' }), { target: { value: 'Alpha' } })
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Delete vault' })).getByRole('button', { name: 'Delete vault' }))
    await waitFor(() => expect(vault.destroy).toHaveBeenCalled())
    cleanup()
    await act(async () => fail({ ok: false, code: 'unavailable', message: 'The vault helper is not running.' }))
    await waitFor(() => expect(useToastStore.getState().toast).toMatchObject({
      message: "Couldn't delete the vault of Alpha: The vault helper is not running.", kind: 'error'
    }))
  })

  it('shows Unlocking… in the menu for an unlock started elsewhere', async () => {
    let finish: (value: unknown) => void = () => {}
    vault.unlock.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    await openMenu()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Unlock' }))
    fireEvent.contextMenu(screen.getByRole('button', { name: /^Alpha/ }))
    expect((await screen.findByRole('menuitem', { name: 'Unlocking…' }) as HTMLButtonElement).disabled).toBe(true)
    await act(async () => finish({ ok: true, data: { ...statusOf(), state: 'unlocked' } }))
  })
})

describe('LocalAgentsList — Credentials Lock', () => {
  type Status = { enabled: boolean; state: 'locked' | 'unlocked' }
  let lockStatus: Status
  const credentialsLock = {
    status: vi.fn(async () => ({ lockAfterMs: 300_000, until: null, method: 'system', pending: null, helperOutdated: false, outside: [], protectedNotice: null, sealing: 'unavailable', sealingNew: false, ...lockStatus })),
    lockNow: vi.fn(async (): Promise<unknown> => ({ ok: true })),
    onChanged: vi.fn(() => () => {})
  }
  beforeEach(() => {
    vi.clearAllMocks()
    AGENTS = [{ ...AGENT, kind: 'kit', identity: 'manifest' } as LocalAgentDto]
    externalAgents = []
    showAgentSidebarSections = true
    shareStatuses = []
    useAuthStore.setState({ currentUser: null })
    ;(window as unknown as { api: unknown }).api = { credentialsLock }
  })

  it('shows no lock at rest, and neither badge nor menu item while locked', async () => {
    lockStatus = { enabled: true, state: 'locked' }
    renderList()
    await waitFor(() => expect(credentialsLock.status).toHaveBeenCalledWith('folder:alpha'))
    expect(document.querySelector('[data-credentials-unlocked]')).toBeNull()
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Alpha' }))
    expect(screen.queryByRole('menuitem', { name: 'Lock credentials now' })).toBeNull()
  })

  it('while unlocked: an open-lock badge on the row, and Lock credentials now in its menu', async () => {
    lockStatus = { enabled: true, state: 'unlocked' }
    renderList()
    expect(await screen.findByRole('img', { name: 'Credentials unlocked' })).toBeTruthy()
    fireEvent.contextMenu(screen.getByRole('button', { name: /^Alpha/ }))
    const menu = screen.getByRole('menu', { name: 'Agent Alpha' })
    expect(Array.from(menu.querySelectorAll('[role="menuitem"]')).map((el) => el.textContent)).toEqual([
      'Reveal folder',
      'Open uploads folder',
      'Open terminal here',
      'Lock credentials now',
      'Rename agent…',
      'Delete agent…'
    ])
    lockStatus = { enabled: true, state: 'locked' }
    await act(async () => {
      fireEvent.click(screen.getByRole('menuitem', { name: 'Lock credentials now' }))
    })
    expect(credentialsLock.lockNow).toHaveBeenCalledWith('folder:alpha')
    expect(screen.queryByRole('menu')).toBeNull()
    await waitFor(() => expect(document.querySelector('[data-credentials-unlocked]')).toBeNull())
  })

  it('keeps the menu open with the reason when the lock is refused', async () => {
    lockStatus = { enabled: true, state: 'unlocked' }
    credentialsLock.lockNow.mockResolvedValueOnce({ ok: false, code: 'not_enabled' })
    renderList()
    await screen.findByRole('img', { name: 'Credentials unlocked' })
    fireEvent.contextMenu(screen.getByRole('button', { name: /^Alpha/ }))
    await act(async () => {
      fireEvent.click(screen.getByRole('menuitem', { name: 'Lock credentials now' }))
    })
    expect(await screen.findByText(/Credentials Lock is off for this agent\./)).toBeTruthy()
    expect(screen.getByRole('menu')).toBeTruthy()
  })
})

/** The header's search: the popover filters the list under it. */
describe('LocalAgentsList — search', () => {
  const ext = (id: string, name: string, over: Record<string, unknown>): Record<string, unknown> => ({
    id, name, enabled: true, source: 'local', capabilities: { cwd: false }, ...over
  })
  const ROWS = ['Alpha', 'Network card', 'Command agent', 'Socket agent', 'Managed one']
  const rows = (): string[] => ROWS.filter((name) => screen.queryByRole('button', { name }) !== null)
  const trigger = (): HTMLElement => screen.getByRole('button', { name: 'Search agents' })
  const field = (): HTMLInputElement => screen.getByRole('textbox', { name: 'Search agents' })

  beforeEach(() => {
    vi.clearAllMocks()
    // The Credentials Lock tests' `window.api` would add a badge to Alpha's name.
    delete (window as unknown as { api?: unknown }).api
    AGENTS = [AGENT]
    externalAgents = [
      ext('a2a', 'Network card', { protocol: 'a2a', driver: 'a2a' }),
      ext('cmd', 'Command agent', { driver: 'acp', acpTransport: 'stdio' }),
      ext('ws', 'Socket agent', { driver: 'acp', acpTransport: 'websocket' }),
      ext('managed', 'Managed one', { driver: 'managed' })
    ]
    showAgentSidebarSections = true
    shareStatuses = []
    useAuthStore.setState({ currentUser: null })
  })

  it('opens on All with the field focused, and splits by where an agent runs', () => {
    renderList()
    fireEvent.click(trigger())
    expect(document.activeElement).toBe(field())
    expect(screen.getByRole('button', { name: 'All' }).getAttribute('aria-pressed')).toBe('true')
    expect(rows()).toEqual(ROWS)
    fireEvent.click(screen.getByRole('button', { name: 'Local' }))
    expect(rows()).toEqual(['Alpha', 'Command agent'])
    fireEvent.click(screen.getByRole('button', { name: 'Remote' }))
    expect(rows()).toEqual(['Network card', 'Socket agent', 'Managed one'])
  })

  it("leaves out Local Development's build agent, and its group when nothing else is in it", () => {
    const build = ext('build', 'Build · admin', { driver: 'acp', acpTransport: 'stdio', development: true })
    externalAgents = [...externalAgents, build]
    renderList()
    expect(rows()).toEqual(ROWS)
    expect(screen.queryByText('Build · admin')).toBeNull()
    cleanup()
    externalAgents = [build]
    renderList()
    expect(screen.queryByText('Build · admin')).toBeNull()
    expect(screen.queryByRole('button', { name: 'ACP agents group' })).toBeNull()
  })

  it('keeps the filter until the click that closes the popover has landed, then shows every agent', async () => {
    renderList()
    fireEvent.click(trigger())
    fireEvent.change(field(), { target: { value: ' SOCKET ' } })
    expect(rows()).toEqual(['Socket agent'])
    expect(screen.queryByText('Empty')).toBeNull()
    fireEvent.mouseDown(screen.getByRole('button', { name: 'Socket agent' }))
    expect(screen.queryByRole('dialog', { name: 'Search agents' })).toBeNull()
    expect(rows()).toEqual(['Socket agent'])
    fireEvent.mouseUp(screen.getByRole('button', { name: 'Socket agent' }))
    expect(rows()).toEqual(['Socket agent'])
    fireEvent.click(screen.getByRole('button', { name: 'Socket agent' }))
    await waitFor(() => expect(rows()).toEqual(ROWS))
    fireEvent.click(trigger())
    expect(field().value).toBe('')
  })

  it('clears when its button closes the popover', () => {
    renderList()
    fireEvent.click(trigger())
    fireEvent.change(field(), { target: { value: 'alpha' } })
    fireEvent.click(trigger())
    expect(screen.queryByRole('dialog', { name: 'Search agents' })).toBeNull()
    expect(rows()).toEqual(ROWS)
  })

  it('clears on Escape', () => {
    renderList()
    fireEvent.click(trigger())
    fireEvent.change(field(), { target: { value: 'zzz' } })
    expect(screen.getByText('No agents match')).toBeTruthy()
    fireEvent.keyDown(field(), { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: 'Search agents' })).toBeNull()
    expect(document.activeElement).toBe(trigger())
    expect(rows()).toEqual(ROWS)
  })

  it('drops the filter when an agent is being added', () => {
    renderList()
    fireEvent.click(trigger())
    fireEvent.change(field(), { target: { value: 'alpha' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add an agent' }))
    expect(screen.queryByRole('dialog', { name: 'Search agents' })).toBeNull()
    expect(rows()).toEqual(ROWS)
  })

  it('collapses a group from its title, and a search still finds and reopens it', async () => {
    renderList()
    const title = (): HTMLElement => screen.getByRole('button', { name: 'ACP agents group' })
    fireEvent.click(title())
    expect(title().getAttribute('aria-expanded')).toBe('false')
    expect(rows()).not.toContain('Command agent')
    // Kept for the next visit.
    cleanup()
    renderList()
    expect(rows()).not.toContain('Command agent')

    fireEvent.click(trigger())
    fireEvent.change(field(), { target: { value: 'command' } })
    expect(rows()).toEqual(['Command agent'])
    const row = screen.getByRole('button', { name: 'Command agent' })
    fireEvent.mouseDown(row)
    fireEvent.mouseUp(row)
    fireEvent.click(row)
    await waitFor(() => expect(rows()).toEqual(ROWS))
    expect(title().getAttribute('aria-expanded')).toBe('true')
  })

  it('opens the group of a newly selected agent once, so it can still be collapsed', () => {
    useAgentGroupsStore.setState({ collapsed: ['root:root-1'], revealedAgentId: null })
    activeLocalAgentId = 'folder:alpha'
    try {
      renderList()
      expect(rows()).toContain('Alpha')
      fireEvent.click(screen.getByRole('button', { name: 'Local group' }))
      cleanup()
      renderList()
      expect(rows()).not.toContain('Alpha')
    } finally {
      activeLocalAgentId = null
      useAgentGroupsStore.setState({ collapsed: [], revealedAgentId: null })
    }
  })
})
