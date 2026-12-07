import { act, render, screen, fireEvent } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LocalAgentDto } from '../../../../../shared/localAgents'

/**
 * The new-agent flow's contract with main and with the settings:
 *
 * - a name alone is a complete request — `description` is *absent* from the
 *   payload, not empty, and no AI draft is queued for it;
 * - a description given under More options travels and queues the draft;
 * - Create is the last step: it lands on the new agent's page in chat mode and
 *   closes the dialog. There is no "build it with…" step after it.
 */

const CREATED = {
  id: 'folder:new',
  name: 'Invoice watcher',
  path: '/tmp/agents/Local/invoice-watcher'
} as LocalAgentDto

const create = vi.fn()
const setActiveLocalAgentId = vi.fn()
const setPendingDraftAgentId = vi.fn()
const setActiveView = vi.fn()
const setAgentPageMode = vi.fn()
const pickFolder = vi.fn()
const addFolder = vi.fn()
let createPending = false
/** The skill a skill link's New agent with this skill queued, or none. */
const queued = vi.hoisted(() => ({ skill: null as null | { packageUuid: string; title: string; link: unknown }, welcome: false }))
const addSkillToCreatedAgent = vi.fn(async () => {})

const setNewAgentSkill = vi.fn((skill: typeof queued.skill) => {
  queued.skill = skill
})
/** The dialog hands the app's query client to the skill's add, which outlives it. */
const queryClient = vi.hoisted(() => ({ invalidateQueries: () => {} }))
vi.mock('@tanstack/react-query', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/react-query')>()),
  useQueryClient: () => queryClient
}))

vi.mock('../../../stores/ui.store', () => {
  const state = (): Record<string, unknown> => ({ setActiveLocalAgentId, setPendingDraftAgentId, setActiveView, setAgentPageMode, setNewAgentSkill, newAgentSkill: queued.skill, addAgentWelcome: queued.welcome })
  return { useUIStore: Object.assign((selector: (s: Record<string, unknown>) => unknown) => selector(state()), { getState: state }) }
})
vi.mock('../../chat/skillLinkNewAgent', () => ({ addSkillToCreatedAgent }))
vi.mock('../../../hooks/useLocalAgents', () => ({
  useAgentRoots: () => ({
    data: [{ id: 'root-1', label: 'Agents', path: '/tmp/agents', isDefault: true }]
  }),
  // The dialog creates with `mutateAsync` (its add must outlive it); `create` records each call with the
  // promise's settle functions as `onSuccess`/`onError`, so the helpers below settle it.
  useCreateLocalAgent: () => ({
    mutate: create,
    mutateAsync: (input: unknown) => new Promise((resolve, reject) => create(input, { onSuccess: resolve, onError: reject })),
    isPending: createPending
  }),
  usePickAgentFolder: () => ({ mutate: pickFolder, isPending: false }),
  useAddAgentFolder: () => ({ mutate: addFolder, isPending: false })
}))

/** Whether the user has an agent of any kind. Some, unless a test says none. */
const presence = vi.hoisted(() => ({ value: { loaded: true, failed: false, none: false, refreshing: false, settled: true } }))
vi.mock('./useAgentPresence', () => ({ useAgentPresence: () => presence.value }))

const { NewLocalAgentModal, FIRST_AGENT_NAME, FIRST_AGENT_WELCOME_TEXT, FIRST_AGENT_WELCOME_TITLE } = await import('./NewLocalAgentModal')
const { SETTLE_MS } = await import('../../../hooks/useSettleGuard')

/** Resolve the create mutation, and let its continuation run. */
async function succeedCreate(): Promise<void> {
  const [, options] = create.mock.calls[0] as [unknown, { onSuccess: (a: LocalAgentDto) => void }]
  await act(async () => options.onSuccess(CREATED))
}

/** Fail the create mutation, and let its continuation run. */
async function failCreate(err: Error): Promise<void> {
  const [, options] = create.mock.calls[0] as [unknown, { onError: (e: Error) => void }]
  await act(async () => options.onError(err))
}

/** Render the dialog. It opens on the choice step. */
function openChoice(): { onClose: ReturnType<typeof vi.fn> } {
  const onClose = vi.fn()
  render(createElement(NewLocalAgentModal, { onClose }))
  return { onClose }
}

/** Choice step → Advanced options, where folders and connected agents live. */
function toAdvanced(): void {
  fireEvent.click(screen.getByRole('button', { name: /^Advanced options/ }))
}

/** Advanced options → Add a folder, which runs the OS picker. */
function clickAddFolder(): void {
  toAdvanced()
  fireEvent.click(screen.getByRole('button', { name: /^Add a folder/ }))
}

