import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { answerAgentsFolder, expect, test, type CinnaApp } from '../fixtures/app'
import { addAgentRoot, createFolderAgent } from '../fixtures/seed'
import { fakeSkill, sha256, skillArchive, skillItem, type FakeSkill } from '../fixtures/fakeCatalogSkills'

/**
 * Authorize a missing Google OAuth slot where the gap is shown — the composer's
 * credential row and the Finish setup dialog — against a fake Core on
 * loopback (no browser, no Google, no model).
 *
 * The fake brokers `POST /external/credentials/oauth` as Core does since
 * slot-targeted Authorize: it keeps the body's `service_uri` on the record,
 * answers it back, and reuses the caller's pending record of the same type
 * **and** Service URI. The test plays Google's consent by flipping a record to
 * `ready`, and plays Core's end page by handing main `cinna://oauth-done`
 * through its own `second-instance` listener (the event a link click raises
 * while the app runs; Playwright cannot raise `open-url`).
 *
 * `shell.openExternal` is replaced in main before any click, so the consent
 * URL is recorded and no browser opens.
 *
 * For a skill slot the same fake also serves the catalog listing and a skill's
 * revision archive, so a real `catalogSkills.add` pins the skill and raises the
 * composer's skill prompt the way Add to agent does. Reconnect is
 * `POST /external/credentials/<id>/oauth/authorize`, recorded per id with its raw
 * body. An `oauth2_app` record with no application (listed `oauth_app_id: null`)
 * is refused 422 `oauth_app_required` without `oauth_app_id`, and keeps the one sent.
 *
 * Not covered: the skill prompt after a team library Get (D5). A Get clones the
 * agent over git from Core, and no scripted spec has a git smart-HTTP remote fake;
 * the settle after a Get is unit-tested (`catalogSkillService.test.ts`,
 * `sharingService.test.ts`) and the clone is exercised only by the live specs.
 */

const GOOGLE_NAMES: Record<string, string> = {
  gmail_oauth: 'Gmail', gmail_oauth_readonly: 'Gmail (read-only)', gdrive_oauth: 'Google Drive', gdrive_oauth_readonly: 'Google Drive (read-only)',
  gcalendar_oauth: 'Google Calendar', gcalendar_oauth_readonly: 'Google Calendar (read-only)', gmeet_oauth: 'Google Meet', gmeet_oauth_readonly: 'Google Meet (read-only)', gtasks_oauth: 'Google Tasks'
}

/** A Google OAuth record on the fake Core: `pending_authorization` until the test plays the consent. */
interface FakeGoogle {
  id: string; type: string; name: string; serviceUri: string | null
  oauthStatus: 'pending_authorization' | 'reauth_required' | 'app_disabled' | 'ready'; revision: string; grantedUserEmail: string | null; accessToken: string
  /** `oauth2_app` only: the OAuth Application the record is bound to; absent: none yet. */
  appId?: string
  /** `oauth2_app` only: the signed-in user's name, as the list answers it once ready. */
  userName?: string
}

/** An admin-registered OAuth Application on the fake Core (`GET /oauth-apps` lists these). */
interface FakeApp { id: string; name: string; description: string | null }

