/**
 * Credentials Lock, round 2 (R1/P1, R2): automatic protection. While a kit agent's lock is on,
 * whatever lands in its `credentials/.env` for a declared slot is moved under the lock without a
 * click: once the file has held still for {@link autoProtectTiming}`.stableMs` (P5: "about 2–3 s"),
 * each slot the file fills completely becomes an encrypted local record attached to the agent (or
 * updates the local record already attached to it, when the slot's values in the file changed
 * since the last scan, `.env`'s fields merged over the record's; a record other agents attach
 * too is copied instead; on the agent's first scan, only when the record already holds those
 * values, so nothing is written to it), and its lines become
 * `# NAME=  # moved into Cinna (Credentials Lock)` through the same stamp-checked temp file and
 * rename as round 1's import. A name no slot declares is never moved (P1: no reader could serve
 * it); the status lists it as outside the lock.
 *
 * Triggers: a change under the agent's `credentials/` (the watcher's
 * `onCredentialsDirChanged`, registered by `hub/core.ts` through {@link autoProtect.start}), the
 * watcher's start for each agent, and the lock turning on (`localAgentService.setCredentialsLock`).
 * Finish setup of a locked agent writes into the lock directly ({@link autoProtect.saveSetupValues})
 * and never into `.env`.
 *
 * It runs during a turn — that is when values land in `.env` — so it takes the shared hold
 * (`importLocalRecords({ hold: 'shared' })`), and every protection of one agent runs on one
 * promise chain here, so two never interleave their `desktop.json` read-modify-write. Results are
 * names only, kept in memory per agent: the last protection (the composer's notice), and what is
 * outside the lock now, computed from the file whenever the status is read (and published after
 * each settled scan that changed it). A protection that failed lists its names as outside
 * (`protect_failed`) until one succeeds.
 *
 * R2-D2 (P2/P4): every other regular file directly in `credentials/` is protected too, once the
 * folder has held still, when the kit helper is 1.30.0 or newer ({@link scanFiles}): a Google
 * service-account JSON fills a declared `google_service_account` slot that has nothing attached,
 * anything else becomes a `file` credential under its own filename. Each file is its own
 * protection (one `importLocalRecords` per file): its record is made and attached, and only then,
 * in that commit, the file is deleted — after the lock, its size, mtime and the SHA-256 of the
 * bytes that went into the record are checked once more; any mismatch rolls the record back and
 * leaves the file as it is.
 *
 * Core module: no Electron.
 */
import { closeSync, constants as fsConstants, fchmodSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeSync, type Dirent, type Stats } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { createHash, randomUUID } from 'node:crypto'
import { localAgentService } from '../localAgents/localAgentService'
import { desktopStateService } from '../localAgents/desktopStateService'
import { ENV_FILE, credentialStates, parseEnvKeysText } from '../localAgents/agentFolderText'
import { turnLock } from '../localAgents/turnLock'
import { slotEnvPrefix, type CinnaAgentManifest, type CredentialSlot } from '../../../shared/kit/manifest'
import { credentialHelper } from '../serviceCredentials/helper'
import { serviceCredentialService } from '../serviceCredentials/service'
import { localComplete, localEnvField, secretFileValues } from '../serviceCredentials/transforms'
import { ownedTopLevelNames } from '../serviceCredentials/files'
import { handoverGit } from '../handoverGit'
import { readManifest, manifestPath, readStamp, stampsMatch, type ManifestStamp } from '../../kit/manifestIo'
import { publishEvent } from '../../host/events'
import { LocalAgentError } from '../../errors'
import { createLogger } from '../../logger/logger'
import { isVaultAgent } from '../../vault/isVaultAgent'
import { coerce, effectiveValues, planEnvImport, rewriteEnvImport, slotRecordValues, type EnvImportSlot } from './envImport'
import { LOCAL_CREDENTIAL_FIELDS, LOCAL_CREDENTIAL_TYPES, SECRET_FILE_MAX_BYTES, SECRET_FILES_AGENT_TOTAL_MAX_BYTES, isSecretFileName, type LocalCredentialType, type ServiceCredentialInput } from '../../../shared/serviceCredentials'
import {
  CREDENTIALS_LOCK_CHANGED,
  type CredentialsLockSetting,
  type CredentialsOutsideItem,
  type CredentialsProtectedNotice
} from '../../../shared/credentialsLock'

const logger = createLogger('credentials-lock')
/** Folder agents follow every profile: the settings scope `serviceCredentials/service.ts` uses too. */
const LOCAL = '__default__'

/** How long `.env` must hold still before it is protected. Tests shorten it. */
export const autoProtectTiming = { stableMs: 2_000 }

export interface ProtectLocated { id: string; name: string; path: string; setting: CredentialsLockSetting | null }

/** An agent by id, with its lock setting; null for a vault agent or one that cannot be found. */
export function locateForLock(agentId: string, userId = LOCAL): ProtectLocated | null {
  if (typeof agentId !== 'string' || isVaultAgent(agentId)) return null
  try {
    const a = localAgentService.get(userId, agentId)
    return { id: agentId, name: a.name || agentId, path: a.path, setting: desktopStateService.read(a.path, a.kind).credentialsLock ?? null }
  } catch { return null }
}

/** A kit agent: its kit credential helper is `.env`'s only reader (`credentialHelper` owns the kind check). */
function isKitAgent(agentId: string): boolean {
  try { return credentialHelper.version(agentId) !== undefined } catch { return false }
}

/**
 * A kit folder, with or without its helper (the files' scan: no helper keeps every file `helper_outdated`).
 * Asked of the helper, which owns the kit question: a helper on disk has a version; without one,
 * `predatesFiles` is true for a kit folder and false for a bare one.
 */
function isKitFolder(agentId: string): boolean {
  try { return credentialHelper.version(agentId) !== undefined || credentialHelper.predatesFiles(agentId) } catch { return false }
}

/**
 * A kit agent's `credentials/.env` as text with its stamp, or null (no kit helper, so a bare
 * agent; no file; a link or not a file).
 */
export interface EnvFile {
  path: string
  /** The text, or null when the bytes are not UTF-8 (the kit reader fails on such a file too). */
  text: string | null
  stamp: ManifestStamp
}
export function readEnv(located: Pick<ProtectLocated, 'id' | 'path'>): EnvFile | null {
  if (!isKitAgent(located.id)) return null
  const path = join(located.path, ENV_FILE)
  try {
    // Never through a link: the rewrite renames over the path, which would replace the link itself.
    const stat = lstatSync(path)
    if (!stat.isFile()) return null
    // One read: the stamp is of the bytes the plan is made from.
    const bytes = readFileSync(path)
    let text: string | null
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes) } catch { text = null }
    return { path, text, stamp: { mtimeMs: stat.mtimeMs, size: stat.size, hash: createHash('sha256').update(bytes).digest('hex') } }
  } catch { return null }
}

