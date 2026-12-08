import { createHash, randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { test, expect, makeSandbox } from '../fixtures/app'
import { liveCinnaConfig, preflight, signIn, type LiveCinnaConfig } from '../fixtures/liveCinna'
import { PersonApp, syncCredentials, type SharingPerson, type TeamFixtureBase } from '../fixtures/liveTeamSharing'

/**
 * Credentials Lock round 2, W9: a cloud **Secret file** (`file`) credential made
 * on a **real** local cinna-core reaches the desktop and is served to a kit
 * agent, unlocked (as files) and locked (through the broker). No model, no
 * engine turn: every read is a `/run:` command through the kit reader.
 *
 * ```
 * npx electron-vite build
 * set -a; source <file holding the local admin credentials>; set +a
 * CINNA_E2E_INTEGRATION=1 CINNA_E2E_SERVER_URL=http://localhost:8000 \
 *   CINNA_E2E_EMAIL="$CINNA_LOCAL_ADMIN_EMAIL" CINNA_E2E_PASSWORD="$CINNA_LOCAL_ADMIN_PASSWORD" \
 *   npx playwright test -c e2e/playwright.config.ts e2e/specs/cinna-integration-credential-files.spec.ts
 * ```
 * Skips unless `CINNA_E2E_INTEGRATION=1` and all three `CINNA_E2E_*` are set.
 * Core must have the `file` type (82284ed8 and its migration).
 *
 * ## The account
 *
 * The `CINNA_E2E_*` login must be a **superuser** and is used only to create a
 * throwaway user (`e2e-w9-<time>-<hex>@example.com`, `E2E fixture w9 (delete
 * me)`) and to delete exactly that id afterwards. The two `file` credentials are
 * the throwaway's own (`E2E w9 <tag> notes` / `… blob`, notes `e2e-w9 fixture
 * (delete me)`); `afterAll` deletes them by the ids this run created, then the
 * user, and checks each GET answers 404.
 *
 * ## What it proves
 *
 * - Core's `file` credentials (`allow_local_use`, `service_uri` `w9-notes` /
 *   `w9-blob`) come down in the desktop's sync and attach to a kit agent's
 *   declared `file` slots (same `service_uri`, `filename` `notes.txt` /
 *   `blob.bin`) through the option Finish setup offers. Matched by
 *   `service_uri`, not by `filename`: core's `/external/credentials` list
 *   carries no file facts and the desktop learns a record's filename only from
 *   its first delivery, which needs an attachment, so a cloud record never
 *   attached is offered for no `filename`-only slot.
 * - Unlocked: `credentials/<id>/<filename>` holds the exact bytes, mode 0600,
 *   beside Cinna's own `.gitignore`; the `credentials.json` entry names the
 *   desktop `file_path` (`credentials/<id>/<filename>`, never core's
 *   `credentials/files/…`) and holds no content; `/run:file-check` reads both by
 *   filename through `credential_file_path` and `credential_file_bytes` and
 *   prints their SHA-256 prefixes, from the files on disk.
 * - Locked (Security → the switch; presence is `CINNA_CREDLOCK_FAKE=1`,
 *   `approve`): no `credentials.json`, no `<id>/` folder, nothing but an
 *   inventory under `<userData>/agent-credentials/`; the same command prompts
 *   once (`<agent> wants to use E2E w9 <tag> notes and 1 more`), prints the same hashes from scratch copies, and the scratch dir is
 *   empty afterwards.
 * - A content update on core (`PUT /credentials/{id}`), then a sync, reaches the
 *   locked agent: the next run prints the new hash.
 *
 * ## What it does not
 *
 * Core's own env rendering, a shared (another user's) file credential, the web
 * upload form, a real Touch ID sheet, bare agents, the auto-attach path.
 *
 * Desktop tokens travel through `electronApp.evaluate`, so traces are off.
 */

test.use({ trace: 'off', screenshot: 'off', video: 'off' })

const config = liveCinnaConfig()
const ENABLED = process.env.CINNA_E2E_INTEGRATION === '1' && config !== null

const TAG = `${Date.now()}-${randomBytes(3).toString('hex')}`
const AGENT = `W9 Files ${TAG.slice(-6)}`
const NOTES_FILE = 'notes.txt'
const BLOB_FILE = 'blob.bin'
const NOTES_V1 = Buffer.from(`w9 notes v1 ${TAG}\nsecond line\n`)
const NOTES_V2 = Buffer.from(`w9 notes v2 ${TAG}\nrotated on core\n`)
const BLOB = Buffer.concat([Buffer.from([0x00, 0xff, 0x10, 0x80]), randomBytes(60)])
const MARKER = 'e2e-w9 fixture (delete me)'
const SWITCH = 'Lock this agent’s credentials'
/** One prompt for the agent's whole read, naming the first credential. */
const REASON = `${AGENT} wants to use E2E w9 ${TAG} notes and 1 more`

const sha = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex').slice(0, 12)

/** Both files by filename, path and bytes; hashes only (command output is redacted). */
const FILE_CHECK = `import hashlib
import os
import sys

from cinna_credentials import CredentialError, credential_file_bytes, credential_file_path

out = []
scratch = os.environ.get("CINNA_CREDENTIALS_SCRATCH", "")
inside = []
for name in ("${NOTES_FILE}", "${BLOB_FILE}"):
    try:
        path = credential_file_path(name)
        data = credential_file_bytes(name)
    except CredentialError as error:
        print(f"file-check: {type(error).__name__}: {error}")
        sys.exit(3)
    with open(path, "rb") as handle:
        from_path = hashlib.sha256(handle.read()).hexdigest()[:12]
    out.append(f"{name}={from_path}/{hashlib.sha256(data).hexdigest()[:12]}")
    inside.append(bool(scratch) and os.path.realpath(path).startswith(os.path.realpath(scratch) + os.sep))
    print(f"file-check-at: {path}")
print("file-check: " + " ".join(out) + f" scratch={all(inside)}")
`

const CLI_COMMANDS = `commands:
  - name: file-check
    description: Read both secret files and print their hashes.
    command: python scripts/file_check.py
`

function line(notes: Buffer, scratch: boolean): string {
  return `file-check: ${NOTES_FILE}=${sha(notes)}/${sha(notes)} ${BLOB_FILE}=${sha(BLOB)}/${sha(BLOB)} scratch=${scratch ? 'True' : 'False'}`
}

function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)))
    .sort()
}

