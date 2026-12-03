// Pins the Agent Vault helper's keychain identity: the team, the access groups,
// the service and account names, the Secure Enclave key tag and the digest
// account prefix. Every vault on a user's Mac is found through these names:
// its disk key is wrapped by the Secure Enclave key under SE_KEY_TAG in the
// group, and its vault.json is verified with the signing key and rollback
// digests stored under KEYCHAIN_SERVICE. Read as text, so the test needs no
// Swift toolchain.
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { test } = require('node:test')

const ROOT = join(__dirname, '../..')
const HELPER = join(ROOT, 'native/vault/helper')
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8')
const flavorSwift = read('native/vault/helper/Sources/Flavor.swift')
const custodySwift = read('native/vault/helper/Sources/KeyCustody.swift')

const ORPHANS =
  "changing it orphans every user's existing vaults: their vault.json reads as tampered and their disk keys " +
  "cannot be unwrapped. Only change it with a migration that moves the keychain items."

const RELEASE_GROUP = 'G5E484HA2U.io.opencinna.desktop.vault-helper'
const RELEASE_SERVICE = 'io.opencinna.desktop.vault-helper'

/** `let NAME = "value"` in `text`, or null. */
function swiftString(text, name) {
  return new RegExp(`\\blet ${name}\\s*=\\s*"([^"]*)"`).exec(text)?.[1] ?? null
}

/** Flavor.swift's `#if VAULT_DEV … #else … #endif` keychain block, split into its two branches. */
function keychainBranches() {
  const m = /#if VAULT_DEV\n([\s\S]*?)#else\n([\s\S]*?)#endif/.exec(flavorSwift)
  assert.ok(m, 'Flavor.swift no longer has the #if VAULT_DEV / #else keychain block this test reads')
  return { dev: m[1], release: m[2] }
}

/** The keychain-access-groups array of an entitlements plist, as strings. */
function accessGroups(file) {
  const text = readFileSync(join(HELPER, file), 'utf8')
  const m = /<key>keychain-access-groups<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(text)
  if (!m) return []
  return [...m[1].matchAll(/<string>([^<]*)<\/string>/g)].map((g) => g[1])
}

test('team id', () => {
  assert.equal(swiftString(flavorSwift, 'TEAM_ID'), 'G5E484HA2U', `Flavor.swift TEAM_ID: ${ORPHANS}`)
})

test('release keychain group and service', () => {
  const { release } = keychainBranches()
  assert.equal(swiftString(release, 'KEYCHAIN_GROUP'), RELEASE_GROUP, `release KEYCHAIN_GROUP: ${ORPHANS}`)
  assert.equal(swiftString(release, 'KEYCHAIN_SERVICE'), RELEASE_SERVICE, `release KEYCHAIN_SERVICE: ${ORPHANS}`)
})

test('dev keychain group and service', () => {
  const { dev } = keychainBranches()
  assert.equal(swiftString(dev, 'KEYCHAIN_GROUP'), `${RELEASE_GROUP}.dev`, `dev KEYCHAIN_GROUP: ${ORPHANS}`)
  assert.equal(swiftString(dev, 'KEYCHAIN_SERVICE'), `${RELEASE_SERVICE}.dev`, `dev KEYCHAIN_SERVICE: ${ORPHANS}`)
})

test('signing account, Secure Enclave key tag and digest account prefix', () => {
  assert.equal(swiftString(custodySwift, 'SIGNING_ACCOUNT'), 'vault-json-hmac.v1', `KeyCustody.swift SIGNING_ACCOUNT: ${ORPHANS}`)
  const tag = /\blet SE_KEY_TAG\s*=\s*Data\("([^"]*)"\.utf8\)/.exec(custodySwift)?.[1]
  assert.equal(tag, 'io.opencinna.desktop.vault-helper.disk-wrap.v1', `KeyCustody.swift SE_KEY_TAG: ${ORPHANS}`)
  const digest = /func digestAccount\(_ vaultId: String\) -> String \{ "([^"\\]*)\\\(vaultId\)" \}/.exec(custodySwift)?.[1]
  assert.equal(digest, 'vault-json-digest:', `KeyCustody.swift digestAccount prefix: ${ORPHANS}`)
})

test("each flavor's entitlements claim exactly its keychain group", () => {
  const { dev, release } = keychainBranches()
  assert.deepEqual(accessGroups('VaultHelper.entitlements'), [swiftString(release, 'KEYCHAIN_GROUP')],
    `VaultHelper.entitlements keychain-access-groups must be the release KEYCHAIN_GROUP: ${ORPHANS}`)
  assert.deepEqual(accessGroups('VaultHelper.dev.entitlements'), [swiftString(dev, 'KEYCHAIN_GROUP')],
    `VaultHelper.dev.entitlements keychain-access-groups must be the dev KEYCHAIN_GROUP: ${ORPHANS}`)
  // The test flavor is ad-hoc signed: AMFI kills an ad-hoc binary that claims a group.
  assert.deepEqual(accessGroups('VaultHelper.test.entitlements'), [], 'VaultHelper.test.entitlements must claim no keychain group')
})

test('packaging checks the release keychain group', () => {
  const group = /\bconst VAULT_HELPER_GROUP\s*=\s*'([^']*)'/.exec(read('scripts/packaged-dependencies.cjs'))?.[1]
  assert.equal(group, RELEASE_GROUP, `scripts/packaged-dependencies.cjs VAULT_HELPER_GROUP must be the release KEYCHAIN_GROUP: ${ORPHANS}`)
})