/** Lists, materializes and creates Google OAuth records the way Core's `/external/credentials` does. */
async function startFakeGoogleCore(options: { records?: FakeGoogle[]; skills?: FakeSkill[]; apps?: FakeApp[] } = {}) {
  const { createServer } = await import('node:http')
  const google: FakeGoogle[] = [...(options.records ?? [])]
  const skills = options.skills ?? []
  const apps = options.apps ?? []
  const seen = { list: 0, oauthCreate: [] as unknown[], reauthorize: [] as string[], reauthorizeBodies: [] as string[] }
  let base = ''
  let seq = 0
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    const json = (status: number, body: unknown): void => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
    const readBody = (then: (body: Record<string, unknown>) => void): void => {
      let raw = ''
      req.on('data', (c) => { raw += c })
      req.on('end', () => then(JSON.parse(raw || '{}') as Record<string, unknown>))
    }
    if (req.method === 'GET' && url.pathname === '/api/v1/external/credentials') {
      seen.list++
      return json(200, { items: google.map((g) => ({
        id: g.id, name: g.name, type: g.type, notes: null, service_uri: g.serviceUri, status: g.oauthStatus === 'ready' ? 'complete' : 'incomplete', is_placeholder: g.type === 'oauth2_app' && !g.appId,
        ...(g.type === 'oauth2_app' ? { oauth_app_id: g.appId ?? null, oauth_app_name: apps.find((a) => a.id === g.appId)?.name ?? null, granted_user_name: g.oauthStatus === 'ready' ? g.userName ?? 'Olga Odoo' : null } : {}),
        relation: 'owned', category: 'mine', owner_email: null, local_use_allowed: true, revision: g.revision, key_status: null, expires_at: null, agent_api: null,
        oauth_status: g.oauthStatus, granted_user_email: g.oauthStatus === 'ready' ? g.grantedUserEmail : null
      })) })
    }
    if (req.method === 'GET' && url.pathname === '/api/v1/oauth-apps') {
      return json(200, { data: apps.map((a) => ({ id: a.id, name: a.name, description: a.description, api_base_url: null })), count: apps.length })
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/external/credentials/oauth') {
      return readBody((body) => {
        seen.oauthCreate.push(body)
        const type = typeof body.type === 'string' ? body.type : ''
        const serviceUri = typeof body.service_uri === 'string' ? body.service_uri : null
        if (type === 'oauth2_app') {
          const app = apps.find((a) => a.id === body.oauth_app_id)
          if (!app) return json(422, { detail: { code: 'oauth_app_not_found', message: 'No such OAuth application.' } })
          let r = google.find((x) => x.type === type && x.appId === app.id && x.serviceUri === serviceUri && x.oauthStatus === 'pending_authorization')
          if (!r) {
            seq++
            r = { id: `9e0f1a2b-0000-4000-8000-0000000001${String(seq).padStart(2, '0')}`, type, name: app.name, serviceUri, appId: app.id, oauthStatus: 'pending_authorization', revision: 'a-rev-1', grantedUserEmail: null, accessToken: `odoo-fake-access-${seq}-token` }
            google.push(r)
          }
          return json(201, { credential_id: r.id, authorization_url: `${base}/fake-google/consent?credential=${r.id}`, expires_at: Math.floor(Date.now() / 1000) + 600, service_uri: r.serviceUri })
        }
        if (!GOOGLE_NAMES[type]) return json(422, { detail: { code: 'unsupported_type', message: 'Not a Google OAuth type.' } })
        let g = google.find((x) => x.type === type && x.serviceUri === serviceUri && x.oauthStatus === 'pending_authorization')
        if (!g) {
          seq++
          g = { id: `9e0f1a2b-0000-4000-8000-0000000000${String(seq).padStart(2, '0')}`, type, name: GOOGLE_NAMES[type], serviceUri, oauthStatus: 'pending_authorization', revision: 'g-rev-1', grantedUserEmail: null, accessToken: `ya29.fake-slot-access-${seq}-token` }
          google.push(g)
        }
        json(201, { credential_id: g.id, authorization_url: `${base}/fake-google/consent?credential=${g.id}`, expires_at: Math.floor(Date.now() / 1000) + 600, service_uri: g.serviceUri })
      })
    }
    const reauthorize = /^\/api\/v1\/external\/credentials\/([0-9a-f-]{36})\/oauth\/authorize$/.exec(url.pathname)
    if (req.method === 'POST' && reauthorize) {
      let raw = ''
      req.on('data', (c) => { raw += c })
      return void req.on('end', () => {
        seen.reauthorize.push(reauthorize[1])
        seen.reauthorizeBodies.push(raw)
        const g = google.find((x) => x.id === reauthorize[1])
        if (!g) return json(404, { detail: { code: 'not_found', message: 'No such credential.' } })
        if (g.type === 'oauth2_app' && !g.appId) {
          const sent = (JSON.parse(raw || '{}') as { oauth_app_id?: string }).oauth_app_id
          if (!sent) return json(422, { detail: { code: 'oauth_app_required', message: 'Choose an OAuth application first.' } })
          if (!apps.some((a) => a.id === sent)) return json(422, { detail: { code: 'oauth_app_not_found', message: 'No such OAuth application.' } })
          g.appId = sent
        }
        json(200, { credential_id: g.id, authorization_url: `${base}/fake-google/consent?credential=${g.id}`, expires_at: Math.floor(Date.now() / 1000) + 600, service_uri: g.serviceUri })
      })
    }
    if (req.method === 'GET' && url.pathname === '/.well-known/cinna-desktop') {
      return json(200, { authorization_endpoint: `${base}/oauth/authorize`, token_endpoint: `${base}/oauth/token`, userinfo_endpoint: `${base}/oauth/userinfo`, instance_name: 'Slot fixture' })
    }
    if (req.method === 'GET' && url.pathname === '/api/v1/catalog/items') {
      return json(200, { data: skills.map(skillItem), count: skills.length })
    }
    const download = /^\/api\/v1\/skills\/packages\/([0-9a-f-]{36})\/revisions\/(\d+)\/download$/.exec(url.pathname)
    if (req.method === 'GET' && download) {
      const revision = skills.find((k) => k.uuid === download[1])?.revisions.find((r) => r.number === Number(download[2]))
      if (!revision) return json(404, { detail: 'Not found' })
      res.writeHead(200, { 'content-type': 'application/gzip', 'x-content-sha256': sha256(revision.bytes) })
      return res.end(revision.bytes)
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/external/credentials/materialize') {
      return readBody((body) => {
        const ids = (body.credential_ids as string[] | undefined) ?? []
        const items: unknown[] = [], refused: unknown[] = []
        for (const id of ids) {
          const g = google.find((x) => x.id === id)
          if (!g) refused.push({ id, reason: 'not_found' })
          else if (g.oauthStatus === 'app_disabled') refused.push({ id, reason: 'oauth_app_disabled' })
          else if (g.oauthStatus !== 'ready') refused.push({ id, reason: 'pending_authorization' })
          else items.push({ id, revision: g.revision, service_account_file: null, ssh_key: null, entry: {
            id: g.id, name: g.name, type: g.type, notes: null, service_uri: g.serviceUri, is_placeholder: false,
            credential_data: { access_token: g.accessToken, token_type: 'Bearer', expires_at: Math.floor(Date.now() / 1000) + 3600, scope: 'https://www.googleapis.com/auth/gmail.readonly', granted_user_email: g.grantedUserEmail,
              ...(g.appId ? { granted_user_name: 'Olga Odoo', oauth_app_name: apps.find((a) => a.id === g.appId)?.name, api_base_url: null, agent_params: {}, identity: {} } : {}) }
          } })
        }
        json(200, { items, refused, current_user: null, owner_identity: null })
      })
    }
    json(404, { detail: 'Not found' })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  return { url: base, google, seen, close: async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())) } }
}

/** Registers a profile and seals desktop tokens for `serverUrl` into it with the app's own safeStorage, then activates it. */
async function cinnaProfile(cinna: CinnaApp, serverUrl: string, name: string): Promise<string> {
  const created = await cinna.page.evaluate((n) => window.api.auth.register({ accountType: 'local', username: n, displayName: n }), name)
  expect(created.success).toBe(true)
  const id = created.user!.id
  await cinna.electronApp.evaluate(async ({ app, safeStorage }, input) => {
    if (app.getPath('userData') !== input.userData) throw new Error('Not the isolated test profile')
    const token = `e30.${Buffer.from(JSON.stringify({ sub: input.id })).toString('base64url')}.fixture`
    const accessEnc = await safeStorage.encryptStringAsync(token)
    const refreshEnc = await safeStorage.encryptStringAsync('fixture-refresh')
    const req = process.getBuiltinModule('node:module').createRequire(`${app.getAppPath()}/package.json`)
    const Database = req('better-sqlite3') as typeof import('better-sqlite3')
    const db = new Database(`${input.userData}/cinna.db`, { fileMustExist: true })
    try { db.prepare(`UPDATE users SET type='cinna_user', cinna_server_url=?, cinna_client_id=?, cinna_access_token_enc=?, cinna_refresh_token_enc=?, cinna_token_expires_at=? WHERE id=?`).run(input.url, 'slot-fixture', accessEnc, refreshEnc, Date.now() + 3600_000, input.id) }
    finally { db.close() }
  }, { id, url: serverUrl, userData: cinna.sandbox.userData })
  expect((await cinna.page.evaluate((userId) => window.api.auth.login({ userId }), id)).success).toBe(true)
  return id
}

