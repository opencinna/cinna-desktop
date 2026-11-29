import { describe, expect, it } from 'vitest'
import {
  crc8,
  decodeWsBinary,
  encodeAudioFrame,
  encodeLine,
  encodeWsAudio,
  MAX_FRAME_PAYLOAD,
  MAX_LINE_BYTES,
  SerialDecoder,
  type DecodedItem
} from './framing'

const ascii = (s: string): Uint8Array => new TextEncoder().encode(s)
const concat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}
const texts = (items: DecodedItem[]): string[] => items.flatMap((i) => (i.kind === 'json' ? [i.text] : []))

describe('crc8', () => {
  it('matches the CRC-8 (poly 0x07, init 0) check value', () => {
    expect(crc8(ascii('123456789'))).toBe(0xf4)
  })

  it('is 0 for no bytes and for a single zero', () => {
    expect(crc8(new Uint8Array())).toBe(0)
    expect(crc8(new Uint8Array([0]))).toBe(0)
  })

  it('covers type, length and payload of a frame', () => {
    const frame = encodeAudioFrame(1, new Uint8Array([1, 2, 3]))
    expect(frame[frame.length - 1]).toBe(crc8(new Uint8Array([1, 3, 0, 1, 2, 3])))
  })
})

describe('SerialDecoder', () => {
  it('splits control lines and keeps UTF-8 intact', () => {
    const d = new SerialDecoder()
    expect(texts(d.push(ascii('{"t":"pong","n":1}\n{"t":"log","msg":"héllo ✓"}\n')))).toEqual([
      '{"t":"pong","n":1}',
      '{"t":"log","msg":"héllo ✓"}'
    ])
  })

  it('joins a line split across pushes, byte by byte', () => {
    const d = new SerialDecoder()
    const out: DecodedItem[] = []
    for (const b of ascii('{"t":"ev","ev":"up"}\n')) out.push(...d.push(new Uint8Array([b])))
    expect(texts(out)).toEqual(['{"t":"ev","ev":"up"}'])
  })

  it('decodes an audio frame split across pushes', () => {
    const payload = new Uint8Array(3200).map((_, i) => (i * 7) & 0xff)
    const frame = encodeAudioFrame(1, payload)
    const d = new SerialDecoder()
    const out = [...d.push(frame.subarray(0, 2)), ...d.push(frame.subarray(2, 1000)), ...d.push(frame.subarray(1000))]
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ kind: 'audio', type: 1 })
    expect((out[0] as { payload: Uint8Array }).payload).toEqual(payload)
  })

  it('interleaves frames and lines in order', () => {
    const d = new SerialDecoder()
    const out = d.push(concat(ascii('{"t":"mic","state":"on"}\n'), encodeAudioFrame(1, new Uint8Array([9, 9])), ascii('{"t":"mic","state":"off"}\n')))
    expect(out.map((i) => i.kind)).toEqual(['json', 'audio', 'json'])
  })

  it('decodes a zero-length frame', () => {
    const out = new SerialDecoder().push(encodeAudioFrame(1, new Uint8Array()))
    expect(out).toEqual([{ kind: 'audio', type: 1, payload: new Uint8Array() }])
  })

  it('drops a frame with a bad CRC and resyncs on the bytes after its start', () => {
    const bad = encodeAudioFrame(1, ascii('xyz'))
    bad[bad.length - 1] ^= 0xff
    const d = new SerialDecoder()
    const out = d.push(concat(bad, ascii('\n{"t":"pong","n":2}\n'), encodeAudioFrame(1, new Uint8Array([5]))))
    expect(out.filter((i) => i.kind === 'audio')).toEqual([{ kind: 'audio', type: 1, payload: new Uint8Array([5]) }])
    expect(texts(out)).toContain('{"t":"pong","n":2}')
  })

  it('finds a line hidden inside a stray 0x00 "frame"', () => {
    // A stray 0x00, then a whole control line that the decoder first read as a
    // frame header + payload. The CRC fails and the line is read again.
    const d = new SerialDecoder()
    const out = d.push(concat(new Uint8Array([0x00, 0x01, 0x04, 0x00]), ascii('abcd'), ascii('\n{"t":"pong","n":3}\n')))
    expect(texts(out)).toContain('{"t":"pong","n":3}')
  })

  it('treats an oversized frame length as noise and resyncs at once', () => {
    const len = MAX_FRAME_PAYLOAD + 1
    const d = new SerialDecoder()
    const out = d.push(concat(new Uint8Array([0x00, 0x01, len & 0xff, len >> 8]), ascii('\n{"t":"pong","n":4}\n')))
    // The header's own bytes are re-read as line bytes (0x40 is '@'); the next line survives.
    expect(out.every((i) => i.kind === 'json')).toBe(true)
    expect(texts(out)).toContain('{"t":"pong","n":4}')
  })

  it('caps an audio payload at 4 KB', () => {
    expect(MAX_FRAME_PAYLOAD).toBe(4096)
  })

  it('treats frame type 0 as noise and resyncs', () => {
    const d = new SerialDecoder()
    const out = d.push(concat(new Uint8Array([0x00, 0x00, 0x00, 0x00]), ascii('\n{"t":"pong","n":8}\n'), encodeAudioFrame(1, new Uint8Array([9]))))
    expect(texts(out)).toContain('{"t":"pong","n":8}')
    expect(out.filter((i) => i.kind === 'audio')).toEqual([{ kind: 'audio', type: 1, payload: new Uint8Array([9]) }])
  })

  it('drops the boot 0xFF and other non-printable garbage outside frames', () => {
    const d = new SerialDecoder()
    const out = d.push(concat(new Uint8Array([0xff, 0xff, 0x01, 0x1b, 0x7f, 0x0d, 0xfe]), ascii('{"t":"pong","n":5}\r\n')))
    expect(texts(out)).toEqual(['{"t":"pong","n":5}'])
  })

  it('ignores empty lines', () => {
    expect(new SerialDecoder().push(new Uint8Array([0x0a, 0x0a, 0xff, 0x0a]))).toEqual([])
  })

  it('discards an oversized line up to its newline and keeps the next one', () => {
    const d = new SerialDecoder()
    const long = ascii('x'.repeat(MAX_LINE_BYTES + 10))
    const out = [...d.push(long), ...d.push(ascii('still-the-long-one\n{"t":"pong","n":6}\n'))]
    expect(texts(out)).toEqual(['{"t":"pong","n":6}'])
  })

  it('keeps a line of exactly the cap', () => {
    const line = 'y'.repeat(MAX_LINE_BYTES)
    expect(texts(new SerialDecoder().push(ascii(`${line}\n`)))).toEqual([line])
  })
})

