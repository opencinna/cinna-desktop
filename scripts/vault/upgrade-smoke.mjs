#!/usr/bin/env node
// make vault-upgrade-smoke [PREV=<tag>]: a vault made by released version N still
// opens in this checkout (N+1). Test-flavor helpers on both sides, real guests, no
// prompts, nothing billed.
//
//   1. The old side is built from PREV (default: the latest release tag reachable
//      from HEAD): a git worktree in build/vault-upgrade/prev-<tag>/, PREV's pinned
//      guest (RUNTIME_PINS.vaultGuest of that tag, which must be published)
//      downloaded into build/vault-upgrade/guest-<version>/ and sha256-checked,
//      and PREV's own `FLAVOR=test sh scripts/vault/build-helper.sh` run in the
//      worktree against it.
//   2. Seed with PREV's helper and guest, over the raw frame protocol: create in a
//      throwaway SecureAgents dir with the old rootfs, cold boot + format,
//      layout.ensure, files.import of an agent folder (a nested dir, a non-ASCII
//      name), transcript.append, kv.put, runtime.install of PREV's pinned Claude
//      Code + patched adapter, and a file written by the agent user in
//      /vault/home through a gated shell. Lock, close stdin.
//   3. Open with this checkout's helper and guest (build/vault-guest/): vault.list
//      not tampered, unlock with the current rootfsPath, vaultd hello, every
//      seeded byte read back and compared by sha256, runtime.status as seeded,
//      engine.spawn claude answering ACP `initialize` (no session, no prompt), one
//      vault.json rewrite (a shorter lock timeout) that a fresh helper process
//      still verifies. Then destroy.
//
//   node scripts/vault/upgrade-smoke.mjs [--prev <tag>] [--keep]
//
// SMOKE_KEEP=1 (or --keep) keeps the temp dir and the vault. UPGRADE_BUILD_ADAPTER=1
// builds PREV's adapter tar in the worktree (npm ci + electron-vite build) even
// when a byte-identical one (same sha256 as PREV's pin) is already at hand.
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { copyFileSync, createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const require = createRequire(import.meta.url)
const { assetNames, lockMismatches, readGuestLock, readVaultGuestPin } = require('./guest-pin.cjs')

const WORK = join(ROOT, 'build/vault-upgrade')
const CACHE = join(WORK, 'cache')
const KEEP = process.env.SMOKE_KEEP === '1' || process.argv.includes('--keep')
const GUEST_PLATFORM = 'linux-arm64'
// Like helper-smoke: a short unlock window and hold cap, so a step that outlasts them
// without a renewed hold locks the vault and fails, as it would for a real long turn.
const WINDOW_MS = 5000
const HOLD_MAX_MS = 20_000
const TEST_ENV = {
  CINNA_VAULT_TEST_SCREEN_LOCKED: '0',
  CINNA_VAULT_TEST_WINDOW_MS: String(WINDOW_MS),
  CINNA_VAULT_TEST_HOLD_MAX_MS: String(HOLD_MAX_MS)
}
const CHECK_INIT = { protocolVersion: 1, clientCapabilities: { elicitation: { form: {} } }, clientInfo: { name: 'cinna-desktop', version: '1' } }

const t0 = Date.now()
const stamp = () => `${String(Date.now() - t0).padStart(7)} ms`
const say = (...a) => console.log(stamp(), ...a)
let failures = 0
function check(ok, what, extra = '') {
  if (!ok) failures++
  console.log(stamp(), ok ? 'PASS' : 'FAIL', what, extra)
}
function die(message) {
  console.error(`vault-upgrade-smoke: ${message}`)
  process.exit(1)
}
/** Runs `fn`; a throw is one FAIL line, never the end of the run. */
async function step(name, fn) {
  const s = Date.now()
  try {
    const r = await fn()
    say(`step ${name}: ${Date.now() - s} ms`)
    return r
  } catch (e) {
    failures++
    say(`FAIL step ${name} after ${Date.now() - s} ms: ${e?.message ?? e}`)
    return undefined
  }
}
const sha = (data) => createHash('sha256').update(data).digest('hex')
function sha256File(path) {
  return new Promise((res, rej) => {
    const h = createHash('sha256')
    createReadStream(path).on('data', (c) => h.update(c)).on('end', () => res(h.digest('hex'))).on('error', rej)
  })
}
async function verified(path, sha256, size) {
  if (!existsSync(path) || !statSync(path).isFile()) return false
  if (size !== undefined && statSync(path).size !== size) return false
  return (await sha256File(path)) === sha256
}
async function download(url, dest, sha256, size) {
  mkdirSync(dirname(dest), { recursive: true })
  const part = `${dest}.part`
  rmSync(part, { force: true })
  say(`downloading ${url}`)
  const response = await fetch(url, { redirect: 'follow' })
  if (!response.ok || !response.body) die(`${url}: HTTP ${response.status}`)
  await pipeline(Readable.fromWeb(response.body), createWriteStream(part))
  if (sha256 && !(await verified(part, sha256, size))) {
    rmSync(part, { force: true })
    die(`${url}: the downloaded bytes are not the pinned ones (sha256 ${sha256.slice(0, 12)}…); nothing kept`)
  }
  renameSync(part, dest)
}
const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: 'utf8', ...opts })
const flavorOf = (app) => run('/usr/libexec/PlistBuddy', ['-c', 'Print :CinnaVaultFlavor', join(app, 'Contents/Info.plist')]).stdout?.trim() ?? ''
const bundledLock = (app) => readGuestLock(join(app, 'Contents/Resources/guest'))

