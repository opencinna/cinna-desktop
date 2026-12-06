import { act, render, renderHook, screen, fireEvent } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

/**
 * The pure half of the composer's readiness refusal: which typed text is a
 * catalog `/run:` (main's grammar, not a looser one), and the example prompts
 * that go dim and inert while their agent is refused — without remounting.
 */

;(window as unknown as { api: unknown }).api = {}

import type { ComposerReadiness } from './ComposerReadiness'

afterEach(() => vi.useRealTimers())

const { isCatalogCommand, RefusableExamplePrompts, readinessNoticeItem, skillCredentialsNotice, credentialRows, useDropSettledPrompts, folderCredentialsNotice, folderOAuthSlot, skillOAuthSlot, slotOAuthAction, directOAuthSlot, unservedOAuthSlot, awaitsOAuthAnswer } = await import('./ComposerReadiness')
const { useSkillCredentialPromptStore } = await import('../../stores/skillCredentialPrompt.store')
const { ComposerNoticePanel } = await import('./ComposerNoticePanel')

/** The readiness answer as the panel draws it: its one row. */
function ReadinessRow({ readiness }: { readiness: ComposerReadiness }): React.JSX.Element {
  const item = readinessNoticeItem(readiness, 'reason')
  return <ComposerNoticePanel notices={item ? [item] : []} />
}

const folder = { capabilities: { commands: 'catalog' } } as never
const remote = { capabilities: { commands: 'card' } } as never
const DOWN = {
  state: 'unreachable',
  reason: 'Could not reach the agent.',
  detail: 'ECONNREFUSED'
} as never

describe('isCatalogCommand', () => {
  it('matches a bare /run:<name> to a folder agent, surrounding space ignored', () => {
    expect(isCatalogCommand(folder, '/run:check')).toBe(true)
    expect(isCatalogCommand(folder, '  /run:status_refresh-2 ')).toBe(true)
  })

  it('does not match what main would hand to the engine instead', () => {
    for (const typed of ['/run:', '/run: check', '/run:check now', 'run:check', '/run:-x', 'x /run:check']) {
      expect(isCatalogCommand(folder, typed)).toBe(false)
    }
  })

  it('does not match for an agent whose commands are not a folder catalog', () => {
    expect(isCatalogCommand(remote, '/run:check')).toBe(false)
    expect(isCatalogCommand(null, '/run:check')).toBe(false)
  })
})

describe('RefusableExamplePrompts', () => {
  function gate(refusal: unknown, onSelect: () => void = vi.fn()): React.JSX.Element {
    return createElement(RefusableExamplePrompts, {
      refusal: refusal as never,
      children: createElement('button', { type: 'button', onClick: onSelect }, 'Summarise invoices')
    })
  }

  it('dims the prompts, makes them inert and says why while refused', () => {
    const { container } = render(gate(DOWN))
    const outer = container.firstElementChild as HTMLElement
    const inner = outer.firstElementChild as HTMLElement
    expect(outer.getAttribute('title')).toBe('ECONNREFUSED')
    expect(outer.getAttribute('aria-disabled')).toBe('true')
    expect(inner.hasAttribute('inert')).toBe(true)
    expect(inner.className).toContain('opacity-50')
  })

  it('holds the prompts the same way, with the hold as the reason, while sends are held', () => {
    const hold = "Drafting this agent's prompts — send when it finishes."
    const { container, rerender } = render(
      createElement(RefusableExamplePrompts, {
        refusal: null,
        hold,
        children: createElement('button', { type: 'button' }, 'Summarise invoices')
      })
    )
    const before = screen.getByText('Summarise invoices')
    const outer = container.firstElementChild as HTMLElement
    const inner = outer.firstElementChild as HTMLElement
    expect(outer.getAttribute('title')).toBe(hold)
    expect(outer.getAttribute('aria-disabled')).toBe('true')
    expect(inner.hasAttribute('inert')).toBe(true)
    expect(inner.className).toContain('opacity-50')
    // The hold lifting swaps classes, not the tree.
    rerender(gate(null))
    expect(screen.getByText('Summarise invoices')).toBe(before)
    expect(inner.hasAttribute('inert')).toBe(false)
  })

  it('leaves them live and unmarked when nothing is refused', () => {
    const onSelect = vi.fn()
    const { container } = render(gate(null, onSelect))
    const outer = container.firstElementChild as HTMLElement
    expect(outer.hasAttribute('title')).toBe(false)
    expect((outer.firstElementChild as HTMLElement).hasAttribute('inert')).toBe(false)
    fireEvent.click(screen.getByText('Summarise invoices'))
    expect(onSelect).toHaveBeenCalledTimes(1)
  })

  it('keeps the same prompts mounted when a refusal arrives and clears', () => {
    const { rerender } = render(gate(null))
    const before = screen.getByText('Summarise invoices')
    rerender(gate(DOWN))
    expect(screen.getByText('Summarise invoices')).toBe(before)
    rerender(gate(null))
    expect(screen.getByText('Summarise invoices')).toBe(before)
  })
})

