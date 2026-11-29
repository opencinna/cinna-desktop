import { useEffect } from 'react'
import { useAppSettings } from '../hooks/useAppSettings'
import { createLogger } from '../stores/logger.store'
import { startExternalController } from './bootstrap'
import type { SerialLike } from './serialTransport'

const logger = createLogger('external-controller')

/**
 * The experimental external controller API's bootstrap, mounted once in the
 * signed-in shell. Runs only while `experimentalControllerApi` is on: links
 * come up, and turning the setting off (or unmounting) closes them with
 * `bye off`; a window unload says `bye quit`. Presents nothing.
 */
export function useExternalController(): void {
  const { data: settings } = useAppSettings()
  const enabled = settings?.experimentalControllerApi === true
  useEffect(() => {
    if (!enabled) return
    const runtime = startExternalController({
      api: window.api.externalController,
      getSerial: () => (navigator as Navigator & { serial?: SerialLike }).serial ?? null,
      log: logger
    })
    const onUnload = (): void => runtime.stop('quit')
    window.addEventListener('beforeunload', onUnload)
    return () => {
      window.removeEventListener('beforeunload', onUnload)
      runtime.stop('off')
    }
  }, [enabled])
}