async function api(token: string, path: string, init: { method?: string; body?: unknown } = {}): Promise<{ status: number; body: any }> {
  const live = config as LiveCinnaConfig
  const response = await fetch(`${live.serverUrl}/api/v1${path}`, {
    method: init.method ?? 'GET',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: init.body === undefined ? undefined : JSON.stringify(init.body)
  })
  return { status: response.status, body: await response.json().catch(() => null) }
}

let user: (SharingPerson & { password: string }) | null = null
/** Exactly the credential ids this run created on core, and nothing else. */
const created: { notes?: string; blob?: string } = {}

test.describe('W9 cloud Secret files on a kit agent (real cinna-core)', () => {
  test.skip(!ENABLED, 'set CINNA_E2E_INTEGRATION=1 and CINNA_E2E_SERVER_URL / _EMAIL / _PASSWORD (a superuser on a local cinna-core)')

  test.beforeAll(async () => {
    const live = config as LiveCinnaConfig
    const ready = await preflight(live)
    if (!ready.ok) throw new Error(`live cinna-core not usable: ${ready.reason}`)
    const admin = await signIn(live)
    const email = `e2e-w9-${TAG}@example.com`
    const password = `${randomBytes(18).toString('base64url')}Aa1!`
    const made = await api(admin, '/users/', {
      method: 'POST',
      body: { email, password, full_name: 'E2E fixture w9 (delete me)', is_active: true, is_superuser: false }
    })
    if (made.status !== 200) throw new Error(`could not create the throwaway user: HTTP ${made.status} ${JSON.stringify(made.body?.detail ?? '')}`)
    const token = await signIn({ ...live, email, password })
    user = { id: made.body.id, email, name: 'E2E fixture w9 (delete me)', token, password }
    for (const [key, filename, bytes, mime] of [
      ['notes', NOTES_FILE, NOTES_V1, 'text/plain'],
      ['blob', BLOB_FILE, BLOB, 'application/octet-stream']
    ] as const) {
      const res = await api(token, '/credentials/', {
        method: 'POST',
        body: {
          name: `E2E w9 ${TAG} ${key}`,
          type: 'file',
          service_uri: `w9-${key}`,
          notes: MARKER,
          allow_local_use: true,
          credential_data: { filename, content_base64: bytes.toString('base64'), mime_type: mime }
        }
      })
      if (res.status !== 200) throw new Error(`could not create the ${key} file credential: HTTP ${res.status} ${JSON.stringify(res.body?.detail ?? '')}`)
      created[key] = res.body.id
    }
  })

  test.afterAll(async () => {
    if (!user) return
    const live = config as LiveCinnaConfig
    const results: string[] = []
    const token = await signIn({ ...live, email: user.email, password: user.password })
    for (const key of ['notes', 'blob'] as const) {
      const id = created[key]
      if (!id) continue
      const del = await api(token, `/credentials/${id}`, { method: 'DELETE' })
      const after = await api(token, `/credentials/${id}`)
      results.push(`${key}: DELETE ${del.status}, GET ${after.status}`)
    }
    const admin = await signIn(live)
    const del = await api(admin, `/users/${user.id}`, { method: 'DELETE' })
    const after = await api(admin, `/users/${user.id}`)
    results.push(`user: DELETE ${del.status}, GET ${after.status}`)
    console.log(`w9 cleanup (by exact id): ${results.join('; ')}`)
    user = null
    expect(results).toEqual([
      ...(['notes', 'blob'] as const).filter((k) => created[k]).map((k) => `${k}: DELETE 200, GET 404`),
      'user: DELETE 200, GET 404'
    ])
  })

  test('W9 a cloud file credential is served as files unlocked, through the broker locked, and a core update arrives', async ({}, testInfo) => {
    test.setTimeout(6 * 60_000)
    const person = user as SharingPerson & { password: string }
    const fixture: TeamFixtureBase = {
      server: (config as LiveCinnaConfig).serverUrl,
      tag: TAG,
      admin: { id: '', token: '' },
      people: { a: person, b: person, c: person }
    }
    const app = new PersonApp('a', person, makeSandbox(), fixture, { CINNA_CREDLOCK_FAKE: '1' })
    let finished = false
    const prompts = (): string[] => {
      const path = join(app.sandbox.userData, 'credlock-fake-prompts.jsonl')
      if (!existsSync(path)) return []
      return readFileSync(path, 'utf8').split('\n').filter(Boolean).map((l) => (JSON.parse(l) as { reason: string }).reason)
    }
    const shown = () => app.page.locator('.chat-transition > :not(.chat-transition-snapshot)')
    const openAgentTab = async (tab: RegExp | string): Promise<void> => {
      await app.page.getByRole('button', { name: 'Agents', exact: true }).click()
      await app.page.getByRole('button', { name: new RegExp(`^${AGENT}( Credentials unlocked)?$`) }).click()
      await expect(app.page.getByRole('heading', { level: 1 })).toHaveText(AGENT)
      await app.page.getByRole('button', { name: 'Settings', exact: true }).click()
      await app.page.getByRole('tablist', { name: 'Agent details', exact: true })
        .getByRole('tab', typeof tab === 'string' ? { name: tab, exact: true } : { name: tab }).click()
    }
    /** Commands → Run on `/run:file-check`; the shown chat's output once it has `expected`. */
    const runFileCheck = async (expected: string): Promise<string[]> => {
      const chats = async () => (await app.page.evaluate(() => window.api.chat.list())).length
      const before = await chats()
      await openAgentTab(/^Commands/)
      await app.page.getByRole('listitem').filter({ hasText: '/run:file-check' }).getByRole('button', { name: 'Run /run:file-check', exact: true }).click()
      await expect.poll(chats, { message: 'Run opens a new chat' }).toBe(before + 1)
      const output = shown().locator('pre code')
      await expect(output).toContainText(expected, { timeout: 90_000 })
      const text = (await output.allTextContents()).join('\n')
      return [...text.matchAll(/file-check-at: (\S+)/g)].map((m) => m[1])
    }
    let agent = { id: '', path: '' }
    try {
      await test.step('a signed-in desktop, a kit agent declaring two file slots, both cloud files attached', async () => {
        await app.setUp()
        await app.page.evaluate(() => window.api.settings.set('autoChatTitles', false))
        const rootId = await app.rootId()
        const made = await app.page.evaluate(async (input) => {
          const a = await window.api.localAgents.create(input)
          const done = await window.api.localAgents.markGuidedBuildDone(a.id)
          if (!done.ok) throw new Error(done.message)
          return { id: a.id, path: a.path }
        }, { rootId, name: AGENT, description: 'Reads two secret files.' })
        agent = made
        const manifestPath = join(made.path, 'cinna-agent.json')
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
        manifest.credentials = [
          // By service_uri: core's list carries no file facts, so a never-delivered record
          // cannot meet the `filename` tier (see the header).
          { name: 'Notes file', type: 'file', service_uri: 'w9-notes', filename: NOTES_FILE, description: 'A text file.' },
          { name: 'Blob file', type: 'file', service_uri: 'w9-blob', filename: BLOB_FILE, description: 'A binary file.' }
        ]
        writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
        writeFileSync(join(made.path, 'scripts', 'file_check.py'), FILE_CHECK)
        writeFileSync(join(made.path, 'docs', 'CLI_COMMANDS.yaml'), CLI_COMMANDS)
        // Seeded agents reach the agent page's command list after a restart.
        await app.relaunch()
        await syncCredentials(app)
        const attached = await app.page.evaluate(async ({ id, refs }) => {
          const setup = await window.api.serviceCredentials.setupState(id)
          if (!setup.ok) return [setup.message]
          const out: string[] = []
          for (const [slot, ref] of refs) {
            const option = setup.value.slots.find((s) => s.name === slot)?.options.find((o) => o.ref === ref)
            if (!option) {
              out.push(`no option for ${slot}: ${JSON.stringify(setup.value.slots.map((s) => [s.name, s.state, s.options.map((o) => o.ref)]))}`)
              continue
            }
            const result = await window.api.serviceCredentials.attach(id, option.group, option.ref)
            out.push(result.ok ? 'ok' : result.message)
          }
          return out
        }, { id: made.id, refs: [['Notes file', created.notes!], ['Blob file', created.blob!]] as [string, string][] })
        expect(attached).toEqual(['ok', 'ok'])
      })

      let ids: Record<string, string> = {}
      await test.step('unlocked: the files on disk, 0600, Cinna’s .gitignore, the desktop file_path and no content', async () => {
        const json = join(agent.path, 'credentials', 'credentials.json')
        await expect.poll(() => existsSync(json), { message: 'credentials.json is generated' }).toBe(true)
        const raw = readFileSync(json, 'utf8')
        const entries = (JSON.parse(raw) as Array<{ id: string; type: string; credential_data: Record<string, unknown> }>).filter((e) => e.type === 'file')
        expect(entries.map((e) => e.credential_data.filename).sort()).toEqual([BLOB_FILE, NOTES_FILE])
        for (const entry of entries) {
          const filename = String(entry.credential_data.filename)
          ids[filename] = entry.id
          expect(entry.credential_data.file_path).toBe(`credentials/${entry.id}/${filename}`)
          expect(Object.keys(entry.credential_data)).not.toContain('content_base64')
          const path = join(agent.path, 'credentials', entry.id, filename)
          expect(readFileSync(path).equals(filename === NOTES_FILE ? NOTES_V1 : BLOB), `${filename} holds the exact bytes`).toBe(true)
          expect((statSync(path).mode & 0o777).toString(8)).toBe('600')
          expect(readFileSync(join(agent.path, 'credentials', entry.id, '.gitignore'), 'utf8'))
            .toBe('# Managed by Cinna Desktop: this folder holds a secret file and is never committed.\n*\n')
        }
        expect(raw).not.toContain('credentials/files/')
        expect(raw).not.toContain(NOTES_V1.toString('base64'))
        expect(raw).not.toContain(BLOB.toString('base64'))
        expect(raw).not.toContain(`w9 notes v1 ${TAG}`)
      })

      await test.step('unlocked: /run:file-check reads both files from disk and prints their hashes', async () => {
        const at = await runFileCheck(line(NOTES_V1, false))
        expect(at).toEqual([
          join(realpathSync(agent.path), 'credentials', ids[NOTES_FILE], NOTES_FILE),
          join(realpathSync(agent.path), 'credentials', ids[BLOB_FILE], BLOB_FILE)
        ])
        expect(prompts()).toEqual([])
      })

      const lockedDisk = (): void => {
        const leftovers = filesUnder(join(agent.path, 'credentials')).filter((n) => n === 'credentials.json' || n.includes('/'))
        expect(leftovers, 'no generated credential file under credentials/').toEqual([])
        expect(filesUnder(join(app.sandbox.userData, 'agent-credentials')).filter((n) => !n.endsWith('inventory.json')), 'nothing but an inventory in the store').toEqual([])
        expect(filesUnder(join(app.sandbox.userData, 'credentials-scratch')), 'no scratch file').toEqual([])
      }

      await test.step('Security: the lock goes on and the files go', async () => {
        await openAgentTab('Security')
        const section = app.page.locator('section').filter({ has: app.page.getByRole('heading', { level: 2, name: 'Credentials Lock', exact: true }) })
        const toggle = section.getByRole('switch', { name: SWITCH, exact: true })
        await expect(toggle).toHaveAttribute('aria-checked', 'false')
        await toggle.click()
        await expect(toggle).toHaveAttribute('aria-checked', 'true')
        await expect(section.locator('[data-credentials-lock-state]')).toHaveText('Locked')
        await expect.poll(() => existsSync(join(agent.path, 'credentials', 'credentials.json')), { message: 'the file goes' }).toBe(false)
        await expect.poll(() => existsSync(join(agent.path, 'credentials', ids[NOTES_FILE])), { message: 'the notes folder goes' }).toBe(false)
        await expect.poll(() => existsSync(join(agent.path, 'credentials', ids[BLOB_FILE])), { message: 'the blob folder goes' }).toBe(false)
        lockedDisk()
        expect(prompts(), 'turning it on takes no prompt').toEqual([])
      })

      await test.step('locked: the same command prompts once and reads both through the broker, scratch gone after', async () => {
        writeFileSync(join(app.sandbox.userData, 'credlock-fake.json'), JSON.stringify({ answer: 'approve' }))
        const at = await runFileCheck(line(NOTES_V1, true))
        expect(at).toHaveLength(2)
        for (const path of at) expect(existsSync(path), `scratch copy ${relative(app.sandbox.userData, path)} removed at exit`).toBe(false)
        expect(prompts()).toEqual([REASON])
        lockedDisk()
      })

      await test.step('core updates the notes content; after a sync the locked agent reads the new hash', async () => {
        const res = await api(person.token, `/credentials/${created.notes}`, {
          method: 'PUT',
          body: { credential_data: { filename: NOTES_FILE, content_base64: NOTES_V2.toString('base64'), mime_type: 'text/plain' } }
        })
        expect(res.status, JSON.stringify(res.body?.detail ?? '')).toBe(200)
        await syncCredentials(app)
        await runFileCheck(line(NOTES_V2, true))
        expect(prompts(), 'still unlocked from the read before: no second prompt').toEqual([REASON])
        lockedDisk()
      })
      finished = true
    } finally {
      const failed = !finished
      if (failed) {
        try {
            writeFileSync(testInfo.outputPath('screen.yaml'), await app.page.locator('body').ariaSnapshot())
          await app.page.screenshot({ path: testInfo.outputPath('screen.png') })
        } catch {
          // the app may be gone already
        }
      }
      await app.close().catch(() => {})
      if (failed) testInfo.annotations.push({ type: 'sandbox', description: app.sandbox.root })
      else {
        try {
          execFileSync('chmod', ['-R', 'u+w', app.sandbox.root], { stdio: 'ignore' })
        } catch {
          // nothing read-only
        }
        rmSync(app.sandbox.root, { recursive: true, force: true })
      }
    }
  })
})