describe('composer recheck feedback', () => {
  /** The icon of the label on screen; a `StableLabel` keeps the other one laid out, invisible. */
  const shownIcon = (button: HTMLElement): SVGElement | null => button.querySelector('.grid > span:not(.invisible) svg')
  it('shows the refresh icon and holds immediate checks for 600 ms without losing focus or duplicating requests', async () => {
    vi.useFakeTimers()
    const run = vi.fn()
    const readiness: ComposerReadiness = {
      notice: { state: 'invalid', reason: 'Update local development tooling.' },
      refusal: { state: 'invalid', reason: 'Update local development tooling.' },
      blocksSend: true,
      text: 'Update local development tooling.',
      title: null,
      action: { label: 'Check again', pendingLabel: 'Checking…', pending: false, run }
    }
    render(<ReadinessRow readiness={readiness} />)
    const button = screen.getByRole('button', { name: 'Check again' })
    expect(shownIcon(button)?.classList.contains('lucide-refresh-cw')).toBe(true)
    button.focus()
    fireEvent.click(button)
    await act(async () => { await vi.advanceTimersByTimeAsync(599) })
    expect(screen.getByRole('button', { name: 'Checking…' })).toBe(button)
    expect(button.getAttribute('aria-busy')).toBe('true')
    // The shown label's icon spins (the hidden idle one only sizes the button).
    expect(shownIcon(button)?.classList.contains('animate-spin')).toBe(true)
    expect(document.activeElement).toBe(button)
    fireEvent.click(button)
    expect(run).toHaveBeenCalledOnce()
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(screen.getByRole('button', { name: 'Check again' }).getAttribute('aria-busy')).toBe('false')
    expect(shownIcon(button)?.classList.contains('animate-spin')).toBe(false)
  })

  it('keeps both labels laid out in one cell, so Checking… never changes the button’s width', () => {
    const readiness: ComposerReadiness = {
      notice: { state: 'unreachable', reason: 'Down.' },
      refusal: { state: 'unreachable', reason: 'Down.' },
      blocksSend: true,
      text: 'Down.',
      title: null,
      action: { label: 'Re-authenticate', pendingLabel: 'Signing in…', pending: false, run: vi.fn() }
    }
    const view = render(<ReadinessRow readiness={readiness} />)
    const button = screen.getByRole('button', { name: 'Re-authenticate' })
    // Both labels are in the button, the idle one shown, the pending one invisible but sizing it.
    expect(button.textContent).toBe('Re-authenticateSigning in…')
    expect(screen.getByText('Signing in…').className).toContain('invisible')
    view.rerender(<ReadinessRow readiness={{ ...readiness, action: { ...readiness.action!, pending: true } }} />)
    expect(screen.getByRole('button', { name: 'Signing in…' })).toBe(button)
    expect(screen.getByText('Re-authenticate').className).toContain('invisible')
  })
})