/** Replaces `shell.openExternal` in main: the consent URL is recorded, no browser opens. */
async function recordBrowser(cinna: CinnaApp): Promise<() => Promise<string[]>> {
  await cinna.electronApp.evaluate(({ shell }) => {
    const globals = globalThis as unknown as { __openedUrls?: string[] }
    globals.__openedUrls = []
    shell.openExternal = async (url: string): Promise<void> => { globals.__openedUrls!.push(url) }
  })
  return () => cinna.electronApp.evaluate(() => [...((globalThis as unknown as { __openedUrls?: string[] }).__openedUrls ?? [])])
}

/** What main prints from now on (stdout and stderr), for the deep link's own log line. */
function mainOutput(cinna: CinnaApp): () => string {
  const chunks: string[] = []
  cinna.electronApp.process().stdout?.on('data', (c) => chunks.push(String(c)))
  cinna.electronApp.process().stderr?.on('data', (c) => chunks.push(String(c)))
  return () => chunks.join('').replace(/\x1b\[[0-9;]*m/g, '')
}

/** A link click while the app runs: the OS starts a second copy, which hands its argv to this one. */
async function deliverLink(cinna: CinnaApp, link: string): Promise<void> {
  await cinna.electronApp.evaluate(({ app }, url) => {
    app.emit('second-instance', { preventDefault() {} }, [process.execPath, url], process.cwd(), {})
  }, link)
}

/**
 * A signed-in profile on the fake Core and a folder agent whose manifest declares `slots`, the app
 * restarted so every surface reads both, the browser recorded.
 */
async function arrange(cinna: CinnaApp, coreUrl: string, agentName: string, slots: { name: string; type: string; service_uri: string }[]) {
  await cinna.skipOnboarding()
  const userId = await cinnaProfile(cinna, coreUrl, 'Google owner')
  const root = await addAgentRoot(cinna)
  const agent = await createFolderAgent(cinna, root, agentName)
  const manifestPath = join(agent.path, 'cinna-agent.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  manifest.credentials = slots
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2))
  await cinna.relaunch()
  await cinna.skipOnboarding()
  await cinna.page.evaluate(() => window.api.localAgents.rescan())
  expect((await cinna.page.evaluate(() => window.api.auth.getCurrent()))?.id).toBe(userId)
  const opened = await recordBrowser(cinna)
  await cinna.page.getByRole('button', { name: 'Agents', exact: true }).click()
  await answerAgentsFolder(cinna)
  await cinna.page.getByRole('button', { name: agentName, exact: true }).first().click()
  return { agent, opened, userId }
}

const attachedOf = (cinna: CinnaApp, agentId: string) => cinna.page.evaluate(async (id) => {
  const r = await window.api.serviceCredentials.attachments(id)
  return r.ok ? r.value.map((a) => ({ ref: a.ref, state: a.state })) : r.message
}, agentId)

