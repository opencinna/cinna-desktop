import { describe, expect, it } from 'vitest'
import { decideDevicePermission, serialEnabledFromEnv } from './serialPermission'

const ON = { enabled: true, serialEnabled: true }
const known = { vendor_id: 0x1a86, product_id: 0x55d3, serial_number: 'x', name: 'n' }

describe('decideDevicePermission', () => {
  it('grants a known serial port while on', () => {
    expect(decideDevicePermission({ deviceType: 'serial', origin: 'file://', device: known }, ON)).toBe(true)
  })

  it('reads the string ids of the SerialPort structure, decimal or hex', () => {
    expect(decideDevicePermission({ deviceType: 'serial', device: { vendorId: String(0x1a86), productId: String(0x55d3) } }, ON)).toBe(true)
    expect(decideDevicePermission({ deviceType: 'serial', device: { vendorId: '0x1a86', productId: '0x55D3' } }, ON)).toBe(true)
  })

  it('refuses an unknown serial port', () => {
    expect(decideDevicePermission({ deviceType: 'serial', device: { vendor_id: 0x2341, product_id: 0x43 } }, ON)).toBe(false)
    expect(decideDevicePermission({ deviceType: 'serial', device: {} }, ON)).toBe(false)
    expect(decideDevicePermission({ deviceType: 'serial', device: null }, ON)).toBe(false)
  })

  it('refuses everything while off or with serial disabled', () => {
    expect(decideDevicePermission({ deviceType: 'serial', device: known }, { enabled: false, serialEnabled: true })).toBe(false)
    expect(decideDevicePermission({ deviceType: 'serial', device: known }, { enabled: true, serialEnabled: false })).toBe(false)
  })

  it('refuses hid and usb, and an opaque origin', () => {
    expect(decideDevicePermission({ deviceType: 'hid', device: known }, ON)).toBe(false)
    expect(decideDevicePermission({ deviceType: 'usb', device: known }, ON)).toBe(false)
    expect(decideDevicePermission({ deviceType: 'serial', origin: 'null', device: known }, ON)).toBe(false)
  })
})

describe('serialEnabledFromEnv', () => {
  it('is on unless the switch is 0', () => {
    expect(serialEnabledFromEnv({})).toBe(true)
    expect(serialEnabledFromEnv({ CINNA_EXTERNAL_CONTROLLER_SERIAL: '1' })).toBe(true)
    expect(serialEnabledFromEnv({ CINNA_EXTERNAL_CONTROLLER_SERIAL: '0' })).toBe(false)
  })
})
