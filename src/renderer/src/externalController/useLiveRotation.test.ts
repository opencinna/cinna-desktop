import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ROTATE_MS, useLiveRotation } from './useLiveRotation'

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

interface Props { ids: string[]; open?: string | null; paused?: boolean }
const run = (props: Props) =>
  renderHook(({ ids, open = null, paused = false }: Props) => useLiveRotation(ids, open, paused), { initialProps: props })
const pass = (ms: number): void => act(() => { vi.advanceTimersByTime(ms) })

describe('useLiveRotation', () => {
  it('moves on every 5 s, around the end', () => {
    const { result } = run({ ids: ['a', 'b', 'c'] })
    const seen = [result.current]
    for (let i = 0; i < 3; i++) {
      pass(ROTATE_MS - 1)
      expect(result.current).toBe(seen.at(-1))
      pass(1)
      seen.push(result.current)
    }
    expect(seen).toEqual(['a', 'b', 'c', 'a'])
  })

  it('from none it starts at the open chat when that is active; a single one never moves', () => {
    const { result, rerender } = run({ ids: [], open: 'b' })
    expect(result.current).toBeNull()
    rerender({ ids: ['a', 'b'], open: 'b' })
    expect(result.current).toBe('b')
    rerender({ ids: [], open: 'x' })
    rerender({ ids: ['a'], open: 'x' })
    pass(ROTATE_MS * 3)
    expect(result.current).toBe('a')
  })

  it('a session joining moves nothing, nor does it restart the 5 s', () => {
    const { result, rerender } = run({ ids: ['a', 'b'] })
    pass(3_000)
    rerender({ ids: ['a', 'b', 'c'] })
    expect(result.current).toBe('a')
    pass(2_000)
    expect(result.current).toBe('b')
  })

  it('when the shown one leaves, the one at its place, with a full 5 s; from the end, the first', () => {
    const { result, rerender } = run({ ids: ['a', 'b', 'c'] })
    pass(ROTATE_MS)
    pass(3_000)
    rerender({ ids: ['a', 'c'] })
    expect(result.current).toBe('c')
    pass(ROTATE_MS - 1)
    expect(result.current).toBe('c')
    rerender({ ids: ['a'] })
    expect(result.current).toBe('a')
  })

  it('paused it stays, and resumes with a full 5 s; one that leaves meanwhile still goes', () => {
    const { result, rerender } = run({ ids: ['a', 'b', 'c'] })
    pass(4_000)
    rerender({ ids: ['a', 'b', 'c'], paused: true })
    pass(ROTATE_MS * 4)
    expect(result.current).toBe('a')
    rerender({ ids: ['b', 'c'], paused: true })
    expect(result.current).toBe('b')
    rerender({ ids: ['b', 'c'] })
    pass(ROTATE_MS - 1)
    expect(result.current).toBe('b')
    pass(1)
    expect(result.current).toBe('c')
  })

  it('keeps the shown one through any change of the set it stays in', () => {
    const { result, rerender } = run({ ids: ['a', 'b'], open: 'a' })
    // It ends while shown and open: from the active ones to the end of the set.
    rerender({ ids: ['b', 'a'], open: 'a' })
    expect(result.current).toBe('a')
    rerender({ ids: ['b', 'c', 'a'], open: 'a' })
    expect(result.current).toBe('a')
  })

  it('goes to the newly opened chat when the shown one was the open one and left', () => {
    const { result, rerender } = run({ ids: ['a'], open: 'a' })
    rerender({ ids: ['x', 'y', 'b'], open: 'b' })
    expect(result.current).toBe('b')
  })
})