/** Replace `path` with `text` in one rename, keeping its mode. */
function writeEnvAtomically(path: string, text: string): void {
  const mode = lstatSync(path).mode & 0o777
  const temp = `${path}.${randomUUID()}.tmp`
  const fd = openSync(temp, 'wx', 0o600)
  try {
    try { writeSync(fd, text); fchmodSync(fd, mode); fsyncSync(fd) } finally { closeSync(fd) }
    renameSync(temp, path)
  } catch (error) {
    try { unlinkSync(temp) } catch { /* renamed or never written */ }
    throw error
  }
}

/** One thing to protect from `.env`: a declared slot it fills completely. Main only (values). */
export interface EnvCandidate extends EnvImportSlot {
  kind: 'env'
  /** The local record attached to the slot, updated in place; null makes a new record. */
  updateId: string | null
  /**
   * The agent's first scan (in this process, or since the lock turned on) of a slot attached to
   * a local record: protected only when `.env` holds what the record keeps already (its lines go,
   * the record is not written); otherwise it is unclear which is newer, so it stays outside.
   */
  firstLook?: boolean
}
/**
 * A file directly in `credentials/` to protect (P2): as a `file` credential under its own
 * filename (`updateId`: the attached local `file` record holding that filename, updated in place;
 * null makes a new one), or as the service-account key of a declared `google_service_account`
 * slot with nothing attached. Names and the lstat stamp only: the bytes are read under the hold.
 */
export interface FileCandidate {
  kind: 'file'
  filename: string
  path: string
  size: number
  mtimeMs: number
  as: { type: 'file'; updateId: string | null } | { type: 'google_service_account'; slot: string; serviceUri: string | null }
}

/**
 * `hashes`: each declared slot's `.env` values as this scan saw them (a hash, never a value), by
 * slot name, for {@link seenSlots}. `records`: by slot name, the attached local record the scan
 * would update (its `.env` values were written since the last scan) or compare (a first look);
 * their fields are what {@link ScanOptions}' `bases` carries.
 */
export interface ProtectScan { candidates: EnvCandidate[]; outside: CredentialsOutsideItem[]; hashes: Map<string, string>; records: Map<string, string> }

/**
 * `bases`: by slot name, the stored fields of the record in `records` (an unreadable one is
 * absent): `.env`'s fields are merged over them and the merged result must be complete.
 * `firstLook`: make the first-look slots candidates too (marked `firstLook`), for the protection
 * to keep only those whose values the record holds already. Without either, `.env` alone decides
 * and a first look stays `already_attached` (status, preview).
 */
export interface ScanOptions { bases?: ReadonlyMap<string, Record<string, unknown>>; firstLook?: boolean }

function declaredSlots(manifest: CinnaAgentManifest): CredentialSlot[] {
  return (Array.isArray(manifest.credentials) ? manifest.credentials : [])
    .filter((slot): slot is CredentialSlot => slot !== null && typeof slot === 'object' && typeof slot.name === 'string' && slot.name.trim() !== '')
}

const hashOf = (entries: [string, string][]): string => createHash('sha256').update(JSON.stringify(entries)).digest('hex')
/** A slot with no value under its prefix. */
const EMPTY_SLOT = hashOf([])

/** Each declared slot's values in `.env` (every name under its prefix), hashed, by slot name. */
function slotHashes(manifest: CinnaAgentManifest, values: ReadonlyMap<string, string>): Map<string, string> {
  const hashes = new Map<string, string>()
  for (const slot of declaredSlots(manifest)) {
    const prefix = slotEnvPrefix(slot)
    if (prefix === null) continue
    const under = [...values].filter(([key]) => key.startsWith(prefix) && key.length > prefix.length)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    hashes.set(slot.name, hashOf(under))
  }
  return hashes
}

/**
 * The declared slots and what each has attached. A slot attached to a cloud record stays
 * `already_attached`. A slot attached to a local record is updated in place only when its `.env`
 * values changed since the last protection scan of this agent (`seen`: a new write by the agent
 * or the user); values that were there already stay `already_attached`, so a stale `.env` never
 * overwrites what the user entered in Replace… or Finish setup. With no `seen` (the agent's first
 * scan in this process, or the first since the lock turned on) nothing is updated: such a slot is
 * a first look (`firstLook`), a candidate only with `withFirstLook`.
 */
function attachedSlots(located: Pick<ProtectLocated, 'path'>, manifest: CinnaAgentManifest, text: string, seen: ReadonlyMap<string, string> | undefined, withFirstLook: boolean): { attached: Set<string>; updatable: Map<string, string>; firstLook: Map<string, string>; hashes: Map<string, string> } {
  const metadata = serviceCredentialService.metadataForPath(located.path)
  const hashes = slotHashes(manifest, effectiveValues(text))
  const attached = new Set<string>(), updatable = new Map<string, string>(), firstLook = new Map<string, string>()
  for (const slot of credentialStates(manifest, parseEnvKeysText(text), metadata)) {
    if (!slot.attachment) continue
    const record = metadata.find((m) => m.id === slot.attachment!.credentialId)
    const info = record?.origin === 'local' ? serviceCredentialService.localRecordInfo(record.id) : null
    const written = seen !== undefined && (hashes.get(slot.name) ?? EMPTY_SLOT) !== (seen.get(slot.name) ?? EMPTY_SLOT)
    if (info && seen === undefined && (hashes.get(slot.name) ?? EMPTY_SLOT) !== EMPTY_SLOT) firstLook.set(slot.name, info.dto.id)
    if (info && (written || (withFirstLook && firstLook.has(slot.name)))) updatable.set(slot.name, info.dto.id)
    else attached.add(slot.name)
  }
  return { attached, updatable, firstLook, hashes }
}

/**
 * The scan of `.env`'s text: what to protect and what stays outside, names only outside main.
 * `seen`: the agent's slot hashes as last recorded ({@link attachedSlots}). Records nothing.
 * @throws when the manifest cannot be read.
 */
export function scanEnv(located: Pick<ProtectLocated, 'path'>, text: string, seen: ReadonlyMap<string, string> | undefined, options: ScanOptions = {}): ProtectScan {
  const manifest: CinnaAgentManifest = readManifest(manifestPath(located.path))
  const { attached, updatable, firstLook, hashes } = attachedSlots(located, manifest, text, seen, options.firstLook === true)
  // A first look is compared against its record whether or not it is a candidate this time.
  const records = new Map([...updatable, ...firstLook])
  // Keyed by the manifest's slot name, as `planEnvImport` looks them up.
  const bases = new Map<string, Record<string, unknown>>()
  for (const [slot, fields] of options.bases ?? []) if (updatable.has(slot)) bases.set(slot, fields)
  const plan = planEnvImport(manifest, text, attached, bases)
  return {
    candidates: plan.slots.map((slot) => ({ ...slot, kind: 'env' as const, updateId: updatable.get(slot.name) ?? null, ...(firstLook.has(slot.name) ? { firstLook: true } : {}) })),
    outside: plan.unmapped.map((u) => ({ name: u.name, where: 'env' as const, reason: u.reason, ...(u.slot ? { slot: u.slot } : {}), ...(u.unknownFields ? { unknownFields: u.unknownFields } : {}) })),
    hashes,
    records
  }
}

