import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createCredentialTokenServer, type CredentialTokenServer } from './tokenServer'

/**
 * G2 (plugin credential slots): the bundled kit reader's `access_token("<service uri>")` on an
 * `oauth2_app` record a plugin slot names, against Cinna's real loopback token server — the same
 * route, bearer and body for an unlocked agent (`CINNA_CREDENTIALS_PATH`) and a locked one (the
 * Credentials Lock broker on the same listener and bearer, `CINNA_CREDENTIALS_URL`).
 */

const run = promisify(execFile)
const READER = 'resources/cinna-agent-kit/templates/agent/scripts/cinna_credentials.py'
const SLOT = 'https://erp.example.com'
const AGENT = 'folder:plugin-agent'

describe('an oauth2_app plugin slot’s token through the kit reader', () => {
  let folder: string, server: CredentialTokenServer, origin: string, bearer: string
  const issue = vi.fn()
  const now = Math.floor(Date.now() / 1000)
  // A delivered token with 60 s left: below `min_ttl=300`, so the reader asks Cinna.
  const entry = { id: 'cred-erp-1', name: 'ERP (Marc)', type: 'oauth2_app', notes: null, service_uri: SLOT, is_placeholder: false,
    credential_data: { access_token: 'stale-erp-token', token_type: 'Bearer', expires_at: now + 60, api_base_url: SLOT } }

  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), 'cinna-oauth-app-token-'))
    mkdirSync(join(folder, 'scripts')); mkdirSync(join(folder, 'credentials'))
    copyFileSync(READER, join(folder, 'scripts', 'cinna_credentials.py'))
    issue.mockReset()
    issue.mockResolvedValue({ status: 200, body: { access_token: 'fresh-erp-token', token_type: 'Bearer', expires_at: now + 3600, refreshed: true } })
    server = createCredentialTokenServer({ live: (id) => id === AGENT, issue })
    origin = await server.start()
    bearer = server.bearer(AGENT)
  })
  afterEach(async () => {
    await server.close()
    rmSync(folder, { recursive: true, force: true })
  })

  /** `access_token(SLOT, min_ttl=300)` in an isolated Python, with only the given credential variables. */
  async function accessToken(env: Record<string, string>): Promise<string> {
    return reader(env, `from cinna_credentials import access_token
print(access_token(${JSON.stringify(SLOT)}, min_ttl=300))`)
  }

  async function reader(env: Record<string, string>, body: string): Promise<string> {
    const code = `import os, sys; sys.path.insert(0, ${JSON.stringify(join(folder, 'scripts'))})
${body}`
    const { stdout } = await run('python3', ['-I', '-B', '-c', code], { cwd: folder, env: { PATH: process.env.PATH ?? '', HOME: folder, ...env } })
    return stdout.trim()
  }

  /**
   * Claude Code's API Token scrub: every `CINNA_CREDENTIALS_*` gone, only `CINNA_SLOTS_*` left. The delivered file
   * sits outside `credentials/`, so the reader's default path cannot stand in for the variable.
   */
  describe('with the CINNA_CREDENTIALS_* names scrubbed', () => {
    function delivered(): Record<string, string> {
      mkdirSync(join(folder, 'delivered'))
      const path = join(folder, 'delivered', 'credentials.json')
      writeFileSync(path, JSON.stringify([entry]))
      return { CINNA_SLOTS_FILE: path, CINNA_SLOTS_REFRESH_URL: `${origin}/credentials`, CINNA_SLOTS_BEARER: bearer }
    }
    /** Reads `body` after printing the credential variables the child really has. */
    async function scrubbed(env: Record<string, string>, body: string): Promise<{ legacy: string[]; slots: string[]; out: string }> {
      const printed = await reader(env, `print(",".join(sorted(k for k in os.environ if k.startswith("CINNA_CREDENTIALS_"))))
print(",".join(sorted(k for k in os.environ if k.startswith("CINNA_SLOTS_"))))
${body}`)
      // `reader` trims, so an empty first line is gone: read from the end.
      const lines = printed.split('\n')
      const out = lines.pop() ?? ''
      const slots = (lines.pop() ?? '').split(',').filter(Boolean)
      return { legacy: (lines.pop() ?? '').split(',').filter(Boolean), slots, out }
    }
    const readFile = `from cinna_credentials import require_credential
print(require_credential(${JSON.stringify(SLOT)}, "access_token"))`
    const refresh = `from cinna_credentials import access_token
print(access_token(${JSON.stringify(SLOT)}, min_ttl=300))`

    it('reads the delivered file through CINNA_SLOTS_FILE', async () => {
      const got = await scrubbed(delivered(), readFile)
      expect(got).toEqual({ legacy: [], slots: ['CINNA_SLOTS_BEARER', 'CINNA_SLOTS_FILE', 'CINNA_SLOTS_REFRESH_URL'], out: 'stale-erp-token' })
    })

    it('refreshes through CINNA_SLOTS_REFRESH_URL with CINNA_SLOTS_BEARER', async () => {
      const got = await scrubbed(delivered(), refresh)
      expect(got.legacy).toEqual([])
      expect(got.out).toBe('fresh-erp-token')
      expect(issue).toHaveBeenCalledWith({ agentId: AGENT, credentialId: 'cred-erp-1', minTtl: 300, knownExpiresAt: now + 60, signal: expect.any(AbortSignal) })
    })

    it('finds nothing once the CINNA_SLOTS_* names are gone too', async () => {
      delivered()
      for (const body of [readFile, refresh]) {
        await expect(reader({}, body)).rejects.toMatchObject({ stderr: expect.stringContaining('Credential') })
      }
      expect(issue).not.toHaveBeenCalled()
    })
  })

  it('posts {min_ttl, known_expires_at} to /credentials/<id>/access-token with the agent’s bearer, and returns the fresh token', async () => {
    const path = join(folder, 'credentials', 'credentials.json')
    writeFileSync(path, JSON.stringify([entry]))
    const token = await accessToken({ CINNA_CREDENTIALS_PATH: path, CINNA_CREDENTIALS_TOKEN_URL: `${origin}/credentials`, CINNA_CREDENTIALS_TOKEN: bearer })
    expect(token).toBe('fresh-erp-token')
    // The server parsed the path's id and matched the bearer to the agent: the handler saw exactly the reader's request.
    expect(issue).toHaveBeenCalledTimes(1)
    expect(issue).toHaveBeenCalledWith({ agentId: AGENT, credentialId: 'cred-erp-1', minTtl: 300, knownExpiresAt: now + 60, signal: expect.any(AbortSignal) })
  })

  it('takes the same route and bearer for a locked agent, whose entries come from the broker', async () => {
    const all = vi.fn(async () => ({ status: 200, body: { credentials: [entry] } }))
    server.route('/credentials/all', all)
    const token = await accessToken({ CINNA_CREDENTIALS_URL: `${origin}/credentials/all`, CINNA_CREDENTIALS_TOKEN_URL: `${origin}/credentials`, CINNA_CREDENTIALS_TOKEN: bearer,
      CINNA_CREDENTIALS_SCRATCH: join(folder, 'scratch') })
    expect(token).toBe('fresh-erp-token')
    expect(all).toHaveBeenCalledWith(AGENT, {}, expect.any(AbortSignal))
    expect(issue).toHaveBeenCalledWith({ agentId: AGENT, credentialId: 'cred-erp-1', minTtl: 300, knownExpiresAt: now + 60, signal: expect.any(AbortSignal) })
  })

  it('refuses a wrong bearer as the reader expects (unauthorized), never reaching the handler', async () => {
    const path = join(folder, 'credentials', 'credentials.json')
    writeFileSync(path, JSON.stringify([entry]))
    const failed = await accessToken({ CINNA_CREDENTIALS_PATH: path, CINNA_CREDENTIALS_TOKEN_URL: `${origin}/credentials`, CINNA_CREDENTIALS_TOKEN: `${bearer}x` })
      .catch((error: { stderr?: string }) => error.stderr ?? '')
    expect(failed).toContain('unauthorized')
    expect(issue).not.toHaveBeenCalled()
  })
})
