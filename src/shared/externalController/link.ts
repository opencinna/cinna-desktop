/**
 * Main ↔ renderer shapes of the experimental external controller API: the
 * status the renderer asks for and the messages on a relayed loopback link.
 * The loopback token is never part of either.
 */

/** Main → main window: one loopback socket, relayed over its own port. */
export const EXTERNAL_CONTROLLER_LINK_CHANNEL = 'external-controller:link'

/** Set (to `0`) to keep the external controller off serial entirely (E2E, CI). */
export const EXTERNAL_CONTROLLER_SERIAL_ENV = 'CINNA_EXTERNAL_CONTROLLER_SERIAL'

export interface ExternalControllerStatus {
  /** The `experimentalControllerApi` setting. */
  enabled: boolean
  /** False under `CINNA_EXTERNAL_CONTROLLER_SERIAL=0`: no port is granted and the renderer never touches Web Serial. */
  serialEnabled: boolean
  /** The loopback WebSocket while it listens; `null` otherwise. */
  loopback: { port: number } | null
  /** The app version, sent to a controller in `welcome`. */
  hostVersion: string
}

export interface ExternalControllerLinkMeta {
  transport: 'ws'
  label: string
}

/**
 * One message on a relayed link, either direction. `text` is a JSON control
 * message, `binary` is `type:u8` + payload, `close` ends the link.
 */
export type ExternalControllerLinkMessage =
  | { kind: 'text'; text: string }
  | { kind: 'binary'; bytes: Uint8Array }
  | { kind: 'close' }

export function isExternalControllerLinkMessage(value: unknown): value is ExternalControllerLinkMessage {
  if (typeof value !== 'object' || value === null) return false
  const v = value as { kind?: unknown; text?: unknown; bytes?: unknown }
  if (v.kind === 'close') return true
  if (v.kind === 'text') return typeof v.text === 'string'
  if (v.kind === 'binary') return v.bytes instanceof Uint8Array
  return false
}

/**
 * The renderer's handle on one relayed link (the preload wraps the
 * MessagePort, which cannot cross the context bridge itself).
 */
export interface ExternalControllerLinkPort {
  send(message: ExternalControllerLinkMessage): void
  /** Returns an unsubscribe. */
  onMessage(listener: (message: Exclude<ExternalControllerLinkMessage, { kind: 'close' }>) => void): () => void
  /** Fires once, when either end closes. Returns an unsubscribe. */
  onClose(listener: () => void): () => void
  close(): void
}