describe('SerialDecoder before the first hello', () => {
  const HELLO = '{"t":"hello","proto":1,"dev":"d","fw":"f","id":"i"}'
  const hunting = (): SerialDecoder => new SerialDecoder({ isHello: (text) => text.startsWith('{"t":"hello"') })
  /** What a wrong-rate burst can look like: a 0x00, then a plausible type and length (4096). */
  const falseFrame = new Uint8Array([0x00, 0x01, 0x00, 0x10])

  it('does not let a noise 0x00 swallow the hello as a binary frame', () => {
    const out = hunting().push(concat(falseFrame, ascii(`\n${HELLO}\n`)))
    expect(texts(out)).toContain(HELLO)
  })

  it('finds a hello with noise glued to the front of its line', () => {
    const out = hunting().push(concat(falseFrame, ascii('~x{f'), new Uint8Array([0xfc, 0xc3, 0x00, 0xe0]), ascii(`${HELLO}\n`)))
    expect(texts(out)).toEqual([HELLO])
  })

  it('cuts at the last message start when the noise contains one too', () => {
    const out = hunting().push(ascii(`ab{"t":${HELLO}\n`))
    expect(texts(out)).toEqual([HELLO])
  })

  it('finds a hello after more noise than a line may hold, with no newline', () => {
    const out = hunting().push(concat(ascii('x'.repeat(MAX_LINE_BYTES * 3)), ascii(`${HELLO}\n`)))
    expect(texts(out)).toEqual([HELLO])
  })

  it('reads binary frames from the hello on, in the same chunk and later', () => {
    const d = hunting()
    const frame = encodeAudioFrame(1, new Uint8Array([7, 8]))
    const audio: DecodedItem = { kind: 'audio', type: 1, payload: new Uint8Array([7, 8]) }
    expect(d.push(concat(ascii(`${HELLO}\n`), frame)).at(-1)).toEqual(audio)
    expect(d.push(frame)).toEqual([audio])
    // And an overlong line is discarded again, not slid over.
    expect(texts(d.push(ascii(`${'x'.repeat(MAX_LINE_BYTES + 5)}{"t":"pong","n":1}\n`)))).toEqual([])
  })
})

describe('encoders', () => {
  it('encodeLine is JSON plus a newline', () => {
    expect(new TextDecoder().decode(encodeLine({ t: 'ping', n: 1 }))).toBe('{"t":"ping","n":1}\n')
  })

  it('round-trips the WebSocket binary form', () => {
    const bytes = encodeWsAudio(1, new Uint8Array([1, 2]))
    expect(bytes).toEqual(new Uint8Array([1, 1, 2]))
    expect(decodeWsBinary(bytes)).toEqual({ kind: 'audio', type: 1, payload: new Uint8Array([1, 2]) })
    expect(decodeWsBinary(new Uint8Array())).toBeNull()
  })
})
