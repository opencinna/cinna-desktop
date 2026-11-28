import { chmodSync, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, rmdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { runtimeHost } from '../../host/runtimeHost'
import { handoverGit } from '../handoverGit'
import { isIgnoredPath } from '../../kit/validator'
import type { LocalAgentKind } from '../../../shared/localAgents'
import { isSecretFileName, type ServiceCredentialBundle, type ServiceCredentialEntry, type ServiceCredentialSecretFile } from '../../../shared/serviceCredentials'
import { secretFileOf } from './transforms'

export function agentCredentialKey(path: string): string { return createHash('sha256').update(realpathSync(path)).digest('hex').slice(0, 32) }
function secureDir(path: string): void {
  if (existsSync(path)) { if (lstatSync(path).isSymbolicLink() || !lstatSync(path).isDirectory()) throw new Error('Credential storage must be a real directory.') }
  else mkdirSync(path, { recursive: true, mode: 0o700 })
  chmodSync(path, 0o700)
}
/** A generated file's bytes: JSON text, or a secret file's raw content. */
export type GeneratedBytes = string | Buffer
/** Byte equality of two generated files (a string is its UTF-8). */
export function sameBytes(a: GeneratedBytes | undefined, b: GeneratedBytes | undefined): boolean {
  if (a === undefined || b === undefined) return a === b
  return typeof a === 'string' && typeof b === 'string' ? a === b : Buffer.from(a).equals(Buffer.from(b))
}
export function atomicSecret(path: string, bytes: GeneratedBytes): void {
  if (existsSync(path)) {
    if (lstatSync(path).isSymbolicLink() || !lstatSync(path).isFile()) throw new Error('Credential storage must be a regular file.')
    if (sameBytes(readFileSync(path), bytes)) { chmodSync(path, 0o600); return }
  }
  const temp = `${path}.${randomUUID()}.tmp`
  const fd = openSync(temp, 'wx', 0o600)
  try { writeFileSync(fd, bytes); fsyncSync(fd) } finally { closeSync(fd) }
  try { renameSync(temp, path) } finally { if (existsSync(temp)) unlinkSync(temp) }
}
/**
 * The ignore file Cinna writes in a kit agent's `credentials/<id>/` beside a secret file, whose
 * name the kit's own ignore rules may not cover (they name `*.pem`, `*.key`, `*.p12`, …). It
 * ignores itself too. Inventory-owned like the secret file; an authored one is never replaced.
 */
export const SECRET_FILE_IGNORE = '# Managed by Cinna Desktop: this folder holds a secret file and is never committed.\n*\n'
const IGNORE_NAME = '.gitignore'
/**
 * A secret file's name that would be Cinna's `<id>/.gitignore` on a case-insensitive file system
 * (APFS by default: `.GITIGNORE` is the same file), so a kit agent never gets it.
 */
const isIgnoreName = (filename: string): boolean => filename.toLowerCase() === IGNORE_NAME
/**
 * The file at `directory/name` is one the inventory already owns: listed under that name, or under
 * a name differing only in case that is the very same file on disk (a case-insensitive file system,
 * where a cloud Rename `key.pem` → `KEY.pem` finds the old file at the new name). On a
 * case-sensitive one the two are different files, so an authored `KEY.pem` beside an owned
 * `key.pem` still counts as authored.
 */
function ownedAt(directory: string, name: string, owned: readonly string[]): boolean {
  if (owned.includes(name)) return true
  const lower = name.toLowerCase()
  return owned.some(other => {
    if (other.toLowerCase() !== lower) return false
    try {
      const a = lstatSync(join(directory, name)), b = lstatSync(join(directory, other))
      return a.isFile() && b.isFile() && a.ino === b.ino && a.dev === b.dev
    } catch { return false }
  })
}
/** `credentials/<id>/<name>` is covered by Cinna's own ignore file in `<id>/` (it exists, with exactly that text). */
function cinnaIgnored(folder: string, name: string): boolean {
  const parts = name.split('/')
  if (parts.length !== 2) return false
  const path = join(folder, parts[0], IGNORE_NAME)
  try { return !lstatSync(path).isSymbolicLink() && !lstatSync(dirname(path)).isSymbolicLink() && readFileSync(path, 'utf8') === SECRET_FILE_IGNORE } catch { return false }
}
export async function checkCredentialPaths(agentDir: string, names = ['credentials.json']): Promise<void> {
  const folder = join(agentDir, 'credentials')
  secureDir(folder)
  const ignore = join(folder, '.gitignore')
  if (!existsSync(ignore)) writeFileSync(ignore, '*\n!.gitignore\n!README.md\n!*.example\n', { flag: 'wx', mode: 0o600 })
  for (const name of names) {
    const rel = `credentials/${name}`
    const check = await handoverGit.check(agentDir, rel)
    if (check.result === 'tracked') throw new Error(`${rel} is tracked by git. Run git rm --cached ${rel} in the agent folder, then attach again.`)
    // git itself must say ignored; the static rules may be Cinna's own `<id>/.gitignore` instead of the kit's.
    if (!(isIgnoredPath(agentDir, rel) || cinnaIgnored(folder, name)) || !['ignored', 'not_a_repo'].includes(check.result)) throw new Error(`${rel} must be covered by the agent’s git ignore rules before credentials are written there.`)
  }
}
/**
 * Names a generation may own: `credentials.json`, a kit side file `<id>/credentials.json`,
 * a bare side file `<id>.json` (also what kit side files were called before, so an
 * older inventory can still be cleaned up), or a secret file `<id>/<filename>` (kit and
 * bare alike; the filename a safe basename, never `.` or `..`). Only names an inventory
 * lists are ever deleted, so an authored file beside them is never touched.
 */
const OWNED_NAME = /^(credentials\.json|[a-zA-Z0-9_-]{1,128}\.json|[a-zA-Z0-9_-]{1,128}\/(?!\.\.?$)[A-Za-z0-9._-]{1,128})$/
interface Inventory { agentDir: string; kind: LocalAgentKind; files: string[]; generation: string }
function storage(agentDir: string) {
  const root = join(runtimeHost.getPath('userData'), 'agent-credentials')
  secureDir(root)
  const folder = join(root, agentCredentialKey(agentDir)); secureDir(folder)
  return folder
}
export function generatedPath(agentDir: string, kind: LocalAgentKind): string {
  return join(kind === 'kit' ? join(agentDir, 'credentials') : storage(agentDir), 'credentials.json')
}
/** Where a generation's files live: the kit's own `credentials/`, or Desktop storage for a bare folder. */
function generatedDir(agentDir: string, kind: LocalAgentKind, store: string): string { return kind === 'kit' ? join(agentDir, 'credentials') : store }
/**
 * A `file` entry's `credential_data` as delivered: Core's metadata with the file's own name,
 * `file_path` set to `path` (or left out: the broker, no usable file). Core's cloud
 * `credentials/files/...` path is never passed on. An entry with no usable file (an older
 * Core's item, an empty draft) goes out as a placeholder, as an incomplete record does.
 */
function secretFileEntry(entry: ServiceCredentialEntry, file: { filename: string } | null, path: string | null): void {
  const { file_path: _cloud, ...data } = entry.credential_data ?? {}
  entry.credential_data = file ? { ...data, filename: file.filename, ...(path ? { file_path: path } : {}) } : data
  if (!file && !entry.unavailable_reason) entry.is_placeholder = true
}
/** A delivered secret file whose filename is a string Desktop refuses as a basename (`../x`, `a/b`). */
function refusedFileName(file: unknown): boolean {
  const filename = file && typeof file === 'object' ? (file as { filename?: unknown }).filename : undefined
  return typeof filename === 'string' && !isSecretFileName(filename)
}
/** The exact files a generation consists of, by name. Pure: no filesystem access. */
export function renderFiles(directory: string, kind: LocalAgentKind, bundles: ServiceCredentialBundle[], synthetic: ServiceCredentialEntry[]): Map<string, GeneratedBytes> {
  const files = new Map<string, GeneratedBytes>()
  const entries: ServiceCredentialEntry[] = []
  for (const bundle of bundles) {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(bundle.id)) throw new Error('Invalid credential identity.')
    const entry = structuredClone(bundle.entry)
    if (bundle.service_account_file) {
      // A kit side file is named credentials.json in its own folder: every kit ignore
      // template, old ones included, ignores that basename at any depth, while
      // `<id>.json` is covered by none — and a tracked ignore file must not be edited.
      // A kit entry names its file relative to the agent folder; a bare one, absolutely.
      const [name, filePath] = kind === 'kit'
        ? [`${bundle.id}/credentials.json`, `credentials/${bundle.id}/credentials.json`]
        : [`${bundle.id}.json`, join(directory, `${bundle.id}.json`)]
      entry.credential_data.file_path = filePath
      files.set(name, JSON.stringify(bundle.service_account_file, null, 2) + '\n')
    }
    if (entry.type === 'file') {
      // `<id>/<filename>` in the kit's `credentials/` (the reader resolves a relative path under
      // `<agent root>/credentials`) or in Desktop storage, named absolutely, for a bare folder.
      // A name Desktop will not write (`.gitignore` in any letter case in a kit agent's `<id>/`, where
      // Cinna's own ignore file lives, or one that is no safe basename) makes that one entry unavailable, with its
      // reason; every other credential is still written.
      const offered = secretFileOf(bundle)
      const refused = offered ? kind === 'kit' && isIgnoreName(offered.filename) : refusedFileName(bundle.secret_file)
      const file = refused ? null : offered
      const name = file ? `${bundle.id}/${file.filename}` : null
      if (refused) entry.unavailable_reason = 'invalid_filename'
      secretFileEntry(entry, file, name ? (kind === 'kit' ? `credentials/${name}` : join(directory, bundle.id, file!.filename)) : null)
      if (refused) entry.is_placeholder = true
      if (file && name) files.set(name, file.bytes)
      // Cinna's own ignore rule beside it, so git never sees the file whatever its name.
      if (file && kind === 'kit') files.set(`${bundle.id}/${IGNORE_NAME}`, SECRET_FILE_IGNORE)
    }
    entries.push(entry)
  }
  if (entries.length) files.set('credentials.json', JSON.stringify([...entries, ...synthetic], null, 2) + '\n')
  return files
}
/**
 * Credentials Lock: what the broker serves, as {@link renderFiles} would write it but
 * kept in memory — the one `credentials.json` array (same entries, same synthetic
 * identity), each service-account key inlined as the entry's `service_account_file`
 * instead of a file the entry names. Pure: no filesystem access.
 */
