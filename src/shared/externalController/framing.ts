/**
 * Byte framing of the external controller protocol v1.
 *
 * Serial carries one byte stream: control frames are one JSON object per
 * `\n`-terminated UTF-8 line (< 1 KB), audio frames are binary,
 * `0x00 type:u8 len:u16le payload crc8`. Outside a frame, non-printable bytes
 * are dropped (a board's boot `0xFF`, line noise). A frame with a bad CRC is
 * dropped and the decoder resyncs on the bytes after its `0x00`.
 *
 * A decoder given `isHello` starts text only, until a line passes it: a device
 * sends no audio before its hello, and what precedes it can be noise (boot text
 * sent at another rate). So a `0x00` there opens no frame, noise in front of the
 * hello is cut off its line, and a long run without `\n` cannot discard it.
 *
 * The WebSocket form needs no framing: a text message is one JSON object, a
 * binary message is `type:u8` + payload.
 */

/** A control line longer than this is discarded up to its `\n`. */
export const MAX_LINE_BYTES = 1024
/**
 * Largest audio payload accepted (device frames are at most 4 KB). 100 ms of 16 kHz s16le is 3200 B; a larger
 * length is treated as noise (a stray `0x00`) and resynced at once, so one bad
 * byte cannot swallow up to 64 KB of the control lines after it.
 */
export const MAX_FRAME_PAYLOAD = 4096

const FRAME_START = 0x00
const NEWLINE = 0x0a

export type DecodedItem = { kind: 'json'; text: string } | { kind: 'audio'; type: number; payload: Uint8Array }

/** CRC-8, polynomial 0x07, init 0, no reflection, no final xor (CRC-8/SMBUS). */
export function crc8(bytes: Uint8Array): number {
  let crc = 0
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i]
    for (let bit = 0; bit < 8; bit++) {
      crc = crc & 0x80 ? ((crc << 1) ^ 0x07) & 0xff : (crc << 1) & 0xff
    }
  }
  return crc
}

/**
 * Bytes that may appear inside a control line: printable ASCII and the bytes
 * of multi-byte UTF-8. Never a control byte, DEL, or a byte UTF-8 cannot
 * contain (0xC0, 0xC1, 0xF5–0xFF — the boot `0xFF` among them).
 */
function isLineByte(b: number): boolean {
  if (b < 0x20 || b === 0x7f) return false
  if (b === 0xc0 || b === 0xc1 || b >= 0xf5) return false
  return true
}

type FrameStage = 'type' | 'len0' | 'len1' | 'payload' | 'crc'

/** Where a hello may start in a line that has noise in front of it. */
const MESSAGE_START = '{"t":'

export interface SerialDecoderOptions {
  /** Read text only until a line passes this. Without it, frames are read from the first byte. */
  isHello?: (text: string) => boolean
}

export class SerialDecoder {
  private line: number[] = []
  private discarding = false
  private inFrame = false
  private stage: FrameStage = 'type'
  private frame: number[] = []
  private frameLen = 0
  private readonly utf8 = new TextDecoder('utf-8')
  private awaitingHello: boolean

  constructor(private readonly options: SerialDecoderOptions = {}) {
    this.awaitingHello = options.isHello !== undefined
  }

  /** Feed received bytes; returns every complete item, in order. */
  push(bytes: Uint8Array): DecodedItem[] {
    const out: DecodedItem[] = []
    // A failed frame's bytes are re-read in front of the rest: a work stack,
    // not recursion, so a run of zeros cannot grow the call stack.
    const stack: { buf: ArrayLike<number>; i: number }[] = [{ buf: bytes, i: 0 }]
    while (stack.length > 0) {
      const top = stack[stack.length - 1]
      if (top.i >= top.buf.length) {
        stack.pop()
        continue
      }
      const replay = this.step(top.buf[top.i++], out)
      if (replay) stack.push({ buf: replay, i: 0 })
    }
    return out
  }

