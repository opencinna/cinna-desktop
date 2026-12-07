import { readdirSync, readFileSync, type Dirent } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { ANTIGRAVITY_API_KEY_TIER_MODEL, ANTIGRAVITY_TIER_MODEL } from '../../../../../shared/engine'

/**
 * Every Antigravity model id Cinna hard-codes is one the last real-login
 * listing offered (`snapshots/antigravity-login-models.json`, written by
 * `make antigravity-models`, promptless). Google retires models under a login
 * without a server update, and the contract runs on a fake gateway with its
 * own models, so nothing else notices: in 2026-12 every tier and every live
 * spec still named `gemini-3.8-flash-*` after the login had moved to Gemini 4
 * Hydrogen alone, and each turn quietly ran on the server's default.
 *
 * When this fails after a refresh, move the ids to what the listing offers.
 *
 * The `scripts/vault/` lanes sign in with a Gemini API key, whose list differs
 * (Gemini 3.x Flash and Pro, no Hydrogen); their ids are checked against
 * `snapshots/antigravity-api-key-models.json` (`make antigravity-models AUTH=api-key`).
 */
const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..', '..', '..', '..', '..', '..')
const listing = JSON.parse(readFileSync(join(here, 'snapshots', 'antigravity-login-models.json'), 'utf8')) as {
  defaultModel: string | null
  models: { id: string }[]
}
const offered = listing.models.map((model) => model.id)
const apiKeyListing = JSON.parse(readFileSync(join(here, 'snapshots', 'antigravity-api-key-models.json'), 'utf8')) as {
  defaultModel: string | null
  models: { id: string }[]
}
const offeredToKey = apiKeyListing.models.map((model) => model.id)

/** The Antigravity model ids the vault lanes pin (`ANTIGRAVITY_MODEL = …`, with or without an env override). */
function vaultAntigravityIds(): { id: string; where: string }[] {
  const found: { id: string; where: string }[] = []
  const dir = join(root, 'scripts', 'vault')
  const entries: Dirent[] = readdirSync(dir, { withFileTypes: true })
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.ts')) continue
    const text = readFileSync(join(dir, entry.name), 'utf8')
    for (const match of text.matchAll(/const ANTIGRAVITY_MODEL = (?:[^\n]*\|\|\s*)?'([^']+)'/g)) found.push({ id: match[1], where: `scripts/vault/${entry.name}` })
  }
  return found
}

/** Antigravity ids the E2E live fixtures and specs name, with where. */
function e2eAntigravityIds(): { id: string; where: string }[] {
  const found: { id: string; where: string }[] = []
  const walk = (dir: string): void => {
    const entries: Dirent[] = readdirSync(dir, { withFileTypes: true })
    for (const entry of entries) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (entry.name.endsWith('.ts')) {
        const text = readFileSync(path, 'utf8')
        const where = path.slice(root.length + 1)
        for (const match of text.matchAll(/ANTIGRAVITY_LIVE_MODEL = '([^']+)'/g)) found.push({ id: match[1], where })
        for (const match of text.matchAll(/liveEngineFor\('antigravity',\s*'([^']+)'/g)) found.push({ id: match[1], where })
      }
    }
  }
  walk(join(root, 'e2e'))
  return found
}

describe('Antigravity model ids against the last login listing', () => {
  it('the listing is not empty', () => {
    expect(offered.length).toBeGreaterThan(0)
  })

  it('every tier names a model the login offers', () => {
    for (const [tier, id] of Object.entries(ANTIGRAVITY_TIER_MODEL)) expect(offered, `tier ${tier}`).toContain(id)
  })

  it('Complex is the server’s own default, which the panel names as Default', () => {
    expect(listing.defaultModel).toBe(ANTIGRAVITY_TIER_MODEL.complex)
  })

  it('the E2E live fixtures and specs name models the login offers', () => {
    const ids = e2eAntigravityIds()
    expect(ids.some((entry) => entry.where.endsWith('liveEngine.ts'))).toBe(true)
    for (const { id, where } of ids) expect(offered, where).toContain(id)
  })

  it('a vault agent’s tiers name models the Gemini API key offers, Complex its default', () => {
    for (const [tier, id] of Object.entries(ANTIGRAVITY_API_KEY_TIER_MODEL)) expect(offeredToKey, `tier ${tier}`).toContain(id)
    expect(apiKeyListing.defaultModel).toBe(ANTIGRAVITY_API_KEY_TIER_MODEL.complex)
  })

  it('the vault lanes name models the Gemini API key offers', () => {
    const ids = vaultAntigravityIds()
    expect(ids.map((entry) => entry.where).sort()).toEqual(['scripts/vault/vault-send-now-live.vault.ts', 'scripts/vault/vault-switch-live.vault.ts'])
    for (const { id, where } of ids) expect(offeredToKey, where).toContain(id)
  })
})