// ---- 1. the old side, built from PREV ------------------------------------------
const prevAt = process.argv.indexOf('--prev')
const PREV = (prevAt > 0 ? process.argv[prevAt + 1] : '') || process.env.PREV || run('git', ['-C', ROOT, 'describe', '--tags', '--abbrev=0']).stdout.trim()
if (!/^[A-Za-z0-9._-]{1,64}$/.test(PREV)) die(`no usable PREV tag (got "${PREV}"); pass PREV=<tag>`)
const prevCommit = run('git', ['-C', ROOT, 'rev-parse', '--verify', '--quiet', `${PREV}^{commit}`]).stdout.trim()
if (!prevCommit) die(`${PREV} is not a tag or commit in this repository`)
const PREV_DIR = join(WORK, `prev-${PREV}`)
mkdirSync(WORK, { recursive: true })
if (!existsSync(PREV_DIR)) {
  say(`git worktree add ${PREV_DIR} ${PREV}`)
  const add = run('git', ['-C', ROOT, 'worktree', 'add', '--detach', PREV_DIR, prevCommit])
  if (add.status !== 0) die(`git worktree add failed: ${add.stderr}`)
} else {
  const head = run('git', ['-C', PREV_DIR, 'rev-parse', 'HEAD']).stdout.trim()
  if (head !== prevCommit) die(`${PREV_DIR} is at ${head.slice(0, 10)}, not ${PREV} (${prevCommit.slice(0, 10)}); remove it (git worktree remove --force ${PREV_DIR}) and rerun`)
  say(`reusing the worktree ${PREV_DIR}`)
}

let prevPin
try {
  prevPin = readVaultGuestPin(PREV_DIR)
} catch (error) {
  die(`${PREV} has no readable RUNTIME_PINS.vaultGuest (${error.message}): it shipped no Agent Vault guest to upgrade from`)
}
if (!prevPin.published) die(`${PREV} pins guest ${prevPin.version} unpublished (published: false): that release shipped no vault, so there is nothing to upgrade from`)
const curPin = readVaultGuestPin(ROOT)
say(`PREV ${PREV} → guest ${prevPin.version} (root ${prevPin.rootHash.slice(0, 12)}…); this checkout pins guest ${curPin.version}`)
if (prevPin.rootHash === curPin.rootHash) say('NOTE both sides pin the same guest image: the run still crosses helper builds, not guests')

// PREV's guest assets, cached and checked against PREV's pin.
const PREV_GUEST = join(WORK, `guest-${prevPin.version}`)
for (const [key, file] of [['kernel', 'Image'], ['initrd', 'initrd.img'], ['rootfs', 'rootfs.img']]) {
  const dest = join(PREV_GUEST, file)
  if (await verified(dest, prevPin[key].sha256, prevPin[key].size)) continue
  rmSync(dest, { force: true })
  await download(prevPin[key].url, dest, prevPin[key].sha256, prevPin[key].size)
}
{
  const lockPath = join(PREV_GUEST, 'guest.lock.json')
  if (!existsSync(lockPath)) {
    const name = assetNames(prevPin.version).lock
    await download(prevPin.rootfs.url.replace(/[^/]+$/, name), lockPath, null)
  }
  const problems = lockMismatches(readGuestLock(PREV_GUEST), prevPin)
  if (problems.length > 0) {
    rmSync(lockPath, { force: true })
    die(`the published ${assetNames(prevPin.version).lock} is not ${PREV}'s pin: ${problems.join('; ')}`)
  }
}
const PREV_ROOTFS = join(PREV_GUEST, 'rootfs.img')
say(`guest ${prevPin.version}: Image, initrd.img, rootfs.img sha256-checked; lock matches the pin`)

// PREV's own test helper, built in the worktree against that guest (reused when it is that build already).
const PREV_APP = join(PREV_DIR, 'resources/vault/VaultHelper.app')
if (!(flavorOf(PREV_APP) === 'test' && bundledLock(PREV_APP)?.rootHash === prevPin.rootHash)) {
  say(`building ${PREV}'s test helper in the worktree against guest ${prevPin.version}`)
  const b = spawnSync('sh', [join(PREV_DIR, 'scripts/vault/build-helper.sh')], { stdio: 'inherit', env: { ...process.env, FLAVOR: 'test', VAULT_GUEST_DIR: PREV_GUEST } })
  if (b.status !== 0) die(`${PREV}'s build-helper.sh failed`)
} else {
  say(`reusing ${PREV}'s test helper (guest ${prevPin.version})`)
}
const PREV_HELPER = join(PREV_APP, 'Contents/MacOS/VaultHelper')

// This checkout's side.
const CUR_GUEST = join(ROOT, 'build/vault-guest')
const CUR_ROOTFS = join(CUR_GUEST, 'rootfs.img')
const curLock = readGuestLock(CUR_GUEST)
if (!curLock || !existsSync(CUR_ROOTFS)) die('no current guest in build/vault-guest/ (guest.lock.json + rootfs.img): run make vault-image')
const curLockProblems = lockMismatches(curLock, curPin)
if (curLockProblems.length > 0) say(`NOTE build/vault-guest/ is guest ${curLock.version}, not this checkout's pin ${curPin.version} (${curLockProblems[0]}); opening with what is built`)
const CUR_APP = join(ROOT, 'resources/vault/VaultHelper.app')
const CUR_HELPER = join(CUR_APP, 'Contents/MacOS/VaultHelper')
if (flavorOf(CUR_APP) !== 'test') die('resources/vault/VaultHelper.app is not a test-flavor helper: run FLAVOR=test sh scripts/vault/build-helper.sh')
if (bundledLock(CUR_APP)?.rootHash !== curLock.rootHash) die('resources/vault/VaultHelper.app was built for another guest than build/vault-guest/: run FLAVOR=test sh scripts/vault/build-helper.sh')

