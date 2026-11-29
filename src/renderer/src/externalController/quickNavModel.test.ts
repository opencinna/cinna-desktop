import { describe, expect, it } from 'vitest'
import { QUICK_NAV_LIMIT, sessionItems, taskItems } from './quickNavModel'

/** A list that repeats a row still gives one per id, so no column renders two rows with one key. */

const others = Array.from({ length: QUICK_NAV_LIMIT }, (_, i) => ({ id: `o${i}`, title: `Other ${i}`, status: 'new', updatedAt: 100 + i }))
// The repeated row is the newest, and its stale copy comes first in the input.
const input = [
  { id: 'dup', title: 'Older', status: 'new', updatedAt: 500 },
  { id: 'dup', title: 'Latest', status: 'new', updatedAt: 900 },
  ...others
]

describe.each([
  ['sessionItems', sessionItems],
  ['taskItems', taskItems]
] as const)('%s', (_name, items) => {
  it('keeps the latest of a repeated id and dedupes before the row limit', () => {
    const rows = items(input)
    expect(rows).toHaveLength(QUICK_NAV_LIMIT)
    expect(rows[0]).toMatchObject({ id: 'dup', title: 'Latest' })
    expect(new Set(rows.map((row) => row.id)).size).toBe(QUICK_NAV_LIMIT)
    // The copy took no slot: 19 others follow, so only the oldest drops.
    expect(rows.map((row) => row.id)).toContain('o1')
    expect(rows.map((row) => row.id)).not.toContain('o0')
  })
})
