import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  currentControllerVoiceTarget,
  onControllerVoiceTargetChange,
  registerControllerVoiceTarget,
  resetControllerVoiceForTests,
  startRecordingMeter,
  useControllerVoiceStore,
  waitForControllerVoiceTarget,
  type ControllerVoiceTarget
} from './voiceBridge'

const target = (chatId: string): ControllerVoiceTarget => ({
  chatId,
  draftKey: `chat:${chatId}`,
  available: () => true,
  start: () => true,
  send: async () => true,
  discard: () => {}
})

afterEach(() => {
  vi.useRealTimers()
  resetControllerVoiceForTests()
})

describe('controller voice target registry', () => {
  it('the last registered wins; unregistering hands the slot back', () => {
    const changes: (string | null)[] = []
    onControllerVoiceTargetChange((t) => changes.push(t?.chatId ?? null))
    const offA = registerControllerVoiceTarget(target('a'))
    const offB = registerControllerVoiceTarget(target('b'))
    expect(currentControllerVoiceTarget()?.chatId).toBe('b')
    offB()
    expect(currentControllerVoiceTarget()?.chatId).toBe('a')
    offA()
    expect(currentControllerVoiceTarget()).toBeNull()
    expect(changes).toEqual(['a', 'b', 'a', null])
  })

  it('unregistering one under the top changes nothing visible; twice is harmless', () => {
    const changes: (string | null)[] = []
    const offA = registerControllerVoiceTarget(target('a'))
    registerControllerVoiceTarget(target('b'))
    onControllerVoiceTargetChange((t) => changes.push(t?.chatId ?? null))
    offA()
    offA()
    expect(currentControllerVoiceTarget()?.chatId).toBe('b')
    expect(changes).toEqual([])
  })

  it('waits for a given session’s target, bounded', async () => {
    vi.useFakeTimers()
    const waiting = waitForControllerVoiceTarget('b', 2000)
    registerControllerVoiceTarget(target('a'))
    registerControllerVoiceTarget(target('b'))
    await expect(waiting).resolves.toMatchObject({ chatId: 'b' })
    await expect(waitForControllerVoiceTarget('b', 2000)).resolves.toMatchObject({ chatId: 'b' })
    const never = waitForControllerVoiceTarget('c', 2000)
    await vi.advanceTimersByTimeAsync(2000)
    await expect(never).resolves.toBeNull()
  })
})

describe('startRecordingMeter', () => {
  it('counts seconds and the last second’s level, at most once a second, and stops listening', () => {
    vi.useFakeTimers()
    let listener: ((pcm: Uint8Array) => void) | null = null
    const off = vi.fn()
    let now = 0
    const stop = startRecordingMeter((l) => { listener = l; return off }, () => now)
    const loud = new Uint8Array(3200)
    const view = new DataView(loud.buffer)
    for (let i = 0; i < 1600; i++) view.setInt16(i * 2, 8192, true)
    listener!(loud)
    expect(useControllerVoiceStore.getState()).toMatchObject({ secs: 0, level: 0 })
    now = 1000
    vi.advanceTimersByTime(1000)
    expect(useControllerVoiceStore.getState()).toMatchObject({ secs: 1, level: 1 })
    now = 2000
    vi.advanceTimersByTime(1000)
    // A second with no audio reads as silence.
    expect(useControllerVoiceStore.getState()).toMatchObject({ secs: 2, level: 0 })
    stop()
    expect(off).toHaveBeenCalled()
  })
})
