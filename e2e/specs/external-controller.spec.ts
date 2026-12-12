import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import WebSocket from 'ws'
import { test, expect, type CinnaApp } from '../fixtures/app'
import type { SpeechStatus, SpeechStreamEvent } from '../../src/shared/speech'
import { scriptAcpEngine, type ScriptAcpEngine } from '../fixtures/scriptAcpEngine'
import { customAcpCommand, CUSTOM_ANSWER, CUSTOM_PROMPT } from '../fixtures/customAcpCommand'

/**
 * The experimental external controller API (`src/main/host/desktop/externalController/`,
 * `src/renderer/src/externalController/`), driven by a fake controller over the
 * loopback WebSocket the app opens while the setting is on.
 *
 * Serial is switched off for every launch (`CINNA_EXTERNAL_CONTROLLER_SERIAL=0`):
 * a real controller may be plugged into this machine, and no test may open its
 * port. Real speech recognition is replaced the way `voice-input.spec.ts` does it.
 *
 * What this proves: the setting starts and stops the server and the discovery
 * file, the handshake and the "Controller Active" surface, Quick Navigation
 * driven by controller events and by the keyboard, the recording flow from a
 * double click to one sent message (or none after a cancel), and that an
 * unknown message or a newer protocol does not break the link.
 *
 * What it does not: Web Serial (the probe, the line noise before a hello), a real device's
 * timing, real speech recognition, the ping timeout (three unanswered pings).
 */

test.use({ env: { CINNA_EXTERNAL_CONTROLLER_SERIAL: '0' } })

const NO_CLOUD: SpeechStatus['cloud'] = { mode: 'off', setting: '', service: 'core', usable: false, providers: [], relay: { available: false } }
const SUPPORTED: SpeechStatus = { supported: true, engine: 'macos', authorization: 'granted', backend: 'sfspeech', available: true, cloud: NO_CLOUD }

const CHAT_OLDEST = 'Alpha chat'
const CHAT_MIDDLE = 'Bravo chat'
const CHAT_NEWEST = 'Charlie chat'
const TASK_NEWEST = 'Delta task'
const TASK_OLDEST = 'Echo task'

type HostMessage = Record<string, unknown> & { t: string }

/** A fake controller on the loopback WebSocket; records everything the host sends. */
class FakeController {
  readonly messages: HostMessage[] = []
  readonly binary: Buffer[] = []
  closed: { code: number } | null = null
  private ws!: WebSocket

  constructor(private readonly userData: string) {}

  static discovery(userData: string): { url: string; token: string; pid: number } {
    return JSON.parse(readFileSync(join(userData, 'external-controller.json'), 'utf8'))
  }

  async connect(hello: Record<string, unknown> = {}): Promise<void> {
    const { url, token } = FakeController.discovery(this.userData)
    this.ws = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } })
    this.ws.on('message', (data, isBinary) => {
      if (isBinary) {
        this.binary.push(data as Buffer)
        return
      }
      const message = JSON.parse(String(data)) as HostMessage
      if (message.t === 'ping') this.send({ t: 'pong', n: message.n })
      else this.messages.push(message)
    })
    this.ws.on('close', (code) => {
      this.closed = { code }
    })
    await new Promise<void>((resolve, reject) => {
      this.ws.once('open', () => resolve())
      this.ws.once('error', reject)
    })
    this.send({
      t: 'hello',
      proto: 1,
      dev: 'fake',
      fw: '0.1.0',
      id: 'E2E-1',
      caps: { events: ['click'], screens: [{ w: 240, h: 240, round: true }], mic: { rate: 16000, fmt: 's16le', ch: 1 }, speaker: true, clock: true },
      ...hello
    })
  }

  send(message: Record<string, unknown>): void {
    this.ws.send(JSON.stringify(message))
  }

  ev(ev: string): void {
    this.send({ t: 'ev', ev })
  }

  /** Binary frame type 1: `n` bytes of PCM s16le. */
  pcm(n = 3200): void {
    this.ws.send(Buffer.concat([Buffer.from([1]), Buffer.alloc(n, 1)]))
  }

  close(): void {
    this.ws.close()
  }

  of(t: string): HostMessage[] {
    return this.messages.filter((m) => m.t === t)
  }

  has(match: Partial<HostMessage>): boolean {
    return this.messages.some((m) => Object.entries(match).every(([k, v]) => JSON.stringify(m[k]) === JSON.stringify(v)))
  }

  /** Index to start looking from, so a later wait ignores earlier messages. */
  mark(): number {
    return this.messages.length
  }

  hasSince(mark: number, match: Partial<HostMessage>): boolean {
    return this.messages.slice(mark).some((m) => Object.entries(match).every(([k, v]) => JSON.stringify(m[k]) === JSON.stringify(v)))
  }
}

async function pinSpeechStatus(cinna: CinnaApp): Promise<void> {
  await cinna.electronApp.evaluate(({ ipcMain }, pinned) => {
    ipcMain.removeHandler('speech:status')
    ipcMain.handle('speech:status', () => pinned)
  }, SUPPORTED)
  await cinna.page.evaluate(() => localStorage.setItem('cinna-show-voice-input', '1'))
  await cinna.page.reload()
  await cinna.page.getByRole('button', { name: 'Chats', exact: true }).waitFor()
}

async function fakeSpeechStream(cinna: CinnaApp): Promise<void> {
  await cinna.electronApp.evaluate(({ ipcMain }) => {
    type Fake = { sessions: number; audioBytes: number; commands: string[]; port: Electron.MessagePortMain | null }
    const g = globalThis as { __speech?: Fake }
    g.__speech = { sessions: 0, audioBytes: 0, commands: [], port: null }
    ipcMain.removeAllListeners('speech:stream')
    ipcMain.on('speech:stream', (event) => {
      const port = event.ports[0]
      const fake = g.__speech!
      fake.sessions++
      fake.audioBytes = 0
      fake.commands = []
      fake.port = port
      port.on('message', (message) => {
        const data = message.data as { type?: string; pcm?: Uint8Array }
        if (data?.type === 'audio') fake.audioBytes += data.pcm?.byteLength ?? 0
        else fake.commands.push(String(data?.type))
      })
      port.start()
      port.postMessage({ type: 'start', backend: 'sfspeech' })
    })
  })
}