// PREV's Claude runtime, from PREV's pins (imported by Node's type stripping; the file has no imports).
const prevPins = (await import(join(PREV_DIR, 'src/shared/runtimePins.ts'))).RUNTIME_PINS
const curPins = (await import(join(ROOT, 'src/shared/runtimePins.ts'))).RUNTIME_PINS
const prevClaude = prevPins.claude
const claudeAsset = prevClaude.assets[GUEST_PLATFORM]
if (!claudeAsset?.url) die(`${PREV} pins no ${GUEST_PLATFORM} Claude Code`)
const claudeExe = await (async () => {
  const name = `claude-${prevClaude.cli}-${GUEST_PLATFORM}`
  const mine = join(CACHE, name, 'claude')
  // move-smoke's cache (build/vault-guest/smoke/userData), when it holds the same bytes.
  for (const p of [mine, join(ROOT, 'build/vault-guest/smoke/userData/vault/runtime', name, 'claude')]) {
    if (await verified(p, claudeAsset.sha256, claudeAsset.size)) return p
  }
  await download(claudeAsset.url, mine, claudeAsset.sha256, claudeAsset.size)
  return mine
})()
const adapterSha = prevClaude.vaultAdapterTarSha256
const adapterLabel = `${prevClaude.adapter}-${prevClaude.adapterPatchedSha256.slice(0, 8)}`
const adapterTar = await (async () => {
  const cached = join(CACHE, `claude-adapter-${adapterSha}.tar`)
  const worktreeTar = join(PREV_DIR, 'out/vault/claude-adapter.tar')
  // The tar is content-pinned: any file with PREV's sha256 is the bytes PREV's build writes.
  const candidates = process.env.UPGRADE_BUILD_ADAPTER === '1' ? [] : [cached, worktreeTar, join(ROOT, 'out/vault/claude-adapter.tar')]
  for (const p of candidates) {
    if (await verified(p, adapterSha)) {
      if (p !== cached) { mkdirSync(CACHE, { recursive: true }); copyFileSync(p, cached) }
      say(`adapter tar ${adapterSha.slice(0, 12)}… from ${p.slice(ROOT.length + 1)}`)
      return cached
    }
  }
  say(`building ${PREV}'s adapter tar in the worktree (npm ci, npx electron-vite build)`)
  if (!existsSync(join(PREV_DIR, 'node_modules'))) {
    const ci = spawnSync('npm', ['ci'], { cwd: PREV_DIR, stdio: 'inherit' })
    if (ci.status !== 0) die(`npm ci in ${PREV_DIR} failed`)
  }
  const b = spawnSync('npx', ['electron-vite', 'build'], { cwd: PREV_DIR, stdio: 'inherit' })
  if (b.status !== 0) die(`npx electron-vite build in ${PREV_DIR} failed`)
  if (!(await verified(worktreeTar, adapterSha))) die(`${PREV}'s build wrote an adapter tar that is not its own pin (${adapterSha.slice(0, 12)}…)`)
  mkdirSync(CACHE, { recursive: true })
  copyFileSync(worktreeTar, cached)
  return cached
})()
say(`Claude ${prevClaude.cli} (${GUEST_PLATFORM}) and adapter ${adapterLabel} sha256-checked against ${PREV}'s pins`)

// ---- the helper, over its frame protocol (protocol.ts HELPER_FRAME_*) ---------------
const T = { ctl: 0, data: 1, eof: 2, rst: 3 }
const MAX_PAYLOAD = 256 * 1024
function frame(type, channel, payload = Buffer.alloc(0)) {
  const head = Buffer.alloc(9)
  head.writeUInt32BE(5 + payload.length, 0)
  head.writeUInt8(type, 4)
  head.writeUInt32BE(channel, 5)
  return Buffer.concat([head, payload])
}

