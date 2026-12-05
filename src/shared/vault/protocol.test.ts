import { describe, expect, it } from 'vitest'
import { vaultSecretAsEnv, vaultSecretStorable } from './protocol'

describe('vault secret names', () => {
  it('refuses the host credential variables under both names, so a secret never shadows one', () => {
    for (const name of [
      'CINNA_CREDENTIALS_PATH', 'CINNA_CREDENTIALS_TOKEN_URL', 'CINNA_CREDENTIALS_TOKEN', 'CINNA_CREDENTIALS_URL', 'CINNA_CREDENTIALS_SCRATCH',
      'CINNA_SLOTS_FILE', 'CINNA_SLOTS_REFRESH_URL', 'CINNA_SLOTS_BEARER', 'CINNA_SLOTS_BROKER_URL', 'CINNA_SLOTS_SCRATCH'
    ]) {
      expect(vaultSecretStorable(name), name).toBe(false)
      expect(vaultSecretAsEnv('claude', name), name).toBe(false)
    }
  })

  it('still stores an ordinary agent secret', () => {
    expect(vaultSecretStorable('ODOO_PASSWORD')).toBe(true)
    expect(vaultSecretStorable('CINNA_SLOTS')).toBe(true)
  })
})