test('composer Authorize sends the slot’s Service URI, waits for the browser, and cinna://oauth-done attaches the record', async ({ cinna }) => {
  const core = await startFakeGoogleCore()
  try {
    const { agent, opened } = await arrange(cinna, core.url, 'Mail reader', [{ name: 'Gmail', type: 'gmail_oauth_readonly', service_uri: 'gmail' }])
    const page = cinna.page
    const panel = page.getByRole('status', { name: 'Agent status' })
    const row = panel.getByRole('listitem').filter({ has: page.getByRole('button', { name: /^(Authorize|Reopen)$/ }) })

    await test.step('the credential row names the service and offers Authorize', async () => {
      await expect(row).toHaveCount(1)
      await expect(row.getByRole('paragraph')).toHaveText('Gmail (read-only) isn’t connected.')
      await expect(row.getByRole('button', { name: 'Authorize', exact: true })).toBeVisible()
      await expect(panel.getByRole('button', { name: 'Finish setup', exact: true })).toHaveCount(0)
    })

    await test.step('Authorize asks Core for a record with the slot’s Service URI and opens the consent page', async () => {
      await row.getByRole('button', { name: 'Authorize', exact: true }).click()
      await expect(row.getByRole('paragraph')).toHaveText('Finish in your browser.')
      await expect(row.getByRole('button', { name: 'Reopen', exact: true })).toBeVisible()
      expect(core.seen.oauthCreate).toEqual([{ type: 'gmail_oauth_readonly', service_uri: 'gmail' }])
      expect(core.google.map((g) => [g.type, g.serviceUri, g.oauthStatus])).toEqual([['gmail_oauth_readonly', 'gmail', 'pending_authorization']])
      const consent = `${core.url}/fake-google/consent?credential=${core.google[0].id}`
      await expect.poll(opened).toEqual([consent])
      await row.getByRole('button', { name: 'Reopen', exact: true }).click()
      await expect.poll(opened).toEqual([consent, consent])
      const flow = await page.evaluate((id) => window.api.serviceCredentials.oauthFlow(id), agent.id)
      expect(flow.ok && flow.value && { state: flow.value.state, slot: flow.value.slot, credentialId: flow.value.credentialId })
        .toEqual({ state: 'waiting', slot: 'Gmail', credentialId: core.google[0].id })
    })

    await test.step('cinna://oauth-done for that record makes main poll Core now', async () => {
      const output = mainOutput(cinna)
      const before = core.seen.list
      // A scheduled poll already in flight takes the nudge's place; deliver again until main says it polled.
      await expect(async () => {
        await deliverLink(cinna, `cinna://oauth-done?credential_id=${core.google[0].id}`)
        await expect.poll(() => output(), { timeout: 1_000 }).toMatch(/\[deep-link\] Google sign-in handed back/)
        await expect.poll(() => output(), { timeout: 1_000 }).toMatch(/Polled Google connects now: the browser came back \{ count: 1 \}/)
      }).toPass({ timeout: 10_000 })
      // Main logs before its request lands: wait for the list read the nudge started.
      await expect.poll(() => core.seen.list).toBeGreaterThan(before)
      // Still pending on Core: the link changed nothing by itself.
      await expect(row.getByRole('paragraph')).toHaveText('Finish in your browser.')
      expect(await attachedOf(cinna, agent.id)).toEqual([])
    })

    await test.step('consent on Core, then the link: the row goes and the record is attached', async () => {
      Object.assign(core.google[0], { oauthStatus: 'ready', revision: 'g-rev-2', grantedUserEmail: 'owner@gmail.example' })
      await deliverLink(cinna, `cinna://oauth-done?credential_id=${core.google[0].id}`)
      await expect(row).toHaveCount(0, { timeout: 10_000 })
      await expect(panel.getByText('Gmail (read-only) isn’t connected.', { exact: true })).toHaveCount(0)
      expect(await attachedOf(cinna, agent.id)).toEqual([{ ref: core.google[0].id, state: 'ready' }])
      const path = join(agent.path, 'credentials/credentials.json')
      const entryOf = () => existsSync(path)
        ? (JSON.parse(readFileSync(path, 'utf8')) as { id: string; type: string; service_uri: string | null; credential_data: Record<string, unknown> }[]).find((e) => e.id === core.google[0].id)
        : undefined
      await expect.poll(() => entryOf()?.credential_data.access_token).toBe(core.google[0].accessToken)
      expect(entryOf()!.type).toBe('gmail_oauth_readonly')
      expect(entryOf()!.service_uri).toBe('gmail')
    })

    await test.step('the agent’s Credentials tab shows the record attached and ready', async () => {
      await page.getByRole('button', { name: 'Settings', exact: true }).click()
      await page.getByRole('tab', { name: 'Credentials', exact: true }).click()
      const attached = page.getByRole('listitem').filter({ has: page.getByTitle('Gmail (read-only)', { exact: true }) })
      await expect(attached).toHaveCount(1)
      await expect(attached.getByRole('img', { name: 'Ready', exact: true })).toBeVisible()
      await expect(attached.getByRole('button', { name: 'Detach Gmail (read-only)', exact: true })).toBeVisible()
    })
  } finally { await core.close() }
})

test('Finish setup with two Google slots: Authorize on one blocks the other until Cancel', async ({ cinna }) => {
  const core = await startFakeGoogleCore()
  try {
    const name = 'Mail and drive'
    const { opened } = await arrange(cinna, core.url, name, [
      { name: 'Gmail', type: 'gmail_oauth_readonly', service_uri: 'gmail' },
      { name: 'Drive', type: 'gdrive_oauth_readonly', service_uri: 'gdrive' }
    ])
    const page = cinna.page
    const panel = page.getByRole('status', { name: 'Agent status' })
    await panel.getByRole('button', { name: 'Finish setup', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: `Finish setting up ${name}` })
    await expect(dialog).toBeVisible()
    const gmail = dialog.getByTestId('finish-setup-slot-Gmail').getByTestId('authorize-line')
    const drive = dialog.getByTestId('finish-setup-slot-Drive').getByTestId('authorize-line')

    await test.step('each missing Google slot offers Authorize', async () => {
      for (const line of [gmail, drive]) {
        await expect(line.getByText('Sign in with Google to connect it.', { exact: true })).toBeVisible()
        await expect(line.getByRole('button', { name: 'Authorize', exact: true })).not.toHaveAttribute('aria-disabled')
      }
    })

    await test.step('Authorize on Gmail waits there and blocks Drive', async () => {
      await gmail.getByRole('button', { name: 'Authorize', exact: true }).click()
      await expect(gmail.getByText('Finish in your browser…', { exact: true })).toBeVisible()
      await expect(gmail.getByRole('button', { name: 'Reopen browser', exact: true })).toBeVisible()
      await expect(gmail.getByRole('button', { name: 'Cancel', exact: true })).toBeVisible()
      expect(core.seen.oauthCreate).toEqual([{ type: 'gmail_oauth_readonly', service_uri: 'gmail' }])
      await expect.poll(opened).toHaveLength(1)

      const blocked = drive.getByRole('button', { name: 'Authorize', exact: true })
      await expect(blocked).toHaveAttribute('aria-disabled', 'true')
      await expect(blocked).toHaveAttribute('title', 'Finish the other sign-in first.')
      await expect(drive.getByText('Finish the other sign-in first.', { exact: true })).toBeVisible()
      // The click is refused: no second record, no second browser. `force`, as a person's click
      // ignores aria-disabled where Playwright waits for it to clear.
      await blocked.click({ force: true })
      await expect(gmail.getByText('Finish in your browser…', { exact: true })).toBeVisible()
      expect(core.seen.oauthCreate).toHaveLength(1)
      expect(await opened()).toHaveLength(1)
    })

    await test.step('Cancel puts both rows back to Authorize', async () => {
      await gmail.getByRole('button', { name: 'Cancel', exact: true }).click()
      for (const line of [gmail, drive]) {
        await expect(line.getByText('Sign in with Google to connect it.', { exact: true })).toBeVisible()
        await expect(line.getByRole('button', { name: 'Authorize', exact: true })).not.toHaveAttribute('aria-disabled')
      }
      await expect(dialog).toBeVisible()
    })
  } finally { await core.close() }
})