function startHelper(binary, label) {
  const proc = spawn(binary, [], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...TEST_ENV } })
  const stderrLog = []
  proc.stderr.on('data', (d) => {
    for (const line of String(d).split('\n').filter(Boolean)) { stderrLog.push(line); console.log(stamp(), `  [${label}]`, line) }
  })
  const exited = new Promise((r) => proc.on('exit', (code, signal) => r({ code, signal })))
  let nextId = 1
  const pending = new Map()
  const events = []
  const eventWaiters = []
  const channels = new Map()
  const chan = (ch) => {
    let c = channels.get(ch)
    if (!c) { c = { chunks: [], eof: false, rst: null, waiters: [], onData: null }; channels.set(ch, c) }
    return c
  }
  let buf = Buffer.alloc(0)
  proc.stdout.on('data', (d) => {
    buf = Buffer.concat([buf, d])
    while (buf.length >= 4) {
      const len = buf.readUInt32BE(0)
      if (buf.length < 4 + len) break
      const type = buf.readUInt8(4), ch = buf.readUInt32BE(5), payload = Buffer.from(buf.subarray(9, 4 + len))
      buf = buf.subarray(4 + len)
      if (type === T.ctl) {
        const msg = JSON.parse(payload.toString('utf8'))
        if (msg.id !== undefined) {
          const p = pending.get(msg.id); pending.delete(msg.id)
          msg.error ? p?.reject(Object.assign(new Error(`${msg.error.code}: ${msg.error.message}`), { code: msg.error.code })) : p?.resolve(msg.result)
        } else {
          events.push(msg)
          if (msg.event === 'vault.state') say(`  [${label}] event vault.state`, msg.state, msg.error ?? '')
          for (const w of [...eventWaiters]) if (w.pred(msg)) { eventWaiters.splice(eventWaiters.indexOf(w), 1); w.resolve(msg) }
        }
      } else {
        const c = chan(ch)
        if (type === T.data) { if (c.onData) c.onData(payload); else c.chunks.push(payload) }
        if (type === T.eof) c.eof = true
        if (type === T.rst) c.rst = payload.toString('utf8') || 'rst'
        for (const w of [...c.waiters]) w()
      }
    }
  })
  /** Writes to the helper's stdin, waiting for a drain when the pipe is full. */
  const write = async (bytes) => { if (!proc.stdin.write(bytes)) await once(proc.stdin, 'drain') }
  function call(method, params = {}) {
    const id = nextId++
    proc.stdin.write(frame(T.ctl, 0, Buffer.from(JSON.stringify({ id, method, params }))))
    return new Promise((res, rej) => pending.set(id, { resolve: res, reject: rej }))
  }
  function waitEvent(pred, ms = 60_000) {
    return new Promise((res, rej) => {
      const w = { pred, resolve: res }
      eventWaiters.push(w)
      setTimeout(() => { const i = eventWaiters.indexOf(w); if (i >= 0) { eventWaiters.splice(i, 1); rej(new Error('event timeout')) } }, ms)
    })
  }
  const send = (ch, text) => proc.stdin.write(frame(T.data, ch, Buffer.from(text)))
  const channelText = (ch) => Buffer.concat(chan(ch).chunks).toString('utf8')
  function waitChannel(ch, pred, ms = 30_000) {
    const c = chan(ch)
    return new Promise((res, rej) => {
      const test = () => { if (pred(channelText(ch), c)) { c.waiters.splice(c.waiters.indexOf(test), 1); res(channelText(ch)) } }
      c.waiters.push(test)
      setTimeout(() => { const i = c.waiters.indexOf(test); if (i >= 0) { c.waiters.splice(i, 1); rej(new Error(`channel ${ch} timeout; got: ${channelText(ch).slice(-400)}`)) } }, ms)
      test()
    })
  }
  const closeChannel = (ch) => { proc.stdin.write(frame(T.eof, ch)); proc.stdin.write(frame(T.rst, ch)) }

  /** A vaultd control connection that stays open: requests by id, notifications to listeners. */
  async function control(vaultId) {
    const { channel } = await call('channel.open', { vaultId })
    const c = chan(channel)
    let id = 0
    let text = ''
    const waiting = new Map()
    const listeners = new Set()
    c.onData = (bytes) => {
      text += bytes.toString('utf8')
      let nl
      while ((nl = text.indexOf('\n')) >= 0) {
        const line = text.slice(0, nl); text = text.slice(nl + 1)
        let msg
        try { msg = JSON.parse(line) } catch { continue }
        if (msg.id !== undefined && waiting.has(msg.id)) { waiting.get(msg.id)(msg); waiting.delete(msg.id) } else if (msg.method) for (const l of listeners) l(msg)
      }
    }
    send(channel, '{"type":"control"}\n')
    return {
      request(method, params = {}, ms = 120_000) {
        const i = ++id
        send(channel, JSON.stringify({ jsonrpc: '2.0', id: i, method, params }) + '\n')
        return new Promise((res, rej) => {
          const timer = setTimeout(() => { waiting.delete(i); rej(new Error(`vaultd ${method}: no answer in ${ms} ms`)) }, ms)
          waiting.set(i, (msg) => {
            clearTimeout(timer)
            msg.error ? rej(Object.assign(new Error(`vaultd ${method}: ${msg.error.data?.code ?? msg.error.code} ${msg.error.message}`), { rpc: msg.error })) : res(msg.result)
          })
        })
      },
      /** The notification `method` for `stream` (or its stream.error), listening from now. */
      waitFor(method, stream, ms = 600_000) {
        return new Promise((res, rej) => {
          const timer = setTimeout(() => { listeners.delete(l); rej(new Error(`no ${method} in ${ms} ms`)) }, ms)
          const l = (msg) => {
            if (msg.params?.stream !== stream()) return
            if (msg.method === method || msg.method === 'stream.error') {
              clearTimeout(timer); listeners.delete(l)
              msg.method === method ? res(msg.params) : rej(new Error(`stream.error: ${msg.params.message}`))
            }
          }
          listeners.add(l)
        })
      },
      close: () => closeChannel(channel)
    }
  }

  /** Attach `stream` on a fresh channel and push `chunks` into it, then EOF. */
  async function push(vaultId, stream, chunks) {
    const { channel } = await call('channel.open', { vaultId })
    send(channel, JSON.stringify({ type: 'attach', stream }) + '\n')
    const hash = createHash('sha256')
    let bytes = 0
    for await (const chunk of chunks) {
      hash.update(chunk); bytes += chunk.length
      for (let o = 0; o < chunk.length; o += MAX_PAYLOAD) await write(frame(T.data, channel, chunk.subarray(o, o + MAX_PAYLOAD)))
    }
    await write(frame(T.eof, channel))
    return { channel, sha256: hash.digest('hex'), bytes }
  }

  /** One vaultd call on its own control connection. */
  async function vaultd(vaultId, method, params = {}) {
    const conn = await control(vaultId)
    try { return await conn.request(method, params) } finally { conn.close() }
  }

  /** Runs `script` in a gated terminal (the agent user) inside the guest; resolves with its output. */
  async function guestShell(vaultId, approvalDetail, script) {
    const term = await call('vault.approve', { vaultId, action: 'terminal', detail: approvalDetail({ method: 'exec', preset: 'shell' }) })
    const { stream } = await vaultd(vaultId, 'exec', { preset: 'shell', token: term.token })
    const { channel } = await call('channel.open', { vaultId })
    send(channel, JSON.stringify({ type: 'attach', stream }) + '\n')
    send(channel, script + '; echo SHELL-DONE; exit\n')
    const out = await waitChannel(channel, (t, c) => c.eof || c.rst || /SHELL-DONE\s/.test(t), 90_000)
    proc.stdin.write(frame(T.rst, channel))
    return out
  }

  /** Keeps `vaultId` unlocked the way a long turn would: a fresh hold before the current one reaches the cap. */
  function keepOpen(vaultId, tag) {
    let n = 0
    let cur = `${tag}-0`
    const ready = call('vault.hold', { vaultId, holdId: cur })
    const timer = setInterval(() => {
      const prev = cur
      cur = `${tag}-${++n}`
      call('vault.hold', { vaultId, holdId: cur }).finally(() => call('vault.release', { vaultId, holdId: prev })).catch(() => {})
    }, HOLD_MAX_MS / 4)
    return { ready, stop: async () => { clearInterval(timer); await call('vault.release', { vaultId, holdId: cur }).catch(() => {}) } }
  }

  async function close(ms = 30_000) {
    proc.stdin.end()
    return Promise.race([exited, new Promise((r) => setTimeout(() => r(null), ms))])
  }

  return { proc, call, waitEvent, events, stderrLog, control, push, vaultd, guestShell, keepOpen, close, exited, waitChannel, send, chan }
}

