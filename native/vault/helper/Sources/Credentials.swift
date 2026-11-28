// Credentials Lock, Phase 2 (plans/credentials-lock §6, decisions L11–L13).
//
// One lock key pair (LK) per install, made here: a software P-256 key whose
// public half main keeps in the clear (it seals credential records to it, no
// prompt) and whose 32-byte private half is wrapped by this helper's Secure
// Enclave key with the vault disk-key scheme (ECIES: ephemeral P-256 · ECDH ·
// HKDF-SHA256 with info "cinna-credentials-lock-key-v1" · AES-GCM; blob =
// ephemeral X‖Y ‖ nonce ‖ ciphertext ‖ tag, 124 bytes). `credentials.unlock`
// opens it with the SE key, which raises the Touch ID / password prompt, and
// hands the private half back to main over this channel.
//
// Main never supplies prompt text: it names a purpose and an agent (and the
// credential a read asks for); the sentence is built here from sanitised parts.
// Every prompt runs on the vault prompt queue (one sheet at a time, vaults
// included) and is registered under main's promptId, so `credentials.cancel`
// can invalidate it when the read it was for is no longer waiting. A system
// lock (LockWatcher) invalidates every prompt up and fails every one queued.
//
// Test flavor (VAULT_TEST_GATE): no keychain and no prompt. The "Secure Enclave"
// key is a software P-256 key derived from a fixed seed (plus
// CINNA_VAULT_TEST_CREDLOCK_SEED, so the smoke can be "another Mac"); the
// ECIES path is the same. CINNA_VAULT_TEST_UNLOCK_DELAY_MS holds a "prompt" up
// so the smoke can cancel it or land a lock on it.
import CryptoKit
import Foundation
import LocalAuthentication

let CREDLOCK_WRAP_INFO = Data("cinna-credentials-lock-key-v1".utf8)
let CREDLOCK_PURPOSES: Set<String> = ["read", "lock-off", "attach"]
let CREDLOCK_APPROVALS: Set<String> = ["lock-off", "lock-longer"]

enum CredentialsLock {
  private static let guardLock = NSLock()
  /// promptId → the context of a prompt up now. Guarded by guardLock.
  private static var contexts: [String: LAContext] = [:]
  /// promptIds cancelled before their prompt ran, or while it was up. Guarded by guardLock.
  private static var cancelled: Set<String> = []
  /// Bumped by every system lock (main queue): a prompt answered after one loses.
  private static var lockGeneration = 0
  /// The same count for the prompt queue (guarded by guardLock): a prompt queued before a lock never shows.
  private static var lockEpoch = 0

  // MARK: availability and the key

  /// Can this Mac seal credentials with this helper? Independent of VZ and the guest image.
  static func availability() -> [String: Any] {
    func no(_ reason: String, _ detail: String? = nil) -> [String: Any] {
      var o: [String: Any] = ["ok": false, "reason": reason]
      if let d = detail { o["detail"] = d }
      return o
    }
    if !parentVerdict.trusted { return no("helper-untrusted", parentVerdict.detail) }
    if sysctlInt("hw.optional.arm64") != 1 { return no("unsupported-hardware") }
    let v = ProcessInfo.processInfo.operatingSystemVersion
    if v.majorVersion < 15 { return no("unsupported-os", "macOS \(v.majorVersion).\(v.minorVersion)") }
    #if !VAULT_TEST_GATE
    if !SecureEnclave.isAvailable { return no("no-secure-enclave") }
    #endif
    var r: [String: Any] = ["ok": true, "flavor": FLAVOR.rawValue]
    do {
      r["seKeyId"] = try seKeyId(create: false) ?? NSNull()
    } catch let e as CustodyError {
      return no("secure-enclave-error", e.message)
    } catch {
      return no("secure-enclave-error", "\(error)")
    }
    return r
  }