/** The `.env` side of the scan ({@link scanEnv}); empty without a readable UTF-8 file. */
function scanOf(located: ProtectLocated, env: EnvFile | null, options: ScanOptions = {}): ProtectScan {
  if (!env || env.text === null) return { candidates: [], outside: [], hashes: new Map(), records: new Map() }
  return scanEnv(located, env.text, seenSlots.get(located.id), options)
}

const CREDENTIALS_DIR = 'credentials'
/** The kit's standard files in `credentials/`: never protected (`.env` is parsed, not moved). */
const STANDARD_FILES = new Set(['README.md', '.env.example', '.gitignore', '.env', 'credentials.json'])
/** Cinna's own temp files (`<name>.<uuid>.tmp`: the `.env` rewrite, `atomicSecret`). */
const OWN_TEMP = /\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/i
/** OS and editor leftovers. */
const JUNK = /^(?:\.DS_Store|Thumbs\.db|desktop\.ini)$|^\._|\.swp$|~$/i

/** A template's dot-segment anywhere after the first (`x.example`, `config.template`, `sa.sample.json`, `.sample`). */
const TEMPLATE_SEGMENTS = new Set(['example', 'sample', 'template'])
function isTemplateName(name: string): boolean {
  return name.split('.').slice(1).some((segment) => TEMPLATE_SEGMENTS.has(segment.toLowerCase()))
}

/**
 * Files Cinna never takes, silently: the kit's standard files, templates (an `.example`,
 * `.sample` or `.template` dot-segment: the kit's ignore file keeps `*.example` tracked, and none
 * is a secret), Markdown (`*.md`: setup notes), Cinna's generated names (the inventory's, and
 * `<id>.json` of every record attached), its temp files, OS/editor junk, and any file git tracks
 * (`tracked`: basenames; a committed file is the repository's, never moved).
 */
function ignoredFile(name: string, owned: ReadonlySet<string>, tracked: ReadonlySet<string>): boolean {
  return STANDARD_FILES.has(name) || isTemplateName(name) || name.toLowerCase().endsWith('.md') || owned.has(name) || tracked.has(name) || OWN_TEMP.test(name) || JUNK.test(name)
}

/** A Google service-account key's fields, when `bytes` are one (complete as a local record); else null. */
function serviceAccountOf(bytes: Buffer): Record<string, unknown> | null {
  let parsed: unknown
  try { parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) } catch { return null }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const json = parsed as Record<string, unknown>
  const text = (key: string): boolean => typeof json[key] === 'string' && (json[key] as string) !== ''
  if (json.type !== 'service_account' || !text('private_key') || !text('client_email') || !text('project_id')) return null
  const out: Record<string, unknown> = {}
  for (const key of LOCAL_CREDENTIAL_FIELDS.google_service_account) if (typeof json[key] === 'string') out[key] = json[key]
  return out
}

/** A file's bytes, never through a link (`O_NOFOLLOW` where the platform has it); null when it is not a regular file now. */
function readNoFollow(path: string): Buffer | null {
  let fd: number
  try { fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0)) } catch { return null }
  try {
    if (!fstatSync(fd).isFile()) return null
    return readFileSync(fd)
  } catch { return null } finally { closeSync(fd) }
}

export interface FileScan { candidates: FileCandidate[]; outside: CredentialsOutsideItem[] }

/**
 * P2: the regular files directly in a kit agent's `credentials/` (subdirectories are never
 * entered), in name order. Ignored silently: {@link ignoredFile}, directories and other
 * non-files, and empty files (not written yet). Outside: a link (`symlink`), a name a secret file
 * cannot have (`invalid_filename`), over 1 MiB (`too_large`), one that would take the agent's
 * attached secret files with this scan's earlier candidates over 10 MiB (`total_too_large`), one
 * named like a cloud `file` record attached (`already_attached`). The rest are candidates; P4:
 * with a kit helper older than 1.30.0, or none, each candidate is `helper_outdated` instead.
 * `manifest`: for the service-account slots (null: none). `tracked`: the basenames git tracks
 * directly in `credentials/` ({@link refreshTracked}), skipped silently. Reads only `.json` files' bytes.
 */