async function* fileChunks(path) {
  for await (const chunk of createReadStream(path, { highWaterMark: 1024 * 1024 })) yield chunk
}
/** A tar of `entries` (relative to `cwd`), with the flags main's tarFiles uses on macOS. */
async function* tarOf(cwd, entries) {
  const child = spawn('tar', ['-c', '-f', '-', '-C', cwd, '--no-recursion', '--no-mac-metadata', '--no-xattrs', '--no-acls', '--no-fflags', '--format', 'pax', '-T', '-'],
    { stdio: ['pipe', 'pipe', 'pipe'], env: { PATH: process.env.PATH ?? '/usr/bin:/bin', COPYFILE_DISABLE: '1', LANG: 'C' } })
  let stderr = ''
  child.stderr.on('data', (d) => { stderr += d })
  child.stdin.end(entries.map((e) => `${e}\n`).join(''))
  const exited = new Promise((r) => child.on('close', r))
  for await (const chunk of child.stdout) yield chunk
  const code = await exited
  if (code !== 0) throw new Error(`tar failed (${code}): ${stderr.trim()}`)
}

// ---- 2. seed with PREV's helper and guest ------------------------------------------
const dir = mkdtempSync(join(tmpdir(), 'cinna-vault-upgrade-'))
const secureAgents = join(dir, 'SecureAgents')
const vaultId = `upgrade-${randomBytes(4).toString('hex')}`
const prevProtocol = await import(join(PREV_DIR, 'src/shared/vault/protocol.ts'))
const curProtocol = await import(join(ROOT, 'src/shared/vault/protocol.ts'))

// The agent folder: a nested dir, a non-ASCII name, a binary file.
const folder = join(dir, 'agent-src')
const files = {
  'upgrade-marker.txt': Buffer.from(`seeded by ${PREV} on guest ${prevPin.version}\n`),
  'nested/deeper/data.bin': randomBytes(300 * 1024),
  ['ünïcødé-名前.md'.normalize('NFC')]: Buffer.from('# Ünïcødé\n\nnon-ASCII name, non-ASCII body: 名前 ✓\n'),
  'CLAUDE.md': Buffer.from('Upgrade smoke agent.\n')
}
for (const [rel, data] of Object.entries(files)) {
  mkdirSync(join(folder, dirname(rel)), { recursive: true })
  writeFileSync(join(folder, rel), data)
}
const folderEntries = ['nested', 'nested/deeper', ...Object.keys(files)]
const fileSha = Object.fromEntries(Object.entries(files).map(([rel, data]) => [rel, sha(data)]))
const chatId = `chat-${randomBytes(6).toString('hex')}`
const transcriptOps = [
  { op: 'chat', title: 'Upgrade smoke ✓', updatedAt: 1764763200000 },
  { op: 'put', table: 'messages', row: { id: 'm1', role: 'user', content: 'hello from the old build', createdAt: 1764763200001 } },
  { op: 'put', table: 'messages', row: { id: 'm2', role: 'assistant', content: 'Ünïcødé reply 名前', createdAt: 1764763200002 } },
  { op: 'put', table: 'inflight', row: { id: 'i1', state: 'done' } },
  { op: 'delete', table: 'inflight', id: 'i1' }
]
const kvKey = 'upgrade.smoke:marker'
const kvValue = { seededBy: PREV, guest: prevPin.version, nested: [1, 2, 'ü'], at: Date.now() }
const homeText = `home-${randomBytes(8).toString('hex')}\n`
const seeded = { runtimes: null, vaultImageVersion: null }

