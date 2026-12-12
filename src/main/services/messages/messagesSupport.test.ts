import { describe, expect, it } from 'vitest'
import { createMessagesSupport, type MessagesSupportDeps } from './messagesSupport'
import { draftsSupported } from '../../../shared/messages'

const SERVER = 'https://core.example'

function setup(over: Partial<MessagesSupportDeps> & { discovery?: { messages?: number; instance_name?: string } | 'offline' } = {}) {
  const events: Array<{ channel: string; payload: unknown }> = []
  const kept = new Map<string, { instanceName?: string }>()
  const scheduled: Array<() => void> = []
  const state = { discovery: over.discovery ?? { messages: 1, instance_name: 'Acme' } as { messages?: number; instance_name?: string } | 'offline' }
  const support = createMessagesSupport({
    profileId: () => 'p1',
    account: () => ({ serverUrl: SERVER, signedIn: true }),
    discover: async () => {
      if (state.discovery === 'offline') throw new Error('offline')
      return state.discovery
    },
    publishEvent: (channel, payload) => events.push({ channel, payload }),
    memory: {
      get: (p, s) => kept.get(`${p}|${s}`) ?? null,
      set: (p, s, value) => { kept.set(`${p}|${s}`, value) },
      forget: (p, s) => { kept.delete(`${p}|${s}`) }
    },
    schedule: (run) => { scheduled.push(run); return () => {} },
    ...over
  })
  return { support, events, kept, scheduled, state }
}

describe('messages support (V9)', () => {
  it('is supported only for a signed-in Cinna profile whose core advertises messages >= 1', async () => {
    const yes = setup()
    expect(await yes.support.support()).toEqual({ supported: true, level: 1, instanceName: 'Acme' })
    expect(yes.support.supportedNow('p1').supported).toBe(true)
    expect(yes.events).toEqual([{ channel: 'messages:support-changed', payload: { profileId: 'p1', support: { supported: true, level: 1, instanceName: 'Acme' } } }])

    for (const discovery of [{}, { messages: 0 }, { artifacts: 1 } as never]) {
      const old = setup({ discovery })
      expect(await old.support.support()).toEqual({ supported: false })
      expect(old.support.supportedNow('p1').supported).toBe(false)
    }
    const signedOut = setup({ account: () => ({ serverUrl: SERVER, signedIn: false }) })
    expect((await signedOut.support.support()).supported).toBe(false)
    const local = setup({ account: () => null })
    expect((await local.support.support()).supported).toBe(false)
  })

  it('is false before any answer, and from the kept answer of the last launch right away', async () => {
    const ctx = setup()
    expect(ctx.support.supportedNow('p1').supported).toBe(false)
    ctx.kept.set(`p1|${SERVER}`, { instanceName: 'Acme' })
    // Only remembered: read as step 1 until core answers again.
    expect(ctx.support.supportedNow('p1')).toEqual({ supported: true, level: 1, instanceName: 'Acme' })
  })

  it('carries core’s messages level, so drafts (level 2) are offered only when core says so', async () => {
    const two = setup({ discovery: { messages: 2, instance_name: 'Acme' } })
    const support = await two.support.support()
    expect(support).toEqual({ supported: true, level: 2, instanceName: 'Acme' })
    expect(draftsSupported(support)).toBe(true)
    expect(draftsSupported(await setup().support.support())).toBe(false)
    expect(draftsSupported({ supported: false })).toBe(false)
    expect(draftsSupported(null)).toBe(false)
  })

  it('forgets the kept answer when core no longer carries messages, and keeps it while core is unreachable', async () => {
    const ctx = setup()
    await ctx.support.support()
    expect(ctx.kept.size).toBe(1)
    ctx.state.discovery = 'offline'
    await ctx.support.support()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(ctx.support.supportedNow('p1').supported).toBe(true)
    expect(ctx.scheduled.length).toBe(1)
    ctx.state.discovery = {}
    ctx.scheduled[0]()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(ctx.support.supportedNow('p1').supported).toBe(false)
    expect(ctx.kept.size).toBe(0)
    expect(ctx.events.at(-1)).toEqual({ channel: 'messages:support-changed', payload: { profileId: 'p1', support: { supported: false } } })
  })
})
