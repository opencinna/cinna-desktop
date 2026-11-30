/**
 * Credentials Lock, Phase 2: sealed storage (plans/credentials-lock §6, L11–L13).
 *
 * One lock key pair per install. The vault helper makes it (`credentials.createKey`, no
 * prompt): the public half is kept in the clear, the private half only wrapped by the
 * helper's Secure Enclave key (`credentialsLockKeyRepo`). A credential record is sealed to
 * the public half, inside the keystore layer, while every agent attaching it is locked
 * (`serviceCredentials/service.ts` decides which); sealing never prompts. Opening one needs
 * the private half, which only the helper's `credentials.unlock` hands back after the user's
 * presence (the helper words that prompt itself). Main keeps it in memory while any agent is
 * unlocked ({@link credentialsSealing.forgetKey} zeroes it when the last one locks).
 *
 * Available where the desktop enabled it (Apple silicon macOS, not under the
 * `CINNA_CREDLOCK_FAKE` hook) and the helper answers `credentials.availability` ok. A stored
 * key this helper cannot open (another flavor, another Mac's SE key, a restored backup, or
 * no helper at all) is `other-build`: nothing new is sealed and sealed records read as gone.
 * Everywhere else Phase 1 applies unchanged.
 *
 * Also the keyed fingerprint of a bundle (`fingerprintOf`): what an agent's credential
 * generation is computed from, so it is the same whether a row is sealed or not.
 *
 * Core module: no Electron. The helper transport is the installed vault backend's.
 */
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { onVaultBackendInstalled, vaultBackend, VaultBackendError, type CredentialsSealBackend, type VaultBackend } from '../../vault/backend'
import { credentialsLockKeyRepo, type CredentialsLockKeyRecord } from '../../db/credentialsLockKey'
import { runtimeHost } from '../../host/runtimeHost'
import { createLogger } from '../../logger/logger'
import { openWith, publicKeyOf, sealTo } from './sealCrypto'
import type { CredentialsApproveAction, CredentialsSealAvailability, CredentialsUnlockPurpose, HelperFlavor } from '../../../shared/vault/protocol'
import type { CredentialsLockSealing } from '../../../shared/credentialsLock'

const logger = createLogger('credentials-lock-sealing')

const HELPER_FLAVORS: readonly HelperFlavor[] = ['release', 'dev', 'test', 'fake']
/** The envelope a sealed bundle wears inside the keystore layer. */
const ENVELOPE = 'cinna-sealed-v1:'
/** Fingerprints in a process where nothing can be sealed: no secret, nothing stored with it. */
const UNSEALED_FINGERPRINT_KEY = Buffer.from('cinna-credentials-fingerprint-unsealed-v1')

/** A sealed record read without the lock key in memory. */
export class SealedRecordError extends Error {
  constructor() {
    super('This credential is sealed by Credentials Lock. Unlock an agent that uses it first.')
    this.name = 'SealedRecordError'
  }
}

let enabled = false
let detach: (() => void) | null = null
let probe: Promise<CredentialsSealAvailability> | null = null
/** When a failed answer may be asked again (a transient one is never kept for the session). */
let probeRetryAt = 0
let availability: CredentialsSealAvailability | null = null
let ensuring: Promise<boolean> | null = null
/**
 * The lock key's private half, while an unlock holds it. Zeroed in place when it goes. Best effort:
 * the base64 string it arrived in from the helper (`appleVzBackend`) is an immutable JS string, and
 * the ECDH objects node:crypto makes from it (`sealCrypto`) keep their own copy; neither can be zeroed.
 */
let key: Buffer | null = null
let createdThisSession = false
/** Work that needs the key without an unlocked agent (a lock-off's unsealing) keeps it until it is done. */
let pins = 0
let forgetPending = false
let fingerprintKey: Buffer | null = null
let fingerprintKeyLoad: Promise<Buffer> | null = null
const systemLockedListeners: Array<(why: string) => void> = []
const keyListeners: Array<() => void> = []

