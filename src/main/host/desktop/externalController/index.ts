import { join } from 'node:path'
import { app, MessageChannelMain, type BrowserWindow, type Session } from 'electron'
import { appSettingsRepo } from '../../../db/appSettings'
import { getMainWindow } from '../../../index'
import { createLogger } from '../../../logger/logger'
import {
  EXTERNAL_CONTROLLER_LINK_CHANNEL,
  isExternalControllerLinkMessage,
  type ExternalControllerLinkMessage,
  type ExternalControllerLinkMeta,
  type ExternalControllerStatus
} from '../../../../shared/externalController/link'
import { ExternalControllerLoopbackServer, removeDiscoveryFile, type LoopbackLinkSink } from './loopbackServer'
import { RendererReadiness } from './rendererReadiness'
import { decideDevicePermission, serialEnabledFromEnv } from './serialPermission'

/**
 * The experimental external controller API, desktop side. Desktop UI input,
 * not Hub core: main owns the setting's side effects (the serial permission
 * handler and the loopback WebSocket); the renderer owns the protocol.
 */

const logger = createLogger('external-controller')

let server: ExternalControllerLoopbackServer | null = null
const permissionSessions = new WeakSet<Session>()
const readiness = new RendererReadiness()

/** The main window's renderer says whether its controller-link subscription is live; other senders are ignored. */
export function setExternalControllerRendererReady(senderId: number, ready: boolean): void {
  const win = getMainWindow()
  if (!win || win.isDestroyed() || win.webContents.id !== senderId) return
  readiness.set(ready)
}

/** Reset readiness when the main window reloads, navigates or its renderer dies. */
export function watchExternalControllerRenderer(win: BrowserWindow): void {
  readiness.watch(win.webContents)
}

function discoveryPath(): string {
  return join(app.getPath('userData'), 'external-controller.json')
}

function isEnabled(): boolean {
  return appSettingsRepo.get('experimentalControllerApi') === true
}

function serialEnabled(): boolean {
  return serialEnabledFromEnv(process.env)
}

/**
 * Install the device permission handler on the main window's session (the
 * default session: the main window has no partition). Once per session. Read
 * live on every check, so turning the setting off stops granting at once.
 */
export function installExternalControllerSerialPermission(ses: Session): void {
  if (permissionSessions.has(ses)) return
  permissionSessions.add(ses)
  ses.setDevicePermissionHandler((details) =>
    decideDevicePermission(details, { enabled: isEnabled(), serialEnabled: serialEnabled() })
  )
}

/** port1 of a fresh channel, port2 posted to the main window. */
function openWindowLink(meta: ExternalControllerLinkMeta): LoopbackLinkSink | null {
  const win = getMainWindow()
  if (!win || win.isDestroyed()) return null
  if (!readiness.isReady()) return null
  const { port1, port2 } = new MessageChannelMain()
  win.webContents.postMessage(EXTERNAL_CONTROLLER_LINK_CHANNEL, meta, [port2])
  let closed = false
  const closeListeners: (() => void)[] = []
  const fireClose = (): void => {
    if (closed) return
    closed = true
    for (const listener of closeListeners) listener()
  }
  port1.on('close', fireClose)
  port1.start()
  return {
    post: (message: ExternalControllerLinkMessage) => {
      if (!closed) port1.postMessage(message)
    },
    onMessage: (listener) => {
      port1.on('message', (event) => {
        if (isExternalControllerLinkMessage(event.data)) listener(event.data)
      })
    },
    onClose: (listener) => {
      closeListeners.push(listener)
    },
    close: () => {
      closed = true
      port1.close()
    }
  }
}

/**
 * Bring the loopback server in line with the setting: started at app ready
 * when it is on, and on every write of `experimentalControllerApi`. Off also
 * removes a discovery file a crash left behind.
 */
export function syncExternalControllerFromSettings(): void {
  const enabled = isEnabled()
  logger.info('external controller sync', { enabled, serialEnabled: serialEnabled() })
  if (enabled) {
    if (server) return
    const next = new ExternalControllerLoopbackServer({ discoveryPath: discoveryPath(), openLink: openWindowLink })
    server = next
    next.start().catch((error: unknown) => {
      logger.warn('loopback could not listen', { error: error instanceof Error ? error.message : String(error) })
      if (server === next) server = null
    })
  } else {
    if (server) {
      server.stop('off')
      server = null
    } else {
      removeDiscoveryFile(discoveryPath())
    }
  }
}

/** App quit: `bye quit` on every loopback socket, discovery file removed. Synchronous. */
export function stopExternalControllerForQuit(): void {
  if (!server) return
  server.stop('quit')
  server = null
}

export function externalControllerStatus(): ExternalControllerStatus {
  const port = server?.port ?? null
  return {
    enabled: isEnabled(),
    serialEnabled: serialEnabled(),
    loopback: port === null ? null : { port },
    hostVersion: app.getVersion()
  }
}
