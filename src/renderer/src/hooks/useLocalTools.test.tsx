import { renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

/**
 * The default editor is one setting and nothing else: picking writes the id,
 * clearing writes the empty string (the system decides), and neither touches any
 * other key.
 */

const mutate = vi.fn()
let stored = ''
const TOOLS = [
  { id: 'claude', kind: 'cli-assistant', available: true },
  { id: 'code', kind: 'editor', available: true },
  { id: 'cursor', kind: 'editor', available: false }
]
vi.mock('./useAppSettings', () => ({
  useAppSettings: () => ({ data: { localAgentsDefaultTool: stored } }),
  useSetAppSetting: () => ({ mutate })
}))
vi.mock('@tanstack/react-query', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/react-query')>()),
  useQuery: () => ({ data: TOOLS }),
  useMutation: () => ({ mutate: vi.fn() }),
  useQueryClient: () => ({})
}))

const { useDefaultEditor, useSetDefaultEditor } = await import('./useLocalTools')

describe('useSetDefaultEditor', () => {
  it('writes the tool id and nothing else', () => {
    mutate.mockClear()
    const { result } = renderHook(() => useSetDefaultEditor())
    result.current('codex')
    expect(mutate).toHaveBeenCalledTimes(1)
    expect(mutate).toHaveBeenCalledWith({ key: 'localAgentsDefaultTool', value: 'codex' })
  })

  it('clearing the tool writes the empty default and nothing else', () => {
    mutate.mockClear()
    const { result } = renderHook(() => useSetDefaultEditor())
    result.current(null)
    expect(mutate).toHaveBeenCalledTimes(1)
    expect(mutate).toHaveBeenCalledWith({ key: 'localAgentsDefaultTool', value: '' })
  })
})

describe('useDefaultEditor', () => {
  it('offers installed editors only; a stored assistant or a missing editor reads as none', () => {
    const read = (id: string): string | undefined => {
      stored = id
      const { result } = renderHook(() => useDefaultEditor())
      expect(result.current.editors.map((tool) => tool.id)).toEqual(['code'])
      return result.current.editor?.id
    }
    expect(read('code')).toBe('code')
    expect(read('claude')).toBeUndefined()
    expect(read('cursor')).toBeUndefined()
    expect(read('')).toBeUndefined()
  })
})