export function renderBrokerFiles(bundles: ServiceCredentialBundle[], synthetic: ServiceCredentialEntry[]): Map<string, string> {
  const files = new Map<string, string>()
  type BrokerEntry = ServiceCredentialEntry & { service_account_file?: Record<string, unknown>; secret_file?: ServiceCredentialSecretFile }
  const entries: BrokerEntry[] = []
  for (const bundle of bundles) {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(bundle.id)) throw new Error('Invalid credential identity.')
    const entry: BrokerEntry = structuredClone(bundle.entry)
    if (bundle.service_account_file) {
      // No file exists to name: the key travels inline, and a reader writes it to scratch on demand.
      delete entry.credential_data.file_path
      entry.service_account_file = structuredClone(bundle.service_account_file)
    }
    if (entry.type === 'file') {
      // The same: the secret file inline, no `file_path`; `credential_file_path` writes it to scratch.
      const file = secretFileOf(bundle)
      secretFileEntry(entry, file, null)
      if (file) entry.secret_file = { filename: file.filename, content_base64: file.bytes.toString('base64') }
    }
    entries.push(entry)
  }
  if (entries.length) files.set('credentials.json', JSON.stringify([...entries, ...synthetic]))
  return files
}
/**
 * Credentials Lock: delete every file a generation of this agent owns — the kit's
 * `credentials/credentials.json` and side files, or a bare agent's whole
 * `agent-credentials/<key>/` — and its inventory, writing nothing and creating no
 * directory. Only inventory-owned names are deleted, as in {@link writeCredentials};
 * authored files stay. Throws when an owned path was replaced by a link.
 */