say(`== old side: ${PREV} helper + guest ${prevPin.version}, SecureAgents in ${dir}`)
const old = startHelper(PREV_HELPER, `${PREV} helper`)
try {
  const hello = await step('old helper hello', () => old.call('hello', { protocol: 1 }))
  check(hello?.flavor === 'test', 'old helper is the test flavor', JSON.stringify(hello))
  check(hello?.protocol === 1, 'old helper speaks helper protocol 1', `protocol ${hello?.protocol}`)
  check(hello?.guest?.version === prevPin.version && hello?.guest?.rootHash === prevPin.rootHash, `old helper boots guest ${prevPin.version}`, JSON.stringify(hello?.guest))
  const created = await step('vault.create (old rootfs)', () => old.call('vault.create', {
    dir: secureAgents, vaultId, agentId: 'folder:upgrade-smoke', agentName: 'Upgrade Smoke',
    engine: 'claude', sizeBytes: 1024 ** 3, egress: { hosts: ['api.anthropic.com'] }, rootfsPath: PREV_ROOTFS
  }))
  check(created?.vault?.state === 'stopped', 'created', JSON.stringify(created?.vault))
  seeded.vaultImageVersion = created?.vault?.imageVersion ?? null
  const unlocked = await step('vault.unlock (cold boot + LUKS format on the old guest)', () => old.call('vault.unlock', { vaultId, purpose: 'upgrade smoke seed' }))
  check(unlocked?.state === 'unlocked', 'old side unlocked')
  const hold = old.keepOpen(vaultId, 'seed')
  await hold.ready.catch(() => {})
  try {
    const vh = await step('old vaultd hello', () => old.vaultd(vaultId, 'hello'))
    check(vh?.protocol === 1 && vh?.fake === false, 'old vaultd answers inside the VM', JSON.stringify(vh))
    await step('layout.ensure', () => old.vaultd(vaultId, 'layout.ensure'))

    const conn = await step('old vaultd control connection', () => old.control(vaultId))
    if (conn) {
      // Inside step: a refusal is a FAIL line, not a throw that skips the cleanup at the end.
      const moveIn = await step('move-in approval', () => old.call('vault.approve', { vaultId, action: 'move-in', detail: 'upgrade smoke' }))
      await step('files.import of the agent folder', async () => {
        let stream = null
        const done = conn.waitFor('files.imported', () => stream)
        stream = (await conn.request('files.import', { dest: 'agent', token: moveIn.token })).stream
        const { channel } = await old.push(vaultId, stream, tarOf(folder, folderEntries))
        const r = await done
        old.proc.stdin.write(frame(T.rst, channel))
        check(r.files >= Object.keys(files).length, 'files.imported counts the seeded files', JSON.stringify(r))
      })
      await step('transcript.append', async () => {
        await conn.request('transcript.append', { chatId, ops: transcriptOps.slice(0, 2) })
        await conn.request('transcript.append', { chatId, ops: transcriptOps.slice(2) })
      })
      await step('kv.put', () => conn.request('kv.put', { key: kvKey, value: kvValue }))

      // runtime.install the way PREV's runtimeInstall.ts does: a move-in (or install) session token,
      // the pinned sha256 as expectedSha256, the bytes on an attached stream, the guest's report checked.
      const install = async (artifact) => {
        let stream = null
        const done = conn.waitFor('runtime.installed', () => stream)
        stream = (await conn.request('runtime.install', {
          engine: 'claude', version: artifact.version, kind: artifact.kind, name: artifact.name, expectedSha256: artifact.sha256, token: moveIn.token
        })).stream
        const sent = await old.push(vaultId, stream, fileChunks(artifact.path))
        const r = await done
        old.proc.stdin.write(frame(T.rst, sent.channel))
        check(sent.sha256 === artifact.sha256 && r.sha256 === artifact.sha256 && r.bytes === sent.bytes,
          `runtime.install claude ${artifact.kind} ${artifact.version}: the guest hashed the pin`, `${r.sha256.slice(0, 12)}…, ${r.bytes} bytes`)
      }
      await step(`runtime.install Claude Code ${prevClaude.cli}`, () => install({ kind: 'executable', version: prevClaude.cli, name: 'claude', sha256: claudeAsset.sha256, path: claudeExe }))
      await step(`runtime.install adapter ${adapterLabel}`, () => install({ kind: 'adapter', version: adapterLabel, name: 'claude-agent-acp', sha256: adapterSha, path: adapterTar }))
      const st = await step('runtime.status (old)', () => conn.request('runtime.status'))
      seeded.runtimes = st?.runtimes ?? null
      check(st?.runtimes?.some((r) => r.kind === 'executable' && r.version === prevClaude.cli && r.sha256 === claudeAsset.sha256) &&
        st?.runtimes?.some((r) => r.kind === 'adapter' && r.version === adapterLabel && r.sha256 === adapterSha), 'old runtime.status lists the Claude runtime and adapter', JSON.stringify(st?.runtimes))
      conn.close()
    }

    await step('agent user writes /vault/home', async () => {
      const out = await old.guestShell(vaultId, prevProtocol.approvalDetail,
        `printf '%s\\n' '${homeText.trim()}' > /vault/home/upgrade-home.txt; echo "HSHA=$(sha256sum /vault/home/upgrade-home.txt | cut -c1-64)"; echo "WHO=$(id -un)"`)
      check(new RegExp(`HSHA=${sha(homeText)}`).test(out) && /WHO=agent\b/.test(out), 'the agent user wrote /vault/home/upgrade-home.txt', /HSHA=[0-9a-f]+/.exec(out)?.[0] ?? out.slice(-300))
    })
  } finally {
    await hold.stop()
  }
  await step('vault.lock (old)', () => old.call('vault.lock', { vaultId }))
} finally {
  const ex = await old.close()
  check(ex !== null, 'old helper exits on stdin close', JSON.stringify(ex))
  if (ex === null) old.proc.kill('SIGKILL')
}
say(`seeded: ${Object.keys(files).length} agent files, ${transcriptOps.length} transcript ops, kv ${kvKey}, home file, runtime rows ${seeded.runtimes?.length ?? 0}`)

