import type { DecodedItem } from '../../../shared/externalController/framing'
import type { HostMessage } from '../../../shared/externalController/protocol'

export type TransportKind = 'serial' | 'ws'

export interface TransportMeta {
  kind: TransportKind
  /** What the status modal shows for the link: the loopback label or the serial port's USB id. */
  label: string
}

/**
 * One byte link to one controller, already framed: items in, host messages
 * out. Serial and the relayed loopback socket both implement it, so the
 * session never knows which one it runs on.
 */
export interface ControllerTransport {
  readonly meta: TransportMeta
  send(message: HostMessage): void
  /** Returns an unsubscribe. */
  onItem(listener: (item: DecodedItem) => void): () => void
  /** Fires once, when the link is gone (unplugged, socket closed, `close()`). Returns an unsubscribe. */
  onClose(listener: () => void): () => void
  close(): void
}

/** A tiny listener set; `emit` copies first so a listener may unsubscribe itself. */
export class Listeners<T extends unknown[]> {
  private set = new Set<(...args: T) => void>()
  add(listener: (...args: T) => void): () => void {
    this.set.add(listener)
    return () => {
      this.set.delete(listener)
    }
  }
  emit(...args: T): void {
    for (const l of [...this.set]) {
      try {
        l(...args)
      } catch (error) {
        console.error('[external-controller] listener failed', error)
      }
    }
  }
  clear(): void {
    this.set.clear()
  }
}