/** A catalog skill whose SKILL.md declares one Google Calendar slot. */
function calendarSkill(): FakeSkill {
  const skill = fakeSkill({ packageId: 'com.acme.calendar-reader', name: 'calendar-reader', title: 'Calendar Reader', description: 'Reads the day’s meetings.', publisher: 'Dana Fox' })
  const md = ['---', 'name: calendar-reader', 'description: Reads the day’s meetings.', 'credentials:', '  - slot: google-calendar', '    type: gcalendar_oauth_readonly', '---', '', '# Calendar Reader', ''].join('\n')
  skill.revisions[0].bytes = skillArchive('calendar-reader', { 'SKILL.md': md })
  return skill
}

test('a pinned skill’s Google slot: the composer’s skill row authorizes it with the slot as Service URI', async ({ cinna }) => {
  const skill = calendarSkill()
  const core = await startFakeGoogleCore({ skills: [skill] })
  try {
    const name = 'Day planner'
    const { agent, opened } = await arrange(cinna, core.url, name, [])
    const page = cinna.page
    const panel = page.getByRole('status', { name: 'Agent status' })
    const row = panel.getByRole('listitem').filter({ has: page.getByRole('button', { name: 'Dismiss skill credential prompt', exact: true }) })

    await test.step('Add to agent pins the skill and the composer prompts for its slot with Authorize', async () => {
      const added = await page.evaluate(({ id, uuid }) => window.api.catalogSkills.add(id, uuid), { id: agent.id, uuid: skill.uuid })
      expect(added).toEqual({ ok: true, name: 'calendar-reader', revisionNumber: 1 })
      await expect(row).toHaveCount(1)
      await expect(row.getByRole('paragraph')).toHaveText('calendar-reader needs Google Calendar (read-only).')
      await expect(row.getByRole('button', { name: 'Authorize', exact: true })).toBeVisible()
    })

    await test.step('Authorize creates the record with the skill slot as its Service URI', async () => {
      await row.getByRole('button', { name: 'Authorize', exact: true }).click()
      await expect(row.getByRole('paragraph')).toHaveText('Finish in your browser.')
      expect(core.seen.oauthCreate).toEqual([{ type: 'gcalendar_oauth_readonly', service_uri: 'google-calendar' }])
      expect(core.google.map((g) => [g.type, g.serviceUri, g.oauthStatus])).toEqual([['gcalendar_oauth_readonly', 'google-calendar', 'pending_authorization']])
      await expect.poll(opened).toEqual([`${core.url}/fake-google/consent?credential=${core.google[0].id}`])
    })

    const dialog = page.getByRole('dialog', { name: `Finish setting up ${name}` })
    const slot = dialog.getByTestId('finish-setup-skill-slot-google-calendar')
    await test.step('Finish setup, opened from the skill’s row, shows the same sign-in waiting', async () => {
      await page.getByRole('button', { name: 'Settings', exact: true }).click()
      await page.getByRole('tablist', { name: 'Agent details' }).getByRole('tab', { name: /^Addons/ }).click()
      await page.getByRole('tabpanel').getByRole('button', { name: 'Finish setup', exact: true }).click()
      await expect(dialog).toBeVisible()
      await expect(slot.getByTestId('authorize-line').getByText('Finish in your browser…', { exact: true })).toBeVisible()
    })

    await test.step('consent, then cinna://oauth-done: the skill slot reads Connected and the record is attached', async () => {
      Object.assign(core.google[0], { oauthStatus: 'ready', revision: 'g-rev-2', grantedUserEmail: 'owner@gmail.example' })
      await deliverLink(cinna, `cinna://oauth-done?credential_id=${core.google[0].id}`)
      await expect(slot.getByText('Connected', { exact: true })).toBeVisible({ timeout: 10_000 })
      await expect(slot.getByTestId('authorize-line')).toHaveCount(0)
      expect(await attachedOf(cinna, agent.id)).toEqual([{ ref: core.google[0].id, state: 'ready' }])
    })

    await test.step('back in the composer, the skill row is gone', async () => {
      await dialog.getByRole('button', { name: 'Done', exact: true }).click()
      await expect(dialog).toHaveCount(0)
      await page.getByRole('button', { name: 'Start chat', exact: true }).click()
      await expect(page.getByRole('combobox', { name: 'Type a message...', exact: true })).toBeVisible()
      await expect(row).toHaveCount(0)
      await expect(page.getByText('calendar-reader needs Google Calendar (read-only).', { exact: true })).toHaveCount(0)
    })
  } finally { await core.close() }
})

