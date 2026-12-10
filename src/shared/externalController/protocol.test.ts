import { describe, expect, it } from 'vitest'
import { controllerCanScroll, controllerScreenKinds, isKnownControllerUsbId, parseDeviceMessage, PROTO_VERSION, SCROLL_CAP } from './protocol'

const HELLO = {
  t: 'hello',
  proto: 1,
  dev: 'kind',
  fw: '0.1.0',
  id: 'abc',
  caps: {
    events: ['up', 'down', 7],
    screens: [{ w: 160, h: 160, round: true }, { w: 'x' }],
    mic: { rate: 16000, fmt: 's16le', ch: 1 },
    speaker: true,
    future: 1
  },
  extra: 'ignored'
}

describe('parseDeviceMessage', () => {
  it('validates hello and drops unknown fields', () => {
    expect(parseDeviceMessage(JSON.stringify(HELLO))).toEqual({
      t: 'hello',
      proto: 1,
      dev: 'kind',
      fw: '0.1.0',
      id: 'abc',
      caps: {
        events: ['up', 'down'],
        screens: [{ w: 160, h: 160, round: true }],
        mic: { rate: 16000, fmt: 's16le', ch: 1 },
        speaker: true
      }
    })
  })

  it('accepts a hello without caps and with another proto (the session decides)', () => {
    expect(parseDeviceMessage('{"t":"hello","proto":2,"dev":"d","fw":"f","id":"i"}')).toEqual({
      t: 'hello', proto: 2, dev: 'd', fw: 'f', id: 'i'
    })
  })

  it('rejects a hello with a non-integer proto or a missing string', () => {
    expect(parseDeviceMessage('{"t":"hello","proto":1.5,"dev":"d","fw":"f","id":"i"}')).toBeNull()
    expect(parseDeviceMessage('{"t":"hello","proto":"1","dev":"d","fw":"f","id":"i"}')).toBeNull()
    expect(parseDeviceMessage('{"t":"hello","proto":1,"dev":"d","fw":"f"}')).toBeNull()
    expect(parseDeviceMessage('{"t":"hello","proto":1,"dev":3,"fw":"f","id":"i"}')).toBeNull()
  })

  it('parses events, keeping rep only when true', () => {
    expect(parseDeviceMessage('{"t":"ev","ev":"down","rep":true}')).toEqual({ t: 'ev', ev: 'down', rep: true })
    expect(parseDeviceMessage('{"t":"ev","ev":"long-click","rep":false,"x":1}')).toEqual({ t: 'ev', ev: 'long-click' })
  })

  it('parses a scroll speed, clamped to −1..1; rejects one without a finite number', () => {
    expect(parseDeviceMessage('{"t":"ev","ev":"scroll","v":0.42,"x":1}')).toEqual({ t: 'ev', ev: 'scroll', v: 0.42 })
    expect(parseDeviceMessage('{"t":"ev","ev":"scroll","v":-0.3}')).toEqual({ t: 'ev', ev: 'scroll', v: -0.3 })
    expect(parseDeviceMessage('{"t":"ev","ev":"scroll","v":0}')).toEqual({ t: 'ev', ev: 'scroll', v: 0 })
    expect(parseDeviceMessage('{"t":"ev","ev":"scroll","v":3}')).toEqual({ t: 'ev', ev: 'scroll', v: 1 })
    expect(parseDeviceMessage('{"t":"ev","ev":"scroll","v":-7.5}')).toEqual({ t: 'ev', ev: 'scroll', v: -1 })
    expect(parseDeviceMessage('{"t":"ev","ev":"scroll","v":"0.4"}')).toBeNull()
    expect(parseDeviceMessage('{"t":"ev","ev":"scroll"}')).toBeNull()
    expect(parseDeviceMessage('{"t":"ev","ev":"scroll","v":null}')).toBeNull()
  })

  it('knows the scroll stream from hello caps', () => {
    expect(SCROLL_CAP).toBe('scroll')
    expect(controllerCanScroll({ events: ['up', 'scroll'] })).toBe(true)
    expect(controllerCanScroll({ events: ['up', 'down'] })).toBe(false)
    expect(controllerCanScroll({})).toBe(false)
    expect(controllerCanScroll(undefined)).toBe(false)
  })

  it('ignores an unknown ev and an unknown t', () => {
    expect(parseDeviceMessage('{"t":"ev","ev":"triple-click"}')).toBeNull()
    expect(parseDeviceMessage('{"t":"config","x":1}')).toBeNull()
    expect(parseDeviceMessage('{"t":"baud","ok":true}')).toBeNull()
  })

  it('parses mic, pong and log', () => {
    expect(parseDeviceMessage('{"t":"mic","state":"error","msg":"m"}')).toEqual({ t: 'mic', state: 'error', msg: 'm' })
    expect(parseDeviceMessage('{"t":"mic","state":"maybe"}')).toBeNull()
    expect(parseDeviceMessage('{"t":"pong","n":7}')).toEqual({ t: 'pong', n: 7 })
    expect(parseDeviceMessage('{"t":"log","lvl":"warn","msg":"x"}')).toEqual({ t: 'log', lvl: 'warn', msg: 'x' })
  })

  it('returns null for invalid JSON and non-objects', () => {
    expect(parseDeviceMessage('{"t":')).toBeNull()
    expect(parseDeviceMessage('[1]')).toBeNull()
    expect(parseDeviceMessage('null')).toBeNull()
    expect(parseDeviceMessage('"hello"')).toBeNull()
  })

  it('is protocol v1', () => {
    expect(PROTO_VERSION).toBe(1)
  })
})

describe('screen kinds', () => {
  it('are read from hello caps, strings only; the v1 four when absent', () => {
    const hello = parseDeviceMessage('{"t":"hello","proto":1,"dev":"d","fw":"f","id":"i","caps":{"kinds":["list","gauge",3,"later"]}}')
    expect(hello).toMatchObject({ caps: { kinds: ['list', 'gauge', 'later'] } })
    expect(parseDeviceMessage('{"t":"hello","proto":1,"dev":"d","fw":"f","id":"i","caps":{"kinds":"gauge"}}')).toMatchObject({ caps: {} })
    expect(controllerScreenKinds({ kinds: ['gauge'] })).toEqual(['gauge'])
    expect(controllerScreenKinds({})).toEqual(['list', 'status', 'rec', 'text'])
    expect(controllerScreenKinds(undefined)).toEqual(['list', 'status', 'rec', 'text'])
  })
})

describe('isKnownControllerUsbId', () => {
  it('knows only the table', () => {
    expect(isKnownControllerUsbId(0x1a86, 0x55d3)).toBe(true)
    expect(isKnownControllerUsbId(0x1a86, 0x7523)).toBe(false)
    expect(isKnownControllerUsbId(undefined, 0x55d3)).toBe(false)
  })
})