// ---- 3. open with this checkout's helper and guest ----------------------------------
say(`== new side: this checkout's helper + guest ${curLock.version}`)
const cur = startHelper(CUR_HELPER, 'current helper')
try {
  const hello = await step('current helper hello', () => cur.call('hello', { protocol: 1 }))
  check(hello?.flavor === 'test' && hello?.protocol === 1, 'current helper is the test flavor on helper protocol 1', JSON.stringify(hello))
  check(hello?.guest?.rootHash === curLock.rootHash, `current helper boots guest ${curLock.version}`, JSON.stringify(hello?.guest))
  const listed = await step('vault.list (current)', () => cur.call('vault.list', { dir: secureAgents }))
  const entry = listed?.vaults?.find((v) => v.vaultId === vaultId)
  check(entry?.state === 'stopped', `the current helper verifies the vault ${PREV} made (not tampered)`, JSON.stringify(entry))
  check(entry?.imageVersion === seeded.vaultImageVersion, 'its vault.json is the one the old helper wrote', `imageVersion ${entry?.imageVersion}`)
  const unlocked = await step('vault.unlock with the current rootfsPath', () => cur.call('vault.unlock', { vaultId, purpose: 'upgrade smoke open', rootfsPath: CUR_ROOTFS }))
  check(unlocked?.state === 'unlocked', `unlocked on guest ${curLock.version}`, JSON.stringify(unlocked))
  const hold = cur.keepOpen(vaultId, 'open')
  await hold.ready.catch(() => {})
  try {
    const vh = await step('current vaultd hello', () => cur.vaultd(vaultId, 'hello'))
    check(vh?.protocol === 1 && vh?.layoutReady === true && vh?.fake === false, 'vaultd hello: layoutReady on the existing disk', JSON.stringify(vh))
    check(vh?.image?.version === curLock.version, `the guest that booted is ${curLock.version}`, `image ${vh?.image?.version}`)
    const conn = await step('current vaultd control connection', () => cur.control(vaultId))
    if (conn) {
      await step('files.stat of every seeded file', async () => {
        const { entries } = await conn.request('files.stat', { paths: Object.keys(files) })
        for (const [i, rel] of Object.keys(files).entries()) {
          const e = entries[i]
          check(e?.type === 'file' && e?.rel === rel && e?.size === files[rel].length, `files.stat ${rel}`, JSON.stringify(e))
        }
        const dirs = (await conn.request('files.stat', { paths: ['nested', 'nested/deeper'] })).entries
        check(dirs.every((e) => e.type === 'dir'), 'files.stat: the nested folders are folders', JSON.stringify(dirs))
      })
      for (const rel of Object.keys(files)) {
        await step(`files.read ${rel}`, async () => {
          const r = await conn.request('files.read', { path: rel, maxBytes: 10 * 1024 * 1024 })
          const got = Buffer.from(r.bytes, 'base64')
          check(sha(got) === fileSha[rel] && r.truncated === false && r.rel === rel, `files.read ${rel}: sha256 as seeded`, sha(got).slice(0, 12))
        })
      }
      await step('transcript.read', async () => {
        const r = await conn.request('transcript.read', { chatId })
        check(isDeepStrictEqual(r.ops, transcriptOps), 'transcript.read: the ops as appended', `${r.ops?.length} ops`)
        const l = await conn.request('transcript.list')
        check(l.chatIds?.includes(chatId), 'transcript.list names the chat')
      })
      await step('kv.get', async () => {
        const r = await conn.request('kv.get', { key: kvKey })
        check(isDeepStrictEqual(r.value, kvValue), 'kv.get: the value as put', JSON.stringify(r.value))
      })
      await step('runtime.status (current)', async () => {
        const st = await conn.request('runtime.status')
        check(seeded.runtimes !== null && isDeepStrictEqual(st.runtimes, seeded.runtimes), 'runtime.status: the seeded Claude runtime and adapter', JSON.stringify(st.runtimes))
        // Would this checkout's launcher run them (vaultLauncher.ts compares version + sha256 with its pins)?
        const c = curPins.claude
        const exeNow = { version: c.cli, sha256: c.assets[GUEST_PLATFORM]?.sha256 }
        const adNow = { version: `${c.adapter}-${c.adapterPatchedSha256.slice(0, 8)}`, sha256: c.vaultAdapterTarSha256 }
        const last = (adapter) => [...st.runtimes].reverse().find((r) => r.engine === 'claude' && (r.kind === 'adapter') === adapter)
        // The launch gate also runs the one earlier adapter the pin accepts (`vaultAdapterEarlier`).
        const adapters = [adNow, ...(c.vaultAdapterEarlier ? [{ version: `${c.adapter}-${c.vaultAdapterEarlier.patchedSha256.slice(0, 8)}`, sha256: c.vaultAdapterEarlier.tarSha256 }] : [])]
        const accepted = adapters.some((a) => last(true)?.version === a.version && last(true)?.sha256 === a.sha256)
        const same = last(false)?.version === exeNow.version && last(false)?.sha256 === exeNow.sha256 && accepted
        say(same ? `  this checkout runs the seeded Claude runtime and adapter: the vault runs without Update dependencies`
          : `  NOTE this checkout pins Claude ${exeNow.version} / adapter ${adNow.version}: the app would ask for Update dependencies (expected after a pin bump)`)
      })
      await step('engine.spawn claude → ACP initialize', async () => {
        let stream = null
        const exit = conn.waitFor('engine.exit', () => stream, 120_000).catch(() => null)
        const spawned = await conn.request('engine.spawn', { engine: 'claude', options: { extraEnv: {}, mode: 'default' } })
        stream = spawned.stream
        const { channel } = await cur.call('channel.open', { vaultId })
        cur.send(channel, JSON.stringify({ type: 'attach', stream }) + '\n')
        cur.send(channel, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: CHECK_INIT }) + '\n')
        const text = await cur.waitChannel(channel, (t, c) => c.eof || c.rst || t.split('\n').some((l) => { try { return JSON.parse(l).id === 1 } catch { return false } }), 90_000)
        const reply = text.split('\n').map((l) => { try { return JSON.parse(l) } catch { return null } }).find((m) => m?.id === 1)
        check(reply?.result?.protocolVersion === 1, `the seeded engine answers initialize on guest ${curLock.version}`, JSON.stringify(reply?.result?.agentInfo ?? reply?.error ?? text.slice(-300)))
        await conn.request('engine.kill', { stream }).catch(() => {})
        cur.proc.stdin.write(frame(T.rst, channel))
        await Promise.race([exit, new Promise((r) => setTimeout(r, 10_000))])
      })
      conn.close()
    }
    await step('/vault/home as the agent user', async () => {
      const out = await cur.guestShell(vaultId, curProtocol.approvalDetail,
        'echo "HSHA=$(sha256sum /vault/home/upgrade-home.txt | cut -c1-64)"; echo "HOWN=$(stat -c %U /vault/home/upgrade-home.txt)"; echo "WHO=$(id -un)"; ' +
        'touch /vault/home/after-upgrade && echo "HWRITE=y$?"; touch /vault/agent/after-upgrade && echo "AWRITE=y$?"')
      check(new RegExp(`HSHA=${sha(homeText)}`).test(out), 'the home file the old guest\'s agent wrote reads back', /HSHA=[0-9a-f]+/.exec(out)?.[0] ?? out.slice(-300))
      check(/HOWN=agent\b/.test(out) && /WHO=agent\b/.test(out), 'still owned by, and read as, the agent user', `${/HOWN=\w+/.exec(out)?.[0]} ${/WHO=\w+/.exec(out)?.[0]}`)
      check(/HWRITE=y0/.test(out) && /AWRITE=y0/.test(out), 'the agent user can still write its home and agent folder', `${/HWRITE=y\d+/.exec(out)?.[0]} ${/AWRITE=y\d+/.exec(out)?.[0]}`)
    })
  } finally {
    await hold.stop()
  }
  // One vault.json rewrite by the new helper: a shorter lock timeout needs no token.
  await step('vault.setLockTimeout 30 s (current helper rewrites vault.json)', () => cur.call('vault.setLockTimeout', { vaultId, lockAfterMs: 30_000 }))
  check((await cur.call('vault.status', { vaultId }).catch(() => null))?.lockAfterMs === 30_000, 'the shorter lock timeout is saved')
} finally {
  const ex = await cur.close()
  check(ex !== null, 'current helper exits on stdin close', JSON.stringify(ex))
  if (ex === null) cur.proc.kill('SIGKILL')
}

