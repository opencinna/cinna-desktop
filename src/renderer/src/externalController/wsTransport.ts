import { decodeWsBinary, type DecodedItem } from '../../../shared/externalController/framing'
import type { HostMessage } from '../../../shared/externalController/protocol'
import type { ExternalControllerLinkMeta, ExternalControllerLinkPort } from '../../../shared/externalController/link'
import { Listeners, type ControllerTransport } from './transports'

/**
 * A loopback socket relayed by main: a text message is one JSON control
 * message, a binary one is `type:u8` + payload. No baud: the socket has no
 * rate, so the session skips that step.
 */
export function createWsTransport(meta: ExternalControllerLinkMeta, link: ExternalControllerLinkPort): ControllerTransport {
  const items = new Listeners<[DecodedItem]>()
  const closes = new Listeners<[]>()
  let closed = false
  link.onMessage((message) => {
    if (closed) return
    if (message.kind === 'text') items.emit({ kind: 'json', text: message.text })
    else {
      const audio = decodeWsBinary(message.bytes)
      if (audio) items.emit(audio)
    }
  })
  link.onClose(() => {
    if (closed) return
    closed = true
    closes.emit()
    closes.clear()
    items.clear()
  })
  return {
    meta: { kind: 'ws', label: meta.label },
    send: (message: HostMessage) => {
      if (!closed) link.send({ kind: 'text', text: JSON.stringify(message) })
    },
    onItem: (listener) => items.add(listener),
    onClose: (listener) => {
      if (closed) {
        listener()
        return () => {}
      }
      return closes.add(listener)
    },
    close: () => link.close()
  }
}
