import { redactCredentialValues } from '../security/serviceCredentialRedaction'
/** Core notifications carry data only. The transport owns windows/subscribers. */
export type EventAudience = 'main' | 'all'
export type EventPublisher = (channel: string, payload: unknown, audience: EventAudience) => void
let publisher: EventPublisher = () => {}
/** In-process subscribers per channel: core services that follow another's notification. */
const localListeners = new Map<string, Set<(payload: unknown) => void>>()

export function installEventPublisher(next: EventPublisher): void {
  publisher = next
}

export function publishEvent(channel: string, payload?: unknown, audience: EventAudience = 'main'): void {
  const safe = redactCredentialValues(payload)
  publisher(channel, safe, audience)
  const listeners = localListeners.get(channel)
  if (!listeners) return
  for (const listener of [...listeners]) {
    try { listener(safe) } catch { /* a listener's failure is its own */ }
  }
}

/**
 * Follow a channel in process, beside whatever the host delivers it to: a
 * core service reacting to another's notification (a capability proposal
 * waiting on `service-credentials:changed`). Gets the same redacted payload.
 * Answers the unsubscribe.
 */
export function onPublishedEvent(channel: string, listener: (payload: unknown) => void): () => void {
  let set = localListeners.get(channel)
  if (!set) localListeners.set(channel, (set = new Set()))
  set.add(listener)
  return () => { set!.delete(listener) }
}
