import { describe, expect, it } from 'vitest'
import { createECDH } from 'node:crypto'
import { openWith, publicKeyOf, sealTo } from './sealCrypto'

function pair(): { priv: Buffer; pub: Buffer } {
  const e = createECDH('prime256v1')
  e.generateKeys()
  return { priv: e.getPrivateKey(), pub: e.getPublicKey() }
}

describe('credential record sealing', () => {
  it('opens with the private half only, and every seal is fresh', () => {
    const lk = pair()
    const plain = Buffer.from('{"entry":{"credential_data":{"api_token":"secret-123"}}}')
    const a = sealTo(lk.pub, plain), b = sealTo(lk.pub, plain)
    expect(a.equals(b)).toBe(false)
    expect(a.includes(Buffer.from('secret-123'))).toBe(false)
    expect(a.length).toBe(64 + 12 + plain.length + 16)
    expect(openWith(lk.priv, a).toString()).toBe(plain.toString())
    expect(() => openWith(pair().priv, a)).toThrow()
    const tampered = Buffer.from(a); tampered[80] ^= 1
    expect(() => openWith(lk.priv, tampered)).toThrow()
  })

  it('binds a blob to its row: another row\'s associated data does not open it', () => {
    const lk = pair()
    const blob = sealTo(lk.pub, Buffer.from('{"x":1}'), Buffer.from('cinna-sealed-v1:row-a'))
    expect(openWith(lk.priv, blob, Buffer.from('cinna-sealed-v1:row-a')).toString()).toBe('{"x":1}')
    expect(() => openWith(lk.priv, blob, Buffer.from('cinna-sealed-v1:row-b'))).toThrow()
    expect(() => openWith(lk.priv, blob)).toThrow()
  })

  it('derives the public half from the private one (how an unlocked key is checked)', () => {
    const lk = pair()
    expect(publicKeyOf(lk.priv).equals(lk.pub)).toBe(true)
    expect(publicKeyOf(pair().priv).equals(lk.pub)).toBe(false)
  })
})
