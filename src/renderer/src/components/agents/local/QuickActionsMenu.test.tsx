import { act, render, screen, fireEvent } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LocalAgentDto } from '../../../../../shared/localAgents'

/** The header's Quick actions menu: the Adds, the folder actions, the secrets file and the prompt copy. */

const openIn = vi.fn()
vi.mock('../../../hooks/useLocalTools', () => ({
  useOpenIn: () => ({ mutate: openIn, isPending: false })
}))

/**
 * The init-prompt copy is mocked at the same boundary: what this component owns
 * is the confirmation and the error routing, not the clipboard write, which has
 * its own home in `useCopyAgentInitPrompt`.
 */
const copyInitPrompt = vi.fn()
const openCredentials = vi.fn()
vi.mock('../../../hooks/useLocalAgents', () => ({
  useCopyAgentInitPrompt: () => ({ mutate: copyInitPrompt, isPending: false }),
  useOpenAgentCredentials: () => ({ mutate: openCredentials, isPending: false })
}))

/** Credentials Lock round 3: a locked agent's item opens Edit credentials instead of the file. */
let locked = false
let lockPending = false
const editCredentials = vi.fn()
const backstop = vi.fn()
vi.mock('./useEditCredentials', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./useEditCredentials')>()),
  useEditCredentials: () => ({ locked, pending: lockPending, edit: editCredentials, backstop })
}))

const { QuickActionsMenu } = await import('./QuickActionsMenu')

const AGENT = { id: 'folder:alpha', path: '/tmp/agents/alpha', kind: 'kit' } as LocalAgentDto
const onError = vi.fn()
const onNote = vi.fn()
const onAdd = vi.fn()

afterEach(() => {
  vi.clearAllMocks()
  locked = false
  lockPending = false
})