export function scanFiles(located: Pick<ProtectLocated, 'id' | 'path'>, manifest: CinnaAgentManifest | null, tracked: ReadonlySet<string> = new Set()): FileScan {
  const empty: FileScan = { candidates: [], outside: [] }
  if (!isKitFolder(located.id)) return empty
  const dir = join(located.path, CREDENTIALS_DIR)
  let entries: Dirent[]
  try {
    const stat = lstatSync(dir)
    if (!stat.isDirectory()) return empty
    entries = readdirSync(dir, { withFileTypes: true })
  } catch { return empty }
  // The P4 gate, before any file is taken.
  let outdated = false
  try { outdated = credentialHelper.predatesFiles(located.id) } catch { outdated = false }
  const metadata = serviceCredentialService.metadataForPath(located.path)
  const owned = ownedTopLevelNames(located.path)
  for (const record of metadata) owned.add(`${record.id}.json`)
  const freeServiceAccounts = manifest
    ? credentialStates(manifest, new Set(), metadata).filter((slot) => slot.type === 'google_service_account' && !slot.attachment).map((slot) => ({ slot: slot.name, serviceUri: slot.serviceUri }))
    : []
  // Every attached file counts, Core's too (by its delivered or listed size; unknown counts 0).
  let total = metadata.filter((m) => m.type === 'file').reduce((sum, m) => sum + (m.file?.size ?? 0), 0)
  const outside: CredentialsOutsideItem[] = []
  const candidates: FileCandidate[] = []
  const out = (name: string, reason: CredentialsOutsideItem['reason']): void => { outside.push({ name, where: 'file', reason }) }
  for (const entry of [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const name = entry.name
    if (ignoredFile(name, owned, tracked)) continue
    const path = join(dir, name)
    let stat: Stats
    try { stat = lstatSync(path) } catch { continue }
    if (stat.isSymbolicLink()) { out(name, 'symlink'); continue }
    if (!stat.isFile() || stat.size === 0) continue
    if (!isSecretFileName(name)) { out(name, 'invalid_filename'); continue }
    if (stat.size > SECRET_FILE_MAX_BYTES) { out(name, 'too_large'); continue }
    const base = { kind: 'file' as const, filename: name, path, size: stat.size, mtimeMs: stat.mtimeMs }
    if (outdated) { out(name, 'helper_outdated'); continue }
    if (freeServiceAccounts.length > 0 && name.toLowerCase().endsWith('.json')) {
      const bytes = readNoFollow(path)
      if (bytes && serviceAccountOf(bytes)) {
        const slot = freeServiceAccounts.shift()!
        candidates.push({ ...base, as: { type: 'google_service_account', slot: slot.slot, serviceUri: slot.serviceUri ?? null } })
        continue
      }
    }
    const same = metadata.find((m) => m.type === 'file' && m.file?.filename === name)
    if (same && same.origin !== 'local') { out(name, 'already_attached'); continue }
    const grows = stat.size - (same?.file?.size ?? 0)
    if (total + grows > SECRET_FILES_AGENT_TOTAL_MAX_BYTES) { out(name, 'total_too_large'); continue }
    total += grows
    candidates.push({ ...base, as: { type: 'file', updateId: same?.id ?? null } })
  }
  return { candidates, outside }
}

/** The files' side of the scan: {@link scanFiles} with the agent's manifest (none readable: no service-account slots). */
function fileCandidates(located: ProtectLocated, tracked: ReadonlySet<string> | undefined = trackedFiles.get(located.id)): FileScan {
  let manifest: CinnaAgentManifest | null
  try { manifest = readManifest(manifestPath(located.path)) } catch { manifest = null }
  return scanFiles(located, manifest, tracked)
}

/**
 * Per agent, the basenames git tracks directly in its `credentials/`, as the last
 * {@link refreshTracked} saw them: read by the synchronous scans (status, preview, the re-scan
 * under the hold). Absent: not asked yet, so nothing is known tracked. {@link ALL_TRACKED} when git
 * could not answer for a folder in a repository: then no file is moved (fail safe, never delete).
 */
const trackedFiles = new Map<string, ReadonlySet<string>>()
/** Every name counts as tracked: git could not say which are. */
const ALL_TRACKED: ReadonlySet<string> = new (class extends Set<string> { override has(): boolean { return true } })()

/** Ask git once for the agent's tracked files in `credentials/` (no repository: none; git cannot answer in one: all). Never throws. */
async function refreshTracked(located: Pick<ProtectLocated, 'id' | 'path'>): Promise<void> {
  const prefix = `${CREDENTIALS_DIR}/`
  let paths: Set<string> | null
  try { paths = await handoverGit.trackedUnder(located.path, CREDENTIALS_DIR) } catch { paths = null }
  if (paths === null) { trackedFiles.set(located.id, ALL_TRACKED); return }
  const names = new Set<string>()
  for (const path of paths) if (path.startsWith(prefix) && !path.slice(prefix.length).includes('/')) names.add(path.slice(prefix.length))
  trackedFiles.set(located.id, names)
}

/** Each agent's last successful protection (names only), until dismissed. */
const notices = new Map<string, CredentialsProtectedNotice>()
/** Per agent, the tail of its protections: one runs at a time. */
const chains = new Map<string, Promise<unknown>>()
/** Per agent, the pending stability wait: the stamp seen when it was armed. */
const waits = new Map<string, { timer: ReturnType<typeof setTimeout>; path: string; seen: string }>()
/**
 * Per agent, each declared slot's `.env` values as the last settled protection scan saw them
 * (hashes, never values; {@link attachedSlots}), or as Finish setup and Replace left them. Absent:
 * the agent was not scanned in this process yet, or not since its lock turned on.
 */
const seenSlots = new Map<string, Map<string, string>>()
/** Per agent, the `.env` names whose last protection failed: outside (`protect_failed`) until one succeeds. */
const failedNames = new Map<string, Set<string>>()
/** Per agent, the files whose last protection failed: outside (`protect_failed`) until one succeeds. */
const failedFiles = new Map<string, Set<string>>()
/** Per agent, the outside items (names and reasons) last published, as a key. */
const publishedOutside = new Map<string, string>()
/**
 * Per agent, the names the lock-on confirmation listed (P3: `.env` names and filenames), set only
 * when it listed some: the next protection moving only those raises no notice — the user just confirmed that move. Any
 * other outcome of that protection (more names moved, a failure, nothing to move) drops it.
 */
const quietNext = new Map<string, Set<string>>()
let started = false
let stopWatching: (() => void) | null = null
let stopHelperUpdates: (() => void) | null = null

/** Run `fn` after every protection of the agent queued before it. */
function serialized<T>(agentId: string, fn: () => Promise<T>): Promise<T> {
  const run = (chains.get(agentId) ?? Promise.resolve()).then(fn)
  const tail = run.catch(() => undefined)
  chains.set(agentId, tail)
  void tail.then(() => { if (chains.get(agentId) === tail) chains.delete(agentId) })
  return run
}

/**
 * The quick stamp of `credentials/` for the stability wait: each entry directly in it (`.env`
 * and every file P2 may take) with its mtime, size and kind, links never followed.
 */
function quickStamp(path: string): string {
  const dir = join(path, CREDENTIALS_DIR)
  let names: string[]
  try { names = readdirSync(dir).sort() } catch { return 'none' }
  return names.map((name) => {
    try {
      const stat = lstatSync(join(dir, name))
      return `${name}:${stat.mtimeMs}:${stat.size}:${stat.isFile() ? 'f' : stat.isSymbolicLink() ? 'l' : 'x'}`
    } catch { return `${name}:gone` }
  }).join('|')
}

/** A refusal found under the hold, carried out of it. `off`: the lock was turned off meanwhile. */
class ProtectRefusal extends Error { constructor(readonly why: 'changed' | 'nothing' | 'off') { super(why) } }

function changed(agentId: string): void { publishEvent(CREDENTIALS_LOCK_CHANGED, { agentId }) }

function eligible(located: ProtectLocated | null): located is ProtectLocated & { setting: CredentialsLockSetting } {
  return !!located?.setting && isKitAgent(located.id)
}

/** The lock is still on (read from Desktop State now, not from what was located before the hold). */
function stillLocked(agentPath: string): boolean {
  try { return !!desktopStateService.read(agentPath, 'kit').credentialsLock } catch { return false }
}

/** Arm (or re-arm) the agent's stability wait. */
function arm(agentId: string, path: string): void {
  const previous = waits.get(agentId)
  if (previous) clearTimeout(previous.timer)
  const seen = quickStamp(path)
  const timer = setTimeout(() => {
    waits.delete(agentId)
    if (!started) return
    // Still moving: wait for it to hold still again.
    if (quickStamp(path) !== seen) { arm(agentId, path); return }
    void serialized(agentId, () => protectNow(agentId)).catch(() => undefined)
  }, autoProtectTiming.stableMs)
  timer.unref?.()
  waits.set(agentId, { timer, path, seen })
}

/** What is outside the lock now, from the file as it is: names only. */
function outsideNow(located: ProtectLocated): CredentialsOutsideItem[] {
  if (!located.setting) return []
  return [...envOutsideNow(located), ...filesOutsideNow(located)]
}

/** The files outside the lock now, by name; a candidate whose last protection failed is `protect_failed`. */
function filesOutsideNow(located: ProtectLocated): CredentialsOutsideItem[] {
  let scan: FileScan
  try { scan = fileCandidates(located) } catch { return [] }
  const failed = failedFiles.get(located.id)
  const items = [...scan.outside, ...scan.candidates.filter((c) => failed?.has(c.filename)).map((c) => ({ name: c.filename, where: 'file' as const, reason: 'protect_failed' as const }))]
  return items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}

function envOutsideNow(located: ProtectLocated): CredentialsOutsideItem[] {
  const env = readEnv(located)
  if (!env || env.text === null) return []
  let scan: ProtectScan
  try { scan = scanEnv(located, env.text, seenSlots.get(located.id)) } catch { return [] }
  const failed = failedNames.get(located.id)
  if (!failed?.size) return scan.outside
  const items = [...scan.outside]
  const listed = new Set(items.map((item) => item.name))
  for (const candidate of scan.candidates) {
    for (const name of candidate.envNames) {
      if (!failed.has(name) || listed.has(name)) continue
      listed.add(name)
      items.push({ name, where: 'env', reason: 'protect_failed', slot: candidate.name })
    }
  }
  return items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}

/**
 * After a settled scan: tell the windows when what is outside the lock changed since it was
 * last published (a name the agent wrote that no slot takes, say). `published`: the caller has
 * just announced a change itself, so only the key is kept.
 */
function publishOutside(located: ProtectLocated, published = false): void {
  const key = JSON.stringify(outsideNow(located).map((item) => [item.where, item.name, item.reason]))
  if (publishedOutside.get(located.id) === key) return
  publishedOutside.set(located.id, key)
  if (!published) changed(located.id)
}

/**
 * The stored fields of `records` (by slot name), read once before the hold: Replace, Remove and
 * Finish setup run on the agent's chain too, so they hold still until this protection ends. A
 * record that cannot be read now (sealed while locked) is absent: `.env` alone decides for it.
 */
async function recordFields(records: ReadonlyMap<string, string>): Promise<Map<string, Record<string, unknown>>> {
  const fields = new Map<string, Record<string, unknown>>()
  for (const [slot, id] of records) {
    try { const stored = await serviceCredentialService.localFields(id); if (stored) fields.set(slot, stored) } catch { /* unreadable: absent */ }
  }
  return fields
}

/**
 * The slots among `items` whose values (`.env`'s merged over the record's) are what their
 * attached local record already keeps: no record write for those, only their lines go. A record
 * that could not be read is not the same.
 */
function sameAsRecord(items: EnvCandidate[], bases: ReadonlyMap<string, Record<string, unknown>>): Set<string> {
  const same = new Set<string>()
  for (const item of items) {
    const stored = item.updateId ? bases.get(item.name) : undefined
    if (!stored) continue
    const keys = Object.keys(item.values)
    // Deep: an `api_token`'s params and declared fields are lists.
    if (Object.keys(stored).length === keys.length && keys.every((key) => isDeepStrictEqual(stored[key], item.values[key]))) same.add(item.name)
  }
  return same
}

/**
 * How one part of a protection ended: `moved` (names: `.env` names or filenames), `nothing` to
 * move (settled), `changed` meanwhile (re-armed), `off` (the lock turned off), `busy` (a non-brief
 * exclusive holder: re-scheduled once it is gone), `failed` (outside as `protect_failed`).
 */
type PartOutcome = { status: 'moved' | 'nothing' | 'changed' | 'off' | 'busy' | 'failed'; moved: string[] }

/** The protection itself, on the agent's chain: `.env` first, then the files. Never throws; logs without values. */
async function protectNow(agentId: string): Promise<void> {
  const located = locateForLock(agentId)
  if (!eligible(located)) return
  const env = await protectEnv(located)
  // Git is asked once per protection, before the files are scanned, and only when there is a file
  // to take or list (as if nothing were tracked): a tracked file is never moved, nor listed outside.
  if (env.status !== 'off' && env.status !== 'busy') {
    const loose = fileCandidates(located, new Set())
    if (loose.candidates.length > 0 || loose.outside.length > 0) await refreshTracked(located)
  }
  const files = env.status === 'off' || env.status === 'busy' ? { status: env.status, moved: [], plain: [] } : await protectFiles(located)
  const moved = [...env.moved, ...files.moved]
  if (moved.length > 0) {
    // Right after the user turned the lock on, they just confirmed this move (P3): no notice —
    // unless it moved a name or file the confirmation did not list.
    const listed = quietNext.get(agentId)
    quietNext.delete(agentId)
    if (!listed || moved.some((name) => !listed.has(name))) {
      notices.set(agentId, { id: randomUUID(), names: [...new Set(moved)].sort(), files: [...files.plain].sort(), at: Date.now() })
    }
    changed(agentId)
    publishOutside(located, true)
    // Served from the lock now: the agent list and its readiness are re-read at once.
    try { localAgentService.credentialsLockWrote(LOCAL, agentId) } catch { /* never undoes the protection */ }
    return
  }
  // A wait that is still coming (changed, busy) keeps the confirmation's names; anything else drops them.
  const pending = [env.status, files.status].some((status) => status === 'changed' || status === 'busy')
  if (!pending) quietNext.delete(agentId)
  if (env.status !== 'off' && files.status !== 'off') publishOutside(located)
}

/** The `.env` part of a protection (round 1's import rules). Records its own state; the caller raises the notice. */
async function protectEnv(located: ProtectLocated & { setting: CredentialsLockSetting }): Promise<PartOutcome> {
  const agentId = located.id
  const env = readEnv(located)
  if (env && env.text === null) { logger.warn('credentials/.env is not UTF-8 text; nothing in it was protected', { agentId }); return { status: 'nothing', moved: [] } }
  let first: ProtectScan
  // `.env`'s fields go over the attached record's (an agent that rewrote one line updates that
  // field), and a first look is protected only when the record already holds its values.
  let options: ScanOptions = { firstLook: true }
  let same = new Set<string>()
  const keep = (item: EnvCandidate): boolean => !item.firstLook || same.has(item.name)
  try {
    first = scanOf(located, env, options)
    if (first.records.size > 0) {
      options = { firstLook: true, bases: await recordFields(first.records) }
      first = scanOf(located, env, options)
      same = sameAsRecord(first.candidates, options.bases!)
    }
  } catch (error) {
    logger.warn('Credentials Lock could not read this agent\'s cinna-agent.json; nothing in credentials/.env was protected', { agentId, error: error instanceof Error ? error.message : String(error) })
    return { status: 'nothing', moved: [] }
  }
  const wanted = first.candidates.filter(keep)
  // A settled scan with nothing to move: what it saw is the baseline for the next.
  const settledEmpty = (hashes: Map<string, string>): PartOutcome => {
    seenSlots.set(agentId, hashes); failedNames.delete(agentId)
    return { status: 'nothing', moved: [] }
  }
  if (!env || wanted.length === 0) return settledEmpty(first.hashes)
  let names: string[] = []
  let hashes = first.hashes
  try {
    await serviceCredentialService.importLocalRecords(agentId, () => {
      // Turned off while this waited: nothing is made, `.env` stays as it is.
      if (!stillLocked(located.path)) throw new ProtectRefusal('off')
      // Read again under the hold: the file decides, as it is now.
      const again = readEnv(located)
      if (!again || again.text === null || !stampsMatch(again.stamp, env.stamp)) throw new ProtectRefusal('changed')
      const text = again.text
      const scan = scanOf(located, again, options)
      hashes = scan.hashes
      const items = scan.candidates.filter(keep)
      if (items.length === 0) throw new ProtectRefusal('nothing')
      names = [...new Set(items.flatMap((slot) => slot.envNames))].sort()
      const moved = new Set(names)
      return {
        // The same bytes as the first scan (the stamp matched), so `same` still holds.
        inputs: items.filter((item) => !(item.updateId && same.has(item.name))).map(inputOf),
        commit: () => {
          // The last checks before the rename: the lock turned off, or a write while the records were made.
          if (!stillLocked(located.path)) throw new ProtectRefusal('off')
          if (!stampsMatch(readStamp(again.path), again.stamp)) throw new ProtectRefusal('changed')
          writeEnvAtomically(again.path, rewriteEnvImport(text, moved))
        }
      }
    }, { hold: 'shared' })
    seenSlots.set(agentId, hashes); failedNames.delete(agentId)
    logger.info('protected credentials/.env values under Credentials Lock', { agentId, names: names.length })
    return { status: 'moved', moved: names }
  } catch (error) {
    if (error instanceof ProtectRefusal) {
      if (error.why === 'nothing') return settledEmpty(hashes)
      // Changed meanwhile: its own watch event arms the wait again; armed here too in case it was missed.
      if (error.why === 'changed') arm(agentId, located.path)
      return { status: error.why, moved: [] }
    }
    if (error instanceof LocalAgentError && error.code === 'turn_in_progress') {
      // A non-brief exclusive holder (an editor save, a sharing verb): once it is gone.
      turnLock.whenFree(agentId, () => autoProtect.schedule(agentId))
      return { status: 'busy', moved: [] }
    }
    // Outside the lock, and said so, until a later scan succeeds; the slot hashes are not
    // recorded, so that scan tries the same move again — and raises its notice.
    failedNames.set(agentId, new Set(names.length ? names : wanted.flatMap((c) => c.envNames)))
    logger.warn('Credentials Lock could not protect credentials/.env values; the file was left as it was', { agentId, error: error instanceof Error ? error.message : String(error) })
    return { status: 'failed', moved: [] }
  }
}

/**
 * The files part of a protection (P2), one file at a time: each its own `importLocalRecords`
 * under the shared hold, so a file that fails (or changed meanwhile) leaves the others as they
 * went. `plain`: the moved filenames kept as `file` credentials (not service-account keys).
 */
async function protectFiles(located: ProtectLocated & { setting: CredentialsLockSetting }): Promise<PartOutcome & { plain: string[] }> {
  const agentId = located.id
  const scan = fileCandidates(located)
  const failed = failedFiles.get(agentId) ?? new Set<string>()
  // A failure is listed only while the file is still a candidate.
  for (const name of [...failed]) if (!scan.candidates.some((c) => c.filename === name)) failed.delete(name)
  const moved: string[] = [], plain: string[] = []
  let status: PartOutcome['status'] = 'nothing'
  for (const candidate of scan.candidates) {
    try {
      const as = await protectFile(located, candidate)
      moved.push(candidate.filename)
      if (as === 'file') plain.push(candidate.filename)
      failed.delete(candidate.filename)
    } catch (error) {
      if (error instanceof ProtectRefusal) {
        if (error.why === 'nothing') continue
        if (error.why === 'changed') { arm(agentId, located.path); if (status !== 'failed') status = 'changed'; continue }
        status = 'off'
        break
      }
      if (error instanceof LocalAgentError && error.code === 'turn_in_progress') {
        turnLock.whenFree(agentId, () => autoProtect.schedule(agentId))
        status = 'busy'
        break
      }
      failed.add(candidate.filename)
      status = 'failed'
      logger.warn('Credentials Lock could not protect a file in credentials/; it was left as it was', { agentId, error: error instanceof Error ? error.message : String(error) })
    }
  }
  if (failed.size) failedFiles.set(agentId, failed)
  else failedFiles.delete(agentId)
  return { status: moved.length ? 'moved' : status, moved, plain }
}

/**
 * Protect one file: under the hold the folder is scanned again and the file read once (never
 * through a link); its record is made (or the attached one updated) and attached; then, in the
 * commit, the lock is checked again, and the file's size, mtime and SHA-256 must still be those of
 * the bytes that went into the record before it is deleted. Any refusal or failure there rolls the
 * record back (`importLocalRecords`) and leaves the file alone. Answers what it became.
 */
async function protectFile(located: ProtectLocated, candidate: FileCandidate): Promise<'file' | 'google_service_account'> {
  let as: 'file' | 'google_service_account' = candidate.as.type
  await serviceCredentialService.importLocalRecords(located.id, () => {
    if (!stillLocked(located.path)) throw new ProtectRefusal('off')
    // Read again under the hold: the folder decides, as it is now (a slot filled meanwhile, a total).
    const now = fileCandidates(located).candidates.find((c) => c.filename === candidate.filename)
    if (!now) throw new ProtectRefusal('nothing')
    if (now.size !== candidate.size || now.mtimeMs !== candidate.mtimeMs) throw new ProtectRefusal('changed')
    const bytes = readNoFollow(now.path)
    if (!bytes || bytes.length !== now.size) throw new ProtectRefusal('changed')
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    let input: ServiceCredentialInput
    if (now.as.type === 'google_service_account') {
      const fields = serviceAccountOf(bytes)
      if (!fields) throw new ProtectRefusal('changed')
      input = { name: now.as.slot, type: 'google_service_account', ...(now.as.serviceUri ? { serviceUri: now.as.serviceUri } : {}), notes: `Protected from credentials/${now.filename}`, values: fields }
    } else {
      const info = now.as.updateId ? serviceCredentialService.localRecordInfo(now.as.updateId) : null
      input = info
        ? { id: info.dto.id, name: info.dto.name, type: 'file', ...(info.dto.serviceUri ? { serviceUri: info.dto.serviceUri } : {}), ...(info.dto.notes ? { notes: info.dto.notes } : {}), values: secretFileValues(now.filename, bytes) }
        : { name: now.filename, type: 'file', notes: 'Protected from credentials/', values: secretFileValues(now.filename, bytes) }
    }
    as = now.as.type
    return {
      inputs: [input],
      commit: () => {
        // Last checks right before the delete: the lock, then the very bytes the record holds.
        if (!stillLocked(located.path)) throw new ProtectRefusal('off')
        let stat: Stats
        try { stat = lstatSync(now.path) } catch { throw new ProtectRefusal('changed') }
        if (!stat.isFile() || stat.size !== now.size || stat.mtimeMs !== now.mtimeMs) throw new ProtectRefusal('changed')
        const again = readNoFollow(now.path)
        if (!again || createHash('sha256').update(again).digest('hex') !== sha256) throw new ProtectRefusal('changed')
        unlinkSync(now.path)
      }
    }
  }, { hold: 'shared' })
  logger.info('protected a file in credentials/ under Credentials Lock', { agentId: located.id, as })
  return as
}

function inputOf(item: EnvCandidate): ServiceCredentialInput {
  if (item.updateId) {
    const info = serviceCredentialService.localRecordInfo(item.updateId)
    if (info) return { id: item.updateId, name: info.dto.name, type: item.type, ...(info.dto.serviceUri ? { serviceUri: info.dto.serviceUri } : {}), ...(info.dto.notes ? { notes: info.dto.notes } : {}), values: item.values }
  }
  return { name: item.name, type: item.type, ...(item.serviceUri ? { serviceUri: item.serviceUri } : {}), notes: 'Protected from credentials/.env', values: item.values }
}

/**
 * Finish setup or Replace wrote `slots` into the lock: what `.env` holds for them now is what
 * was already there, never a reason to overwrite the new values. A no-op before the agent's
 * first scan (which records every slot as it finds it).
 */
function noteSlotsWritten(agentId: string, slots: string[], manifest: CinnaAgentManifest, text: string): void {
  const seen = seenSlots.get(agentId)
  if (!seen) return
  const hashes = slotHashes(manifest, effectiveValues(text))
  for (const slot of slots) seen.set(slot, hashes.get(slot) ?? EMPTY_SLOT)
}

/** A sentence for a refused Finish setup save; codes as `LocalAgentError` (the IPC returns them as data). */
function refuse(message: string): never { throw new LocalAgentError('invalid_input', message) }

export const autoProtect = {
  /** Listen to the watcher (hub startup). Idempotent. */
  start(watch: { onCredentialsDirChanged(listener: (agentId: string) => void): () => void }): void {
    if (started) return
    started = true
    stopWatching = watch.onCredentialsDirChanged((agentId) => autoProtect.schedule(agentId))
    // P4: a file the old helper kept outside is taken once the helper is updated (nothing under credentials/ changed).
    stopHelperUpdates = credentialHelper.onUpdated((agentId) => autoProtect.schedule(agentId))
  },

  /** Stop listening and drop every wait (shutdown, tests). Memory of notices is cleared too. */
  stop(): void {
    started = false
    stopWatching?.(); stopWatching = null
    stopHelperUpdates?.(); stopHelperUpdates = null
    for (const wait of waits.values()) clearTimeout(wait.timer)
    waits.clear(); notices.clear(); chains.clear()
    seenSlots.clear(); failedNames.clear(); failedFiles.clear(); publishedOutside.clear(); quietNext.clear(); trackedFiles.clear()
  },

  /**
   * Something under the agent's `credentials/` changed, the watcher started, or the lock turned
   * on: protect once `.env` has held still. A no-op before {@link autoProtect.start}, and for an
   * agent that is not a locked kit agent.
   */
  schedule(agentId: string): void {
    if (!started) return
    const pending = waits.get(agentId)
    if (pending) { arm(agentId, pending.path); return }
    // The cheap question first (the row and the setting): the watcher's start asks for every agent.
    try {
      const { agentDir } = localAgentService.locate(LOCAL, agentId)
      if (!desktopStateService.read(agentDir, 'kit').credentialsLock) return
    } catch { return }
    const located = locateForLock(agentId)
    if (!eligible(located)) return
    arm(agentId, located.path)
  },

  /**
   * The lock turned on (`localAgentService.setCredentialsLock`): the next scan is the agent's
   * first (it records `.env` as it is and updates no attached record), and when the confirmation
   * listed names ({@link autoProtect.preview}, read again now), the protection that moves only
   * those raises no notice — the user just confirmed that move (P3).
   */
  lockTurnedOn(agentId: string): void {
    seenSlots.delete(agentId); failedNames.delete(agentId); failedFiles.delete(agentId); publishedOutside.delete(agentId); quietNext.delete(agentId)
    if (started) {
      const located = locateForLock(agentId)
      let listed: string[] = []
      try { const preview = located ? autoProtect.preview(located) : null; listed = preview ? [...preview.names, ...preview.files] : [] } catch { listed = [] }
      if (listed.length > 0) quietNext.set(agentId, new Set(listed))
    }
    autoProtect.schedule(agentId)
  },

  /**
   * Replace… wrote `slot` into the lock: whatever `.env` holds for it now was there before and
   * must not overwrite the new values ({@link noteSlotsWritten}). Never throws.
   */
  slotWritten(agentId: string, agentPath: string, slot: string | null): void {
    if (!slot || !seenSlots.has(agentId)) return
    try {
      const env = readEnv({ id: agentId, path: agentPath })
      noteSlotsWritten(agentId, [slot], readManifest(manifestPath(agentPath)), env?.text ?? '')
    } catch { /* no manifest: no slot to remember */ }
  },

  /** The agent's last protection, until dismissed. */
  notice(agentId: string): CredentialsProtectedNotice | null { return notices.get(agentId) ?? null },

  /** Dismiss the notice `id`; false when it is not the agent's current one. */
  dismiss(agentId: string, id: unknown): boolean {
    const current = notices.get(agentId)
    if (!current || typeof id !== 'string' || current.id !== id) return false
    notices.delete(agentId)
    changed(agentId)
    return true
  },

  /** What is outside the lock now, from the file as it is (status): names only. */
  outside(located: ProtectLocated): CredentialsOutsideItem[] { return outsideNow(located) },

  /**
   * What turning the lock on would move, for P3's confirmation: the `.env` names and the files
   * directly in `credentials/` (filenames); works with the lock off. As the first scan after the
   * lock turns on sees it: no attached record is updated.
   * @throws when the manifest cannot be read and `.env` has values.
   */
  preview(located: ProtectLocated): { names: string[]; files: string[] } {
    const env = readEnv(located)
    const names = !env || env.text === null ? [] : [...new Set(scanEnv(located, env.text, undefined).candidates.flatMap((c) => c.envNames))].sort()
    return { names, files: fileCandidates(located).candidates.map((c) => c.filename) }
  },

  /** Ask git which files in the agent's `credentials/` it tracks, for the scans that follow (the lock-on preview). Never throws. */
  refreshTracked(located: Pick<ProtectLocated, 'id' | 'path'>): Promise<void> { return refreshTracked(located) },

  /** Run `fn` on the agent's protection chain (Replace, Remove: one desktop.json writer at a time). */
  serialized<T>(agentId: string, fn: () => Promise<T>): Promise<T> { return serialized(agentId, fn) },

  /**
   * R2 (§3.4): Finish setup of a locked kit agent writes into the lock, never into `.env`. The
   * values (`<prefix><FIELD>` names the slots declare, already checked by `setEnvValues`) are
   * grouped by declared slot; per slot they are merged over the attached local record's fields
   * if there is one, else over the slot's current `.env` values, and must make a complete record,
   * or the whole save is refused with nothing changed (`invalid_input`, naming the slot: the lock
   * keeps a credential only whole). Each slot's record is then made or updated and attached,
   * under the shared hold on the agent's protection chain. Afterwards `.env`'s names of those
   * slots are commented out with the stamp-checked rewrite (skipped if the file changed
   * meanwhile: the scan catches it). A record another agent attaches too is copied, not changed
   * (`importLocalRecords`' copy-on-write).
   *
   * Answers `lock_off` with nothing saved when the lock is off at the start, under the hold, or
   * right before the `.env` rewrite (turned off meanwhile): the caller writes `.env` as for an
   * agent without the lock.
   *
   * @throws LocalAgentError `invalid_input`, `turn_in_progress`, `write_failed`
   */
  async saveSetupValues(agentId: string, agentPath: string, values: Record<string, string>): Promise<'saved' | 'lock_off'> {
    // On the agent's chain from the first read: an auto-protection cannot change the slots between.
    return serialized(agentId, async () => {
      const located: ProtectLocated = { id: agentId, name: agentId, path: agentPath, setting: desktopStateService.read(agentPath, 'kit').credentialsLock ?? null }
      if (!located.setting) return 'lock_off' as const
      let manifest: CinnaAgentManifest
      try { manifest = readManifest(manifestPath(agentPath)) } catch { refuse('This agent’s cinna-agent.json could not be read. Nothing was saved.') }
      const env = readEnv(located)
      const envText = env?.text ?? ''
      // The kit's view of `.env`: the last assignment of each name decides.
      const envValues = effectiveValues(envText)
      const metadata = serviceCredentialService.metadataForPath(agentPath)
      const states = credentialStates(manifest, new Set(envValues.keys()), metadata)
      const remaining = new Set(Object.keys(values))
      const plans: { input: ServiceCredentialInput; slot: string; slotKey: string; envNames: string[] }[] = []
      for (const slot of declaredSlots(manifest)) {
        const prefix = slotEnvPrefix(slot)
        if (prefix === null) continue
        const given = Object.keys(values).filter((key) => key.startsWith(prefix) && key.length > prefix.length)
        if (given.length === 0) continue
        const slotName = slot.name.trim()
        if (slot.type === 'file' || !(LOCAL_CREDENTIAL_TYPES as readonly string[]).includes(slot.type)) refuse(`${slotName} is a credential type Cinna cannot keep under the lock. Nothing was saved.`)
        const type = slot.type as LocalCredentialType
        const keeps = (field: string): boolean => localEnvField(type, field)
        for (const key of given) {
          if (!keeps(key.slice(prefix.length).toLowerCase())) refuse(`${key} is not a field ${slotName} can keep under the lock. Nothing was saved.`)
        }
        const state = states.find((s) => s.name === slot.name)
        const record = state?.attachment ? metadata.find((m) => m.id === state.attachment!.credentialId) : undefined
        const local = record?.origin === 'local' ? serviceCredentialService.localRecordInfo(record.id) : null
        // `.env` fields (lower-cased, after the prefix) over the record's values (`base`), as `.env` import merges them.
        const env: Record<string, unknown> = {}
        let base: Record<string, unknown> | undefined
        if (local) {
          try { base = (await serviceCredentialService.localFields(local.dto.id)) ?? {} }
          catch {
            // Sealed while locked: the given values must make the record whole on their own (its declared fields still count).
            base = local.dto.apiToken?.declaredFields.length ? { declared_fields: local.dto.apiToken.declaredFields } : {}
          }
        } else {
          for (const [key, value] of envValues) {
            if (!key.startsWith(prefix) || key.length <= prefix.length) continue
            const field = key.slice(prefix.length).toLowerCase()
            if (keeps(field)) env[field] = coerce(field, value)
          }
        }
        for (const key of given) { const field = key.slice(prefix.length).toLowerCase(); env[field] = coerce(field, values[key]); remaining.delete(key) }
        const merged = slotRecordValues(slot, env, base)
        if (!merged || !localComplete(type, merged)) refuse(`${slotName} is not complete: the lock keeps a credential only whole, so fill in every field it needs. Nothing was saved.`)
        const envNames = [...envValues.keys()].filter((key) => key.startsWith(prefix) && key.length > prefix.length && keeps(key.slice(prefix.length).toLowerCase()))
        plans.push({
          slot: slotName,
          slotKey: slot.name,
          envNames,
          input: local
            ? { id: local.dto.id, name: local.dto.name, type, ...(local.dto.serviceUri ? { serviceUri: local.dto.serviceUri } : {}), ...(local.dto.notes ? { notes: local.dto.notes } : {}), values: merged }
            : { name: slotName, type, ...(typeof slot.service_uri === 'string' && slot.service_uri ? { serviceUri: slot.service_uri } : {}), notes: 'Entered in Finish setup', values: merged }
        })
      }
      if (remaining.size > 0 || plans.length === 0) refuse(`${[...remaining][0] ?? 'That value'} is not a credential this agent declares. Nothing was saved.`)
      const names = new Set(plans.flatMap((p) => p.envNames))
      // The values are in the lock once the records are attached; what `.env` still held for those
      // slots then goes, under the same hold. Never a reason to undo the save: a file that changed
      // meanwhile, or a rewrite that fails, is left for the scan.
      const commentOut = (): void => {
        // Turned off while the records were made: undone, and the caller writes `.env` instead.
        if (!stillLocked(agentPath)) throw new ProtectRefusal('off')
        if (names.size === 0 || !env || env.text === null) return
        try {
          if (stampsMatch(readStamp(env.path), env.stamp)) writeEnvAtomically(env.path, rewriteEnvImport(env.text, names))
        } catch (error) {
          logger.warn('Finish setup could not comment out credentials/.env lines; the scan will', { agentId, error: error instanceof Error ? error.message : String(error) })
        }
      }
      try {
        await serviceCredentialService.importLocalRecords(agentId, () => {
          // The setting is not under the hold: checked again now that it is held.
          if (!stillLocked(agentPath)) throw new ProtectRefusal('off')
          return { inputs: plans.map((p) => p.input), commit: commentOut }
        }, { hold: 'shared' })
        // What `.env` held for these slots was there before: never a reason to overwrite them.
        noteSlotsWritten(agentId, plans.map((p) => p.slotKey), manifest, envText)
        changed(agentId)
        return 'saved' as const
      } catch (error) {
        if (error instanceof ProtectRefusal && error.why === 'off') return 'lock_off' as const
        if (error instanceof LocalAgentError) {
          if (error.code === 'turn_in_progress') throw new LocalAgentError('turn_in_progress', 'Cinna is updating this agent. Nothing was changed — save again in a moment.')
          throw error
        }
        throw new LocalAgentError('write_failed', error instanceof Error ? error.message : 'The credential could not be saved.')
      }
    })
  }
}