test('an owned, attached Google record whose access expired: Finish setup reads Reconnect and renews that record', async ({ cinna }) => {
  const expiredId = '9e0f1a2b-0000-4000-8000-0000000000aa'
  const core = await startFakeGoogleCore({ records: [{
    id: expiredId, type: 'gmail_oauth_readonly', name: 'Gmail (read-only)', serviceUri: 'gmail', oauthStatus: 'reauth_required',
    revision: 'g-rev-1', grantedUserEmail: 'owner@gmail.example', accessToken: 'ya29.fake-reconnected-token'
  }] })
  try {
    const name = 'Mail and drive'
    const { agent, opened, userId } = await arrange(cinna, core.url, name, [
      { name: 'Gmail', type: 'gmail_oauth_readonly', service_uri: 'gmail' },
      { name: 'Drive', type: 'gdrive_oauth_readonly', service_uri: 'gdrive' }
    ])
    const page = cinna.page

    await test.step('arrange: the expired record is attached to the agent', async () => {
      const attached = await page.evaluate(async ({ id, ref, userId, url }) => {
        await window.api.serviceCredentials.list(userId, url)
        const options = await window.api.serviceCredentials.attachOptions(id)
        if (!options.ok) return options.message
        const group = options.value.groups.find((g) => g.items.some((item) => item.cloudId === ref))
        if (!group) return 'the expired record is not offered'
        const result = await window.api.serviceCredentials.attach(id, group.key, ref)
        return result.ok ? 'ok' : result.message
      }, { id: agent.id, ref: expiredId, userId, url: core.url })
      expect(attached).toBe('ok')
      expect((await attachedOf(cinna, agent.id) as { ref: string }[]).map((a) => a.ref)).toEqual([expiredId])
    })

    const dialog = page.getByRole('dialog', { name: `Finish setting up ${name}` })
    const gmail = dialog.getByTestId('finish-setup-slot-Gmail').getByTestId('authorize-line')
    await test.step('Finish setup offers Reconnect on the expired slot', async () => {
      await page.getByRole('status', { name: 'Agent status' }).getByRole('button', { name: 'Finish setup', exact: true }).click()
      await expect(dialog).toBeVisible()
      await expect(gmail.getByText('Its Google access expired. Sign in again to reconnect it.', { exact: true })).toBeVisible()
      await expect(gmail.getByRole('button', { name: 'Reconnect', exact: true })).toBeVisible()
      await expect(gmail.getByRole('button', { name: 'Authorize', exact: true })).toHaveCount(0)
    })

    await test.step('Reconnect renews that record on Core and creates none', async () => {
      await gmail.getByRole('button', { name: 'Reconnect', exact: true }).click()
      await expect(gmail.getByText('Finish in your browser…', { exact: true })).toBeVisible()
      expect(core.seen.reauthorize).toEqual([expiredId])
      expect(core.seen.reauthorizeBodies).toEqual([''])
      expect(core.seen.oauthCreate).toEqual([])
      expect(core.google.map((g) => g.id)).toEqual([expiredId])
      await expect.poll(opened).toEqual([`${core.url}/fake-google/consent?credential=${expiredId}`])
      const flow = await page.evaluate((id) => window.api.serviceCredentials.oauthFlow(id), agent.id)
      expect(flow.ok && flow.value && { reconnect: flow.value.reconnect, slot: flow.value.slot, credentialId: flow.value.credentialId })
        .toEqual({ reconnect: true, slot: 'Gmail', credentialId: expiredId })
    })

    await test.step('consent, then cinna://oauth-done: Gmail reads Connected on the same record', async () => {
      Object.assign(core.google[0], { oauthStatus: 'ready', revision: 'g-rev-2' })
      await deliverLink(cinna, `cinna://oauth-done?credential_id=${expiredId}`)
      await expect(dialog.getByTestId('finish-setup-slot-Gmail').getByText('Connected', { exact: true })).toBeVisible({ timeout: 10_000 })
      expect(await attachedOf(cinna, agent.id)).toEqual([{ ref: expiredId, state: 'ready' }])
      expect(core.seen.oauthCreate).toEqual([])
    })
  } finally { await core.close() }
})

const APP_ONE: FakeApp = { id: '5a5a0000-0000-4000-8000-000000000001', name: 'My Company Odoo', description: 'Odoo at the office' }
const APP_TWO: FakeApp = { id: '5a5a0000-0000-4000-8000-000000000002', name: 'Partner Odoo', description: null }
const ODOO_SLOT = [{ name: 'Odoo', type: 'oauth2_app', service_uri: 'odoo' }]

const shot = (cinna: CinnaApp, locator: ReturnType<CinnaApp['page']['locator']>, file: string) =>
  locator.screenshot({ path: `/tmp/oauth2-app-${file}` })

test('oauth2_app slot with one application: the composer row authorizes it directly and the slot turns Connected', async ({ cinna }) => {
  const core = await startFakeGoogleCore({ apps: [APP_ONE] })
  try {
    const { agent, opened } = await arrange(cinna, core.url, 'Odoo reader', ODOO_SLOT)
    const page = cinna.page
    const panel = page.getByRole('status', { name: 'Agent status' })
    const row = panel.getByRole('listitem').filter({ has: page.getByRole('button', { name: /^(Authorize|Reopen)$/ }) })
    await expect(row).toHaveCount(1)
    await expect(row.getByRole('paragraph')).toHaveText('My Company Odoo isn’t connected.')
    await shot(cinna, panel, 'one-app-composer-row.png')
    await row.getByRole('button', { name: 'Authorize', exact: true }).click()
    await expect(row.getByRole('paragraph')).toHaveText('Finish in your browser.')
    expect(core.seen.oauthCreate).toEqual([{ type: 'oauth2_app', oauth_app_id: APP_ONE.id, service_uri: 'odoo' }])
    await expect.poll(opened).toEqual([`${core.url}/fake-google/consent?credential=${core.google[0].id}`])
    Object.assign(core.google[0], { oauthStatus: 'ready', revision: 'a-rev-2', grantedUserEmail: 'olga@odoo.example' })
    await deliverLink(cinna, `cinna://oauth-done?credential_id=${core.google[0].id}`)
    await expect(row).toHaveCount(0, { timeout: 10_000 })
    expect(await attachedOf(cinna, agent.id)).toEqual([{ ref: core.google[0].id, state: 'ready' }])
  } finally { await core.close() }
})

test('oauth2_app slot with two applications: Finish setup shows the picker and Authorize sends the chosen one', async ({ cinna }) => {
  const core = await startFakeGoogleCore({ apps: [APP_ONE, APP_TWO] })
  try {
    const name = 'Odoo picker'
    await arrange(cinna, core.url, name, ODOO_SLOT)
    const page = cinna.page
    const panel = page.getByRole('status', { name: 'Agent status' })
    await expect(panel.getByRole('button', { name: 'Authorize', exact: true })).toHaveCount(0)
    await panel.getByRole('button', { name: 'Finish setup', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: `Finish setting up ${name}` })
    const line = dialog.getByTestId('finish-setup-slot-Odoo').getByTestId('authorize-line')
    await expect(line.getByText('Sign in with', { exact: true })).toBeVisible()
    const select = line.getByRole('combobox', { name: 'OAuth application' })
    await expect(select.locator('option')).toHaveText(['My Company Odoo', 'Partner Odoo'])
    await select.selectOption({ label: 'Partner Odoo' })
    await shot(cinna, line, 'two-apps-finish-setup-line.png')
    await line.getByRole('button', { name: 'Authorize', exact: true }).click()
    await expect(line.getByText('Finish in your browser…', { exact: true })).toBeVisible()
    expect(core.seen.oauthCreate).toEqual([{ type: 'oauth2_app', oauth_app_id: APP_TWO.id, service_uri: 'odoo' }])
  } finally { await core.close() }
})