  /// A new lock key pair: the public half (X9.63, 65 bytes) and the private half wrapped. No prompt.
  static func createKey() throws -> [String: Any] {
    guard let sePub = try sePublicKey(create: true) else {
      throw CustodyError(code: "internal", message: "no Secure Enclave key")
    }
    let lk = P256.KeyAgreement.PrivateKey()
    var raw = lk.rawRepresentation
    defer { zeroData(&raw) }
    let wrapped = try wrap(raw, to: sePub)
    logStderr("made a Credentials Lock key pair")
    return [
      "publicKey": lk.publicKey.x963Representation.base64EncodedString(),
      "wrapped": wrapped,
      "seKeyId": keyId(sePub),
      "flavor": FLAVOR.rawValue,
    ]
  }

  private static func keyId(_ pub: P256.KeyAgreement.PublicKey) -> String { sha256Hex(pub.x963Representation) }

  private static func seKeyId(create: Bool) throws -> String? {
    guard let pub = try sePublicKey(create: create) else { return nil }
    return keyId(pub)
  }

  #if VAULT_TEST_GATE
  private static func testSEKey() -> P256.KeyAgreement.PrivateKey {
    let seed = ProcessInfo.processInfo.environment["CINNA_VAULT_TEST_CREDLOCK_SEED"] ?? ""
    let raw = Data(SHA256.hash(data: Data("cinna-credentials-lock-test-se-key-v1:\(seed)".utf8)))
    return try! P256.KeyAgreement.PrivateKey(rawRepresentation: raw)
  }
  #endif

  private static func sePublicKey(create: Bool) throws -> P256.KeyAgreement.PublicKey? {
    #if VAULT_TEST_GATE
    return testSEKey().publicKey
    #else
    return try KeyCustody.sePublicKey(create: create)
    #endif
  }

  static func wrap(_ plain: Data, to pub: P256.KeyAgreement.PublicKey) throws -> String {
    let eph = P256.KeyAgreement.PrivateKey()
    let shared = try eph.sharedSecretFromKeyAgreement(with: pub)
    let wrapKey = shared.hkdfDerivedSymmetricKey(using: SHA256.self, salt: Data(), sharedInfo: CREDLOCK_WRAP_INFO, outputByteCount: 32)
    let sealed = try AES.GCM.seal(plain, using: wrapKey)
    var blob = eph.publicKey.rawRepresentation
    blob.append(sealed.combined!)
    return blob.base64EncodedString()
  }

  /// Opens a wrapped private half. Raises the prompt (not in the test flavor): never call on main.
  private static func unwrap(_ blob: Data, context: LAContext) throws -> Data {
    #if VAULT_TEST_GATE
    let eph = try P256.KeyAgreement.PublicKey(rawRepresentation: blob.prefix(64))
    let shared = try testSEKey().sharedSecretFromKeyAgreement(with: eph)
    let wrapKey = shared.hkdfDerivedSymmetricKey(using: SHA256.self, salt: Data(), sharedInfo: CREDLOCK_WRAP_INFO, outputByteCount: 32)
    do {
      return try AES.GCM.open(AES.GCM.SealedBox(combined: blob.dropFirst(64)), using: wrapKey)
    } catch {
      throw CustodyError(code: "tampered", message: "the lock key does not open with this helper's key")
    }
    #else
    return try KeyCustody.seOpen(blob: blob, info: CREDLOCK_WRAP_INFO, context: context)
    #endif
  }

  // MARK: prompt text

  /// The sentence after "VaultHelper is trying to …" for an unlock.
  static func unlockReason(purpose: String, agentName: String, credentialName: String, more: Int64) -> String {
    let agent = Approvals.agentLabel(agentName)
    switch purpose {
    case "lock-off":
      return "turn off Credentials Lock for agent \(agent)"
    case "attach":
      let cred = sanitizeForPrompt(credentialName, max: 60)
      return cred.isEmpty
        ? "give agent \(agent) a sealed credential"
        : "give agent \(agent) the sealed credential \u{201C}\(cred)\u{201D}"
    default:
      let cred = sanitizeForPrompt(credentialName, max: 60)
      if cred.isEmpty { return "unlock the credentials of agent \(agent)" }
      let tail = more > 0 ? " and \(more) more" : ""
      return "unlock the credentials of agent \(agent) to use \u{201C}\(cred)\u{201D}\(tail)"
    }
  }