  private resetFrame(): void {
    this.inFrame = false
    this.stage = 'type'
    this.frame = []
    this.frameLen = 0
  }

  /** One byte. Returns bytes to re-read when a frame turned out not to be one. */
  private step(b: number, out: DecodedItem[]): number[] | null {
    if (this.inFrame) return this.stepFrame(b, out)
    if (b === FRAME_START && !this.awaitingHello) {
      this.inFrame = true
      this.stage = 'type'
      this.frame = []
      return null
    }
    if (b === NEWLINE) {
      if (!this.discarding && this.line.length > 0) {
        out.push({ kind: 'json', text: this.lineText() })
      }
      this.line = []
      this.discarding = false
      return null
    }
    if (!isLineByte(b) || this.discarding) return null
    if (this.line.length >= MAX_LINE_BYTES) {
      if (this.awaitingHello) {
        // Keep the latest bytes: the hello may be at the end of the noise.
        this.line.shift()
        this.line.push(b)
        return null
      }
      this.line = []
      this.discarding = true
      return null
    }
    this.line.push(b)
    return null
  }

  private lineText(): string {
    const text = this.utf8.decode(new Uint8Array(this.line))
    if (!this.awaitingHello) return text
    // The last one: the noise itself may contain it, a hello does not repeat it.
    const at = text.lastIndexOf(MESSAGE_START)
    const message = at > 0 ? text.slice(at) : text
    if (this.options.isHello?.(message)) this.awaitingHello = false
    return message
  }

  private stepFrame(b: number, out: DecodedItem[]): number[] | null {
    this.frame.push(b)
    switch (this.stage) {
      case 'type':
        // Type 0 is never a real frame: a run of zeros resyncs on the last one.
        if (b === 0) return this.abandonFrame()
        this.stage = 'len0'
        return null
      case 'len0':
        this.stage = 'len1'
        return null
      case 'len1':
        this.frameLen = this.frame[1] | (this.frame[2] << 8)
        if (this.frameLen > MAX_FRAME_PAYLOAD) return this.abandonFrame()
        this.stage = this.frameLen === 0 ? 'crc' : 'payload'
        return null
      case 'payload':
        if (this.frame.length === 3 + this.frameLen) this.stage = 'crc'
        return null
      case 'crc': {
        const body = new Uint8Array(this.frame.slice(0, 3 + this.frameLen))
        if (crc8(body) !== b) return this.abandonFrame()
        out.push({ kind: 'audio', type: body[0], payload: body.slice(3) })
        this.resetFrame()
        return null
      }
    }
  }

  private abandonFrame(): number[] {
    const replay = this.frame
    this.resetFrame()
    return replay
  }
}

const utf8Encoder = new TextEncoder()

/** One control message as a serial line: JSON + `\n`. */
export function encodeLine(message: unknown): Uint8Array {
  return utf8Encoder.encode(`${JSON.stringify(message)}\n`)
}

/** One serial audio frame: `0x00 type len:u16le payload crc8`. */
export function encodeAudioFrame(type: number, payload: Uint8Array): Uint8Array {
  if (payload.length > 0xffff) throw new RangeError('audio payload exceeds a u16 length')
  const out = new Uint8Array(payload.length + 5)
  out[0] = FRAME_START
  out[1] = type & 0xff
  out[2] = payload.length & 0xff
  out[3] = (payload.length >> 8) & 0xff
  out.set(payload, 4)
  out[out.length - 1] = crc8(out.subarray(1, out.length - 1))
  return out
}

/** The WebSocket binary form: `type:u8` + payload. */
export function encodeWsAudio(type: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(payload.length + 1)
  out[0] = type & 0xff
  out.set(payload, 1)
  return out
}

/** A WebSocket binary message as an audio item; `null` when it is empty. */
export function decodeWsBinary(bytes: Uint8Array): Extract<DecodedItem, { kind: 'audio' }> | null {
  if (bytes.length < 1) return null
  return { kind: 'audio', type: bytes[0], payload: bytes.slice(1) }
}