test('oauth2_app slot with no applications: Finish setup asks for an administrator and offers no Authorize', async ({ cinna }) => {
  const core = await startFakeGoogleCore({ apps: [] })
  try {
    const name = 'Odoo none'
    await arrange(cinna, core.url, name, ODOO_SLOT)
    const page = cinna.page
    await page.getByRole('status', { name: 'Agent status' }).getByRole('button', { name: 'Finish setup', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: `Finish setting up ${name}` })
    const line = dialog.getByTestId('finish-setup-slot-Odoo').getByTestId('authorize-line')
    await expect(line.getByText('No OAuth application is set up on Cinna yet. Ask an administrator to register one.', { exact: true })).toBeVisible()
    await expect(line.getByRole('button')).toHaveCount(0)
    await shot(cinna, dialog, 'no-apps-finish-setup.png')
    expect(core.seen.oauthCreate).toEqual([])
  } finally { await core.close() }
})

test('an attached oauth2_app record whose application is turned off: the row says so and offers no Reconnect', async ({ cinna }) => {
  const recordId = '9e0f1a2b-0000-4000-8000-0000000001aa'
  const core = await startFakeGoogleCore({ apps: [APP_ONE], records: [{
    id: recordId, type: 'oauth2_app', name: APP_ONE.name, serviceUri: 'odoo', appId: APP_ONE.id, oauthStatus: 'ready',
    revision: 'a-rev-1', grantedUserEmail: 'olga@odoo.example', accessToken: 'odoo-fake-access-token'
  }] })
  try {
    const { agent, userId } = await arrange(cinna, core.url, 'Odoo disabled', ODOO_SLOT)
    const page = cinna.page
    const listAndAttach = (attach: boolean) => page.evaluate(async ({ id, ref, userId, url, attach }) => {
      if (!attach) { const synced = await window.api.serviceCredentials.sync(userId, url); return synced.ok ? 'ok' : synced.message }
      await window.api.serviceCredentials.list(userId, url)
      const options = await window.api.serviceCredentials.attachOptions(id)
      if (!options.ok) return options.message
      const group = options.value.groups.find((g) => g.items.some((item) => item.cloudId === ref))
      if (!group) return 'the record is not offered'
      const result = await window.api.serviceCredentials.attach(id, group.key, ref)
      return result.ok ? 'ok' : result.message
    }, { id: agent.id, ref: recordId, userId, url: core.url, attach })
    expect(await listAndAttach(true)).toBe('ok')
    core.google[0].oauthStatus = 'app_disabled'
    core.google[0].revision = 'a-rev-2'
    expect(await listAndAttach(false)).toBe('ok')
    await expect.poll(() => attachedOf(cinna, agent.id)).toEqual([{ ref: recordId, state: 'app_disabled' }])
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    await page.getByRole('tab', { name: 'Credentials', exact: true }).click()
    const attached = page.getByRole('listitem').filter({ has: page.getByTitle(/My Company Odoo/) })
    await expect(attached).toHaveCount(1)
    await expect(attached.getByRole('img', { name: 'Its OAuth application is turned off on Cinna. Ask an administrator to turn it back on.', exact: true })).toBeVisible()
    await expect(attached.getByRole('button', { name: /Reconnect|Sign in/ })).toHaveCount(0)
    await shot(cinna, attached, 'app-disabled-row.png')
  } finally { await core.close() }
})

const PLACEHOLDER_ID = '9e0f1a2b-0000-4000-8000-0000000001bb'
/** What Core makes before anyone chose an application: pending, no app, filling the slot's Service URI. */
const placeholder = (extra: Partial<FakeGoogle> = {}): FakeGoogle => ({
  id: PLACEHOLDER_ID, type: 'oauth2_app', name: 'Odoo login', serviceUri: 'odoo', oauthStatus: 'pending_authorization',
  revision: 'a-rev-1', grantedUserEmail: 'olga@odoo.example', accessToken: 'odoo-fake-access-token', ...extra
})

/** Syncs the account's list and attaches one of its records to the agent by id: a pending one is neither offered nor picked by main. */
async function attachRecord(cinna: CinnaApp, input: { agentId: string; ref: string; userId: string; url: string }): Promise<void> {
  const attached = await cinna.page.evaluate(async ({ agentId, ref, userId, url }) => {
    await window.api.serviceCredentials.list(userId, url)
    const options = await window.api.serviceCredentials.attachOptions(agentId)
    if (!options.ok) return options.message
    if (options.value.groups.some((g) => g.items.some((item) => item.cloudId === ref))) return 'a pending record is offered'
    const group = options.value.groups.find((g) => g.key !== 'local')
    if (!group) return 'no account group'
    const result = await window.api.serviceCredentials.attach(agentId, group.key, ref)
    return result.ok ? 'ok' : result.message
  }, input)
  expect(attached).toBe('ok')
}