async function say(cinna: CinnaApp, event: SpeechStreamEvent): Promise<void> {
  await cinna.electronApp.evaluate((_electron, frame) => {
    const port = (globalThis as { __speech?: { port: Electron.MessagePortMain | null } }).__speech?.port
    if (!port) throw new Error('no speech stream is open')
    port.postMessage(frame)
    if (frame.type === 'stop' || (frame.type === 'error' && !frame.recoverable)) port.close()
  }, event)
}

type FakeSpeech = { sessions: number; audioBytes: number; commands: string[] }
const speechSeen = (cinna: CinnaApp): Promise<FakeSpeech> =>
  cinna.electronApp.evaluate(() => {
    const fake = (globalThis as { __speech?: FakeSpeech }).__speech!
    return { sessions: fake.sessions, audioBytes: fake.audioBytes, commands: [...fake.commands] }
  })

const sentMessages = (cinna: CinnaApp): Promise<string[][]> =>
  cinna.page.evaluate(async () => {
    const chats = await window.api.chat.list()
    return Promise.all(chats.map(async (chat) =>
      ((await window.api.chat.get(chat.id))?.messages ?? []).filter((m) => m.role === 'user').map((m) => m.content)))
  })

const composer = (cinna: CinnaApp) => cinna.page.getByRole('combobox', { name: /^(Type a message\.\.\.|Send a follow-up)/ })
const overlay = (cinna: CinnaApp) => cinna.page.getByRole('dialog', { name: 'Quick Navigation', exact: true })
const recentList = (cinna: CinnaApp) => overlay(cinna).getByRole('listbox', { name: 'Recent sessions', exact: true })
const tasksList = (cinna: CinnaApp) => overlay(cinna).getByRole('listbox', { name: 'Tasks', exact: true })

async function seed(cinna: CinnaApp): Promise<{ chats: Record<string, string>; tasks: Record<string, string> }> {
  return cinna.page.evaluate(async ({ chatTitles, taskTitles }) => {
    await window.api.settings.set('autoChatTitles', false)
    const chats: Record<string, string> = {}
    for (const title of chatTitles) {
      const chat = await window.api.chat.create()
      await window.api.chat.update(chat.id, { title })
      await window.api.chat.showInList(chat.id)
      chats[title] = chat.id
      // `updatedAt` has second resolution in places: keep the order unambiguous.
      await new Promise((resolve) => setTimeout(resolve, 1100))
    }
    const tasks: Record<string, string> = {}
    for (const title of taskTitles) {
      const task = await window.api.tasks.create({ title, status: 'open' })
      tasks[title] = task.id
      await new Promise((resolve) => setTimeout(resolve, 1100))
    }
    return { chats, tasks }
  }, { chatTitles: [CHAT_OLDEST, CHAT_MIDDLE, CHAT_NEWEST], taskTitles: [TASK_OLDEST, TASK_NEWEST] })
}

async function enableThroughUi(cinna: CinnaApp): Promise<void> {
  const page = cinna.page
  const user = await page.evaluate(() => window.api.auth.getCurrent())
  await page.getByRole('button', { name: user?.displayName ?? 'User', exact: true }).click()
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('button', { name: 'Development', exact: true }).click()
  const toggle = page.getByRole('switch', { name: 'Enable experimental API', exact: true })
  await expect(toggle).toHaveAttribute('aria-checked', 'false')
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-checked', 'true')
}

async function backToChats(cinna: CinnaApp): Promise<void> {
  await cinna.page.getByRole('button', { name: 'Back', exact: true }).click()
  await cinna.page.getByRole('button', { name: 'Chats', exact: true }).waitFor()
}

