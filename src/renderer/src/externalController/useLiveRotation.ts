import { useEffect, useRef, useState } from 'react'

/** Each session of the rotation stays on the screens this long. */
export const ROTATE_MS = 5_000

interface Shown {
  id: string
  index: number
  /** It was the open chat. */
  open?: boolean
}

/**
 * Which session is shown after the rotation changed: the same one while it is
 * there. When it was the open chat and another was opened, that one; else the
 * one now at its place (the first after the last). From none, the open chat's.
 */
export function resolveShown(previous: Shown | null, ids: readonly string[], openChatId: string | null): Shown | null {
  if (ids.length === 0) return null
  const at = (index: number): Shown => ({ id: ids[index], index })
  if (!previous) return at(Math.max(0, openChatId ? ids.indexOf(openChatId) : 0))
  const index = ids.indexOf(previous.id)
  if (index >= 0) return at(index)
  const opened = previous.open && openChatId ? ids.indexOf(openChatId) : -1
  if (opened >= 0) return at(opened)
  return at(previous.index < ids.length ? previous.index : 0)
}

/** The session the controller's screens show, moving on every {@link ROTATE_MS} unless paused. */
export function useLiveRotation(ids: readonly string[], openChatId: string | null, paused: boolean): string | null {
  const [previous, setPrevious] = useState<Shown | null>(null)
  const shown = resolveShown(previous, ids, openChatId)
  const id = shown?.id ?? null
  const index = shown?.index ?? 0
  const open = id !== null && id === openChatId
  useEffect(() => {
    setPrevious(id === null ? null : { id, index, open })
  }, [id, index, open])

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
