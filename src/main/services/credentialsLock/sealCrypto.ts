/**
 * Credentials Lock, Phase 2: sealing a credential bundle to the install's lock key (L13).
 *
 * ECIES, the scheme the vault helper wraps keys with: an ephemeral P-256 key, ECDH with the
 * lock key's public half, HKDF-SHA256 (no salt, info `cinna-credentials-lock-record-v1`) to a
 * 32-byte AES-256-GCM key. Blob = ephemeral X‖Y (64) ‖ nonce (12) ‖ ciphertext ‖ tag (16).
 * Sealing needs only the public half, so it never prompts; opening needs the private half,
 * which only an unlock brings into memory. `aad` (the envelope tag and the row id) is
 * authenticated, so a blob moved into another row does not open. Rows sealed before `aad`
 * existed: none outside tests (sealing shipped with it), so nothing is migrated.
 *
 * The ECDH objects hold their own copy of a private key, which node:crypto cannot zero.
 *
 * Pure node:crypto; core module.
 */
import { createCipheriv, createDecipheriv, createECDH, hkdfSync, randomBytes } from 'node:crypto'

const RECORD_INFO = 'cinna-credentials-lock-record-v1'
const CURVE = 'prime256v1'

function aesKey(shared: Buffer): Buffer {
  return Buffer.from(hkdfSync('sha256', shared, Buffer.alloc(0), RECORD_INFO, 32))
}

/** `plain` sealed to `publicKey` (X9.63 uncompressed, 65 bytes). */
export function sealTo(publicKey: Buffer, plain: Buffer, aad: Buffer = Buffer.alloc(0)): Buffer {
  const eph = createECDH(CURVE)
  eph.generateKeys()
  const shared = eph.computeSecret(publicKey)
  const key = aesKey(shared)
  try {
    const nonce = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, nonce)
    cipher.setAAD(aad)
    const body = Buffer.concat([cipher.update(plain), cipher.final()])
    return Buffer.concat([eph.getPublicKey().subarray(1), nonce, body, cipher.getAuthTag()])
  } finally {
    shared.fill(0)
    key.fill(0)
  }
}

/** Opens a blob {@link sealTo} made, with the private half (32 bytes). Throws when it does not open. */
export function openWith(privateKey: Buffer, blob: Buffer, aad: Buffer = Buffer.alloc(0)): Buffer {
  if (blob.length < 64 + 12 + 16) throw new Error('The sealed record is malformed.')
  const ecdh = createECDH(CURVE)
  ecdh.setPrivateKey(privateKey)
  const shared = ecdh.computeSecret(Buffer.concat([Buffer.from([0x04]), blob.subarray(0, 64)]))
  const key = aesKey(shared)
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, blob.subarray(64, 76))
    decipher.setAuthTag(blob.subarray(blob.length - 16))
    decipher.setAAD(aad)
    return Buffer.concat([decipher.update(blob.subarray(76, blob.length - 16)), decipher.final()])
  } finally {
    shared.fill(0)
    key.fill(0)
  }
}

/** The public half (X9.63 uncompressed) of a private half: how an unlocked key is checked against the stored one. */
export function publicKeyOf(privateKey: Buffer): Buffer {
  const ecdh = createECDH(CURVE)
  ecdh.setPrivateKey(privateKey)
  return ecdh.getPublicKey()
}