export function removeCredentials(agentDir: string, kind: LocalAgentKind): void {
  const root = join(runtimeHost.getPath('userData'), 'agent-credentials')
  const store = join(root, agentCredentialKey(agentDir)), inventoryPath = join(store, 'inventory.json')
  if (!existsSync(store)) return
  if (lstatSync(store).isSymbolicLink() || !lstatSync(store).isDirectory()) throw new Error('Credential storage must be a real directory.')
  if (existsSync(inventoryPath)) {
    if (lstatSync(inventoryPath).isSymbolicLink()) throw new Error('Generated file inventory was replaced by a link.')
    const old = JSON.parse(readFileSync(inventoryPath, 'utf8')) as Inventory
    const directory = generatedDir(agentDir, kind, store)
    for (const name of Array.isArray(old.files) ? old.files : []) {
      if (!OWNED_NAME.test(name)) throw new Error('Invalid generated file inventory.')
      const path = join(directory, name)
      if (name.includes('/') && existsSync(dirname(path)) && lstatSync(dirname(path)).isSymbolicLink()) throw new Error('Generated credential folder was replaced by a link.')
      if (existsSync(path)) { if (lstatSync(path).isSymbolicLink()) throw new Error('Generated credential file was replaced by a link.'); unlinkSync(path) }
      if (name.includes('/') && existsSync(dirname(path)) && !readdirSync(dirname(path)).length) rmdirSync(dirname(path))
    }
    unlinkSync(inventoryPath)
  }
  if (!readdirSync(store).length) rmdirSync(store)
}
/**
 * The names a generation of this agent owns directly in its generated folder (no `/`: for a kit
 * agent `credentials.json` and legacy `<id>.json` side files), read from the inventory without
 * creating anything. Credentials Lock's file protection never takes them. Empty when there is no
 * readable inventory.
 */
