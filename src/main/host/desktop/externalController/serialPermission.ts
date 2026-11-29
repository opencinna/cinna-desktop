import { isKnownControllerUsbId } from '../../../../shared/externalController/protocol'

/** The parts of Electron's `DevicePermissionHandlerHandlerDetails` this reads. */
export interface DevicePermissionRequest {
  deviceType: string
  origin?: string
  device: unknown
}

export interface SerialPermissionState {
  /** The `experimentalControllerApi` setting, read on every check. */
  enabled: boolean
  /** False under `CINNA_EXTERNAL_CONTROLLER_SERIAL=0`. */
  serialEnabled: boolean
}

/**
 * A USB id as Electron hands it over: a number (`vendor_id` on the device
 * dictionary), or a string (`vendorId` on the `SerialPort` structure, decimal
 * or `0x`-hex).
 */
function usbId(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const text = value.trim()
    const parsed = /^0x/i.test(text) ? Number.parseInt(text.slice(2), 16) : Number.parseInt(text, 10)
    return Number.isInteger(parsed) ? parsed : null
  }
  return null
}

/**
 * The device permission decision for the main window's session. Only a serial
 * port whose USB id is in the known-controller table, only while the setting
 * is on and serial is not disabled by the environment. HID and USB are always
 * refused, which is what the app did before this handler existed (it never
 * answers a device chooser). Never a preview or opaque origin.
 */
export function decideDevicePermission(request: DevicePermissionRequest, state: SerialPermissionState): boolean {
  if (request.deviceType !== 'serial') return false
  if (!state.enabled || !state.serialEnabled) return false
  if (request.origin === 'null') return false
  if (typeof request.device !== 'object' || request.device === null) return false
  const device = request.device as Record<string, unknown>
  const vendorId = usbId(device.vendor_id ?? device.vendorId)
  const productId = usbId(device.product_id ?? device.productId)
  return isKnownControllerUsbId(vendorId, productId)
}

/** The env switch: `CINNA_EXTERNAL_CONTROLLER_SERIAL=0` turns serial off. */
export function serialEnabledFromEnv(env: Record<string, string | undefined>): boolean {
  return env.CINNA_EXTERNAL_CONTROLLER_SERIAL !== '0'
}