/**
 * Open the dialog on the **New agent** step.
 *
 * The dialog now opens on a choice — new agent, or an existing folder — so
 * every test about naming and scaffolding clicks through that first. Tests
 * about the choice itself, and about adding a folder, use {@link openChoice}.
 */
function open(): { onClose: ReturnType<typeof vi.fn> } {
  const { onClose } = openChoice()
  fireEvent.click(screen.getByRole('button', { name: /New agent/ }))
  return { onClose }
}

afterEach(() => {
  vi.clearAllMocks()
  createPending = false
  queued.skill = null
  presence.value = { loaded: true, failed: false, none: false, refreshing: false, settled: true }
})

describe('NewLocalAgentModal', () => {
  it('creates from a name alone, sending no description and queueing no draft', async () => {
    open()
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Invoice watcher' } })
    fireEvent.click(screen.getByRole('button', { name: /^create$/i }))

    expect(create).toHaveBeenCalledTimes(1)
    const [input] = create.mock.calls[0] as [Record<string, unknown>]
    expect(input).toEqual({ name: 'Invoice watcher', slug: 'invoice-watcher', rootId: 'root-1' })
    expect('description' in input).toBe(false)

    await succeedCreate()
    expect(setPendingDraftAgentId).not.toHaveBeenCalled()
  })

  it('lands on the new agent in chat mode and closes — no "build it with" step', async () => {
    const { onClose } = open()
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Invoice watcher' } })
    fireEvent.click(screen.getByRole('button', { name: /^create$/i }))
    expect(onClose).not.toHaveBeenCalled()

    await succeedCreate()
    expect(setActiveLocalAgentId).toHaveBeenCalledWith('folder:new')
    expect(setActiveView).toHaveBeenCalledWith('local-agent')
    // Chat, whatever mode the page was last left in.
    expect(setAgentPageMode).toHaveBeenCalledWith('chat')
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('dialog', { name: /build it with/i })).toBeNull()
    expect(screen.queryByRole('button', { name: /not now/i })).toBeNull()
  })

  it('cannot be dismissed while the create is in flight, so the landing and the draft are not lost', () => {
    createPending = true
    const { onClose } = open()
    fireEvent.keyDown(window, { key: 'Escape' })
    fireEvent.mouseDown(document.body)
    // The header's X and the form's Cancel both carry the name.
    for (const button of screen.getAllByRole('button', { name: 'Cancel' })) fireEvent.click(button)
    expect(onClose).not.toHaveBeenCalled()
  })

  it('keeps the dialog open and shows the error when create fails', async () => {
    const { onClose } = open()
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Invoice watcher' } })
    fireEvent.click(screen.getByRole('button', { name: /^create$/i }))

    await failCreate(new Error('There is already a folder called "invoice-watcher".'))
    expect(onClose).not.toHaveBeenCalled()
    expect(setActiveLocalAgentId).not.toHaveBeenCalled()
    expect(setAgentPageMode).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog', { name: 'New agent' })).toBeTruthy()
    expect(screen.getByText(/already a folder called/i)).toBeTruthy()
  })

  it('submits on Enter — one name, one key', () => {
    open()
    const name = screen.getByLabelText('Name')
    fireEvent.change(name, { target: { value: 'Invoice watcher' } })
    fireEvent.submit(name)
    expect(create).toHaveBeenCalledTimes(1)
  })

  it('sends a description given under More options and queues the draft for it', async () => {
    open()
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Invoice watcher' } })
    fireEvent.click(screen.getByRole('button', { name: /more options/i }))
    fireEvent.change(screen.getByLabelText(/what should it do/i), {
      target: { value: 'Flags invoices with no PO number.' }
    })
    fireEvent.click(screen.getByRole('button', { name: /^create$/i }))

    const [input] = create.mock.calls[0] as [Record<string, unknown>]
    expect(input.description).toBe('Flags invoices with no PO number.')
    await succeedCreate()
    expect(setPendingDraftAgentId).toHaveBeenCalledWith('folder:new')
  })

  it('with a skill queued (New agent with this skill): names the agent after it, and adds it once created', async () => {
    const link = { origin: 'https://cinna.test', packageId: 'test.erp', form: 'https', serverGiven: true }
    queued.skill = { packageUuid: 'uuid-1', title: 'ERP lookup', link }
    const { onClose } = open()
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('ERP lookup')
    fireEvent.click(screen.getByRole('button', { name: /^create$/i }))
    expect(create.mock.calls[0][0]).toMatchObject({ name: 'ERP lookup', slug: 'erp-lookup' })
    // Closing the dialog clears the queue; the create already holds what it read at the click.
    queued.skill = null
    await succeedCreate()
    expect(addSkillToCreatedAgent).toHaveBeenCalledWith('folder:new', { packageUuid: 'uuid-1', title: 'ERP lookup', link }, queryClient)
    expect(setActiveLocalAgentId).toHaveBeenCalledWith('folder:new')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('with a skill queued, the name step is headed (and labelled) New agent with the skill', () => {
    queued.skill = { packageUuid: 'uuid-1', title: 'ERP lookup', link: {} }
    render(createElement(NewLocalAgentModal, { onClose: vi.fn(), initialStep: 'name' }))
    expect(screen.getByRole('dialog', { name: 'New agent with ERP lookup' })).toBeTruthy()
    expect(screen.getByText('New agent with ERP lookup')).toBeTruthy()
  })

  it('Create takes the skill off the queue, so the close after it raises no offer; a failed create puts it back', async () => {
    const skill = { packageUuid: 'uuid-1', title: 'ERP lookup', link: {} }
    queued.skill = skill
    render(createElement(NewLocalAgentModal, { onClose: vi.fn(), initialStep: 'name' }))
    fireEvent.click(screen.getByRole('button', { name: /^create$/i }))
    expect(queued.skill).toBeNull()
    // The heading does not change under the click.
    expect(screen.getByRole('dialog', { name: 'New agent with ERP lookup' })).toBeTruthy()
    await failCreate(new Error('disk full'))
    expect(queued.skill).toBe(skill)
  })

  it('runs the queued add even when the dialog is gone before the create answers', async () => {
    queued.skill = { packageUuid: 'uuid-1', title: 'ERP lookup', link: {} }
    const view = render(createElement(NewLocalAgentModal, { onClose: vi.fn(), initialStep: 'name' }))
    fireEvent.click(screen.getByRole('button', { name: /^create$/i }))
    view.unmount()
    await succeedCreate()
    expect(addSkillToCreatedAgent).toHaveBeenCalledWith('folder:new', expect.objectContaining({ packageUuid: 'uuid-1' }), expect.anything())
    // The landing is the dialog's, and it is gone.
    expect(setActiveLocalAgentId).not.toHaveBeenCalled()
  })

  it('adds nothing when no skill is queued, and starts with an empty name', async () => {
    open()
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('')
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Invoice watcher' } })
    fireEvent.click(screen.getByRole('button', { name: /^create$/i }))
    await succeedCreate()
    expect(addSkillToCreatedAgent).not.toHaveBeenCalled()
  })

  it('never inserts a hint under the name while typing — the dialog must not jump', () => {
    // One character makes an adjusted slug ("1-agent"); the sentence explaining
    // that used to appear on this keystroke and vanish on the next, resizing
    // the dialog twice. The path preview already shows the result.
    open()
    const name = screen.getByLabelText('Name')
    fireEvent.change(name, { target: { value: '1' } })
    expect(screen.queryByText(/folder names/i)).toBeNull()
    expect(screen.getByText('1-agent')).toBeTruthy()
    fireEvent.change(name, { target: { value: '12' } })
    expect(screen.queryByText(/folder names/i)).toBeNull()
    expect(screen.getByText('12')).toBeTruthy()
  })

  it('keeps a reserved line for errors so the buttons never move', () => {
    open()
    // Present before any error: the slot is part of the layout, not inserted.
    expect(screen.getAllByRole('alert').length).toBeGreaterThan(0)
  })

  it('will not create without a name', () => {
    open()
    const button = screen.getByRole('button', { name: /^create$/i }) as HTMLButtonElement
    expect(button.disabled).toBe(true)
  })
})

/**
 * The other half of the fork: pointing at a folder that is already an agent.
 *
 * What has to hold is that nothing is registered until the user has seen what
 * was found, that a refusal keeps the dialog open, and that the path sent back
 * is the one the picker returned rather than anything the form composed.
 */
describe('NewLocalAgentModal — add a folder', () => {
  type PickOptions = { onSuccess: (result: unknown) => void; onError: (err: Error) => void }
  function resolvePick(result: unknown): void {
    const [, options] = pickFolder.mock.calls[0] as [unknown, PickOptions]
    act(() => options.onSuccess(result))
  }

  const FOUND_ONE = {
    cancelled: false,
    path: '/repo/alpha',
    folderName: 'alpha',
    refusal: null,
    truncated: false,
    reselecting: null,
    found: [
      {
        relPath: '.',
        path: '/repo/alpha',
        name: 'Invoice watcher',
        instructionsFile: 'CLAUDE.md',
        hasReadme: true,
        alreadyAdded: false,
        addedElsewhere: false
      }
    ]
  }
  const FOUND_MANY = {
    cancelled: false,
    path: '/repo',
    folderName: 'repo',
    refusal: null,
    truncated: false,
    reselecting: null,
    found: [
      {
        relPath: 'local_agents/alpha',
        path: '/repo/local_agents/alpha',
        name: 'Alpha',
        hasReadme: true,
        alreadyAdded: false,
        addedElsewhere: false
      },
      {
        relPath: 'local_agents/beta',
        path: '/repo/local_agents/beta',
        name: 'Beta',
        hasReadme: false,
        alreadyAdded: false,
        addedElsewhere: false
      },
      {
        relPath: 'local_agents/gamma',
        path: '/repo/local_agents/gamma',
        name: 'Gamma',
        hasReadme: false,
        alreadyAdded: true,
        addedElsewhere: true
      }
    ]
  }

  it('opens on a choice, not on a name field, with Add a folder behind Advanced options', () => {
    openChoice()
    expect(screen.getByRole('dialog', { name: 'Add an agent' })).toBeTruthy()
    expect(screen.queryByLabelText('Name')).toBeNull()
    expect(screen.queryByRole('button', { name: /Add a folder/ })).toBeNull()
    toAdvanced()
    expect(screen.getByRole('dialog', { name: 'Advanced options' })).toBeTruthy()
    expect(screen.getByRole('button', { name: /^Add a folder/ })).toBeTruthy()
  })

  it('names the single agent, and sends the picker’s own path back', () => {
    openChoice()
    clickAddFolder()
    resolvePick(FOUND_ONE)

    // Prefilled from the AGENT.md heading — one Enter is a complete answer.
    const field = screen.getByLabelText('Name') as HTMLInputElement
    expect(field.value).toBe('Invoice watcher')
    fireEvent.change(field, { target: { value: 'My watcher' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add agent' }))

    const [payload] = addFolder.mock.calls[0] as [Record<string, unknown>]
    expect(payload).toEqual({ path: '/repo/alpha', relPaths: ['.'], name: 'My watcher' })
  })

  it('lands the user on the agent it just added', () => {
    // ux_rules rule 3: creating lands you on the thing created, and adopting is
    // a create in every sense the user cares about. Closing straight to the
    // empty pane left them reading "Select an agent from the sidebar" with the
    // agent they had just added sitting unselected behind it.
    openChoice()
    clickAddFolder()
    resolvePick(FOUND_MANY)
    fireEvent.click(screen.getByRole('button', { name: 'Add 2 agents' }))

    const [, options] = addFolder.mock.calls[0] as [
      unknown,
      { onSuccess: (r: { root: unknown; agentIds: string[] }) => void }
    ]
    act(() =>
      options.onSuccess({ root: {}, agentIds: ['folder:external:r1:a', 'folder:external:r1:b'] })
    )

    expect(setActiveLocalAgentId).toHaveBeenCalledWith('folder:external:r1:a')
    expect(setActiveView).toHaveBeenCalledWith('local-agent')
  })

  it('ticks everything addable and leaves the already-added ones out of the payload', () => {
    openChoice()
    clickAddFolder()
    resolvePick(FOUND_MANY)

    // No name field for several: naming fifteen folders at adoption time is
    // work nobody asked for, and each one already has a name in its AGENT.md.
    expect(screen.queryByLabelText('Name')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Add 2 agents' }))

    const [payload] = addFolder.mock.calls[0] as [Record<string, unknown>]
    expect(payload).toEqual({
      path: '/repo',
      relPaths: ['local_agents/alpha', 'local_agents/beta']
    })
  })

  it('never truncates away the folder name in the picked path', () => {
    // The confirm step's one job is answering "which folder", and a plain
    // `truncate` cuts from the right — removing the only part of a path that
    // identifies it. The basename is in its own non-shrinking span, so it is on
    // screen at any width; the parent directory is the half that ellipsises.
    openChoice()
    clickAddFolder()
    resolvePick({
      ...FOUND_ONE,
      path: '/Users/me/Documents/work/clients/acme/old-invoice-agent-v2'
    })

    const leaf = screen.getByText('old-invoice-agent-v2')
    expect(leaf.className).toContain('shrink-0')
    expect(leaf.className).not.toContain('truncate')
    expect(screen.getByText('/Users/me/Documents/work/clients/acme/').className).toContain(
      'truncate'
    )
  })

  it('says so when the walk stopped at its cap', () => {
    // Otherwise the header reads "N agents in <folder>" over the first N by
    // path — every count true, and all of them true of the wrong set. The user
    // ticks Select all, the agents they came for are absent, and they read that
    // as the scanner having missed those folders.
    openChoice()
    clickAddFolder()
    resolvePick({ ...FOUND_MANY, truncated: true })

    expect(screen.getByText(/first 3 folders found/)).toBeTruthy()
  })

  it('says nothing about a cap it did not hit', () => {
    openChoice()
    clickAddFolder()
    resolvePick(FOUND_MANY)

    expect(screen.queryByText(/folders found/)).toBeNull()
  })

  it('re-picking a registered folder opens on what is in the app, and can change it', () => {
    // The refusal this replaced ("already registered as …") left a user who
    // ticked one agent out of three with no way to add the others: the ⋯ menu
    // removes one at a time and Settings restores all of them at once.
    openChoice()
    clickAddFolder()
    resolvePick({
      ...FOUND_MANY,
      reselecting: { rootId: 'r1', label: 'repo' },
      found: FOUND_MANY.found.map((entry) => ({
        ...entry,
        alreadyAdded: entry.relPath === 'local_agents/alpha',
        addedElsewhere: false
      }))
    })

    const boxes = screen.getAllByRole('checkbox') as HTMLInputElement[]
    // Opens on the state the app is actually in: alpha in, the others out. So
    // confirming without touching anything changes nothing, and an agent the
    // user removed earlier is not silently put back.
    expect(boxes.map((box) => box.checked)).toEqual([true, false, false])
    // And the one already in the list is editable — unticking it is how it
    // leaves — where a row added under another root stays disabled.
    expect(boxes.map((box) => box.disabled)).toEqual([false, false, false])

    fireEvent.click(boxes[1])
    fireEvent.click(boxes[0])
    expect(screen.getByText('1 to add, 1 to remove from the list.')).toBeTruthy()

    // Removing confirms first, naming the agent and saying what does not come
    // back with it (ux_rules rule 5) — the same act as ⋯ → Remove from the list.
    fireEvent.click(screen.getByRole('button', { name: 'Save selection' }))
    expect(addFolder).not.toHaveBeenCalled()
    const confirm = screen.getByText(/any job that uses one will refuse to run/)
    // The agent is named in the confirmation, not merely counted (rule 5).
    expect(confirm.textContent).toContain('Alpha')

    fireEvent.click(screen.getByRole('button', { name: 'Remove and save' }))
    const [payload] = addFolder.mock.calls[0] as [Record<string, unknown>]
    expect(payload).toEqual({ path: '/repo', relPaths: ['local_agents/beta'] })
  })

  it('adds without a confirmation when nothing is being removed', () => {
    openChoice()
    clickAddFolder()
    resolvePick({
      ...FOUND_MANY,
      reselecting: { rootId: 'r1', label: 'repo' },
      found: FOUND_MANY.found.map((entry) => ({
        ...entry,
        alreadyAdded: entry.relPath === 'local_agents/alpha',
        addedElsewhere: false
      }))
    })

    const boxes = screen.getAllByRole('checkbox') as HTMLInputElement[]
    fireEvent.click(boxes[1])
    fireEvent.click(screen.getByRole('button', { name: 'Save selection' }))

    const [payload] = addFolder.mock.calls[0] as [Record<string, unknown>]
    expect(payload).toEqual({
      path: '/repo',
      // No `name`: the field is prefilled from the folder, and sending it back
      // would rename an agent the user named themselves.
      relPaths: ['local_agents/alpha', 'local_agents/beta']
    })
  })

  it('lets a re-selection empty the list, rather than disabling the button in silence', () => {
    // This dialog performs removals now, so "take all of these out" is a
    // legitimate answer — refusing it with a greyed-out button and no sentence
    // is the silent failure ux_rules rule 6 is about.
    openChoice()
    clickAddFolder()
    resolvePick({
      ...FOUND_MANY,
      reselecting: { rootId: 'r1', label: 'repo' },
      found: FOUND_MANY.found.map((entry) => ({
        ...entry,
        alreadyAdded: true,
        addedElsewhere: false
      }))
    })

    for (const box of screen.getAllByRole('checkbox')) fireEvent.click(box)
    const save = screen.getByRole('button', { name: 'Save selection' }) as HTMLButtonElement
    expect(save.disabled).toBe(false)
    fireEvent.click(save)
    fireEvent.click(screen.getByRole('button', { name: 'Remove and save' }))

    const [payload] = addFolder.mock.calls[0] as [Record<string, unknown>]
    expect(payload).toEqual({ path: '/repo', relPaths: [] })
  })

  it('does not navigate away when a save only removed agents', () => {
    // A user who came to take one agent out must not be dropped onto another
    // agent's page (ux_rules rule 3 cuts the other way here).
    openChoice()
    clickAddFolder()
    resolvePick({
      ...FOUND_MANY,
      reselecting: { rootId: 'r1', label: 'repo' },
      found: FOUND_MANY.found.map((entry) => ({
        ...entry,
        alreadyAdded: true,
        addedElsewhere: false
      }))
    })

    fireEvent.click(screen.getAllByRole('checkbox')[0])
    fireEvent.click(screen.getByRole('button', { name: 'Save selection' }))
    fireEvent.click(screen.getByRole('button', { name: 'Remove and save' }))
    const [, options] = addFolder.mock.calls[0] as [
      unknown,
      { onSuccess: (r: { root: unknown; agentIds: string[] }) => void }
    ]
    act(() => options.onSuccess({ root: {}, agentIds: ['folder:external:r1:b'] }))

    expect(setActiveLocalAgentId).not.toHaveBeenCalled()
  })

  it('keeps a row added under another agents folder locked, even when re-selecting', () => {
    // This pick speaks for one folder's contents, and gamma belongs to another
    // root. Ticked and disabled, never filtered out — a list that loses a row
    // reads as a bad scan. Asserted *while re-selecting*, which is the only
    // state where the other rows are unlocked and this one still must not be.
    openChoice()
    clickAddFolder()
    resolvePick({
      ...FOUND_MANY,
      reselecting: { rootId: 'r1', label: 'repo' },
      found: FOUND_MANY.found.map((entry) => ({
        ...entry,
        alreadyAdded: entry.relPath === 'local_agents/gamma',
        addedElsewhere: entry.relPath === 'local_agents/gamma'
      }))
    })

    const boxes = screen.getAllByRole('checkbox') as HTMLInputElement[]
    expect(boxes.map((box) => box.disabled)).toEqual([false, false, true])
    // And it is never counted as something this save could remove.
    for (const box of boxes) if (!box.disabled) fireEvent.click(box)
    expect(screen.queryByText(/to remove from the list/)).toBeNull()
  })

  it('keeps the dialog open and says why when the folder is refused', () => {
    // ux_rules rule 6: a dialog closes on success only. Closing here would
    // leave the user with a picker that did nothing and no message anywhere.
    const { onClose } = openChoice()
    clickAddFolder()
    resolvePick({ ...FOUND_ONE, refusal: 'Nothing in this folder has an AGENT.md.', found: [] })

    expect(onClose).not.toHaveBeenCalled()
    // On the step the folder was picked from, inside the tile that picked it,
    // in place of its sub-line — below the grid it could fall off a short window.
    expect(screen.getByRole('dialog', { name: 'Advanced options' })).toBeTruthy()
    const alert = screen.getByRole('alert')
    expect(alert.textContent).toContain('AGENT.md')
    const tile = screen.getByRole('button', { name: /^Add a folder/ })
    expect(tile.parentElement!.contains(alert)).toBe(true)
    expect(tile.textContent).not.toContain('Nothing in it changes')
  })

  it('shows the folder tile’s sub-line when there is nothing to report', () => {
    openChoice()
    toAdvanced()
    const tile = screen.getByRole('button', { name: /^Add a folder/ })
    expect(tile.textContent).toContain(
      'A project folder with agent instructions. Nothing in it changes.'
    )
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('does nothing at all when the picker is cancelled', () => {
    const { onClose } = openChoice()
    clickAddFolder()
    resolvePick({ cancelled: true })

    expect(onClose).not.toHaveBeenCalled()
    expect(addFolder).not.toHaveBeenCalled()
    // No error slot at all: a message is rendered only when there is one.
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('goes back to Advanced options — where it came from — without adopting anything', () => {
    openChoice()
    clickAddFolder()
    resolvePick(FOUND_MANY)
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))

    expect(screen.getByRole('dialog', { name: 'Advanced options' })).toBeTruthy()
    expect(screen.getByRole('button', { name: /^Add a folder/ })).toBeTruthy()
    expect(addFolder).not.toHaveBeenCalled()
  })

  it('clears a refusal when the user leaves the advanced step', () => {
    openChoice()
    clickAddFolder()
    resolvePick({ ...FOUND_ONE, refusal: 'Nothing in this folder has an AGENT.md.', found: [] })
    expect(screen.getByRole('alert')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(screen.getByRole('dialog', { name: 'Add an agent' })).toBeTruthy()
    toAdvanced()
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

it('offers A2A setup without requiring a local agents folder', () => {
  const onA2A = vi.fn()
  const onCreateFolder = vi.fn(() => false)
  render(createElement(NewLocalAgentModal, { onClose: vi.fn(), onA2A, onCreateFolder }))
  toAdvanced()
  fireEvent.click(screen.getByRole('button', { name: /A2A agent/ }))
  expect(onA2A).toHaveBeenCalledOnce()
  expect(onCreateFolder).not.toHaveBeenCalled()
})

describe('NewLocalAgentModal — the choice step', () => {
  it('offers New agent first, focused, then Install from catalog when given onCatalog', () => {
    const onCatalog = vi.fn()
    render(createElement(NewLocalAgentModal, { onClose: vi.fn(), onCatalog }))
    const catalog = screen.getByRole('button', { name: /^Install from catalog/ })
    const newAgent = screen.getByRole('button', { name: /^New agent/ })
    expect(newAgent.compareDocumentPosition(catalog) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(document.activeElement).toBe(newAgent)
    fireEvent.click(catalog)
    expect(onCatalog).toHaveBeenCalledOnce()
  })

  it('has no catalog card without onCatalog, and still focuses New agent', () => {
    openChoice()
    expect(screen.queryByRole('button', { name: /Install from catalog/i })).toBeNull()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: /^New agent/ }))
  })

  it('lists exactly the handler-backed tiles on Advanced options, and Back returns', () => {
    const handlers = { onA2A: vi.fn(), onRemoteAcp: vi.fn(), onCustom: vi.fn(), onManaged: vi.fn() }
    const view = render(createElement(NewLocalAgentModal, { onClose: vi.fn(), ...handlers }))
    toAdvanced()
    fireEvent.click(screen.getByRole('button', { name: /^Remote ACP agent/ }))
    fireEvent.click(screen.getByRole('button', { name: /^Command-line agent/ }))
    fireEvent.click(screen.getByRole('button', { name: /^Managed \(Claude\)/ }))
    fireEvent.click(screen.getByRole('button', { name: /^A2A agent.*Agent Card URL/ }))
    for (const handler of Object.values(handlers)) expect(handler).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(screen.getByRole('dialog', { name: 'Add an agent' })).toBeTruthy()
    view.unmount()

    openChoice()
    toAdvanced()
    expect(screen.getByRole('button', { name: /^Add a folder/ })).toBeTruthy()
    for (const name of [/A2A agent/, /Remote ACP agent/, /Command-line agent/, /Managed/]) {
      expect(screen.queryByRole('button', { name })).toBeNull()
    }
  })
})

describe('NewLocalAgentModal — right after Advanced options opens', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('ignores a pointer click on a tile until the step has settled', () => {
    const onA2A = vi.fn()
    render(createElement(NewLocalAgentModal, { onClose: vi.fn(), onA2A }))
    fireEvent.click(screen.getByRole('button', { name: /^Advanced options/ }), { detail: 1 })
    // The second half of the double-click, landing on what opened under it.
    fireEvent.click(screen.getByRole('button', { name: /^A2A agent/ }), { detail: 2 })
    fireEvent.click(screen.getByRole('button', { name: /^Add a folder/ }), { detail: 2 })
    expect(onA2A).not.toHaveBeenCalled()
    expect(pickFolder).not.toHaveBeenCalled()

    act(() => vi.advanceTimersByTime(SETTLE_MS))
    fireEvent.click(screen.getByRole('button', { name: /^A2A agent/ }), { detail: 1 })
    expect(onA2A).toHaveBeenCalledOnce()
  })

  it('acts on Enter at once — a keyboard press is not the tail of a double-click', () => {
    const onA2A = vi.fn()
    render(createElement(NewLocalAgentModal, { onClose: vi.fn(), onA2A }))
    fireEvent.click(screen.getByRole('button', { name: /^Advanced options/ }))
    fireEvent.click(screen.getByRole('button', { name: /^A2A agent/ }), { detail: 0 })
    expect(onA2A).toHaveBeenCalledOnce()
  })
})

describe('NewLocalAgentModal — opened at a step', () => {
  it('opens straight at the name step, focused, for the empty pane’s card', () => {
    render(createElement(NewLocalAgentModal, { onClose: vi.fn(), initialStep: 'name' }))
    expect(screen.getByRole('dialog', { name: 'New agent' })).toBeTruthy()
    expect(document.activeElement).toBe(screen.getByLabelText('Name'))
  })

  it('opens straight at the advanced step, and Back goes to the choice', () => {
    render(createElement(NewLocalAgentModal, { onClose: vi.fn(), onA2A: vi.fn(), initialStep: 'advanced' }))
    expect(screen.getByRole('dialog', { name: 'Advanced options' })).toBeTruthy()
    expect(screen.getByRole('button', { name: /^A2A agent/ })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(screen.getByRole('dialog', { name: 'Add an agent' })).toBeTruthy()
  })
})

describe('NewLocalAgentModal first-agent name', () => {
  const noAgents = (): void => {
    presence.value = { loaded: true, failed: false, none: true, refreshing: false, settled: true }
  }
  const nameField = (): HTMLInputElement => screen.getByLabelText('Name') as HTMLInputElement

  it('opens at the name step with My Personal Assistant, selected, and its slug in the preview, when there is no agent', () => {
    noAgents()
    render(createElement(NewLocalAgentModal, { onClose: vi.fn(), initialStep: 'name' }))
    const field = nameField()
    expect(field.value).toBe(FIRST_AGENT_NAME)
    expect(FIRST_AGENT_NAME).toBe('My Personal Assistant')
    expect(document.activeElement).toBe(field)
    // Selected: typing replaces it.
    expect([field.selectionStart, field.selectionEnd]).toEqual([0, FIRST_AGENT_NAME.length])
    expect(screen.getByText('my-personal-assistant')).toBeTruthy()
  })

  it('creates it with Enter as it stands', () => {
    noAgents()
    render(createElement(NewLocalAgentModal, { onClose: vi.fn(), initialStep: 'name' }))
    fireEvent.submit(nameField().closest('form') as HTMLFormElement)
    const [input] = create.mock.calls[0] as [Record<string, unknown>]
    expect(input).toEqual({ name: FIRST_AGENT_NAME, slug: 'my-personal-assistant', rootId: 'root-1' })
  })

  it('greets a new user when first run opened it: Welcome to Cinna!, the invitation, the same form and create', () => {
    noAgents()
    queued.welcome = true
    render(createElement(NewLocalAgentModal, { onClose: vi.fn(), initialStep: 'name' }))
    expect(screen.getByRole('dialog', { name: FIRST_AGENT_WELCOME_TITLE })).toBeTruthy()
    expect(screen.getByText(FIRST_AGENT_WELCOME_TEXT)).toBeTruthy()
    expect(screen.queryByRole('dialog', { name: 'New agent' })).toBeNull()
    expect(nameField().value).toBe(FIRST_AGENT_NAME)
    fireEvent.submit(nameField().closest('form') as HTMLFormElement)
    const [input] = create.mock.calls[0] as [Record<string, unknown>]
    expect(input).toEqual({ name: FIRST_AGENT_NAME, slug: 'my-personal-assistant', rootId: 'root-1' })
    queued.welcome = false
  })

  it('stays the ordinary New agent step from the empty pane’s card, and for a user who has agents', () => {
    // Mutation: greet on the prefill alone, and the empty pane's card says Welcome.
    noAgents()
    const first = render(createElement(NewLocalAgentModal, { onClose: vi.fn(), initialStep: 'name' }))
    expect(screen.getByRole('dialog', { name: 'New agent' })).toBeTruthy()
    expect(screen.queryByText(FIRST_AGENT_WELCOME_TEXT)).toBeNull()
    first.unmount()
    // Mutation: greet on the flag alone, and a user with agents is welcomed as new.
    presence.value = { loaded: true, failed: false, none: false, refreshing: false, settled: true }
    queued.welcome = true
    render(createElement(NewLocalAgentModal, { onClose: vi.fn(), initialStep: 'name' }))
    expect(screen.getByRole('dialog', { name: 'New agent' })).toBeTruthy()
    queued.welcome = false
  })

  it('starts empty when any agent exists', () => {
    render(createElement(NewLocalAgentModal, { onClose: vi.fn(), initialStep: 'name' }))
    expect(nameField().value).toBe('')
  })

  it('starts empty while the agent lists are not known', () => {
    presence.value = { loaded: false, failed: false, none: false, refreshing: false, settled: false }
    render(createElement(NewLocalAgentModal, { onClose: vi.fn(), initialStep: 'name' }))
    expect(nameField().value).toBe('')
  })

  it('starts empty for a Cinna account whose first remote sync has not finished', () => {
    presence.value = { loaded: true, failed: false, none: true, refreshing: false, settled: false }
    render(createElement(NewLocalAgentModal, { onClose: vi.fn(), initialStep: 'name' }))
    expect(nameField().value).toBe('')
  })

  it('lets a skill link’s title win', () => {
    noAgents()
    queued.skill = { packageUuid: 'uuid-1', title: 'ERP lookup', link: {} }
    render(createElement(NewLocalAgentModal, { onClose: vi.fn(), initialStep: 'name' }))
    expect(nameField().value).toBe('ERP lookup')
  })

  it('is not applied when the dialog opens on the choice step', () => {
    noAgents()
    open()
    expect(nameField().value).toBe('')
  })
})