export function ownedTopLevelNames(agentDir: string): Set<string> {
  try {
    const inventoryPath = join(runtimeHost.getPath('userData'), 'agent-credentials', agentCredentialKey(agentDir), 'inventory.json')
    if (!existsSync(inventoryPath) || lstatSync(inventoryPath).isSymbolicLink()) return new Set()
    const inventory = JSON.parse(readFileSync(inventoryPath, 'utf8')) as Partial<Inventory>
    return new Set((Array.isArray(inventory.files) ? inventory.files : []).filter((name): name is string => typeof name === 'string' && !name.includes('/')))
  } catch { return new Set() }
}
/**
 * The generation currently on disk (inventory-owned files and their bytes) next to
 * the one these bundles would produce. Null when the inventory is missing or any
 * owned file is unreadable — the caller then treats the change as not comparable.
 */
export function compareGeneration(agentDir: string, kind: LocalAgentKind, bundles: ServiceCredentialBundle[], synthetic: ServiceCredentialEntry[]): { current: Map<string, GeneratedBytes>; next: Map<string, GeneratedBytes> } | null {
  const store = storage(agentDir), inventoryPath = join(store, 'inventory.json')
  if (!existsSync(inventoryPath)) return null
  const directory = generatedDir(agentDir, kind, store)
  try {
    const inventory = JSON.parse(readFileSync(inventoryPath, 'utf8')) as Inventory
    if (inventory.kind !== kind || !Array.isArray(inventory.files)) return null
    const current = new Map<string, GeneratedBytes>()
    for (const name of inventory.files) {
      const path = join(directory, name)
      if (!OWNED_NAME.test(name) || !existsSync(path) || lstatSync(path).isSymbolicLink() || lstatSync(dirname(path)).isSymbolicLink()) return null
      // `credentials.json` is parsed by the caller; every other file is compared as bytes.
      current.set(name, name === 'credentials.json' ? readFileSync(path, 'utf8') : readFileSync(path))
    }
    return { current, next: renderFiles(directory, kind, bundles, synthetic) }
  } catch { return null }
}
/** Only inventory-owned names can be replaced/deleted. Authored side files survive. */
export async function writeCredentials(agentDir: string, kind: LocalAgentKind, bundles: ServiceCredentialBundle[], synthetic: ServiceCredentialEntry[], generation: string, validate: () => void = () => {}): Promise<string | undefined> {
  const store = storage(agentDir), inventoryPath = join(store, 'inventory.json')
  let old: Inventory = { agentDir, kind, files: [], generation: '' }
  if (existsSync(inventoryPath)) old = JSON.parse(readFileSync(inventoryPath, 'utf8'))
  const directory = generatedDir(agentDir, kind, store)
  if (old.files.length) secureDir(directory)
  const files = renderFiles(directory, kind, bundles, synthetic)
  // This call's own `<id>/.gitignore` files, owned (in the inventory) before they were written.
  let ignores: string[] = []
  if (files.size && kind === 'kit') {
    // Cinna's `<id>/.gitignore` files go first (git is asked about the real tree), owned before written;
    // a check that then fails takes back the ones this call made.
    ignores = [...files.keys()].filter(name => name.endsWith(`/${IGNORE_NAME}`) && files.get(name) === SECRET_FILE_IGNORE)
    const made: string[] = []
    if (ignores.length) {
      validate()
      secureDir(directory)
      for (const name of ignores) if (existsSync(join(directory, name)) && !ownedAt(directory, name, old.files)) throw new Error('An authored credential file already exists. Move it before attaching credentials.')
      for (const name of ignores) secureDir(dirname(join(directory, name)))
      atomicSecret(inventoryPath, JSON.stringify({ agentDir, kind, files: [...new Set([...old.files, ...ignores])], generation: old.generation }))
      for (const name of ignores) { if (!existsSync(join(directory, name))) made.push(name); atomicSecret(join(directory, name), SECRET_FILE_IGNORE) }
    }
    try { await checkCredentialPaths(agentDir, [...files.keys()]) }
    catch (error) {
      for (const name of made) {
        const path = join(directory, name)
        if (existsSync(path) && !lstatSync(path).isSymbolicLink()) unlinkSync(path)
        if (existsSync(dirname(path)) && !readdirSync(dirname(path)).length) rmdirSync(dirname(path))
      }
      if (ignores.length) atomicSecret(inventoryPath, JSON.stringify(old))
      throw error
    }
  }
  validate()
  if (files.size) secureDir(directory)
  // Check all collisions before writing any bytes. A name owned under another letter case is the
  // same file on a case-insensitive disk: deleted below as an old name, then written as the new one.
  for (const name of files.keys()) if (existsSync(join(directory, name)) && !ownedAt(directory, name, old.files) && !ignores.includes(name)) throw new Error('An authored credential file already exists. Move it before attaching credentials.')
  // A kit side file's own folder: a real 0700 directory, never a link, before any byte is written.
  for (const name of files.keys()) if (name.includes('/')) secureDir(dirname(join(directory, name)))
  // Persist ownership before writes, so crash recovery can clean partial generation.
  const owned = [...new Set([...old.files, ...files.keys()])]
  atomicSecret(inventoryPath, JSON.stringify({ agentDir, kind, files: owned, generation }))
  for (const name of old.files) if (!files.has(name)) {
    if (!OWNED_NAME.test(name)) throw new Error('Invalid generated file inventory.')
    const path = join(directory, name)
    if (name.includes('/') && existsSync(dirname(path)) && lstatSync(dirname(path)).isSymbolicLink()) throw new Error('Generated credential folder was replaced by a link.')
    if (existsSync(path)) { if (lstatSync(path).isSymbolicLink()) throw new Error('Generated credential file was replaced by a link.'); unlinkSync(path) }
    // The side file's folder goes with it once empty; anything an author put there keeps it, and so
    // does a file of this generation (a secret file renamed in place: `<id>/old` → `<id>/new`).
    const keep = [...files.keys()].some(next => next.includes('/') && dirname(next) === dirname(name))
    if (name.includes('/') && !keep && existsSync(dirname(path)) && !readdirSync(dirname(path)).length) rmdirSync(dirname(path))
  }
  for (const [name, bytes] of files) atomicSecret(join(directory, name), bytes)
  atomicSecret(inventoryPath, JSON.stringify({ agentDir, kind, files: [...files.keys()], generation }))
  return files.size ? join(directory, 'credentials.json') : undefined
}

