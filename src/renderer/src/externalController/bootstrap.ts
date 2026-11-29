import type { DecodedItem } from '../../../shared/externalController/framing'
import type { ByeReason } from '../../../shared/externalController/protocol'
import type { ExternalControllerLinkMeta, ExternalControllerLinkPort, ExternalControllerStatus } from '../../../shared/externalController/link'
import { startSerialProbe, type SerialLike, type SerialProbe } from './serialTransport'
import { ControllerLink, type ControllerLog } from './session'
import { controllerFreshSessionState, registerControllerLink } from './store'
import type { ControllerTransport } from './transports'
import { createWsTransport } from './wsTransport'

/** `window.api.externalController`, as this needs it. */
export interface ExternalControllerApi {
  status(): Promise<ExternalControllerStatus>
  onLink(handler: (meta: ExternalControllerLinkMeta, link: ExternalControllerLinkPort) => void): () => void
}

export interface ExternalControllerDeps {
  api: ExternalControllerApi
  /** Called only when main says serial is enabled, so `navigator.serial` is never touched otherwise. */
  getSerial: () => SerialLike | null
  log: ControllerLog
}

export interface ExternalControllerRuntime {
  /** Close every link and stop probing; serial links get `bye <reason>` (main says bye on loopback sockets). */
  stop(bye?: ByeReason): void
}

/**
 * Bring up the controller links while the setting is on: loopback sockets
 * main relays, and — unless main says serial is off — the Web Serial probe.
 * Every link joins the store; the session's fresh state comes from the store's
 * provider (the publisher, once it exists).
 */
export function startExternalController(deps: ExternalControllerDeps): ExternalControllerRuntime {
  let stopped = false
  let probe: SerialProbe | null = null
  const wsLinks = new Set<ControllerLink>()
  const status = deps.api.status()

  const makeLink = (transport: ControllerTransport, hostVersion: string, replay: DecodedItem[] = []): ControllerLink => {
    const link = new ControllerLink({ transport, hostVersion, replay, freshState: controllerFreshSessionState, log: deps.log })
    registerControllerLink(link)
    return link
  }

  const offLink = deps.api.onLink((meta, port) => {
    status.then(
      ({ hostVersion }) => {
        if (stopped) {
          port.close()
          return
        }
        const link = makeLink(createWsTransport(meta, port), hostVersion)
        wsLinks.add(link)
        link.onClosed(() => wsLinks.delete(link))
      },
      () => port.close()
    )
  })

  status.then(
    ({ serialEnabled, hostVersion }) => {
      if (stopped || !serialEnabled) return
      const serial = deps.getSerial()
      if (!serial) {
        deps.log.warn('Web Serial is not available; controller serial links are off')
        return
      }
      probe = startSerialProbe({
        serial,
        createLink: (transport, replay) => makeLink(transport, hostVersion, replay),
        log: deps.log
      })
    },
    (error: unknown) => deps.log.warn('external controller status failed', { error: error instanceof Error ? error.message : String(error) })
  )

  return {
    stop: (bye) => {
      if (stopped) return
      stopped = true
      offLink()
      probe?.stop(bye)
      probe = null
      for (const link of [...wsLinks]) link.close()
      wsLinks.clear()
    }
  }
}