test.describe('external controller', () => {
  test('a fake controller: link, Quick Navigation, dictation, protocol edge cases, off', async ({ cinna }, testInfo) => {
    test.setTimeout(240_000)
    const shot = (name: string) => cinna.page.screenshot({ path: testInfo.outputPath(`${name}.png`) })
    let fake!: FakeController
    let second: FakeController | null = null
    let ids!: Awaited<ReturnType<typeof seed>>
    const discoveryFile = join(cinna.sandbox.userData, 'external-controller.json')

    await cinna.skipOnboarding()
    await fakeSpeechStream(cinna)
    await pinSpeechStatus(cinna)
    ids = await seed(cinna)

    await test.step('off by default: no discovery file, no sidebar icon', async () => {
      expect(await cinna.page.evaluate(() => window.api.settings.getAll().then((s) => s.experimentalControllerApi))).toBeFalsy()
      expect(existsSync(discoveryFile)).toBe(false)
      await expect(cinna.page.getByRole('button', { name: 'Controller Active', exact: true })).toHaveCount(0)
    })

    await test.step('the Development switch starts the server and writes the discovery file', async () => {
      await enableThroughUi(cinna)
      await expect.poll(() => existsSync(discoveryFile)).toBe(true)
      const info = FakeController.discovery(cinna.sandbox.userData)
      expect(info.url).toMatch(/^ws:\/\/127\.0\.0\.1:\d+/)
      expect(info.token.length).toBeGreaterThan(8)
      expect(typeof info.pid).toBe('number')
      await backToChats(cinna)
    })

    await test.step('a connection without the token is refused', async () => {
      const { url } = FakeController.discovery(cinna.sandbox.userData)
      const outcome = await new Promise<string>((resolve) => {
        const ws = new WebSocket(url, { headers: { Authorization: 'Bearer wrong' } })
        ws.once('open', () => resolve('open'))
        ws.once('unexpected-response', (_req, res) => resolve(`http ${res.statusCode}`))
        ws.once('error', () => resolve('error'))
      })
      expect(outcome).not.toBe('open')
    })

    await test.step('hello: welcome with proto 1, mode, two screens, and the sidebar icon', async () => {
      fake = new FakeController(cinna.sandbox.userData)
      await fake.connect()
      await expect.poll(() => fake.of('welcome').length).toBe(1)
      expect(fake.of('welcome')[0]).toMatchObject({ t: 'welcome', proto: 1, host: 'desktop' })
      expect(typeof fake.of('welcome')[0].ver).toBe('string')
      // After welcome, then once more on the first pong.
      await expect.poll(() => fake.of('time').length).toBe(2)
      expect(Math.abs(Number(fake.of('time')[0].epoch) - Date.now() / 1000)).toBeLessThan(60)
      expect(fake.of('time')[0].tz).toBe(0 - new Date().getTimezoneOffset())
      await expect.poll(() => fake.has({ t: 'mode', mode: 'idle' })).toBe(true)
      await expect.poll(() => fake.of('scr').length).toBeGreaterThanOrEqual(2)
      await expect(cinna.page.getByRole('button', { name: 'Controller Active', exact: true })).toBeVisible()
      await shot('sidebar-icon')
    })

    await test.step('the modal lists device, firmware, id, protocol and port', async () => {
      await cinna.page.getByRole('button', { name: 'Controller Active', exact: true }).click()
      const dialog = cinna.page.getByRole('dialog', { name: 'External controllers', exact: true })
      await expect(dialog).toBeVisible()
      const link = dialog.getByTestId('controller-link')
      await expect(link).toHaveCount(1)
      await expect(link).toContainText('fake')
      await expect(link).toContainText('Connected')
      await expect(link).toContainText('Drives Cinna')
      await expect(link.locator('dt', { hasText: 'Firmware' }).locator('xpath=following-sibling::dd[1]')).toHaveText('0.1.0')
      await expect(link.locator('dt', { hasText: 'ID' }).locator('xpath=following-sibling::dd[1]')).toHaveText('E2E-1')
      await expect(link.locator('dt', { hasText: 'Protocol' }).locator('xpath=following-sibling::dd[1]')).toHaveText('1')
      await expect(link.locator('dt', { hasText: 'Port' }).locator('xpath=following-sibling::dd[1]')).toHaveText('Loopback 1')
      await shot('modal')
      await dialog.getByRole('button', { name: 'Close', exact: true }).click()
      await expect(dialog).toHaveCount(0)
    })

    await test.step('long-click opens Quick Navigation: Recent focused on the newest, Tasks beside it', async () => {
      const mark = fake.mark()
      fake.ev('long-click')
      await expect(overlay(cinna)).toBeVisible()
      await expect(recentList(cinna).getByRole('option')).toHaveText([CHAT_NEWEST, CHAT_MIDDLE, CHAT_OLDEST].map((t) => new RegExp(`^${t}`)))
      await expect(recentList(cinna).getByRole('option', { name: new RegExp(`^${CHAT_NEWEST}`) })).toHaveAttribute('aria-selected', 'true')
      await expect(tasksList(cinna).getByRole('option')).toHaveCount(2)
      await expect(tasksList(cinna).getByRole('option').first()).toContainText(TASK_NEWEST)
      await expect.poll(() => fake.hasSince(mark, { t: 'mode', mode: 'quicknav' })).toBe(true)
      await expect.poll(() => fake.messages.slice(mark).some((m) => m.t === 'scr' && m.kind === 'list')).toBe(true)
      await shot('overlay')
    })

    await test.step('down then click opens the second recent session and closes the overlay', async () => {
      fake.ev('down')
      await expect(recentList(cinna).getByRole('option', { name: new RegExp(`^${CHAT_MIDDLE}`) })).toHaveAttribute('aria-selected', 'true')
      const mark = fake.mark()
      fake.ev('click')
      await expect(overlay(cinna)).toHaveCount(0)
      await expect(cinna.page.getByRole('heading', { name: CHAT_MIDDLE, exact: true }).or(cinna.page.getByText(CHAT_MIDDLE, { exact: true }).first())).toBeVisible()
      await expect.poll(() => fake.hasSince(mark, { t: 'mode', mode: 'idle' })).toBe(true)
    })

    await test.step('long-click, right, click opens the newest task', async () => {
      fake.ev('long-click')
      await expect(overlay(cinna)).toBeVisible()
      fake.ev('right')
      await expect(tasksList(cinna).getByRole('option').first()).toHaveAttribute('aria-selected', 'true')
      fake.ev('click')
      await expect(overlay(cinna)).toHaveCount(0)
      await expect(cinna.page.getByText(TASK_NEWEST, { exact: true }).first()).toBeVisible()
    })

    await test.step('long-click then long-click closes without navigating', async () => {
      fake.ev('long-click')
      await expect(overlay(cinna)).toBeVisible()
      fake.ev('long-click')
      await expect(overlay(cinna)).toHaveCount(0)
    })

    await test.step('the end of a column answers with the edge cue', async () => {
      fake.ev('long-click')
      await expect(overlay(cinna)).toBeVisible()
      const mark = fake.mark()
      fake.ev('up')
      await expect.poll(() => fake.hasSince(mark, { t: 'snd', cue: 'edge' })).toBe(true)
      fake.ev('long-click')
      await expect(overlay(cinna)).toHaveCount(0)
    })

    await test.step('unknown t and unknown ev are ignored and the link stays', async () => {
      const mark = fake.mark()
      fake.send({ t: 'future-thing', x: 1 })
      fake.send({ t: 'ev', ev: 'triple-click' })
      fake.send({ t: 'ev', ev: 'down', extra: true })
      await expect(overlay(cinna)).toHaveCount(0)
      await expect(cinna.page.getByRole('button', { name: 'Controller Active', exact: true })).toBeVisible()
      expect(fake.closed).toBeNull()
      expect(fake.hasSince(mark, { t: 'bye' })).toBe(false)
    })

    await test.step('double-click with no session open goes to the dashboard', async () => {
      fake.ev('double-click')
      await expect(cinna.page.getByText('No dashboards yet. Make one with + in the sidebar.', { exact: true })).toBeVisible()
    })

    await test.step('double-click in a session starts recording and PCM reaches the speech engine', async () => {
      await cinna.page.getByRole('button', { name: 'Chats', exact: true }).click()
      await cinna.page.getByText(CHAT_NEWEST, { exact: true }).first().click()
      await expect(composer(cinna)).toBeVisible()
      const mark = fake.mark()
      fake.ev('double-click')
      await expect.poll(() => fake.hasSince(mark, { t: 'mic', cmd: 'start' })).toBe(true)
      await expect.poll(() => fake.hasSince(mark, { t: 'mode', mode: 'recording' })).toBe(true)
      await expect.poll(async () => (await speechSeen(cinna)).sessions).toBe(1)
      await expect(cinna.page.getByRole('button', { name: 'Stop recording', exact: true })).toHaveAttribute('aria-pressed', 'true')
      fake.send({ t: 'mic', state: 'on' })
      await expect.poll(async () => {
        fake.pcm()
        return (await speechSeen(cinna)).audioBytes
      }).toBeGreaterThan(0)
      // Twice the recorder's 4000-sample minimum, so the stop is not refused as "Nothing was recorded."
      await expect.poll(async () => {
        fake.pcm(8000)
        return (await speechSeen(cinna)).audioBytes
      }).toBeGreaterThan(2 * 8000)
      await say(cinna, { type: 'partial', text: 'hello' })
      await expect(composer(cinna)).toHaveValue('hello')
      await shot('recording')
    })

    await test.step('click stops, mic off lets the send go: exactly one message with the dictated text', async () => {
      await say(cinna, { type: 'final', text: 'Hello from the controller.' })
      await expect(composer(cinna)).toHaveValue('Hello from the controller.')
      const mark = fake.mark()
      fake.ev('click')
      await expect.poll(() => fake.hasSince(mark, { t: 'mic', cmd: 'stop' })).toBe(true)
      await expect.poll(async () => (await speechSeen(cinna)).commands).toContain('stop')
      await say(cinna, { type: 'stop', fullText: 'Hello from the controller.' })
      fake.send({ t: 'mic', state: 'off' })
      await expect.poll(async () => (await sentMessages(cinna)).flat()).toEqual(['Hello from the controller.'])
      await expect.poll(() => fake.hasSince(mark, { t: 'snd', cue: 'done' })).toBe(true)
      await expect.poll(() => fake.hasSince(mark, { t: 'mode', mode: 'idle' })).toBe(true)
    })

    await test.step('double-click, PCM, long-click cancels: nothing more is sent and the dictated text is gone', async () => {
      const mark = fake.mark()
      fake.ev('double-click')
      await expect.poll(() => fake.hasSince(mark, { t: 'mic', cmd: 'start' })).toBe(true)
      await expect.poll(async () => (await speechSeen(cinna)).sessions).toBe(2)
      fake.send({ t: 'mic', state: 'on' })
      fake.pcm()
      await say(cinna, { type: 'partial', text: 'to be thrown away' })
      await expect(composer(cinna)).toHaveValue('to be thrown away')
      fake.ev('long-click')
      await expect.poll(() => fake.hasSince(mark, { t: 'mic', cmd: 'cancel' })).toBe(true)
      await expect(composer(cinna)).toHaveValue('')
      await expect.poll(async () => (await speechSeen(cinna)).commands).toContain('cancel')
      expect((await sentMessages(cinna)).flat()).toEqual(['Hello from the controller.'])
    })

    await test.step('keyboard: the test hook opens Quick Navigation, ArrowDown and Enter open a session, Escape closes', async () => {
      await cinna.page.evaluate(() => (window as unknown as { __cinnaExternalController: { openQuickNav(): void } }).__cinnaExternalController.openQuickNav())
      await expect(overlay(cinna)).toBeVisible()
      await cinna.page.keyboard.press('ArrowDown')
      const options = recentList(cinna).getByRole('option')
      await expect(options.nth(1)).toHaveAttribute('aria-selected', 'true')
      await cinna.page.keyboard.press('Enter')
      await expect(overlay(cinna)).toHaveCount(0)
      await cinna.page.evaluate(() => (window as unknown as { __cinnaExternalController: { openQuickNav(): void } }).__cinnaExternalController.openQuickNav())
      await expect(overlay(cinna)).toBeVisible()
      await cinna.page.keyboard.press('Escape')
      await expect(overlay(cinna)).toHaveCount(0)
    })

    await test.step('a proto 2 hello on a second socket gets bye proto and the modal says so', async () => {
      second = new FakeController(cinna.sandbox.userData)
      await second.connect({ proto: 2, dev: 'future', id: 'E2E-2' })
      await expect.poll(() => second!.has({ t: 'bye', reason: 'proto' })).toBe(true)
      await cinna.page.getByRole('button', { name: 'Controller Active', exact: true }).click()
      const dialog = cinna.page.getByRole('dialog', { name: 'External controllers', exact: true })
      await expect(dialog.getByTestId('controller-link')).toHaveCount(2)
      await expect(dialog.getByText('Unsupported protocol', { exact: true })).toBeVisible()
      await dialog.getByRole('button', { name: 'Close', exact: true }).click()
      second.close()
    })

    await test.step('switching it off: bye off, socket closed, icon gone, discovery file removed', async () => {
      await cinna.page.evaluate(() => window.api.settings.set('experimentalControllerApi', false))
      await expect.poll(() => fake.has({ t: 'bye', reason: 'off' })).toBe(true)
      await expect.poll(() => fake.closed !== null).toBe(true)
      await expect(cinna.page.getByRole('button', { name: 'Controller Active', exact: true })).toHaveCount(0)
      await expect.poll(() => existsSync(discoveryFile)).toBe(false)
    })
  })

  test('scroll stream: the session transcript scrolls from the controller, with a step fallback', async ({ cinna }, testInfo) => {
    test.setTimeout(180_000)
    const page = cinna.page
    const TITLE = 'Scrolly chat'
    const scroller = page.locator('[data-transcript-scroll]')
    const pill = page.getByRole('button', { name: 'Jump to latest' })
    const top = (): Promise<number> => scroller.evaluate((el) => el.scrollTop)
    const maxTop = (): Promise<number> => scroller.evaluate((el) => el.scrollHeight - el.clientHeight)
    const scrollOn = (f: FakeController, on: boolean): number => f.of('scroll').filter((m) => m.on === on).length
    /** Stream `v` every 33 ms for `ms`, from the test side. */
    const push = async (f: FakeController, v: number, ms: number): Promise<void> => {
      const end = Date.now() + ms
      while (Date.now() < end) {
        f.send({ t: 'ev', ev: 'scroll', v })
        await new Promise((resolve) => setTimeout(resolve, 33))
      }
    }
    const withScroll = { caps: { events: ['click', 'scroll'], screens: [{ w: 240, h: 240, round: true }], mic: { rate: 16000, fmt: 's16le', ch: 1 }, speaker: true } }

    await cinna.skipOnboarding()
    await page.evaluate(async (title) => {
      await window.api.settings.set('autoChatTitles', false)
      const chat = await window.api.chat.create()
      await window.api.chat.update(chat.id, { title })
      await window.api.chat.showInList(chat.id)
      for (let i = 0; i < 40; i++) {
        await window.api.chat.addMessage(chat.id, { role: i % 2 ? 'assistant' : 'user', content: `Message ${i}. ` + 'A line of filler text that makes the message tall enough to scroll. '.repeat(6) })
      }
    }, TITLE)
    await page.evaluate(() => window.api.settings.set('experimentalControllerApi', true))
    await expect.poll(() => existsSync(join(cinna.sandbox.userData, 'external-controller.json'))).toBe(true)

    // The host answers 1013 "host not ready" until the renderer listens: connect again until it takes.
    let fake!: FakeController
    await expect.poll(async () => {
      fake = new FakeController(cinna.sandbox.userData)
      await fake.connect(withScroll)
      await new Promise((resolve) => setTimeout(resolve, 300))
      return fake.closed === null
    }, { timeout: 20_000 }).toBe(true)
    await expect.poll(() => fake.of('scr').length).toBeGreaterThanOrEqual(2)
    expect(scrollOn(fake, true)).toBe(0)

    await test.step('entering the session turns scroll on; Quick Navigation and leaving turn it off', async () => {
      await page.getByRole('button', { name: 'Chats', exact: true }).click()
      await page.getByText(TITLE, { exact: true }).first().click()
      await expect(scroller).toBeVisible()
      await expect.poll(maxTop).toBeGreaterThan(1000)
      await expect.poll(() => scrollOn(fake, true)).toBe(1)
      fake.ev('long-click')
      await expect(overlay(cinna)).toBeVisible()
      await expect.poll(() => scrollOn(fake, false)).toBe(1)
      fake.ev('long-click')
      await expect(overlay(cinna)).toHaveCount(0)
      await expect.poll(() => scrollOn(fake, true)).toBe(2)
    })

    await test.step('v 0.8 scrolls up and unpins, v 0 stops', async () => {
      await expect(pill).toBeHidden()
      const start = await top()
      await push(fake, 0.8, 600)
      await expect(pill).toBeVisible()
      expect(await top()).toBeLessThan(start - 200)
      await push(fake, 0.8, 300)
      fake.send({ t: 'ev', ev: 'scroll', v: 0 })
      await page.waitForTimeout(150)
      const stopped = await top()
      await page.waitForTimeout(400)
      expect(await top()).toBe(stopped)
      await page.screenshot({ path: testInfo.outputPath('scrolled-up-pill.png') })
    })

    await test.step('eye 2 shows the position in % while scrolling', async () => {
      const mark = fake.mark()
      await push(fake, 0.5, 400)
      fake.send({ t: 'ev', ev: 'scroll', v: 0 })
      await expect.poll(() => fake.messages.slice(mark).some((m) => m.t === 'scr' && m.eye === 2 && m.kind === 'status' && typeof m.value === 'number' && m.unit === '%')).toBe(true)
    })

    await test.step('negative v reaches the bottom, re-pins, and the edge cue sounds once', async () => {
      const mark = fake.mark()
      await push(fake, -1, 3500)
      await expect.poll(async () => (await maxTop()) - (await top())).toBeLessThanOrEqual(2)
      await expect(pill).toBeHidden()
      await push(fake, -1, 400)
      fake.send({ t: 'ev', ev: 'scroll', v: 0 })
      expect(fake.messages.slice(mark).filter((m) => m.t === 'snd' && m.cue === 'edge')).toHaveLength(1)
    })

    await test.step('the watchdog stops a scroll whose stream went silent', async () => {
      fake.send({ t: 'ev', ev: 'scroll', v: 1 })
      await page.waitForTimeout(450)
      const stopped = await top()
      await page.waitForTimeout(400)
      expect(await top()).toBe(stopped)
      expect(await maxTop() - stopped).toBeGreaterThan(0)
    })

    await test.step('leaving the session turns scroll off', async () => {
      const before = scrollOn(fake, false)
      const user = await page.evaluate(() => window.api.auth.getCurrent())
      await page.getByRole('button', { name: user?.displayName ?? 'User', exact: true }).click()
      await page.getByRole('button', { name: 'Settings', exact: true }).click()
      await expect.poll(() => scrollOn(fake, false)).toBe(before + 1)
      await backToChats(cinna)
    })

    await test.step('a controller without scroll steps with up/down and never receives scroll', async () => {
      fake.close()
      await expect.poll(() => fake.closed !== null).toBe(true)
      const plain = new FakeController(cinna.sandbox.userData)
      await plain.connect()
      await expect.poll(() => plain.of('scr').length).toBeGreaterThanOrEqual(2)
      // Make sure the transcript is showing, and at the bottom.
      await expect(scroller).toBeVisible()
      await scroller.evaluate((el) => { el.scrollTop = el.scrollHeight })
      const start = await top()
      plain.ev('up')
      await expect.poll(async () => start - (await top())).toBeGreaterThan(100)
      await expect.poll(async () => start - (await top())).toBeLessThanOrEqual(125)
      await expect(pill).toBeVisible()
      plain.ev('down')
      await expect.poll(async () => Math.abs(start - (await top()))).toBeLessThanOrEqual(2)
      await page.waitForTimeout(300)
      expect(plain.of('scroll')).toHaveLength(0)
      plain.close()
    })
  })

  test.describe('live session eyes', () => {
    let engine: ScriptAcpEngine
    test.beforeEach(async () => { engine = await scriptAcpEngine() })
    test.afterEach(async () => {
      await engine.close()
      expect(engine.unexpected).toEqual([])
    })

    const AGENT = 'Eyes Worker'
    const KINDS = ['list', 'status', 'rec', 'text', 'gauge', 'where']
    const caps = (kinds?: string[]) => ({ caps: { events: ['click'], screens: [{ w: 240, h: 240, round: true }], mic: { rate: 16000, fmt: 's16le', ch: 1 }, speaker: true, ...(kinds ? { kinds } : {}) } })
    const eye = (f: FakeController, n: number, mark = 0): HostMessage | undefined =>
      f.messages.slice(mark).filter((m) => m.t === 'scr' && m.eye === n).at(-1)

    /** Connect again until the host is ready (it answers 1013 until the renderer listens). */
    async function connectWhenReady(cinna: CinnaApp, hello: Record<string, unknown>): Promise<FakeController> {
      let fake!: FakeController
      await expect.poll(async () => {
        fake = new FakeController(cinna.sandbox.userData)
        await fake.connect(hello)
        await expect.poll(() => fake.of('welcome').length + (fake.closed ? 1 : 0)).toBeGreaterThan(0)
        return fake.closed === null
      }, { timeout: 30_000 }).toBe(true)
      return fake
    }

    /** A stored Claude subscription telemetry row: context 100K of 200K, week 40 %, 5 h 20 %. */
    async function seedTelemetry(cinna: CinnaApp, chatId: string): Promise<void> {
      await cinna.electronApp.evaluate(({ app }, row) => {
        if (app.getPath('userData') !== row.userData) throw new Error('Not the isolated test profile')
        const requireFromApp = process.getBuiltinModule('node:module').createRequire(`${app.getAppPath()}/package.json`)
        const Database = requireFromApp('better-sqlite3') as typeof import('better-sqlite3')
        const db = new Database(`${row.userData}/cinna.db`, { fileMustExist: true })
        const now = Date.now()
        const tally = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
        const json = {
          chatId: row.chatId, engine: 'claude', auth: { kind: 'subscription' },
          model: { selected: 'sonnet', resolved: 'claude-sonnet-5', source: 'init' },
          context: { used: 100_000, size: 200_000, sizeAuthoritative: true },
          totals: { tokens: tally, costSource: 'runtime', turns: 1, tokenScope: 'turn', byModel: {}, bySession: {} },
          cache: { ttlSource: 'assumed' },
          rateLimit: {
            engine: 'claude',
            fiveHour: { used: 20, status: 'allowed', resetsAt: now + 3 * 3_600_000, at: now },
            sevenDay: { used: 40, status: 'allowed', resetsAt: now + 3 * 86_400_000, at: now },
            modelWeekly: []
          },
          updatedAt: now
        }
        try {
          db.prepare('INSERT OR REPLACE INTO session_telemetry (chat_id, json, updated_at) VALUES (?, ?, ?)').run(row.chatId, JSON.stringify(json), now)
        } finally { db.close() }
      }, { userData: cinna.sandbox.userData, chatId })
    }

    test('live eyes: idle, one running, rotation with Quick Navigation, unseen dots, and the status fallback', async ({ cinna }, testInfo) => {
      test.setTimeout(300_000)
      const PROMPT_A = 'Alpha live run'
      const PROMPT_B = 'Bravo live run'
      const idle = () => cinna.page.getByRole('combobox', { name: 'Type a message...', exact: true })
      const follow = () => cinna.page.getByRole('combobox', { name: /^Send a follow-up/ })
      const openFromList = async (title: string): Promise<void> => {
        await cinna.page.getByRole('button', { name: 'Chats', exact: true }).click()
        await cinna.page.getByText(title, { exact: true }).first().click()
      }
      const sendIn = async (text: string, calls: number): Promise<void> => {
        const input = follow().or(idle())
        await input.fill(text)
        await input.press('Enter')
        await expect.poll(() => engine.calls.length, { timeout: 20_000 }).toBe(calls)
      }
      const dump = (name: string, ...messages: (HostMessage | undefined)[]): Promise<void> =>
        testInfo.attach(name, { body: JSON.stringify(messages, null, 2), contentType: 'application/json' })

      // Arrange: a command-line ACP agent, two chats with a finished turn each.
      await cinna.skipOnboarding()
      await cinna.page.evaluate(() => window.api.settings.set('autoChatTitles', false))
      const saved = await cinna.page.evaluate(async ({ config, name }) => {
        const probe = await window.api.customAgents.test({ config })
        return window.api.customAgents.save({ name, config, testToken: probe.token })
      }, { config: engine.customConfig(cinna), name: AGENT })
      expect(saved.id).toBeTruthy()
      await cinna.relaunch()
      await cinna.skipOnboarding()
      for (const [i, prompt] of [PROMPT_A, PROMPT_B].entries()) {
        await cinna.page.getByRole('button', { name: 'Agents', exact: true }).click()
        await cinna.page.getByRole('button', { name: AGENT, exact: true }).click()
        const input = idle()
        await input.fill(prompt)
        await input.press('Enter')
        await expect.poll(() => engine.calls.length, { timeout: 20_000 }).toBe(i + 1)
        engine.calls[i].release(`Answer ${i}.`)
        await expect(cinna.page.getByText(`Answer ${i}.`, { exact: true })).toBeVisible()
        await expect(idle()).toBeVisible()
      }
      const chats = await cinna.page.evaluate(() => window.api.chat.list())
      const chatA = chats.find((c) => c.title === PROMPT_A)!
      expect(chatA).toBeTruthy()
      expect(chats.find((c) => c.title === PROMPT_B)).toBeTruthy()
      await seedTelemetry(cinna, chatA.id)
      await cinna.relaunch()
      await cinna.skipOnboarding()
      await cinna.page.evaluate(() => window.api.settings.set('experimentalControllerApi', true))
      await expect.poll(() => existsSync(join(cinna.sandbox.userData, 'external-controller.json'))).toBe(true)

      let fake = await connectWhenReady(cinna, caps(KINDS))
      const ringsOf = (m: HostMessage | undefined) => m?.rings as { id: string; v: number | null; st?: string; dim?: boolean; bands?: number[]; p?: number }[]
      // The pacing moves with the clock: compared without it where only the readings matter.
      const unpaced = (rings: ReturnType<typeof ringsOf>) => rings.map(({ p: _p, ...ring }) => ring)

      await test.step('fully idle: eye 1 gauge with act status and dim plan rings, no ctx; eye 2 where with cur null', async () => {
        await expect.poll(() => eye(fake, 1)?.kind).toBe('gauge')
        await expect.poll(() => eye(fake, 2)?.kind).toBe('where')
        // The first screens go out before the snapshot of live sessions has arrived.
        await expect.poll(() => ringsOf(eye(fake, 1)).map((r) => r.v)).toEqual([40, 20])
        const e1 = eye(fake, 1)!
        const e2 = eye(fake, 2)!
        await dump('idle', e1, e2)
        expect(e1.act).toBe('status')
        expect(ringsOf(e1).map((r) => r.id)).toEqual(['week', '5h'])
        expect(ringsOf(e1).every((r) => r.dim === true)).toBe(true)
        expect(ringsOf(e1).map((r) => r.v)).toEqual([40, 20])
        expect(e2.cur).toBeNull()
      })

      const brightA = [
        { id: 'week', v: 40, st: 'ok', p: expect.any(Number) },
        { id: '5h', v: 20, st: 'ok', p: expect.any(Number) },
        { id: 'ctx', v: 50, bands: [60, 80] }
      ]

      await test.step('a finished chat that is open: its own bright rings from stored telemetry, status, an idle dot', async () => {
        await openFromList(PROMPT_A)
        await expect.poll(() => eye(fake, 2)?.dots).toEqual(['idle'])
        await expect.poll(() => ringsOf(eye(fake, 1))).toEqual(brightA)
        expect(eye(fake, 1)).toMatchObject({ kind: 'gauge', act: 'status' })
        expect(eye(fake, 2)).toMatchObject({ title: PROMPT_A, cur: 0 })
        await dump('selected-idle', eye(fake, 1), eye(fake, 2))
      })

      await test.step('one chat running: gauge with three rings and an activity, where with the title, run dot, cur 0', async () => {
        await openFromList(PROMPT_A)
        await sendIn('Alpha follow-up', 3)
        await expect.poll(() => eye(fake, 2)?.cur).toBe(0)
        await expect.poll(() => ringsOf(eye(fake, 1)).map((r) => r.id)).toEqual(['week', '5h', 'ctx'])
        const e1 = eye(fake, 1)!
        const e2 = eye(fake, 2)!
        await dump('one-running', e1, e2)
        expect(e1.kind).toBe('gauge')
        expect(typeof e1.act).toBe('string')
        expect(e1.act).not.toBe('status')
        expect(ringsOf(e1)).toEqual(brightA)
        expect(e2).toMatchObject({ kind: 'where', title: PROMPT_A, dots: ['run'], cur: 0 })
      })

      await test.step('a second running chat: both eyes rotate together after about 5 s', async () => {
        await openFromList(PROMPT_B)
        // Opened, not yet running: the running one and the open, idle one.
        await expect.poll(() => eye(fake, 2)?.dots).toEqual(['run', 'idle'])
        await sendIn('Bravo follow-up', 4)
        await expect.poll(() => eye(fake, 2)?.dots).toEqual(['run', 'run'])
        await expect.poll(() => (eye(fake, 2)?.dots as string[] | undefined)?.length).toBe(2)
        await expect.poll(() => eye(fake, 2)?.cur).toBe(0)
        expect(eye(fake, 2)?.title).toBe(PROMPT_A)
        const first1 = eye(fake, 1)
        const first2 = eye(fake, 2)
        const mark = fake.mark()
        await expect.poll(() => eye(fake, 2, mark)?.cur, { timeout: 15_000 }).toBe(1)
        const second2 = eye(fake, 2, mark)!
        expect(second2).toMatchObject({ title: PROMPT_B, dots: ['run', 'run'], cur: 1 })
        const second1 = eye(fake, 1, mark)!
        // Chat B has no stored telemetry: no plan reading is its own, no ctx.
        expect(ringsOf(second1).map((r) => r.v)).toEqual([null, null, null])
        await dump('two-rotating', first1, first2, second1, second2)
        await expect.poll(() => eye(fake, 2, fake.mark() - 1)?.cur, { timeout: 15_000 }).toBe(0)
        await expect.poll(() => eye(fake, 2)?.title, { timeout: 15_000 }).toBe(PROMPT_A)
      })

      await test.step('Quick Navigation owns the eyes while open, then the gauge and where resume', async () => {
        fake.ev('long-click')
        await expect(overlay(cinna)).toBeVisible()
        await expect.poll(() => eye(fake, 1)?.kind).toBe('list')
        const mark = fake.mark()
        // A negative: longer than the 5 s rotation, nothing of the live eyes may be sent.
        await cinna.page.waitForTimeout(6_000)
        expect(fake.messages.slice(mark).filter((m) => m.t === 'scr' && (m.kind === 'gauge' || m.kind === 'where'))).toEqual([])
        fake.ev('long-click')
        await expect(overlay(cinna)).toHaveCount(0)
        await expect.poll(() => fake.hasSince(mark, { t: 'scr', eye: 1, kind: 'gauge' })).toBe(true)
        await expect.poll(() => fake.hasSince(mark, { t: 'scr', eye: 2, kind: 'where' })).toBe(true)
      })

      await test.step('a chat that finishes unopened joins as unseen, rotates, and turns idle on opening', async () => {
        engine.calls[2].release('Alpha done.')
        await expect.poll(() => eye(fake, 2)?.dots, { timeout: 15_000 }).toEqual(['run', 'unseen'])
        const mark = fake.mark()
        // The rotation reaches it, with its own bright rings and how it ended.
        await expect.poll(() => fake.messages.slice(mark).some((m) => m.kind === 'where' && m.title === PROMPT_A && m.cur === 1), { timeout: 15_000 }).toBe(true)
        await expect.poll(() => ringsOf(eye(fake, 1)), { timeout: 15_000 }).toEqual(brightA)
        expect(eye(fake, 1)?.act).toBe('done')
        await openFromList(PROMPT_A)
        await expect.poll(() => eye(fake, 2)?.dots).toEqual(['run', 'idle'])
      })

      await test.step('a run finishing in the open chat: it stays bright with the same rings, status, an idle dot', async () => {
        engine.calls[3].release('Bravo done.')
        await openFromList(PROMPT_B)
        await expect.poll(() => eye(fake, 2)?.dots, { timeout: 15_000 }).toEqual(['idle'])
        await sendIn('Bravo again', 5)
        await expect.poll(() => eye(fake, 2)?.dots).toEqual(['run'])
        await openFromList(PROMPT_A)
        await expect.poll(() => eye(fake, 2)?.dots).toEqual(['run', 'idle'])
        engine.calls[4].release('Bravo again done.')
        await expect.poll(() => eye(fake, 2)?.dots, { timeout: 15_000 }).toEqual(['unseen', 'idle'])
        await openFromList(PROMPT_B)
        await expect.poll(() => eye(fake, 2)?.dots).toEqual(['idle'])
        await sendIn('Bravo once more', 6)
        await expect.poll(() => eye(fake, 2)?.dots).toEqual(['run'])
        await expect.poll(() => ringsOf(eye(fake, 1)).map((r) => r.id)).toEqual(['week', '5h', 'ctx'])
        const running = ringsOf(eye(fake, 1))
        const mark = fake.mark()
        engine.calls[5].release('Once more done.')
        await expect.poll(() => eye(fake, 2)?.dots, { timeout: 15_000 }).toEqual(['idle'])
        await expect.poll(() => eye(fake, 1)?.act).toBe('status')
        expect(eye(fake, 2)).toMatchObject({ title: PROMPT_B, cur: 0 })
        expect(unpaced(ringsOf(eye(fake, 1)))).toEqual(unpaced(running))
        // Never the dim screen, nor another session, on the way.
        const since = fake.messages.slice(mark)
        expect(since.filter((m) => m.kind === 'gauge' && ringsOf(m).some((r) => r.dim))).toEqual([])
        expect(since.filter((m) => m.kind === 'where' && m.title !== PROMPT_B)).toEqual([])
        await dump('selected-idle-after-run', eye(fake, 1), eye(fake, 2))
      })

      await test.step('a controller without kinds gets status screens and never a gauge or where', async () => {
        fake.close()
        await expect.poll(() => fake.closed !== null).toBe(true)
        fake = await connectWhenReady(cinna, caps())
        await sendIn('Plain follow-up', 7)
        await expect.poll(() => eye(fake, 2)?.sub).toBe('1 active')
        const e1 = eye(fake, 1)!
        const e2 = eye(fake, 2)!
        await dump('status-fallback', e1, e2)
        expect(e1.kind).toBe('status')
        expect(typeof e1.title).toBe('string')
        expect(e2).toMatchObject({ kind: 'status', title: PROMPT_B, sub: '1 active' })
        engine.calls[6].release('Plain done.')
        expect(fake.messages.filter((m) => m.t === 'scr' && (m.kind === 'gauge' || m.kind === 'where'))).toEqual([])
      })
      fake.close()
    })

    test('a session that starts waiting for the user sounds the attention cue once', async ({ cinna }) => {
      test.setTimeout(180_000)
      const peer = customAcpCommand(cinna)
      await cinna.skipOnboarding()
      await cinna.page.evaluate(() => window.api.settings.set('autoChatTitles', false))
      await cinna.page.evaluate(async ({ config, name }) => {
        const probe = await window.api.customAgents.test({ config })
        return window.api.customAgents.save({ name, config, testToken: probe.token })
      }, { config: peer.config, name: AGENT })
      await cinna.relaunch()
      await cinna.skipOnboarding()
      await cinna.page.evaluate(() => window.api.settings.set('experimentalControllerApi', true))
      await expect.poll(() => existsSync(join(cinna.sandbox.userData, 'external-controller.json'))).toBe(true)
      let fake = await connectWhenReady(cinna, caps(KINDS))
      const cues = (): number => fake.messages.filter((m) => m.t === 'snd' && m.cue === 'attention').length
      // The cue's baseline is the first read of the sessions: let the screens settle.
      await expect.poll(() => eye(fake, 2)?.kind).toBe('where')

      await cinna.page.getByRole('button', { name: 'Agents', exact: true }).click()
      await cinna.page.getByRole('button', { name: AGENT, exact: true }).click()
      const input = cinna.page.getByRole('combobox', { name: 'Type a message...', exact: true })
      await input.fill(CUSTOM_PROMPT)
      await input.press('Enter')
      const allow = cinna.page.getByRole('button', { name: 'Allow once', exact: true })
      await expect(allow).toBeVisible({ timeout: 60_000 })
      await expect.poll(cues).toBe(1)

      // A controller that connects while it waits is told nothing new.
      fake.close()
      await expect.poll(() => fake.closed !== null).toBe(true)
      expect(cues()).toBe(1)
      fake = await connectWhenReady(cinna, caps(KINDS))
      await expect.poll(() => eye(fake, 2)?.dots).toEqual(['input'])
      // A negative: longer than the list's 1 s refetch.
      await cinna.page.waitForTimeout(2_500)
      expect(cues()).toBe(0)

      // Answered and finished: still nothing.
      await allow.click()
      await expect(cinna.page.getByText(CUSTOM_ANSWER).first()).toBeVisible({ timeout: 30_000 })
      await cinna.page.waitForTimeout(5_000)
      expect(cues()).toBe(0)

      // The next question is a new wait.
      const followUp = cinna.page.getByRole('combobox', { name: /^Send a follow-up/ }).or(cinna.page.getByRole('combobox', { name: 'Type a message...', exact: true }))
      await followUp.fill(CUSTOM_PROMPT)
      await followUp.press('Enter')
      await expect.poll(cues, { timeout: 60_000 }).toBe(1)
      await cinna.page.waitForTimeout(2_500)
      expect(cues()).toBe(1)
      fake.close()
    })
  })
})
