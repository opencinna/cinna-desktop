import type { EventEmitter } from 'node:events'

/**
 * Whether the main window's renderer is listening for controller links (its
 * `onLink` subscription is live). A link posted to a renderer that is not
 * listening is lost silently, so the loopback refuses the socket instead.
 * Set by the renderer over IPC; reset when the page navigates, reloads or its
 * process dies, because the subscription died with it.
 */
export class RendererReadiness {
  private ready = false

  isReady(): boolean {
    return this.ready
  }

  set(ready: boolean): void {
    this.ready = ready
  }

  /** Clear on a main-frame navigation or a gone renderer process. */
  watch(webContents: EventEmitter): void {
    webContents.on('did-start-navigation', (_event: unknown, ...rest: unknown[]) => {
      // Electron passes (event, url, isInPlace, isMainFrame, ...) or a details object on the event.
      const details = _event as { isMainFrame?: boolean; isSameDocument?: boolean } | undefined
      const isMainFrame = details?.isMainFrame ?? rest[2] === true
      const sameDocument = details?.isSameDocument ?? rest[1] === true
      if (isMainFrame && !sameDocument) this.ready = false
    })
    webContents.on('render-process-gone', () => {
      this.ready = false
    })
  }
}