function seal(): CredentialsSealBackend | null {
  try { return vaultBackend().credentials ?? null } catch { return null }
}
function subscribe(backend: VaultBackend): void {
  detach?.()
  detach = backend.onEvent(event => {
    if (event.event !== 'system.locked') return
    logger.info('The vault helper saw the Mac lock: locking every agent\'s credentials', { why: event.why })
    for (const listener of systemLockedListeners) {
      try { listener(event.why) } catch (error) { logger.warn('A system lock listener failed', { error: error instanceof Error ? error.message : String(error) }) }
    }
  })
}

/** Reasons this Mac will not stop having for the session: kept. Anything else is asked again after a pause. */
const LASTING_REASONS = new Set(['unsupported-hardware', 'unsupported-os', 'no-secure-enclave'])
/** How long a transient refusal (the helper not answering, exiting, untrusted for now) is believed. Tests shorten it. */
export const sealingTiming = { retryMs: 30_000 }

function stateOf(found: CredentialsSealAvailability | null, record: CredentialsLockKeyRecord | null): CredentialsLockSealing {
  if (!enabled) return 'unavailable'
  // Only a helper that answers ok and names another flavor or SE key proves another build's key;
  // a helper that does not answer says nothing about the stored key, so nothing is dropped for it.
  if (!found || !found.ok) return record ? 'temporarily-unavailable' : 'unavailable'
  if (record && (record.flavor !== found.flavor || record.seKeyId !== found.seKeyId)) return 'other-build'
  return 'on'
}

/** What a sealed blob is bound to: the envelope tag and its row, so a blob copied into another row does not open. */
function aad(rowId: string): Buffer { return Buffer.from(ENVELOPE + rowId, 'utf8') }

function zero(): void {
  if (key) { key.fill(0); key = null }
}

