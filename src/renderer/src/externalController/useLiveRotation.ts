import { useEffect, useRef, useState } from 'react'

/** Each active session stays on the screens this long. */
export const ROTATE_MS = 5_000

interface Shown {
  id: string
  index: number
}

/**
 * Which session is shown after the active ones changed: the same one while
 * it is there, else the one now at its place (the first after the last);
 * from none, the open chat's when it is active.
 */
export function resolveShown(previous: Shown | null, ids: readonly string[], openChatId: string | null): Shown | null {
  if (ids.length === 0) return null
  const at = (index: number): Shown => ({ id: ids[index], index })
  if (!previous) return at(Math.max(0, openChatId ? ids.indexOf(openChatId) : 0))
  const index = ids.indexOf(previous.id)
  if (index >= 0) return at(index)
  return at(previous.index < ids.length ? previous.index : 0)
}

/** The active session the controller's screens show, moving on every {@link ROTATE_MS} unless paused. */
export function useLiveRotation(ids: readonly string[], openChatId: string | null, paused: boolean): string | null {
  const [previous, setPrevious] = useState<Shown | null>(null)
  const shown = resolveShown(previous, ids, openChatId)
  const id = shown?.id ?? null
  const index = shown?.index ?? 0
  useEffect(() => {
    setPrevious(id === null ? null : { id, index })
  }, [id, index])

  const idsRef = useRef(ids)
  idsRef.current = ids
  const rotating = ids.length > 1 && !paused
  useEffect(() => {
    if (!rotating || id === null) return
    const timer = setTimeout(() => {
      const list = idsRef.current
      const next = (list.indexOf(id) + 1) % list.length
      setPrevious({ id: list[next], index: next })
    }, ROTATE_MS)
    return () => clearTimeout(timer)
  }, [rotating, id])
  return id
}