test('an attached oauth2_app record with no application, two applications: the picker’s choice goes to that record’s authorize', async ({ cinna }) => {
  // The second record is never attached, so never delivered: its names can only come from Core's list.
  const listedOnly = placeholder({ id: '9e0f1a2b-0000-4000-8000-0000000001cc', name: 'Warehouse login', serviceUri: 'warehouse', appId: APP_ONE.id, userName: 'Lena Listed', grantedUserEmail: 'lena@odoo.example', oauthStatus: 'ready' })
  const core = await startFakeGoogleCore({ apps: [APP_ONE, APP_TWO], records: [placeholder(), listedOnly] })
  try {
    const name = 'Odoo placeholder'
    const { agent, opened, userId } = await arrange(cinna, core.url, name, ODOO_SLOT)
    await attachRecord(cinna, { agentId: agent.id, ref: PLACEHOLDER_ID, userId, url: core.url })
    const page = cinna.page
    const panel = page.getByRole('status', { name: 'Agent status' })
    const dialog = page.getByRole('dialog', { name: `Finish setting up ${name}` })
    const slot = dialog.getByTestId('finish-setup-slot-Odoo')
    const line = slot.getByTestId('authorize-line')

    await test.step('the composer defers to Finish setup, whose line has the picker', async () => {
      await expect(panel.getByRole('button', { name: 'Finish setup', exact: true })).toBeVisible()
      await expect(panel.getByRole('button', { name: 'Authorize', exact: true })).toHaveCount(0)
      await shot(cinna, panel, 'appless-composer.png')
      await panel.getByRole('button', { name: 'Finish setup', exact: true }).click()
      await expect(line.getByText('Sign in with', { exact: true })).toBeVisible()
      const select = line.getByRole('combobox', { name: 'OAuth application' })
      await expect(select.locator('option')).toHaveText(['My Company Odoo', 'Partner Odoo'])
      await select.selectOption({ label: 'Partner Odoo' })
      await shot(cinna, dialog, 'appless-picker-dialog.png')
    })

    await test.step('Authorize sends the chosen application to that record and creates none', async () => {
      await line.getByRole('button', { name: 'Authorize', exact: true }).click()
      await expect(line.getByText('Finish in your browser…', { exact: true })).toBeVisible()
      await shot(cinna, dialog, 'appless-waiting-dialog.png')
      expect(core.seen.reauthorize).toEqual([PLACEHOLDER_ID])
      expect(core.seen.reauthorizeBodies.map((b) => JSON.parse(b))).toEqual([{ oauth_app_id: APP_TWO.id }])
      expect(core.seen.oauthCreate).toEqual([])
      expect(core.google.map((g) => [g.id, g.appId])).toEqual([[PLACEHOLDER_ID, APP_TWO.id], [listedOnly.id, APP_ONE.id]])
      await expect.poll(opened).toEqual([`${core.url}/fake-google/consent?credential=${PLACEHOLDER_ID}`])
    })

    await test.step('consent, then cinna://oauth-done: the slot reads Connected', async () => {
      Object.assign(core.google[0], { oauthStatus: 'ready', revision: 'a-rev-2' })
      await deliverLink(cinna, `cinna://oauth-done?credential_id=${PLACEHOLDER_ID}`)
      await expect(slot.getByText('Connected', { exact: true })).toBeVisible({ timeout: 10_000 })
      await expect(line).toHaveCount(0)
      expect(await attachedOf(cinna, agent.id)).toEqual([{ ref: PLACEHOLDER_ID, state: 'ready' }])
      await dialog.getByRole('button', { name: 'Done', exact: true }).click()
    })

    await test.step('the agent’s Credentials row shows the application and the user', async () => {
      await page.getByRole('button', { name: 'Settings', exact: true }).click()
      await page.getByRole('tab', { name: 'Credentials', exact: true }).click()
      const row = page.getByRole('listitem').filter({ has: page.getByRole('button', { name: 'Detach Odoo login', exact: true }) })
      await expect(row).toHaveCount(1)
      await expect(row).toContainText('Olga Odoo <olga@odoo.example>')
      await expect(row.getByTitle(/Partner Odoo/).first()).toBeVisible()
      await shot(cinna, row, 'appless-ready-row.png')
    })

    await test.step('a record never delivered shows both from the list alone', async () => {
      const listed = await page.evaluate(async ({ userId, url, ref }) => {
        const r = await window.api.serviceCredentials.list(userId, url)
        const row = (r.ok ? r.value.items : []).find((c) => c.cloudId === ref)
        return row ? [row.oauthAppName, row.grantedUserName] : r
      }, { userId, url: core.url, ref: listedOnly.id })
      expect(listed).toEqual(['My Company Odoo', 'Lena Listed'])
    })
  } finally { await core.close() }
})

test('an attached oauth2_app record with no application, one application: the composer row authorizes it with that id', async ({ cinna }) => {
  const core = await startFakeGoogleCore({ apps: [APP_ONE], records: [placeholder()] })
  try {
    const { agent, userId } = await arrange(cinna, core.url, 'Odoo single', ODOO_SLOT)
    await attachRecord(cinna, { agentId: agent.id, ref: PLACEHOLDER_ID, userId, url: core.url })
    const panel = cinna.page.getByRole('status', { name: 'Agent status' })
    const row = panel.getByRole('listitem').filter({ has: cinna.page.getByRole('button', { name: /^(Authorize|Reopen)$/ }) })
    await expect(row.getByRole('paragraph')).toHaveText('My Company Odoo isn’t connected.')
    await shot(cinna, panel, 'appless-one-app-composer.png')
    await row.getByRole('button', { name: 'Authorize', exact: true }).click()
    await expect(row.getByRole('paragraph')).toHaveText('Finish in your browser.')
    expect(core.seen.reauthorize).toEqual([PLACEHOLDER_ID])
    expect(core.seen.reauthorizeBodies.map((b) => JSON.parse(b))).toEqual([{ oauth_app_id: APP_ONE.id }])
    expect(core.seen.oauthCreate).toEqual([])
  } finally { await core.close() }
})

test('an attached pending oauth2_app record with its application, two applications: no picker and no body', async ({ cinna }) => {
  const core = await startFakeGoogleCore({ apps: [APP_ONE, APP_TWO], records: [placeholder({ appId: APP_TWO.id })] })
  try {
    const { agent, userId } = await arrange(cinna, core.url, 'Odoo bound', ODOO_SLOT)
    await attachRecord(cinna, { agentId: agent.id, ref: PLACEHOLDER_ID, userId, url: core.url })
    const panel = cinna.page.getByRole('status', { name: 'Agent status' })
    const row = panel.getByRole('listitem').filter({ has: cinna.page.getByRole('button', { name: /^(Authorize|Reopen)$/ }) })
    await expect(row.getByRole('paragraph')).toHaveText('Partner Odoo isn’t connected.')
    await row.getByRole('button', { name: 'Authorize', exact: true }).click()
    await expect(row.getByRole('paragraph')).toHaveText('Finish in your browser.')
    expect(core.seen.reauthorize).toEqual([PLACEHOLDER_ID])
    expect(core.seen.reauthorizeBodies).toEqual([''])
    expect(core.seen.oauthCreate).toEqual([])
  } finally { await core.close() }
})