// A fresh helper process: the rewritten vault.json still verifies.
const fresh = startHelper(CUR_HELPER, 'fresh helper')
try {
  const listed = await step('vault.list (fresh helper)', () => fresh.call('vault.list', { dir: secureAgents }))
  const entry = listed?.vaults?.find((v) => v.vaultId === vaultId)
  check(entry?.state === 'stopped' && entry?.lockAfterMs === 30_000, 'a fresh helper verifies the rewritten vault.json', JSON.stringify(entry))
  if (!KEEP) {
    await step('vault.destroy', async () => {
      const ds = await fresh.call('vault.approve', { vaultId, action: 'destroy', detail: curProtocol.approvalDetail({ method: 'vault.destroy' }) })
      await fresh.call('vault.destroy', { vaultId, token: ds.token })
    })
    check(!existsSync(join(secureAgents, vaultId)), 'destroy removed the vault folder')
  }
} finally {
  const ex = await fresh.close()
  if (ex === null) fresh.proc.kill('SIGKILL')
}

if (KEEP) say(`SMOKE_KEEP: kept ${dir} (vault ${vaultId})`)
else rmSync(dir, { recursive: true, force: true })
say(failures === 0 ? `ALL PASSED (${PREV} / guest ${prevPin.version} → this checkout / guest ${curLock.version})` : `${failures} FAILED`)
process.exit(failures === 0 ? 0 : 1)
