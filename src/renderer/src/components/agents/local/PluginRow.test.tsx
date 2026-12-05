import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { createElement } from 'react'
import { describe, expect, it, vi } from 'vitest'
import type { PluginPinStatus } from '../../../../../shared/addons/plugins'
import type { LocalAgentPluginCredentials } from '../../../../../shared/localAgents'

/**
 * A plugin row's credential lines: a slot the agent's plugin credentials say nothing fills reads as the Skills
 * row's Needs line (named when one, counted when several) with Finish setup, and a `.cinna-plugin/plugin.json`
 * that could not be read is a warning line.
 */

window.api = {} as never
const { PluginRow, pluginMissingCredentials, pluginHasProblem, pluginNeedsAttention } = await import('./PluginRow')

const pin = (over: Partial<PluginPinStatus> = {}): PluginPinStatus => ({
  name: 'erp-suite', title: 'erp-suite', entryUuid: 'e-1', marketplaceName: 'Acme Plugins', version: '1.0.0', archiveSha256: 'abc',
  availability: 'current', availabilityText: null, cache: 'ready', engine: 'claude', compatibility: { level: 'compatible', reason: null },
  skills: [{ name: 'erp-howto', disabled: false, delivered: true }], commands: [], hasAgents: false, agents: [], hasHooks: false, hookEvents: [],
  hooksDisabled: false, hooksDelivered: true, hooksBlockedByPolicy: false, mcpServers: [], ...over
}) as PluginPinStatus
const cred = (slot: string, filled: boolean | undefined, attachment: { credentialId: string; state: string } | null = null) =>
  ({ slot, type: 'oauth2_app', description: null, ...(filled === undefined ? {} : { filled }), attachment })
const creds = (credentials: ReturnType<typeof cred>[], problem: string | null = null): LocalAgentPluginCredentials =>
  ({ plugin: 'erp-suite', entryUuid: 'e-1', credentials, problem })
const actions = {
  readOnly: false, busy: null, locked: false, error: null, confirming: false, onUpdate: vi.fn(), onAskRemove: vi.fn(), onCancelRemove: vi.fn(),
  onRemove: vi.fn(), onSetDisabled: vi.fn(), onReveal: vi.fn()
}
function renderRow(credentials: LocalAgentPluginCredentials | null, onFinishSetup?: () => void) {
  const client = new QueryClient()
  return render(createElement(QueryClientProvider, { client }, createElement(PluginRow, { plugin: pin(), providers: [], actions, credentials, onFinishSetup })))
}
const row = () => document.querySelector<HTMLElement>('[data-plugin-row="erp-suite"]')!

describe('PluginRow credential lines', () => {
  it('counts only unfilled slots no unavailable account holds', () => {
    expect(pluginMissingCredentials(creds([cred('a', false), cred('b', true), cred('c', undefined), cred('d', false, { credentialId: 'x', state: 'account_unavailable' })])))
      .toEqual([cred('a', false)])
    expect(pluginMissingCredentials(null)).toEqual([])
  })

  it('counts an unfilled slot toward the badge and attention, as a skill does; a held or filled one does not', () => {
    expect(pluginHasProblem(pin(), [], creds([cred('a', false)]))).toBe(true)
    expect(pluginNeedsAttention(pin(), [], creds([cred('a', false)]))).toBe(true)
    expect(pluginHasProblem(pin(), [], creds([cred('a', true), cred('d', false, { credentialId: 'x', state: 'account_unavailable' })]))).toBe(false)
    expect(pluginHasProblem(pin(), [], null)).toBe(false)
    expect(pluginHasProblem(pin({ off: true }), [], creds([cred('a', false)]))).toBe(false)
  })

  it('names the one slot nothing fills, with Finish setup', () => {
    const finish = vi.fn()
    renderRow(creds([cred('erp.example.com', false), cred('mail.example.com', true)]), finish)
    const line = row().querySelector<HTMLElement>('[data-plugin-credentials]')!
    expect(within(line).getByText('Needs a credential:')).toBeTruthy()
    expect(within(line).getByText('erp.example.com').tagName).toBe('CODE')
    // A real space between the label and the slot in the text, not only the flex gap.
    expect(line.textContent).toContain('Needs a credential: erp.example.com')
    fireEvent.click(within(line).getByRole('button', { name: 'Finish setup' }))
    expect(finish).toHaveBeenCalledTimes(1)
  })

  it('counts several, and says nothing once they are filled', () => {
    const { unmount } = renderRow(creds([cred('erp.example.com', false), cred('mail.example.com', false)]), vi.fn())
    expect(within(row()).getByText('Needs 2 credentials')).toBeTruthy()
    unmount()
    renderRow(creds([cred('erp.example.com', true)]), vi.fn())
    expect(row().querySelector('[data-plugin-credentials]')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Finish setup' })).toBeNull()
  })

  it('warns when its plugin.json could not be read', () => {
    renderRow(creds([], 'credentials[0].type is missing'))
    const issues = row().querySelector<HTMLElement>('[data-plugin-issues]')!
    expect(within(issues).getByText('Its .cinna-plugin/plugin.json was not read: credentials[0].type is missing').className).toContain('text-[var(--color-warning)]')
  })
})