describe('Antigravity’s first login', () => {
  const login = (engine: string, pending = false): ComposerReadiness => ({
    notice: { state: 'not_logged_in', reason: `${engine} is not logged in.`, login: engine } as never,
    refusal: null,
    blocksSend: true,
    text: `${engine} is not logged in.`,
    title: null,
    action: { label: 'Log in', pendingLabel: 'Waiting for sign-in in your browser…', pending, run: vi.fn(), cancel: vi.fn() }
  })

  it('puts Google’s terms behind a (?) beside Log in, and keeps it while the sign-in runs', () => {
    const view = render(<ReadinessRow readiness={login('antigravity')} />)
    const tip = screen.getByRole('button', { name: 'About Antigravity’s terms' })
    // In the action row beside the button, not a line of prose in the warning.
    expect(tip.parentElement!.contains(screen.getByRole('button', { name: 'Log in' }))).toBe(true)
    // Before the button, whose label widens while the sign-in runs.
    expect(tip.compareDocumentPosition(screen.getByRole('button', { name: 'Log in' })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.queryByText(/Google’s software/)).toBeNull()
    view.rerender(<ReadinessRow readiness={login('antigravity', true)} />)
    expect(screen.getByRole('button', { name: 'About Antigravity’s terms' })).toBeTruthy()
  })

  it('puts a login’s action on its own line, so its widening label never takes width from the sentence', () => {
    const view = render(<ReadinessRow readiness={login('codex')} />)
    const line = screen.getByText('codex is not logged in.')
    // Not in the sentence's flex row: the pending label and Cancel widen into free space below it.
    expect(line.parentElement!.contains(screen.getByRole('button', { name: 'Log in' }))).toBe(false)
    view.rerender(<ReadinessRow readiness={login('codex', true)} />)
    expect(line.parentElement!.contains(screen.getByRole('button', { name: 'Cancel' }))).toBe(false)
    // An action without a Cancel stays at the end of the sentence's line, as on every other row.
    view.rerender(<ReadinessRow readiness={{ ...login('codex'), action: { label: 'Check again', pendingLabel: 'Checking…', pending: false, run: vi.fn() } }} />)
    expect(line.parentElement!.contains(screen.getByRole('button', { name: 'Check again' }))).toBe(true)
  })

  it('says nothing of the kind for another engine’s login', () => {
    render(<ReadinessRow readiness={login('codex')} />)
    expect(screen.queryByRole('button', { name: 'About Antigravity’s terms' })).toBeNull()
  })
})

describe('skillCredentialsNotice', () => {
  const cred = (slot: string, filled: boolean | undefined) => ({ slot, type: 'api_token', description: null, ...(filled === undefined ? {} : { filled }) })
  const skill = (name: string, credentials: ReturnType<typeof cred>[], over: Record<string, unknown> = {}) =>
    ({ name, description: '', version: null, source: 'catalog', path: '', deliverable: true, issues: [], credentials, ...over })
  const agent = (skills: ReturnType<typeof skill>[]) => ({ id: 'folder:kit', skills }) as never
  function Row({ notice }: { notice: ReturnType<typeof skillCredentialsNotice> }): React.JSX.Element {
    return <ComposerNoticePanel notices={notice ? [notice] : []} />
  }

  it('names the one slot a prompted skill lacks, by the skill’s folder name as Finish setup does, never its catalog title', () => {
    const folder = agent([skill('erp-orders', [cred('erp-api', false), cred('erp-ok', true)], { title: 'ERP Orders' })])
    const notice = skillCredentialsNotice(folder, ['erp-orders'], vi.fn(), vi.fn())!
    expect(notice).toMatchObject({ key: 'skill-credentials', tone: 'warning', title: 'erp-orders needs a credential this agent doesn’t have: erp-api.' })
    render(<Row notice={notice} />)
    expect(screen.getByText('erp-api').tagName).toBe('CODE')
    expect(screen.getByText(/erp-orders needs a credential this agent doesn’t have/)).toBeTruthy()
    expect(screen.queryByText(/ERP Orders/)).toBeNull()
  })

  it('counts several, names the first prompted skill and lists them all in the title', () => {
    const folder = agent([
      skill('crm-sync', [cred('crm', false)], { source: 'authored', title: 'Ignored for an own skill' }),
      skill('erp-orders', [cred('erp-api', false), cred('erp-db', false)], { title: 'ERP Orders' })
    ])
    const notice = skillCredentialsNotice(folder, ['erp-orders', 'crm-sync'], vi.fn(), vi.fn())!
    render(<Row notice={notice} />)
    expect(screen.getByText('erp-orders needs 2 credentials this agent doesn’t have.')).toBeTruthy()
    expect(notice.title).toBe('erp-orders needs 2 credentials this agent doesn’t have. crm-sync needs a credential this agent doesn’t have: crm.')
  })

  it('says nothing once filled, for a slot not judged, for an undeliverable or unprompted skill', () => {
    expect(skillCredentialsNotice(agent([skill('erp', [cred('erp-api', true)])]), ['erp'], vi.fn(), vi.fn())).toBeNull()
    expect(skillCredentialsNotice(agent([skill('erp', [cred('erp-api', undefined)])]), ['erp'], vi.fn(), vi.fn())).toBeNull()
    expect(skillCredentialsNotice(agent([skill('erp', [cred('erp-api', false)], { deliverable: false })]), ['erp'], vi.fn(), vi.fn())).toBeNull()
    expect(skillCredentialsNotice(agent([skill('erp', [cred('erp-api', false)])]), ['other'], vi.fn(), vi.fn())).toBeNull()
    expect(skillCredentialsNotice(agent([skill('erp', [cred('erp-api', false)])]), undefined, vi.fn(), vi.fn())).toBeNull()
    expect(skillCredentialsNotice(null, ['erp'], vi.fn(), vi.fn())).toBeNull()
    // The first prompted skill that still lacks something leads.
    const notice = skillCredentialsNotice(agent([skill('done', [cred('a', true)]), skill('erp', [cred('erp-api', false)])]), ['done', 'erp'], vi.fn(), vi.fn())
    expect(notice?.title).toBe('erp needs a credential this agent doesn’t have: erp-api.')
  })

  it('opens Finish setup without putting the prompt away; only the × does', () => {
    const finish = vi.fn()
    const dismiss = vi.fn()
    const notice = skillCredentialsNotice(agent([skill('erp', [cred('erp-api', false)])]), ['erp'], finish, dismiss)!
    render(<Row notice={notice} />)
    fireEvent.click(screen.getByRole('button', { name: 'Finish setup' }))
    expect(finish).toHaveBeenCalledTimes(1)
    expect(dismiss).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss skill credential prompt' }))
    expect(dismiss).toHaveBeenCalledTimes(1)
    expect(finish).toHaveBeenCalledTimes(1)
  })

  it('has the skill-link offer’s one-line shape: text, then Finish setup and the × at the line’s end', () => {
    const notice = skillCredentialsNotice(agent([skill('erp', [cred('erp-api', false)])]), ['erp'], vi.fn(), vi.fn())!
    expect(notice).toMatchObject({ singleLine: true })
    const { container } = render(<Row notice={notice} />)
    const row = container.querySelector('li')!
    expect(row.children).toHaveLength(1)
    const line = row.children[0]
    expect(line.querySelector('p')!.className).toContain('truncate')
    // The strut first (the row is one button tall), the × last, Finish setup just before it.
    expect(line.firstElementChild!.getAttribute('aria-hidden')).toBe('true')
    expect(line.lastElementChild!.getAttribute('aria-label')).toBe('Dismiss skill credential prompt')
    expect(line.lastElementChild!.previousElementSibling!.textContent).toBe('Finish setup')
  })

  it('folds into the folder’s credentials row when there is one: no second row, the skill sentence in its tooltip', () => {
    const folderRow = { key: 'folder-credentials', tone: 'warning' as const, icon: (() => null) as never, text: 'Missing ACME_KEY.', title: 'Missing ACME_KEY.', action: 'Finish setup' }
    const prompt = skillCredentialsNotice(agent([skill('erp', [cred('erp-api', false)])]), ['erp'], vi.fn(), vi.fn())
    expect(credentialRows(folderRow, prompt)).toEqual({
      credentials: { ...folderRow, title: 'Missing ACME_KEY. erp needs a credential this agent doesn’t have: erp-api.' },
      skillCredentials: null
    })
    expect(credentialRows(folderRow, null)).toEqual({ credentials: folderRow, skillCredentials: null })
    expect(credentialRows(null, prompt)).toEqual({ credentials: null, skillCredentials: prompt })
    // "Ask an admin" has no button: the prompt's Finish setup is not folded into it.
    const { action: _none, ...inert } = folderRow
    expect(credentialRows(inert, prompt)).toEqual({ credentials: inert, skillCredentials: prompt })
  })
})

describe('a slot whose record another build sealed', () => {
  const slot = (name: string, state: string | null, satisfied = false) => ({ name, type: 'api_token', optional: false, envPrefix: null, serviceUri: null, expectedKeys: [], presentKeys: [], satisfied,
    attachment: state ? { credentialId: `rec-${name}`, state } : null })
  const folderOf = (credentials: ReturnType<typeof slot>[], reason: string) => ({ id: 'folder:kit', readiness: 'credentials_needed', readinessReason: reason, credentials, skills: [] }) as never

  it('is never told as missing: it names the build, and Enter again… opens Edit credentials on that slot (locked)', () => {
    const open = vi.fn()
    const folder = folderOf([slot('vendor', 'sealed_other_build'), slot('mail', 'ready', true)], 'vendor — sealed by another build of Cinna; enter it again to use it here.')
    const notice = folderCredentialsNotice(folder, open, null, true, 'dev')!
    expect(notice).toMatchObject({ key: 'folder-credentials', tone: 'warning', text: 'vendor — sealed by a development build of Cinna; enter it again to use it here.' })
    expect(String(notice.text)).not.toMatch(/Add the credentials|not set|missing/i)
    render(<ComposerNoticePanel notices={[notice]} />)
    fireEvent.click(screen.getByRole('button', { name: 'Enter again…' }))
    expect(open).toHaveBeenCalledWith({ mode: 'edit', focus: 'vendor' })
  })

  it('without the lock: Enter again… opens Finish setup, and another build when the build cannot be told', () => {
    const open = vi.fn()
    const notice = folderCredentialsNotice(folderOf([slot('vendor', 'sealed_other_build')], 'x'), open, null, false)!
    expect(notice.text).toBe('vendor — sealed by another build of Cinna; enter it again to use it here.')
    render(<ComposerNoticePanel notices={[notice]} />)
    fireEvent.click(screen.getByRole('button', { name: 'Enter again…' }))
    expect(open).toHaveBeenCalledWith()
  })

  it('a slot that was never set beside it is still asked for, by name, without the sealed one', () => {
    const folder = folderOf([slot('vendor', 'sealed_other_build'), slot('weather', null)], 'Add the credentials for weather by attaching them or configuring agent’s credentials.')
    const notice = folderCredentialsNotice(folder, vi.fn(), null, true, 'dev')!
    expect(notice.text).toBe('Add the credentials for weather by attaching them or configuring agent’s credentials.')
    const fallback = folderCredentialsNotice({ ...(folder as object), readiness: 'invalid' } as never, vi.fn(), null, true, 'dev')!
    expect(fallback.text).toBe('Add the credentials for weather by attaching them or configuring agent’s credentials.')
  })
})

describe('Authorize on a credential row', () => {
  const slot = (name: string, type: string, satisfied = false) => ({ name, type, optional: false, envPrefix: null, serviceUri: null, expectedKeys: [], presentKeys: [], satisfied, attachment: null })
  const folderOf = (credentials: ReturnType<typeof slot>[], skills: unknown[] = []) => ({ id: 'folder:kit', readiness: 'credentials_needed', readinessReason: 'Missing credential: mail.', credentials, skills }) as never
  const cred = (s: string, type: string) => ({ slot: s, type, description: null, filled: false })
  const skill = (name: string, credentials: ReturnType<typeof cred>[]) => ({ name, description: '', version: null, source: 'catalog', path: '', deliverable: true, issues: [], credentials })
  const authorizeWith = (phase: 'idle' | 'starting' | 'waiting' | 'blocked', error: string | null = null, slotKey = 'mail', type = 'gmail_oauth_readonly', action: 'authorize' | 'reconnect' = 'authorize', errorCode: string | null = null) =>
    ({ slot: { slotKey, type }, action, state: { phase, error, errorCode }, onAuthorize: vi.fn(), onReopen: vi.fn() })
  function Row({ notice }: { notice: ReturnType<typeof folderCredentialsNotice> }): React.JSX.Element {
    return <ComposerNoticePanel notices={notice ? [notice] : []} />
  }

  it('picks exactly one missing Google slot, and nothing for several or for another type', () => {
    expect(folderOAuthSlot(folderOf([slot('mail', 'gmail_oauth_readonly'), slot('erp', 'api_token', true)]))).toEqual({ slotKey: 'mail', type: 'gmail_oauth_readonly' })
    expect(folderOAuthSlot(folderOf([slot('mail', 'gmail_oauth_readonly'), slot('drive', 'gdrive_oauth')]))).toBeNull()
    expect(folderOAuthSlot(folderOf([slot('erp', 'api_token')]))).toBeNull()
    const two = folderOf([], [skill('inbox', [cred('gmail', 'gmail_oauth')]), skill('digest', [cred('gmail', 'gmail_oauth')])])
    expect(skillOAuthSlot(two, ['inbox', 'digest'])).toEqual({ slotKey: 'skill:gmail', type: 'gmail_oauth' })
    expect(skillOAuthSlot(folderOf([], [skill('inbox', [cred('gmail', 'gmail_oauth'), cred('cal', 'gcalendar_oauth')])]), ['inbox'])).toBeNull()
    expect(skillOAuthSlot(folderOf([], [skill('erp', [cred('erp-api', 'api_token')])]), ['erp'])).toBeNull()
  })

  it('takes main’s verdict: Reconnect where the dialog says so, nothing without an account or before main answered', () => {
    const setup = { oauthAccount: true, setupNeeded: true, slots: [{ name: 'mail', oauth: 'reconnect' }, { name: 'erp', oauth: null }],
      skillSlots: [{ slot: 'gmail', type: 'api_token', oauth: null }, { slot: 'gmail', type: 'gmail_oauth', oauth: 'authorize' }] } as never
    expect(slotOAuthAction(setup, 'mail')).toBe('reconnect')
    expect(slotOAuthAction(setup, 'erp')).toBeNull()
    expect(slotOAuthAction(setup, 'skill:gmail')).toBe('authorize')
    expect(slotOAuthAction({ ...(setup as object), oauthAccount: false } as never, 'mail')).toBeNull()
    expect(slotOAuthAction(undefined, 'mail')).toBeNull()
    render(<Row notice={folderCredentialsNotice(folderOf([slot('mail', 'gmail_oauth_readonly')]), vi.fn(), authorizeWith('idle', null, 'mail', 'gmail_oauth_readonly', 'reconnect'))} />)
    expect(screen.getByRole('button', { name: 'Reconnect' })).toBeTruthy()
  })

  it('reads Authorize, then Reopen while it waits, then Try again with the reason, at one line throughout', () => {
    const folder = folderOf([slot('mail', 'gmail_oauth_readonly')])
    const idle = authorizeWith('idle')
    const first = folderCredentialsNotice(folder, vi.fn(), idle)!
    expect(first).toMatchObject({ key: 'folder-credentials', singleLine: true, text: 'Gmail (read-only) isn’t connected.' })
    const { rerender } = render(<Row notice={first} />)
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
    expect(idle.onAuthorize).toHaveBeenCalledTimes(1)

    const waiting = authorizeWith('waiting')
    const second = folderCredentialsNotice(folder, vi.fn(), waiting)!
    expect(second).toMatchObject({ singleLine: true, text: 'Finish in your browser.' })
    rerender(<Row notice={second} />)
    fireEvent.click(screen.getByRole('button', { name: 'Reopen' }))
    expect(waiting.onReopen).toHaveBeenCalledTimes(1)
    expect(waiting.onAuthorize).not.toHaveBeenCalled()

    const failed = authorizeWith('idle', 'Google sign-in was not finished in time.', 'mail', 'gmail_oauth_readonly', 'authorize', 'timeout')
    const third = folderCredentialsNotice(folder, vi.fn(), failed)!
    // Short on the line, whole in the title.
    expect(third).toMatchObject({ singleLine: true, text: 'Sign-in timed out.', title: 'Google sign-in was not finished in time.' })
    expect(folderCredentialsNotice(folder, vi.fn(), authorizeWith('idle', 'Google sign-in is not set up on this Cinna server.', 'mail', 'gmail_oauth_readonly', 'authorize', 'oauth_not_configured'))!.text).toBe('Not set up on this server.')
    expect(folderCredentialsNotice(folder, vi.fn(), authorizeWith('idle', 'Core said no.', 'mail', 'gmail_oauth_readonly', 'authorize', 'other'))!.text).toBe('Core said no.')
    rerender(<Row notice={third} />)
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(failed.onAuthorize).toHaveBeenCalledTimes(1)
    // All three labels share the button's one cell, so it keeps its width.
    expect(screen.getByRole('button', { name: 'Try again' }).querySelectorAll('.col-start-1.row-start-1')).toHaveLength(3)
  })

  it('holds Authorize, dimmed and saying why, while another sign-in of the agent waits', () => {
    const blocked = authorizeWith('blocked')
    const notice = folderCredentialsNotice(folderOf([slot('mail', 'gmail_oauth_readonly')]), vi.fn(), blocked)!
    expect(notice).toMatchObject({ text: 'Finish the other sign-in first.', title: 'Finish the other sign-in first.' })
    render(<Row notice={notice} />)
    const button = screen.getByRole('button', { name: 'Sign in' })
    expect(button.getAttribute('aria-disabled')).toBe('true')
    expect(button.className).toContain('!opacity-50')
    fireEvent.click(button)
    expect(blocked.onAuthorize).not.toHaveBeenCalled()
  })

  it('stays Finish setup when the missing set is not that one Google slot', () => {
    const finish = vi.fn()
    const notice = folderCredentialsNotice(folderOf([slot('mail', 'gmail_oauth_readonly'), slot('drive', 'gdrive_oauth')]), finish, authorizeWith('idle'))!
    render(<Row notice={notice} />)
    fireEvent.click(screen.getByRole('button', { name: 'Finish setup' }))
    expect(finish).toHaveBeenCalledTimes(1)
    expect(folderCredentialsNotice(folderOf([slot('mail', 'gmail_oauth_readonly')]), vi.fn(), null)?.text).toBe('Missing credential: mail.')
  })

  it('authorizes a prompted skill’s one Google slot from its row, keeping the ×', () => {
    const folder = folderOf([], [skill('inbox', [cred('gmail', 'gmail_oauth')])])
    const authorize = authorizeWith('idle', null, 'skill:gmail', 'gmail_oauth')
    const dismiss = vi.fn()
    const notice = skillCredentialsNotice(folder, ['inbox'], vi.fn(), dismiss, authorize)!
    expect(notice).toMatchObject({ key: 'skill-credentials', singleLine: true, text: 'inbox needs Gmail.', dismissLabel: 'Dismiss skill credential prompt' })
    render(<ComposerNoticePanel notices={[notice]} />)
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
    expect(authorize.onAuthorize).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss skill credential prompt' }))
    expect(dismiss).toHaveBeenCalledTimes(1)
  })
})

describe('Authorize on a credential row: an OAuth application slot', () => {
  const slot = (name: string, type: string) => ({ name, type, optional: false, envPrefix: null, serviceUri: null, expectedKeys: [], presentKeys: [], satisfied: false, attachment: null })
  const folderOf = (credentials: ReturnType<typeof slot>[]) => ({ id: 'folder:kit', readiness: 'credentials_needed', readinessReason: 'Missing credential: erp.', credentials, skills: [] }) as never
  const setupWith = (oauth: 'authorize' | 'reconnect', notReady: unknown = null) => ({ oauthAccount: true, setupNeeded: true, skillSlots: [], slots: [{ name: 'erp', type: 'oauth2_app', oauth, attached: null, notReady }] }) as never
  const app = (id: string, name: string) => ({ id, name, description: null })

  it('authorizes from the row with exactly one application, naming it; several or none (or still loading) stay Finish setup', () => {
    const candidate = folderOAuthSlot(folderOf([slot('erp', 'oauth2_app')]))
    expect(candidate).toEqual({ slotKey: 'erp', type: 'oauth2_app' })
    const one = directOAuthSlot(candidate, setupWith('authorize'), [app('app-1', 'My Company Odoo')])
    expect(one).toEqual({ slot: { slotKey: 'erp', type: 'oauth2_app', provider: 'My Company Odoo' }, action: 'authorize', appId: 'app-1' })
    expect(directOAuthSlot(candidate, setupWith('authorize'), [app('app-1', 'My Company Odoo'), app('app-2', 'Other ERP')])).toBeNull()
    expect(directOAuthSlot(candidate, setupWith('authorize'), [])).toBeNull()
    expect(directOAuthSlot(candidate, setupWith('authorize'), undefined)).toBeNull()
    // The row's words name the application.
    const authorize = { ...one!, state: { phase: 'idle' as const, error: null }, onAuthorize: vi.fn(), onReopen: vi.fn() }
    const notice = folderCredentialsNotice(folderOf([slot('erp', 'oauth2_app')]), vi.fn(), authorize)!
    expect(notice.text).toBe('My Company Odoo isn’t connected.')
    render(<ComposerNoticePanel notices={[notice]} />)
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
    expect(authorize.onAuthorize).toHaveBeenCalledTimes(1)
  })

  it('authorizes a record that has its application from the row, naming it, whatever the account lists', () => {
    const candidate = folderOAuthSlot(folderOf([slot('erp', 'oauth2_app')]))
    const setup = { oauthAccount: true, setupNeeded: true, skillSlots: [], slots: [{ name: 'erp', type: 'oauth2_app', oauth: 'authorize', attached: null, notReady: null, renewsApp: 'Own ERP' }] } as never
    for (const apps of [[], [app('app-1', 'A'), app('app-2', 'B')], undefined]) {
      expect(directOAuthSlot(candidate, setup, apps)).toEqual({ slot: { slotKey: 'erp', type: 'oauth2_app', provider: 'Own ERP' }, action: 'authorize', appId: null })
    }
  })

  it('reconnects from the row whatever the applications, by the record’s application name', () => {
    const candidate = folderOAuthSlot(folderOf([slot('erp', 'oauth2_app')]))
    const renews = { name: 'ERP for invoices', oauthAppName: 'My Company Odoo' }
    expect(directOAuthSlot(candidate, setupWith('reconnect', renews), undefined)).toEqual({ slot: { slotKey: 'erp', type: 'oauth2_app', provider: 'My Company Odoo' }, action: 'reconnect', appId: null })
    // A Google slot is unchanged: no application asked for.
    expect(directOAuthSlot({ slotKey: 'erp', type: 'gmail_oauth' }, setupWith('authorize'), undefined)).toEqual({ slot: { slotKey: 'erp', type: 'gmail_oauth' }, action: 'authorize', appId: null })
  })
})

describe('Authorize on a credential row: a plugin’s OAuth application slot', () => {
  const cred = (slot: string, type: string, filled = false) => ({ slot, type, description: null, filled })
  const pluginFolder = (credentials: ReturnType<typeof cred>[], skills: unknown[] = []) =>
    ({ id: 'folder:kit', readiness: 'ready', readinessReason: null, credentials: [], skills, pluginCredentials: [{ plugin: 'erp-suite', entryUuid: 'e-1', problem: null, credentials }] }) as never
  const setupFor = (over: Record<string, unknown> = {}) =>
    ({ oauthAccount: true, setupNeeded: true, slots: [], skillSlots: [{ slot: 'erp.example.com', type: 'oauth2_app', skills: [], plugins: ['erp-suite'], oauth: 'authorize', attached: null, notReady: null, ...over }] }) as never
  const app = (id: string, name: string) => ({ id, name, description: null })
  const prompted = ['plugin:erp-suite']

  it('takes a prompted plugin’s one OAuth slot as skill:<slot>', () => {
    expect(skillOAuthSlot(pluginFolder([cred('erp.example.com', 'oauth2_app')]), prompted)).toEqual({ slotKey: 'skill:erp.example.com', type: 'oauth2_app' })
  })

  it('lets the applications Core matched decide: one signs in with it, several or none stay off the row, unmatched falls back to the account’s list', () => {
    const candidate = { slotKey: 'skill:erp.example.com', type: 'oauth2_app' }
    expect(directOAuthSlot(candidate, setupFor(), { matched: true, apps: [app('app-2', 'Company ERP')] }))
      .toEqual({ slot: { ...candidate, provider: 'Company ERP' }, action: 'authorize', appId: 'app-2' })
    expect(directOAuthSlot(candidate, setupFor(), { matched: true, apps: [app('app-2', 'Company ERP'), app('app-3', 'Other ERP')] })).toBeNull()
    expect(directOAuthSlot(candidate, setupFor(), { matched: true, apps: [] })).toBeNull()
    expect(directOAuthSlot(candidate, setupFor(), undefined)).toBeNull()
    // A Core that cannot match: the account's whole list, as today.
    expect(directOAuthSlot(candidate, setupFor(), { matched: false, apps: [app('app-1', 'Only app')] })?.appId).toBe('app-1')
    expect(directOAuthSlot(candidate, setupFor(), { matched: false, apps: [app('app-1', 'A'), app('app-2', 'B')] })).toBeNull()
  })

  it('calls a slot unserved only when Core matched none to it, for a new record', () => {
    const candidate = { slotKey: 'skill:erp.example.com', type: 'oauth2_app' }
    expect(unservedOAuthSlot(candidate, setupFor(), { matched: true, apps: [] })).toEqual(candidate)
    expect(unservedOAuthSlot(candidate, setupFor(), { matched: false, apps: [] })).toBeNull()
    expect(unservedOAuthSlot(candidate, setupFor(), { matched: true, apps: [app('app-1', 'A')] })).toBeNull()
    expect(unservedOAuthSlot(candidate, setupFor(), undefined)).toBeNull()
    expect(unservedOAuthSlot(candidate, setupFor({ oauth: 'reconnect' }), { matched: true, apps: [] })).toBeNull()
    expect(unservedOAuthSlot(candidate, setupFor({ renewsApp: 'Own ERP' }), { matched: true, apps: [] })).toBeNull()
    expect(unservedOAuthSlot({ slotKey: 'erp', type: 'oauth2_app' }, setupFor(), { matched: true, apps: [] })).toBeNull()
  })

  it('names the plugin and the application on the Authorize row, keeping the ×', () => {
    const folder = pluginFolder([cred('erp.example.com', 'oauth2_app')])
    const direct = directOAuthSlot(skillOAuthSlot(folder, prompted), setupFor(), { matched: true, apps: [app('app-2', 'Company ERP')] })!
    const authorize = { ...direct, state: { phase: 'idle' as const, error: null }, onAuthorize: vi.fn(), onReopen: vi.fn() }
    const notice = skillCredentialsNotice(folder, prompted, vi.fn(), vi.fn(), authorize)!
    expect(notice).toMatchObject({ key: 'skill-credentials', singleLine: true, text: 'erp-suite needs Company ERP.', dismissLabel: 'Dismiss skill credential prompt' })
  })

  it('shows one row for a slot the agent and a prompted plugin both declare, signing in to the agent’s slot, and none once filled', () => {
    const URI = 'https://do.example.com'
    const doubly = (filled: boolean) => ({ id: 'folder:kit', readiness: filled ? 'ready' : 'credentials_needed', readinessReason: null, skills: [],
      credentials: [{ name: 'company-account', type: 'oauth2_app', satisfied: filled, attachment: null }],
      pluginCredentials: [{ plugin: 'erp-suite', entryUuid: 'e-1', problem: null, credentials: [cred(URI, 'oauth2_app', filled)] }] }) as never
    const setup = { oauthAccount: true, setupNeeded: true, slots: [{ name: 'company-account', type: 'oauth2_app', oauth: 'authorize', attached: null, notReady: null }], skillSlots: [] } as never
    const direct = directOAuthSlot(folderOAuthSlot(doubly(false)), setup, [app('app-1', 'Company ERP')])!
    expect(direct).toMatchObject({ slot: { slotKey: 'company-account' }, action: 'authorize', appId: 'app-1' })
    const authorize = { ...direct, state: { phase: 'idle' as const, error: null }, onAuthorize: vi.fn(), onReopen: vi.fn() }
    const rows = credentialRows(folderCredentialsNotice(doubly(false), vi.fn(), authorize), skillCredentialsNotice(doubly(false), prompted, vi.fn(), vi.fn()))
    expect(rows.skillCredentials).toBeNull()
    expect(rows.credentials).toMatchObject({ key: 'folder-credentials' })
    expect(credentialRows(folderCredentialsNotice(doubly(true), vi.fn()), skillCredentialsNotice(doubly(true), prompted, vi.fn(), vi.fn()))).toEqual({ credentials: null, skillCredentials: null })
  })

  it('waits, with no row at all, until main and Core have answered for a lone oauth2_app slot', () => {
    const folder = pluginFolder([cred('erp.example.com', 'oauth2_app')])
    const candidate = skillOAuthSlot(folder, prompted)
    expect(awaitsOAuthAnswer(candidate, true, false)).toBe(true)
    expect(awaitsOAuthAnswer(candidate, false, true)).toBe(true)
    // Answered (or failed): the row is Authorize, the admin sentence, or Finish setup.
    expect(awaitsOAuthAnswer(candidate, false, false)).toBe(false)
    // Other slot kinds and no slot never wait.
    expect(awaitsOAuthAnswer(skillOAuthSlot(pluginFolder([cred('mail.example.com', 'api_token')]), prompted), true, true)).toBe(false)
    expect(awaitsOAuthAnswer(null, true, true)).toBe(false)
  })

  it('says no application on the server serves the slot, with the slot as code, no action and the × kept', () => {
    const folder = pluginFolder([cred('erp.example.com', 'oauth2_app')])
    const dismiss = vi.fn()
    const unserved = unservedOAuthSlot(skillOAuthSlot(folder, prompted), setupFor(), { matched: true, apps: [] })
    const notice = skillCredentialsNotice(folder, prompted, vi.fn(), dismiss, null, unserved)!
    expect(notice).toMatchObject({ key: 'skill-credentials', tone: 'warning', singleLine: true, title: 'erp-suite needs erp.example.com, but no OAuth application on this Cinna server serves it. Ask an admin.' })
    expect(notice.action).toBeUndefined()
    render(<ComposerNoticePanel notices={[notice]} />)
    expect(screen.getByText('erp.example.com').tagName).toBe('CODE')
    expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Finish setup' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss skill credential prompt' }))
    expect(dismiss).toHaveBeenCalledTimes(1)
  })

  it('counts a plugin’s missing slots by its name, with Finish setup, as a skill’s', () => {
    const folder = pluginFolder([cred('erp.example.com', 'oauth2_app'), cred('mail.example.com', 'api_token')])
    const notice = skillCredentialsNotice(folder, prompted, vi.fn(), vi.fn())!
    expect(notice.title).toBe('erp-suite needs 2 credentials this agent doesn’t have.')
    render(<ComposerNoticePanel notices={[notice]} />)
    expect(screen.getByRole('button', { name: 'Finish setup' })).toBeTruthy()
  })
})

