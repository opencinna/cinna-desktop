import { describe, expect, it, vi } from 'vitest'

const world = vi.hoisted(() => ({ fetch: vi.fn(), error: vi.fn(), warn: vi.fn() }))
vi.mock('../host/runtimeHost', () => ({ runtimeHost: { http: { fetch: world.fetch } } }))
vi.mock('../db/users', () => ({ userRepo: { get: () => ({ type: 'cinna_user', cinnaServerUrl: 'https://core.test/' }) } }))
vi.mock('../auth/cinna-tokens', () => ({ getCinnaAccessToken: async () => 'token' }))
vi.mock('../auth/cinna-oauth', () => ({ CinnaReauthRequired: class extends Error {} }))
vi.mock('../auth/cinna-session', () => ({ CinnaSessionChanged: class extends Error {}, cinnaSessionGeneration: () => 1 }))
vi.mock('../logger/logger', () => ({ createLogger: () => ({ info: vi.fn(), debug: vi.fn(), error: world.error, warn: world.warn }) }))

const { cinnaSend } = await import('./cinna-http')

describe('cinnaSend logging', () => {
  it('logs a failed request without its query string', async () => {
    world.fetch.mockRejectedValueOnce(new Error('offline'))
    await expect(cinnaSend('u1', '/api/v1/users/search?q=ann%20lee&limit=10', { method: 'GET' })).rejects.toThrow('offline')
    world.fetch.mockResolvedValueOnce({ ok: false, status: 500, text: async () => '', headers: new Headers() })
    await cinnaSend('u1', '/api/v1/users/search?q=ann%20lee&limit=10', { method: 'GET' })
    for (const call of [world.error.mock.calls[0], world.warn.mock.calls[0]]) {
      expect(call[1].url).toBe('https://core.test/api/v1/users/search')
    }
  })
})