export const credentialsSealing = {
  /** The desktop turns Phase 2 on where it can apply; until then (and in the plain-Node hub) nothing is sealed. */
  enable(): void {
    if (enabled) return
    enabled = true
    subscribe(vaultBackend())
    onVaultBackendInstalled(backend => { probe = null; availability = null; probeRetryAt = 0; subscribe(backend) })
  },

  enabled(): boolean { return enabled },

  /**
   * Whether this install seals. An ok answer (and a lasting refusal) is kept for the session; a
   * transient refusal is asked again after `sealingTiming.retryMs`. Starts the helper on first ask.
   */
  async state(): Promise<CredentialsLockSealing> {
    if (!enabled) return 'unavailable'
    if (probe && availability && !availability.ok && !LASTING_REASONS.has(availability.reason) && Date.now() >= probeRetryAt) probe = null
    if (!probe) {
      const backend = seal()
      probe = backend
        ? backend.availability().catch((error: unknown) => ({ ok: false as const, reason: 'helper-missing', detail: error instanceof Error ? error.message : String(error) }))
        : Promise.resolve({ ok: false as const, reason: 'helper-missing' })
      void probe.then(found => {
        availability = found
        if (!found.ok) {
          probeRetryAt = Date.now() + sealingTiming.retryMs
          logger.info('Sealed credential storage is unavailable here; Credentials Lock stays a policy', { reason: found.reason })
        }
      })
    }
    const found = await probe
    availability = found
    return stateOf(found, credentialsLockKeyRepo.get())
  },

  /** {@link state} as last asked, without asking: null until the helper has answered once. */
  stateNow(): CredentialsLockSealing | null {
    if (!enabled) return 'unavailable'
    return availability ? stateOf(availability, credentialsLockKeyRepo.get()) : null
  },

  /**
   * While `other-build`: the build whose key sealed the records, named by the stored key's helper
   * flavor, so the UI can say which build can still open them. Null in any other state, for a flavor
   * this build does not know, and when the flavor is this build's own (another Mac's or a restored
   * key): naming this build would be wrong, so the UI says "another build" then.
   */
  sealedBy(): HelperFlavor | null {
    if (this.stateNow() !== 'other-build' || !availability?.ok) return null
    const flavor = credentialsLockKeyRepo.get()?.flavor
    return flavor && flavor !== availability.flavor && HELPER_FLAVORS.includes(flavor as HelperFlavor) ? flavor as HelperFlavor : null
  },

  /** The key pair made this session: the Security tab says once that sealed records stay on this Mac. */
  keyCreatedThisSession(): boolean { return createdThisSession },

  /**
   * Makes the key pair when sealing is on and there is none (no prompt). True when a key this
   * build can open is stored afterwards.
   */
  async ensureKey(): Promise<boolean> {
    if (await this.state() !== 'on') return false
    if (credentialsLockKeyRepo.get()) return true
    if (!ensuring) {
      ensuring = (async () => {
        const backend = seal()
        if (!backend) return false
        try {
          const made = await backend.createKey()
          if (Buffer.from(made.publicKey, 'base64').length !== 65 || Buffer.from(made.wrapped, 'base64').length !== 124) throw new Error('malformed key')
          if (credentialsLockKeyRepo.get()) return true
          credentialsLockKeyRepo.put({ v: 1, publicKey: made.publicKey, wrapped: made.wrapped, seKeyId: made.seKeyId, flavor: made.flavor, createdAt: Date.now() })
          // The SE key may have been made just now: what the next state() reads must name it too.
          if (availability?.ok) {
            availability = { ...availability, seKeyId: made.seKeyId }
            probe = Promise.resolve(availability)
          }
          createdThisSession = true
          logger.info('Made this install\'s Credentials Lock key')
          return true
        } catch (error) {
          logger.warn('The Credentials Lock key could not be made; nothing is sealed', { error: error instanceof Error ? error.message : String(error) })
          return false
        }
      })().finally(() => { ensuring = null })
    }
    return ensuring
  },

  /** Records can be sealed now, without asking anything. */
  canSealNow(): boolean { return this.stateNow() === 'on' && credentialsLockKeyRepo.get() !== null },

  holdsKey(): boolean { return key !== null },

  isSealed(inner: string): boolean { return inner.startsWith(ENVELOPE) },

  /** `plain` as a sealed envelope (to the stored public half), bound to the row `rowId` it is written to. */
  seal(plain: string, rowId: string): string {
    const record = credentialsLockKeyRepo.get()
    if (!record || this.stateNow() !== 'on') throw new Error('Sealed credential storage is not available.')
    return ENVELOPE + sealTo(Buffer.from(record.publicKey, 'base64'), Buffer.from(plain, 'utf8'), aad(rowId)).toString('base64')
  },

  /** Opens an envelope of the row `rowId` with the key in memory (another row's does not open). @throws SealedRecordError without the key. */
  open(envelope: string, rowId: string): string {
    if (!key) throw new SealedRecordError()
    const plain = openWith(key, Buffer.from(envelope.slice(ENVELOPE.length), 'base64'), aad(rowId))
    try { return plain.toString('utf8') } finally { plain.fill(0) }
  },

  newPromptId(): string { return randomUUID() },

  /**
   * The helper's unlock: the presence prompt it words from `agentName` and the first of
   * `names` ("and N more"), which hands back the private half. True once it is in memory
   * and matches the stored public half; any refusal or failure is false (logged, never parsed).
   */
  async unlock(input: { purpose: CredentialsUnlockPurpose; agentName: string; names: string[]; promptId: string }): Promise<boolean> {
    const backend = seal()
    if (!backend || !await this.ensureKey()) return false
    const record = credentialsLockKeyRepo.get()
    if (!record) return false
    const distinct = [...new Set(input.names.filter(n => n))]
    let got: Buffer
    try {
      got = await backend.unlock({ wrapped: record.wrapped, promptId: input.promptId, purpose: input.purpose, agentName: input.agentName,
        ...(distinct.length ? { credentialName: distinct[0], more: distinct.length - 1 } : {}) })
    } catch (error) {
      logger.info('The lock key was not unlocked', { code: error instanceof VaultBackendError ? error.code : undefined, error: error instanceof Error ? error.message : String(error) })
      return false
    }
    if (!publicKeyOf(got).equals(Buffer.from(record.publicKey, 'base64'))) {
      got.fill(0)
      logger.warn('The helper answered a lock key that is not this install\'s; it is not used')
      return false
    }
    zero()
    key = got
    // A forget asked before this key came is not this key's.
    forgetPending = false
    for (const listener of keyListeners) {
      try { listener() } catch (error) { logger.warn('A lock key listener failed', { error: error instanceof Error ? error.message : String(error) }) }
    }
    return true
  },

  /** A presence confirm through the helper (turning the lock off, a longer window). */
  async approve(input: { action: CredentialsApproveAction; agentName: string; promptId: string; lockAfterMs?: number }): Promise<boolean> {
    const backend = seal()
    if (!backend) return false
    try { await backend.approve(input); return true } catch (error) {
      logger.info('A Credentials Lock confirm was not approved', { code: error instanceof VaultBackendError ? error.code : undefined })
      return false
    }
  },

  /** Takes a prompt down (or keeps it from showing) when nobody is waiting on it any more. Never rejects. */
  cancel(promptId: string): void {
    const backend = seal()
    if (!backend) return
    void backend.cancel(promptId).catch(error => logger.debug('A prompt cancel failed', { error: error instanceof Error ? error.message : String(error) }))
  },

  /**
   * Zeroes the private half (the last agent locked, the key's work is done). While {@link pin}ned
   * it is zeroed when the last pin goes instead; `force` (a system lock) zeroes it at once.
   */
  forgetKey(options: { force?: boolean } = {}): void {
    if (pins > 0 && !options.force) { forgetPending = true; return }
    if (key) logger.info('Dropped the Credentials Lock key from memory')
    forgetPending = false
    zero()
  },

  /** Keeps the key in memory until the returned release (each release once). */
  pin(): () => void {
    pins++
    let released = false
    return () => {
      if (released) return
      released = true
      pins--
      if (pins === 0 && forgetPending) this.forgetKey()
    }
  },

  /** Called whenever the private half comes into memory (the hub reconciles seals then). */
  onKeyAvailable(listener: () => void): void { keyListeners.push(listener) },

  /** The helper saw the Mac lock (screen lock, sleep, user switch, logout). */
  onSystemLocked(listener: (why: string) => void): void { systemLockedListeners.push(listener) },

  /**
   * The keyed fingerprint of a bundle's stripped JSON. Keyed per install where sealing is on
   * (the key is random, encrypted by the keystore, never stored beside the rows), so a stored
   * fingerprint cannot be checked against guessed values without the keystore too.
   */
  async fingerprint(text: string): Promise<string> {
    const k = enabled ? await loadFingerprintKey() : UNSEALED_FINGERPRINT_KEY
    return createHmac('sha256', k).update(text).digest('hex')
  },

  /** Tests only. */
  reset(): void {
    detach?.(); detach = null
    enabled = false; probe = null; availability = null; probeRetryAt = 0; ensuring = null; createdThisSession = false
    pins = 0; forgetPending = false
    zero()
    fingerprintKey = null; fingerprintKeyLoad = null
  },

  /** Tests only: the key's bytes (to check they were zeroed). */
  heldKeyForTests(): Buffer | null { return key }
}

async function loadFingerprintKey(): Promise<Buffer> {
  if (fingerprintKey) return fingerprintKey
  fingerprintKeyLoad ??= (async () => {
    let stored = credentialsLockKeyRepo.fingerprintKey()
    if (!stored) {
      const fresh = randomBytes(32)
      const encrypted = (await runtimeHost.keystore.encryptString(fresh.toString('base64'))).toString('base64')
      fresh.fill(0)
      stored = credentialsLockKeyRepo.putFingerprintKeyIfAbsent(encrypted)
    }
    const k = Buffer.from(await runtimeHost.keystore.decryptString(Buffer.from(stored, 'base64')), 'base64')
    if (k.length !== 32) throw new Error('The credential fingerprint key is malformed.')
    fingerprintKey = k
    return k
  })().catch(error => { fingerprintKeyLoad = null; throw error })
  return fingerprintKeyLoad
}