  static func approveReason(action: String, agentName: String, lockAfterMs: Int64?) -> String {
    let agent = Approvals.agentLabel(agentName)
    if action == "lock-off" { return "turn off Credentials Lock for agent \(agent)" }
    guard let ms = lockAfterMs else { return "keep the credentials of agent \(agent) unlocked longer" }
    return ms == 0
      ? "keep the credentials of agent \(agent) unlocked until Cinna quits"
      : "keep the credentials of agent \(agent) unlocked for \(Approvals.duration(ms)) after use"
  }

  // MARK: methods

  private static func promptId(_ params: [String: Any]) throws -> String {
    let id = try params.str("promptId")
    guard !id.isEmpty, id.count <= 100 else { throw HelperError.invalid("bad promptId") }
    return id
  }

  /// `credentials.unlock {wrapped, promptId, purpose, agentName, credentialName?, more?}` → `{key}`.
  static func unlock(_ params: [String: Any], queue: DispatchQueue, reply: @escaping Reply) throws {
    let id = try promptId(params)
    let purpose = try params.str("purpose")
    guard CREDLOCK_PURPOSES.contains(purpose) else { throw HelperError.invalid("unknown purpose") }
    let agentName = try params.str("agentName")
    let credentialName = (params["credentialName"] as? String) ?? ""
    var more: Int64 = 0
    if params["more"] != nil { more = try params.int64("more") }
    guard more >= 0, more < 10_000 else { throw HelperError.invalid("more out of range") }
    guard let blob = Data(base64Encoded: try params.str("wrapped")), blob.count == 64 + 12 + 32 + 16 else {
      throw HelperError(code: "tampered", message: "wrapped key malformed")
    }
    if VaultManager.screenIsLocked() { throw HelperError(code: "denied", message: "the Mac's screen is locked") }
    let reason = unlockReason(purpose: purpose, agentName: agentName, credentialName: credentialName, more: more)
    let gen = lockGeneration
    queue.async {
      let ctx = LAContext()
      ctx.localizedReason = reason
      var result: Result<Data, HelperError>
      if !begin(id, ctx, epoch: gen) {
        result = .failure(HelperError(code: "denied", message: "cancelled"))
      } else {
        testDelay(id)
        do {
          if isCancelled(id) { throw HelperError(code: "denied", message: "cancelled") }
          let plain = try unwrap(blob, context: ctx)
          result = .success(plain)
        } catch let e as HelperError {
          result = .failure(e)
        } catch let c as CustodyError {
          result = .failure(HelperError(code: c.code, message: c.message))
        } catch {
          result = .failure(HelperError(code: "internal", message: "\(error)"))
        }
        end(id)
      }
      DispatchQueue.main.async {
        switch result {
        case .failure(let e):
          reply(nil, e)
        case .success(var plain):
          defer { zeroData(&plain) }
          if lockGeneration != gen || VaultManager.screenIsLocked() {
            reply(nil, HelperError(code: "locked", message: "this Mac locked during the prompt")); return
          }
          guard plain.count == 32 else { reply(nil, HelperError(code: "tampered", message: "lock key has the wrong size")); return }
          reply(["key": plain.base64EncodedString()], nil)
        }
      }
    }
  }

