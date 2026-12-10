import { beforeEach, expect, it, vi } from 'vitest'

/** The `plugin-needs:*` handlers are transport: activation, the scopes main knows, refusals as data. */
const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>())
const requireActivated = vi.hoisted(() => vi.fn())
const needs = vi.hoisted(() => ({ forAgent: vi.fn(), previewRepos: vi.fn() }))
const setRepository = vi.hoisted(() => vi.fn())
vi.mock('./_wrap', () => ({ ipcHandle: (channel: string, fn: (...args: unknown[]) => unknown) => handlers.set(channel, fn) }))
vi.mock('../logger/logger', () => ({ createLogger: () => ({ warn: () => {} }) }))
vi.mock('../auth/activation', () => ({ userActivation: { requireActivated } }))
vi.mock('../auth/scope', () => ({ getProfileScopeUserId: () => 'profile', getSettingsScopeUserId: () => 'settings' }))
vi.mock('../services/pluginNeeds/pluginNeedsService', () => ({ pluginNeedsService: needs }))
vi.mock('../services/marketplacePluginService', () => ({ marketplacePluginService: { setRepository } }))
const { registerPluginNeedsHandlers } = await import('./pluginNeeds.ipc')
registerPluginNeedsHandlers()
const call = (channel: string, ...args: unknown[]): unknown => handlers.get(channel)!({}, ...args)
beforeEach(() => { vi.clearAllMocks() })

it('reads for the settings scope, previews for the profile', async () => {
  needs.forAgent.mockResolvedValue([])
  expect(await call('plugin-needs:list', 'a1')).toEqual({ ok: true, value: [] })
  expect(needs.forAgent).toHaveBeenCalledWith('settings', 'a1')
  needs.previewRepos.mockResolvedValue([{ state: 'ready' }])
  expect(await call('plugin-needs:preview', [{ url: null }])).toEqual({ ok: true, value: [{ state: 'ready' }] })
  expect(needs.previewRepos).toHaveBeenCalledWith('profile', [{ url: null }])
  needs.forAgent.mockRejectedValue(new Error('no such file /secret'))
  expect(await call('plugin-needs:list', 'a1')).toEqual({ ok: false, error: 'What the plugins need could not be read.' })
  expect(requireActivated).toHaveBeenCalledTimes(3)
})

it('saves a url or a clear, and nothing else', async () => {
  setRepository.mockResolvedValue({ ok: true })
  await call('plugin-needs:set-repository', 'a1', 'writer', 'specs', null)
  expect(setRepository).toHaveBeenCalledWith('settings', 'a1', 'writer', 'specs', null)
  setRepository.mockClear()
  for (const url of [undefined, 5, {}]) expect(await call('plugin-needs:set-repository', 'a1', 'writer', 'specs', url)).toMatchObject({ ok: false })
  expect(setRepository).not.toHaveBeenCalled()
})
