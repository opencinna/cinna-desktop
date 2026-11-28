import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * **"Synced once" for the first-agent surfaces.** Activation fires the first
 * remote agent sync without waiting, so until a pass has finished the local
 * rows cannot say a Cinna account has no agents.
 */

const sync = vi.hoisted(() => vi.fn<(userId: string, current: () => boolean) => Promise<void>>())
const published = vi.hoisted(() => [] as unknown[])

vi.mock('../services/agentService', () => ({ agentService: { syncRemoteAgents: sync } }))
vi.mock('../host/events', () => ({ publishEvent: (_channel: string, payload: unknown) => published.push(payload) }))
vi.mock('./../auth/cinna-oauth', () => ({ CinnaReauthRequired: class CinnaReauthRequired extends Error {} }))
vi.mock('../logger/logger', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} })
}))

const { hasCompletedRemoteSync, resetRemoteSyncCompletionForTests, runSyncOnce, stopPeriodicSync } = await import('./remote-sync')

beforeEach(() => {
  resetRemoteSyncCompletionForTests()
  sync.mockReset().mockResolvedValue(undefined)
  published.length = 0
})

describe('hasCompletedRemoteSync', () => {
  it('is false until a pass for that profile finishes, then true', async () => {
    let finish!: () => void
    sync.mockReturnValue(new Promise<void>((resolve) => { finish = resolve }))
    const run = runSyncOnce('u1')
    expect(hasCompletedRemoteSync('u1')).toBe(false)
    finish()
    await run
    expect(hasCompletedRemoteSync('u1')).toBe(true)
    expect(hasCompletedRemoteSync('u2')).toBe(false)
  })

  it('counts a failed pass as finished', async () => {
    sync.mockRejectedValue(new Error('offline'))
    await runSyncOnce('u1')
    expect(hasCompletedRemoteSync('u1')).toBe(true)
    expect(published).toEqual([{ error: 'sync_failed' }])
  })

  it('does not count a pass retired by a profile switch', async () => {
    let finish!: () => void
    sync.mockReturnValue(new Promise<void>((resolve) => { finish = resolve }))
    const run = runSyncOnce('u1')
    stopPeriodicSync()
    finish()
    await run
    expect(hasCompletedRemoteSync('u1')).toBe(false)
  })
})