describe('QuickActionsMenu', () => {
  it('starts with the three Adds, each closing the menu and naming its tab', () => {
    render(createElement(QuickActionsMenu, { agent: AGENT, onError, onNote, onAdd }))
    for (const [index, label, target] of [
      [0, 'Add credential', 'credentials'],
      [1, 'Add addon', 'addons'],
      [2, 'Add schedule', 'schedules']
    ] as const) {
      fireEvent.click(screen.getByRole('button', { name: 'Quick actions' }))
      const item = screen.getAllByRole('menuitem')[index]
      expect(item.textContent).toBe(label)
      fireEvent.click(item)
      expect(onAdd).toHaveBeenLastCalledWith(target)
      expect(screen.queryByRole('menu')).toBeNull()
    }
  })

  it('offers no schedule for a bare folder, which has no Schedules tab', () => {
    render(createElement(QuickActionsMenu, { agent: { ...AGENT, kind: 'bare' }, onError, onNote, onAdd }))
    fireEvent.click(screen.getByRole('button', { name: 'Quick actions' }))
    expect(screen.getByRole('menuitem', { name: 'Add addon' })).toBeTruthy()
    expect(screen.queryByRole('menuitem', { name: 'Add schedule' })).toBeNull()
  })

  it('opens credentials/.env itself, and says so when only the file manager could show it', () => {
    render(createElement(QuickActionsMenu, { agent: AGENT, onError, onNote, onAdd }))
    fireEvent.click(screen.getByRole('button', { name: 'Quick actions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /open credentials\/\.env/i }))

    // The file, by agent id — never a renderer-supplied path — and not a reveal.
    expect(openCredentials).toHaveBeenCalledWith('folder:alpha', expect.anything())
    expect(openIn).not.toHaveBeenCalled()
    expect(screen.queryByRole('menu')).toBeNull()
    expect(onError).toHaveBeenCalledWith(null)

    const [, options] = openCredentials.mock.calls[0] as [
      unknown,
      {
        onSuccess: (r: { created: boolean; revealed: boolean }) => void
        onError: (e: Error) => void
      }
    ]
    // An editor opened: nothing to add — and nothing cleared, since the slot
    // may by now hold a refusal from another action.
    options.onSuccess({ created: true, revealed: false })
    expect(onNote).not.toHaveBeenCalled()
    // Nothing on this machine opens .env, so the fallback is said where the
    // user can see it — as a note, not an error: the file was shown.
    options.onSuccess({ created: false, revealed: true })
    expect(onNote).toHaveBeenLastCalledWith(
      'Nothing here opens .env, so credentials/.env was shown in the file manager.'
    )
    expect(onError).toHaveBeenLastCalledWith(null)
    options.onError(
      new Error("Error invoking remote method 'local-agent:open-credentials': The credentials folder could not be created.")
    )
    expect(onError).toHaveBeenLastCalledWith('The credentials folder could not be created.')
  })

  it('a locked agent: the item reads Edit credentials and opens the dialog, never the file', () => {
    locked = true
    render(createElement(QuickActionsMenu, { agent: AGENT, onError, onNote, onAdd }))
    fireEvent.click(screen.getByRole('button', { name: 'Quick actions' }))
    expect(screen.queryByRole('menuitem', { name: /open credentials\/\.env/i })).toBeNull()
    const item = screen.getByRole('menuitem', { name: 'Edit credentials' })
    expect(item.getAttribute('title')).toBe('Credentials Lock keeps this agent’s values: edit them in Cinna')
    fireEvent.click(item)
    expect(editCredentials).toHaveBeenCalledTimes(1)
    expect(openCredentials).not.toHaveBeenCalled()
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('a stale unlocked status: main answers Edit credentials, so the dialog opens and no note is written', () => {
    render(createElement(QuickActionsMenu, { agent: AGENT, onError, onNote, onAdd }))
    fireEvent.click(screen.getByRole('button', { name: 'Quick actions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /open credentials\/\.env/i }))
    const [, options] = openCredentials.mock.calls[0] as [
      unknown,
      { onSuccess: (r: { created: boolean; revealed: boolean; editCredentials: boolean }) => void }
    ]
    options.onSuccess({ created: false, revealed: false, editCredentials: true })
    expect(backstop).toHaveBeenCalledTimes(1)
    expect(editCredentials).not.toHaveBeenCalled()
    expect(onNote).not.toHaveBeenCalled()
  })

  it('while the lock status is still being read, the item is inert: neither the file nor the dialog', () => {
    lockPending = true
    render(createElement(QuickActionsMenu, { agent: AGENT, onError, onNote, onAdd }))
    fireEvent.click(screen.getByRole('button', { name: 'Quick actions' }))
    // The label stays as it was until the status is known.
    const item = screen.getByRole('menuitem', { name: /open credentials\/\.env/i }) as HTMLButtonElement
    expect(item.disabled).toBe(true)
    fireEvent.click(item)
    expect(openCredentials).not.toHaveBeenCalled()
    expect(editCredentials).not.toHaveBeenCalled()
  })

  it('offers no .env for a bare folder, which has no credentials file', () => {
    render(createElement(QuickActionsMenu, { agent: { ...AGENT, kind: 'bare' }, onError, onNote, onAdd }))
    fireEvent.click(screen.getByRole('button', { name: 'Quick actions' }))
    expect(screen.queryByRole('menuitem', { name: /open credentials\/\.env/i })).toBeNull()
    expect(screen.getByRole('menuitem', { name: /reveal folder/i })).toBeTruthy()
  })

  it('reveals the folder', () => {
    render(createElement(QuickActionsMenu, { agent: AGENT, onError, onNote, onAdd }))
    fireEvent.click(screen.getByRole('button', { name: 'Quick actions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /reveal folder/i }))

    expect(openIn).toHaveBeenCalledWith(
      { folder: '/tmp/agents/alpha', action: 'reveal' },
      expect.anything()
    )
  })

  it('copies the prompt and confirms in place, without closing the menu', () => {
    render(createElement(QuickActionsMenu, { agent: AGENT, onError, onNote, onAdd }))
    fireEvent.click(screen.getByRole('button', { name: 'Quick actions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /copy prompt for another tool/i }))

    // Built in main from the agent id — the renderer never assembles the path.
    expect(copyInitPrompt).toHaveBeenCalledWith('folder:alpha', expect.anything())
    const [, options] = copyInitPrompt.mock.calls[0] as [unknown, { onSuccess: () => void }]
    act(() => options.onSuccess())

    // The menu is still open, and the item itself is the confirmation: nothing
    // else on screen changes when a clipboard is written.
    expect(screen.getByRole('menuitem', { name: /copied/i })).toBeTruthy()
    expect(openIn).not.toHaveBeenCalled()
  })

  it('shows a failed copy inside the menu, which stays open', () => {
    render(createElement(QuickActionsMenu, { agent: AGENT, onError, onNote, onAdd }))
    fireEvent.click(screen.getByRole('button', { name: 'Quick actions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /copy prompt for another tool/i }))

    const [, options] = copyInitPrompt.mock.calls[0] as [unknown, { onError: (e: Error) => void }]
    act(() =>
      options.onError(
        new Error("Error invoking remote method 'local-agent:init-prompt': That agent folder is no longer there.")
      )
    )

    // Not the page's slot: an open `below-right` menu covers it. The reason is
    // in the menu, and the menu is still there to retry from.
    expect(screen.getByRole('alert').textContent).toBe('That agent folder is no longer there.')
    expect(onError).not.toHaveBeenCalledWith('That agent folder is no longer there.')
    expect(screen.getByRole('menuitem', { name: /copy prompt for another tool/i })).toBeTruthy()
  })

  it('sends a failure that lands after the menu closed to the page slot instead', () => {
    render(createElement(QuickActionsMenu, { agent: AGENT, onError, onNote, onAdd }))
    fireEvent.click(screen.getByRole('button', { name: 'Quick actions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /copy prompt for another tool/i }))
    fireEvent.click(screen.getByRole('menuitem', { name: /reveal folder/i }))

    const [, options] = copyInitPrompt.mock.calls[0] as [unknown, { onError: (e: Error) => void }]
    act(() => options.onError(new Error('That agent folder is no longer there.')))

    // A confirmation may be dropped once the user has moved on; a failure may
    // not — the clipboard still holds what it held before. The page slot is
    // not covered now the menu is gone, so that is where it goes.
    expect(onError).toHaveBeenLastCalledWith('That agent folder is no longer there.')
    fireEvent.click(screen.getByRole('button', { name: 'Quick actions' }))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('does not re-arm "Copied" when the copy lands after the user has moved on', () => {
    render(createElement(QuickActionsMenu, { agent: AGENT, onError, onNote, onAdd }))
    fireEvent.click(screen.getByRole('button', { name: 'Quick actions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /copy prompt for another tool/i }))

    // The copy is in flight and the item is the only disabled one, so the user
    // can still click Reveal folder — which closes the menu.
    fireEvent.click(screen.getByRole('menuitem', { name: /reveal folder/i }))
    const [, options] = copyInitPrompt.mock.calls[0] as [unknown, { onSuccess: () => void }]
    act(() => options.onSuccess())

    fireEvent.click(screen.getByRole('button', { name: 'Quick actions' }))
    expect(screen.getByRole('menuitem', { name: /copy prompt for another tool/i })).toBeTruthy()
    expect(screen.queryByRole('menuitem', { name: /copied/i })).toBeNull()
  })
})