/** Only after a full scan: a moved/deleted bare folder has a new identity.
 * Never follow a sidecar link or delete authored/unrecorded files. */
export function collectOrphanBareCredentials(knownPaths: string[]): void {
  const root = join(runtimeHost.getPath('userData'), 'agent-credentials')
  if (!existsSync(root)) return
  secureDir(root)
  const known = new Set(knownPaths.map(path => realpathSync(path)))
  for (const key of readdirSync(root)) {
    if (!/^[a-f0-9]{32}$/.test(key)) continue
    const folder = join(root, key), index = join(folder, 'inventory.json')
    try {
      if (lstatSync(folder).isSymbolicLink() || !lstatSync(folder).isDirectory() || lstatSync(index).isSymbolicLink()) continue
      const inventory = JSON.parse(readFileSync(index, 'utf8')) as Inventory
      if (inventory.kind !== 'bare' || typeof inventory.agentDir !== 'string' || existsSync(inventory.agentDir) || known.has(inventory.agentDir)) continue
      if (!Array.isArray(inventory.files) || inventory.files.some(name => typeof name !== 'string' || !OWNED_NAME.test(name))) continue
      for (const name of inventory.files) {
        const file = join(folder, name)
        // A secret file's `<id>/` folder: never through a link, and removed only once empty.
        if (name.includes('/') && existsSync(dirname(file)) && (lstatSync(dirname(file)).isSymbolicLink() || !lstatSync(dirname(file)).isDirectory())) continue
        if (existsSync(file) && !lstatSync(file).isSymbolicLink()) unlinkSync(file)
        if (name.includes('/') && existsSync(dirname(file)) && !readdirSync(dirname(file)).length) rmdirSync(dirname(file))
      }
      unlinkSync(index)
      if (!readdirSync(folder).length) rmdirSync(folder)
    } catch { /* An unreadable/incomplete inventory never grants deletion rights. */ }
  }
}