  /// `credentials.approve {action, agentName, promptId, lockAfterMs?}` → `{}` once the user confirmed.
  static func approve(_ params: [String: Any], queue: DispatchQueue, reply: @escaping Reply) throws {
    let id = try promptId(params)
    let action = try params.str("action")
    guard CREDLOCK_APPROVALS.contains(action) else { throw HelperError.invalid("unknown action") }
    let agentName = try params.str("agentName")
    var lockAfterMs: Int64? = nil
    if action == "lock-longer", params["lockAfterMs"] != nil {
      let ms = try params.int64("lockAfterMs")
      guard LOCK_TIMEOUTS.contains(ms) else { throw HelperError.invalid("lockAfterMs is not offered") }
      lockAfterMs = ms
    }
    if VaultManager.screenIsLocked() { throw HelperError(code: "denied", message: "the Mac's screen is locked") }
    let reason = approveReason(action: action, agentName: agentName, lockAfterMs: lockAfterMs)
    let gen = lockGeneration
    queue.async {
      let ctx = LAContext()
      var failure: HelperError? = nil
      if !begin(id, ctx, epoch: gen) {
        failure = HelperError(code: "denied", message: "cancelled")
      } else {
        testDelay(id)
        if isCancelled(id) {
          failure = HelperError(code: "denied", message: "cancelled")
        } else {
          failure = evaluate(ctx, reason: reason)
        }
        end(id)
      }
      DispatchQueue.main.async {
        if let f = failure { reply(nil, f); return }
        if lockGeneration != gen { reply(nil, HelperError(code: "locked", message: "this Mac locked during the prompt")); return }
        reply([String: Any](), nil)
      }
    }
  }

  /// `credentials.cancel {promptId}` → `{cancelled}`: a prompt up now is invalidated, one queued never shows.
  static func cancel(_ params: [String: Any]) throws -> [String: Any] {
    let id = try promptId(params)
    guardLock.lock()
    let ctx = contexts[id]
    cancelled.insert(id)
    if cancelled.count > 512 { cancelled.removeAll(); cancelled.insert(id) }
    guardLock.unlock()
    ctx?.invalidate()
    logStderr("credentials prompt \(sanitizeForPrompt(id, max: 40)) cancelled\(ctx == nil ? " (not up)" : "")")
    return ["cancelled": ctx != nil]
  }

  /// LockWatcher: screen lock, sleep, user switch, logout. Every prompt up or queued loses. Main queue.
  static func systemLocked() {
    lockGeneration += 1
    guardLock.lock()
    lockEpoch = lockGeneration
    let up = Array(contexts.keys)
    let ctxs = Array(contexts.values)
    for id in up { cancelled.insert(id) }
    guardLock.unlock()
    ctxs.forEach { $0.invalidate() }
  }

  // MARK: prompt bookkeeping (prompt queue)

  /// Registers a prompt about to run; false when it was cancelled, or the Mac locked, before it could show.
  private static func begin(_ id: String, _ ctx: LAContext, epoch: Int) -> Bool {
    guardLock.lock(); defer { guardLock.unlock() }
    if cancelled.remove(id) != nil || lockEpoch != epoch { return false }
    contexts[id] = ctx
    return true
  }

  private static func end(_ id: String) {
    guardLock.lock(); defer { guardLock.unlock() }
    contexts.removeValue(forKey: id)
    cancelled.remove(id)
  }

  private static func isCancelled(_ id: String) -> Bool {
    guardLock.lock(); defer { guardLock.unlock() }
    return cancelled.contains(id)
  }

  /// The test flavor's stand-in for a sheet that stays up: wait, but give up as soon as it is cancelled.
  private static func testDelay(_ id: String) {
    #if VAULT_TEST_GATE
    guard let ms = testEnvMs("CINNA_VAULT_TEST_UNLOCK_DELAY_MS", min: 1) else { return }
    var left = ms
    while left > 0 && !isCancelled(id) { usleep(20_000); left -= 20 }
    #endif
  }

  /// Presence for a confirm (no key involved). Blocks; prompt queue only.
  private static func evaluate(_ ctx: LAContext, reason: String) -> HelperError? {
    #if VAULT_TEST_GATE
    logStderr("test gate: granted without a prompt: \(reason)")
    return nil
    #else
    let sem = DispatchSemaphore(value: 0)
    var failure: HelperError? = nil
    ctx.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) { ok, err in
      if !ok {
        failure = HelperError(code: "denied", message: "presence check failed: \(err?.localizedDescription ?? "unknown")")
      }
      sem.signal()
    }
    sem.wait()
    return failure
    #endif
  }
}
