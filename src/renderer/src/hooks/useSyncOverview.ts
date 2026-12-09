import { useEffect, useSyncExternalStore } from 'react'
import { EMPTY_SYNC_OVERVIEW, type SyncOverview } from '../../../shared/syncOverview'

/**
 * What syncs on this computer, machine-wide: one value for the whole renderer,
 * read once and then pushed by main whenever it changes. The footer icon and
 * Settings → Synced agents both read it, so they agree.
 */
let current: SyncOverview = EMPTY_SYNC_OVERVIEW
/** Bumped by every push, so a slower initial read never overwrites a newer push. */
let revision = 0
let subscribed = false
const listeners = new Set<() => void>()

function receive(next: SyncOverview): void {
  current = next
  for (const listener of [...listeners]) listener()
}

function subscribeOnce(): void {
  if (subscribed) return
  subscribed = true
  const api = window.api?.localDev
  try {
    api?.onSyncOverview?.((next) => {
      revision += 1
      receive(next)
    })
    const asked = revision
    void api?.getSyncOverview?.().then((next) => { if (revision === asked) receive(next) }, () => {})
  } catch {
    // A window without the bridge (a test of another surface) has nothing to show.
  }
}

/** Ask main to read the sessions again now (the popover opened); the answer arrives as a push too. */
export function refreshSyncOverview(): void {
  const asked = revision
  try {
    void window.api?.localDev?.refreshSyncOverview?.().then((next) => { if (revision === asked) receive(next) }, () => {})
  } catch {
    /* no bridge */
  }
}

export function useSyncOverview(): SyncOverview {
  useEffect(() => { subscribeOnce() }, [])
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    () => current
  )
}

/** Tests: forget the shared value and the subscription. */
export function resetSyncOverviewForTests(next: SyncOverview = EMPTY_SYNC_OVERVIEW): void {
  current = next
  revision = 0
  subscribed = false
  for (const listener of [...listeners]) listener()
}