describe('useDropSettledPrompts', () => {
  const cred = (slot: string, filled: boolean) => ({ slot, type: 'api_token', description: null, filled })
  const skill = (name: string, credentials: ReturnType<typeof cred>[]) =>
    ({ name, description: '', version: null, source: 'catalog', path: '', deliverable: true, issues: [], credentials })
  const agent = (skills: ReturnType<typeof skill>[]) => ({ id: 'folder:kit', skills }) as never

  it('drops prompted skills that are gone or whose slots are all filled, and keeps those still lacking', () => {
    useSkillCredentialPromptStore.setState({ prompts: { 'folder:kit': ['erp', 'crm', 'gone'] }, settled: {} })
    const prompted = () => useSkillCredentialPromptStore.getState().prompts['folder:kit']
    const { rerender } = renderHook(({ folder }) => useDropSettledPrompts(folder, prompted()), {
      initialProps: { folder: agent([skill('erp', [cred('erp-api', false)]), skill('crm', [cred('crm', true)])]) }
    })
    expect(prompted()).toEqual(['erp'])
    // Filled later (by hand, or Finish setup): the prompt goes with it, and nothing raises it again.
    rerender({ folder: agent([skill('erp', [cred('erp-api', true)])]) })
    expect(useSkillCredentialPromptStore.getState().prompts).toEqual({})
  })

  it('drops a plugin’s prompt once its slots are filled, keeping one still lacking', () => {
    const plugin = (name: string, filled: boolean) => ({ plugin: name, entryUuid: name, problem: null, credentials: [cred(`${name}.example.com`, filled)] })
    useSkillCredentialPromptStore.setState({ prompts: { 'folder:kit': ['plugin:erp', 'plugin:crm'] }, settled: {} })
    renderHook(() => useDropSettledPrompts({ id: 'folder:kit', skills: [], pluginCredentials: [plugin('erp', false), plugin('crm', true)] } as never, ['plugin:erp', 'plugin:crm']))
    expect(useSkillCredentialPromptStore.getState().prompts).toEqual({ 'folder:kit': ['plugin:erp'] })
  })

  it('leaves the prompt alone while the folder is not known', () => {
    useSkillCredentialPromptStore.setState({ prompts: { 'folder:kit': ['erp'] }, settled: {} })
    renderHook(() => useDropSettledPrompts(null, ['erp']))
    expect(useSkillCredentialPromptStore.getState().prompts).toEqual({ 'folder:kit': ['erp'] })
  })
})
