import { afterEach, describe, expect, it, vi } from 'vitest'
import { existsSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import type { ServiceCredentialBundle, ServiceCredentialEntry } from '../../../shared/serviceCredentials'
const world = vi.hoisted(() => ({ home: '' }))
vi.mock('../../host/runtimeHost', () => ({ runtimeHost: { getPath: () => world.home } }))
import { SECRET_FILE_IGNORE, agentCredentialKey, collectOrphanBareCredentials, removeCredentials, renderBrokerFiles, renderFiles, writeCredentials } from './files'
import { listedFileFacts, localBundle, localComplete, localFieldsOf, secretFileInfo, secretFileValues, validateLocal } from './transforms'
import { autoMatch, slotCandidates } from './slotMatch'
import { credentialStates } from '../localAgents/agentFolderText'

const PEM = Buffer.from('-----BEGIN CERTIFICATE-----\nfixture-cert-AAA\n-----END CERTIFICATE-----\n\u0000ÿ binary tail')
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')
const folders: string[] = []
afterEach(() => { for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true }) })
function root(): string { const r = mkdtempSync(join(tmpdir(), 'secret-files-')); folders.push(r); world.home = join(r, 'userData'); mkdirSync(world.home); return r }
function kitAgent(): string {
  const agent = join(root(), 'agent'); mkdirSync(join(agent, 'credentials'), { recursive: true })
  // The kit's own ignore files, committed: `*.pem`, `*.key`, `*.p12` are ignored at any depth.
  writeFileSync(join(agent, 'credentials/.gitignore'), readFileSync('resources/cinna-agent-kit/templates/agent/credentials/.gitignore'))
  writeFileSync(join(agent, '.gitignore'), readFileSync('resources/cinna-agent-kit/templates/agent/gitignore'))
  execFileSync('git', ['init', '-q', agent]); execFileSync('git', ['-C', agent, 'add', '.gitignore', 'credentials/.gitignore'])
  return agent
}
function bareAgent(): string { const agent = join(root(), 'bare'); mkdirSync(agent); return agent }
const local = (id: string, filename = 'client.pem', bytes = PEM): ServiceCredentialBundle =>
  localBundle(id, { name: 'Client cert', type: 'file', serviceUri: 'vendor' }, validateLocal({ name: 'Client cert', type: 'file', values: secretFileValues(filename, bytes, 'application/x-pem-file') }))
/** Core's bundle item for a `file` credential, with its cloud `file_path`. */
const cloud = (id: string, over: Partial<ServiceCredentialBundle> = {}, data: Record<string, unknown> | null = null): ServiceCredentialBundle => ({
  id, revision: '1', service_account_file: null, ssh_key: null, secret_file: { filename: 'vendor.p12', content_base64: PEM.toString('base64') },
  entry: { id, name: 'Vendor keystore', type: 'file', notes: null, service_uri: null, is_placeholder: false,
    credential_data: data ?? { filename: 'vendor.p12', mime_type: null, size: PEM.length, sha256: sha(PEM), file_path: `credentials/files/${id}/vendor.p12` } }, ...over })
const entriesOf = (files: Map<string, string | Buffer>): (ServiceCredentialEntry & Record<string, any>)[] => JSON.parse(String(files.get('credentials.json')))

describe('a local file record', () => {
  it('derives size and SHA-256 from the bytes, keeps the content only as secret_file, and reads back its fields', () => {
    const b = local('rec-1')
    expect(b.entry.credential_data).toEqual({ filename: 'client.pem', mime_type: 'application/x-pem-file', size: PEM.length, sha256: sha(PEM) })
    expect(b.secret_file).toEqual({ filename: 'client.pem', content_base64: PEM.toString('base64') })
    expect(b.entry.is_placeholder).toBe(false)
    expect(JSON.stringify(b.entry)).not.toContain(PEM.toString('base64'))
    expect(secretFileInfo(b)).toEqual({ filename: 'client.pem', size: PEM.length, sha256: sha(PEM), mimeType: 'application/x-pem-file', text: false })
    expect(localFieldsOf(b)).toEqual({ filename: 'client.pem', content_base64: PEM.toString('base64'), mime_type: 'application/x-pem-file' })
  })

  it('never takes size or sha256 from input', () => {
    const values = validateLocal({ name: 'x', type: 'file', values: { ...secretFileValues('a.key', PEM), size: 1, sha256: 'forged' } })
    expect(values).not.toHaveProperty('size'); expect(values).not.toHaveProperty('sha256')
    expect(localBundle('r', { name: 'x', type: 'file' }, values).entry.credential_data).toMatchObject({ size: PEM.length, sha256: sha(PEM) })
  })

  it('refuses a bad name, empty or invalid content and a file over 1 MiB with Core’s codes; exactly 1 MiB is fine', () => {
    const code = (values: Record<string, unknown>) => { try { validateLocal({ name: 'x', type: 'file', values }); return 'ok' } catch (e) { return (e as { code?: string }).code } }
    for (const name of ['.', '..', 'a/b', '', 'x'.repeat(129), 'sp ace', 'ü.pem']) expect(code({ filename: name, content_base64: 'QUJD' })).toBe('invalid_filename')
    expect(code({ filename: 'a', content_base64: '' })).toBe('invalid_file_content')
    expect(code({ filename: 'a', content_base64: 'not base64!' })).toBe('invalid_file_content')
    expect(code({ filename: 'a', content_base64: 'QUJ' })).toBe('invalid_file_content')
    expect(code({ filename: 'a', content_base64: Buffer.alloc(1_048_577, 1).toString('base64') })).toBe('file_too_large')
    expect(code({ filename: 'a', content_base64: 'A'.repeat(2_000_000) })).toBe('file_too_large')
    expect(code({ filename: 'a', content_base64: Buffer.alloc(1_048_576, 1).toString('base64') })).toBe('ok')
    expect(code({ filename: 'a', content_base64: 'QUJD', mime_type: 5 })).toBe('invalid_file_credential')
    expect(code({ filename: 'x'.repeat(128), content_base64: 'QUJD' })).toBe('ok')
  })

  it('an empty draft is a placeholder with no file and credential_data {}', () => {
    const b = localBundle('draft', { name: 'x', type: 'file' }, validateLocal({ name: 'x', type: 'file', values: {} }))
    expect(b.entry.credential_data).toEqual({}); expect(b.secret_file).toBeNull(); expect(b.entry.is_placeholder).toBe(true)
    expect(localComplete('file', { filename: 'a.pem' })).toBe(false)
  })
})

describe('rendering a file credential', () => {
  it('a kit agent: credentials/<id>/<filename> 0600 in a 0700 folder, its entry names it relative to the agent root', async () => {
    const agent = kitAgent()
    await writeCredentials(agent, 'kit', [local('rec-1'), cloud('cloud-1')], [], 'g1')
    const entries = JSON.parse(readFileSync(join(agent, 'credentials/credentials.json'), 'utf8'))
    expect(entries[0].credential_data).toEqual({ filename: 'client.pem', mime_type: 'application/x-pem-file', size: PEM.length, sha256: sha(PEM), file_path: 'credentials/rec-1/client.pem' })
    // Core's cloud path is rewritten, never passed on.
    expect(entries[1].credential_data.file_path).toBe('credentials/cloud-1/vendor.p12')
    expect(JSON.stringify(entries)).not.toContain(PEM.toString('base64'))
    expect(readFileSync(join(agent, 'credentials/cloud-1/.gitignore'), 'utf8')).toBe(SECRET_FILE_IGNORE)
    for (const e of entries) {
      expect(readFileSync(join(agent, e.credential_data.file_path)).equals(PEM)).toBe(true)
      expect(statSync(join(agent, e.credential_data.file_path)).mode & 0o777).toBe(0o600)
      expect(statSync(join(agent, e.credential_data.file_path, '..')).mode & 0o777).toBe(0o700)
    }
    expect(execFileSync('git', ['-C', agent, 'status', '--porcelain', '--untracked-files=all'], { encoding: 'utf8' })).toBe('A  .gitignore\nA  credentials/.gitignore\n')
  })

  it('a kit agent: any file name is covered by Cinna’s own <id>/.gitignore, git ignores both, and detaching or lock-on removes them', async () => {
    const agent = kitAgent()
    await writeCredentials(agent, 'kit', [local('rec-1', 'token.txt')], [], 'g1')
    expect(readFileSync(join(agent, 'credentials/rec-1/token.txt')).equals(PEM)).toBe(true)
    expect(readFileSync(join(agent, 'credentials/rec-1/.gitignore'), 'utf8')).toBe(SECRET_FILE_IGNORE)
    expect(statSync(join(agent, 'credentials/rec-1/.gitignore')).mode & 0o777).toBe(0o600)
    expect(execFileSync('git', ['-C', agent, 'check-ignore', 'credentials/rec-1/token.txt', 'credentials/rec-1/.gitignore'], { encoding: 'utf8' })).toBe('credentials/rec-1/token.txt\ncredentials/rec-1/.gitignore\n')
    expect(execFileSync('git', ['-C', agent, 'status', '--porcelain', '--untracked-files=all'], { encoding: 'utf8' })).toBe('A  .gitignore\nA  credentials/.gitignore\n')
    await writeCredentials(agent, 'kit', [], [], 'g2')
    expect(existsSync(join(agent, 'credentials/rec-1'))).toBe(false)
    await writeCredentials(agent, 'kit', [local('rec-1', 'token.txt')], [], 'g3')
    removeCredentials(agent, 'kit')
    expect(readdirSync(join(agent, 'credentials')).sort()).toEqual(['.gitignore'])
  })

  it('never replaces an authored <id>/.gitignore, and a failed check takes back the ignore file it wrote', async () => {
    const agent = kitAgent()
    mkdirSync(join(agent, 'credentials/rec-1')); writeFileSync(join(agent, 'credentials/rec-1/.gitignore'), 'authored\n')
    await expect(writeCredentials(agent, 'kit', [local('rec-1', 'token.txt')], [], 'g1')).rejects.toThrow('An authored credential file already exists')
    expect(readFileSync(join(agent, 'credentials/rec-1/.gitignore'), 'utf8')).toBe('authored\n')
    // A tracked file at the secret's path: refused after the ignore file was written, which goes again.
    rmSync(join(agent, 'credentials/rec-1/.gitignore'))
    writeFileSync(join(agent, 'credentials/rec-1/token.txt'), 'tracked')
    execFileSync('git', ['-C', agent, 'add', '-f', 'credentials/rec-1/token.txt'])
    await expect(writeCredentials(agent, 'kit', [local('rec-1', 'token.txt')], [], 'g1')).rejects.toThrow('credentials/rec-1/token.txt is tracked by git')
    expect(readdirSync(join(agent, 'credentials/rec-1'))).toEqual(['token.txt'])
    expect(readFileSync(join(agent, 'credentials/rec-1/token.txt'), 'utf8')).toBe('tracked')
    expect(JSON.parse(readFileSync(join(world.home, 'agent-credentials', agentCredentialKey(agent), 'inventory.json'), 'utf8')).files).toEqual([])
  })

  it('a cloud Secret file named .gitignore is one unavailable entry (invalid_filename) in a kit agent; every other credential is still written', async () => {
    const agent = kitAgent()
    const ignore = cloud('cloud-gi', { secret_file: { filename: '.gitignore', content_base64: PEM.toString('base64') } }, { filename: '.gitignore', size: PEM.length, file_path: 'credentials/files/cloud-gi/.gitignore' })
    await writeCredentials(agent, 'kit', [local('rec-1'), ignore], [], 'g1')
    const entries = JSON.parse(readFileSync(join(agent, 'credentials/credentials.json'), 'utf8'))
    expect(entries[0].credential_data.file_path).toBe('credentials/rec-1/client.pem')
    expect(readFileSync(join(agent, 'credentials/rec-1/client.pem')).equals(PEM)).toBe(true)
    expect(entries[1]).toMatchObject({ id: 'cloud-gi', is_placeholder: true, unavailable_reason: 'invalid_filename' })
    expect(entries[1].credential_data).not.toHaveProperty('file_path')
    expect(existsSync(join(agent, 'credentials/cloud-gi'))).toBe(false)
    // A bare agent's own folder has no ignore file of Cinna's there: the name is written as it is.
    const [bare] = entriesOf(renderFiles('/store', 'bare', [ignore], []))
    expect(bare.unavailable_reason).toBeUndefined(); expect(bare.credential_data.file_path).toBe(join('/store', 'cloud-gi', '.gitignore'))
  })

  it('a bare agent: <userData>/agent-credentials/<hash>/<id>/<filename>, named absolutely', async () => {
    const agent = bareAgent()
    const path = await writeCredentials(agent, 'bare', [local('rec-1')], [], 'g1')
    const store = join(world.home, 'agent-credentials', agentCredentialKey(agent))
    expect(path).toBe(join(store, 'credentials.json'))
    const [entry] = JSON.parse(readFileSync(path!, 'utf8'))
    expect(entry.credential_data.file_path).toBe(join(store, 'rec-1', 'client.pem'))
    expect(readFileSync(entry.credential_data.file_path).equals(PEM)).toBe(true)
    expect(statSync(entry.credential_data.file_path).mode & 0o777).toBe(0o600)
    expect(readdirSync(agent)).toEqual([])
  })

  it('the broker: secret_file inline and no file_path', () => {
    const [entry, fromCore] = entriesOf(renderBrokerFiles([local('rec-1'), cloud('cloud-1')], []))
    expect(entry.secret_file).toEqual({ filename: 'client.pem', content_base64: PEM.toString('base64') })
    expect(entry.credential_data).toEqual({ filename: 'client.pem', mime_type: 'application/x-pem-file', size: PEM.length, sha256: sha(PEM) })
    expect(fromCore.secret_file).toEqual({ filename: 'vendor.p12', content_base64: PEM.toString('base64') })
    expect(fromCore.credential_data).not.toHaveProperty('file_path')
  })

  it('W10: an older Core’s item without secret_file and an empty draft go out as placeholders, without a path', () => {
    const { secret_file: _gone, ...old } = cloud('old-core')
    const draft = cloud('draft', { secret_file: null }, {})
    const bad = cloud('bad', { secret_file: { filename: '../x', content_base64: 'QUJD' } })
    for (const files of [renderFiles('/store', 'kit', [old, draft, bad], []), renderBrokerFiles([old, draft, bad], [])]) {
      expect([...files.keys()]).toEqual(['credentials.json'])
      for (const e of entriesOf(files)) {
        expect(e.is_placeholder).toBe(true)
        expect(e.credential_data).not.toHaveProperty('file_path')
        expect(e).not.toHaveProperty('secret_file')
      }
    }
    // A name Desktop refuses to write says so on disk; the others simply have no file.
    expect(entriesOf(renderFiles('/store', 'kit', [old, draft, bad], [])).map(e => e.unavailable_reason)).toEqual([undefined, undefined, 'invalid_filename'])
  })

  it('a sealed file entry keeps its unavailable reason and is not made a placeholder', () => {
    const sealed = cloud('s', { secret_file: null }, {}); sealed.entry.unavailable_reason = 'sealed'
    const [e] = entriesOf(renderBrokerFiles([sealed], []))
    expect(e.is_placeholder).toBe(false); expect(e.unavailable_reason).toBe('sealed')
  })
})

describe('owning secret files', () => {
  it('detaching removes <id>/<filename> and its folder; an authored file beside it survives', async () => {
    const agent = kitAgent()
    await writeCredentials(agent, 'kit', [local('rec-1')], [], 'g1')
    writeFileSync(join(agent, 'credentials/rec-1/mine.txt'), 'authored')
    writeFileSync(join(agent, 'credentials/notes.pem'), 'authored')
    await writeCredentials(agent, 'kit', [], [], 'g2')
    expect(existsSync(join(agent, 'credentials/rec-1/client.pem'))).toBe(false)
    expect(readFileSync(join(agent, 'credentials/rec-1/mine.txt'), 'utf8')).toBe('authored')
    expect(readFileSync(join(agent, 'credentials/notes.pem'), 'utf8')).toBe('authored')
    rmSync(join(agent, 'credentials/rec-1/mine.txt'))
    await writeCredentials(agent, 'kit', [local('rec-1')], [], 'g3')
    await writeCredentials(agent, 'kit', [], [], 'g4')
    expect(existsSync(join(agent, 'credentials/rec-1'))).toBe(false)
  })

  it('a renamed file replaces the old one, which goes', async () => {
    const agent = kitAgent()
    await writeCredentials(agent, 'kit', [local('rec-1')], [], 'g1')
    await writeCredentials(agent, 'kit', [local('rec-1', 'renamed.pem')], [], 'g2')
    expect(readdirSync(join(agent, 'credentials/rec-1')).sort()).toEqual(['.gitignore', 'renamed.pem'])
  })

  it('a rename that only changes letter case (key.pem → KEY.pem) replaces the old file on the next sync, also on a case-insensitive disk', async () => {
    const agent = kitAgent()
    await writeCredentials(agent, 'kit', [local('rec-1', 'key.pem'), local('rec-2', 'other.pem')], [], 'g1')
    await writeCredentials(agent, 'kit', [local('rec-1', 'KEY.pem', Buffer.from('renamed bytes')), local('rec-2', 'other.pem')], [], 'g2')
    expect(readdirSync(join(agent, 'credentials/rec-1')).sort()).toEqual(['.gitignore', 'KEY.pem'])
    expect(readFileSync(join(agent, 'credentials/rec-1/KEY.pem'), 'utf8')).toBe('renamed bytes')
    const entries = JSON.parse(readFileSync(join(agent, 'credentials/credentials.json'), 'utf8'))
    expect(entries.map((e: any) => e.credential_data.file_path)).toEqual(['credentials/rec-1/KEY.pem', 'credentials/rec-2/other.pem'])
    expect(JSON.parse(readFileSync(join(world.home, 'agent-credentials', agentCredentialKey(agent), 'inventory.json'), 'utf8')).files).not.toContain('rec-1/key.pem')
    // And back again.
    await writeCredentials(agent, 'kit', [local('rec-1', 'key.pem'), local('rec-2', 'other.pem')], [], 'g3')
    expect(readdirSync(join(agent, 'credentials/rec-1')).sort()).toEqual(['.gitignore', 'key.pem'])
  })

  it('an authored file differing only in case from an owned one is still never overwritten where the disk tells them apart', async () => {
    const agent = kitAgent()
    await writeCredentials(agent, 'kit', [local('rec-1', 'key.pem')], [], 'g1')
    writeFileSync(join(agent, 'credentials/rec-1/probe'), '')
    const caseSensitive = !existsSync(join(agent, 'credentials/rec-1/PROBE'))
    rmSync(join(agent, 'credentials/rec-1/probe'))
    if (!caseSensitive) return
    writeFileSync(join(agent, 'credentials/rec-1/KEY.pem'), 'authored')
    await expect(writeCredentials(agent, 'kit', [local('rec-1', 'KEY.pem')], [], 'g2')).rejects.toThrow('An authored credential file already exists')
    expect(readFileSync(join(agent, 'credentials/rec-1/KEY.pem'), 'utf8')).toBe('authored')
  })

  it('a Secret file named .GITIGNORE (any letter case) is refused like .gitignore in a kit agent; Cinna’s ignore file and the other credentials stay', async () => {
    const agent = kitAgent()
    for (const filename of ['.GITIGNORE', '.GitIgnore']) {
      const shouty = cloud('cloud-gi', { secret_file: { filename, content_base64: PEM.toString('base64') } }, { filename, size: PEM.length })
      await writeCredentials(agent, 'kit', [local('rec-1'), shouty], [], `g-${filename}`)
      const entries = JSON.parse(readFileSync(join(agent, 'credentials/credentials.json'), 'utf8'))
      expect(entries[0].credential_data.file_path).toBe('credentials/rec-1/client.pem')
      expect(entries[1]).toMatchObject({ id: 'cloud-gi', is_placeholder: true, unavailable_reason: 'invalid_filename' })
      expect(existsSync(join(agent, 'credentials/cloud-gi'))).toBe(false)
      expect(readFileSync(join(agent, 'credentials/rec-1/.gitignore'), 'utf8')).toBe(SECRET_FILE_IGNORE)
    }
    // A record that already wrote one (renamed to .GITIGNORE on Core) gives its file up and keeps the rest.
    await writeCredentials(agent, 'kit', [local('rec-1'), cloud('cloud-gi')], [], 'g2')
    expect(readFileSync(join(agent, 'credentials/cloud-gi/vendor.p12')).equals(PEM)).toBe(true)
    await writeCredentials(agent, 'kit', [local('rec-1'), cloud('cloud-gi', { secret_file: { filename: '.GITIGNORE', content_base64: PEM.toString('base64') } })], [], 'g3')
    expect(existsSync(join(agent, 'credentials/cloud-gi'))).toBe(false)
  })

  it('refuses to overwrite an authored file at the path a secret file would take', async () => {
    const agent = kitAgent()
    mkdirSync(join(agent, 'credentials/rec-1')); writeFileSync(join(agent, 'credentials/rec-1/client.pem'), 'authored')
    await expect(writeCredentials(agent, 'kit', [local('rec-1')], [], 'g1')).rejects.toThrow('An authored credential file already exists')
    expect(readFileSync(join(agent, 'credentials/rec-1/client.pem'), 'utf8')).toBe('authored')
  })

  it('the orphan sweep removes a moved bare agent’s secret files and folders, never an unlisted file', async () => {
    const agent = bareAgent()
    await writeCredentials(agent, 'bare', [local('rec-1')], [], 'g1')
    const store = join(world.home, 'agent-credentials', agentCredentialKey(agent))
    writeFileSync(join(store, 'rec-1', 'stray.txt'), 'unlisted')
    rmSync(agent, { recursive: true })
    collectOrphanBareCredentials([])
    expect(existsSync(join(store, 'rec-1', 'client.pem'))).toBe(false)
    expect(existsSync(join(store, 'credentials.json'))).toBe(false)
    expect(readFileSync(join(store, 'rec-1', 'stray.txt'), 'utf8')).toBe('unlisted')
    rmSync(join(store, 'rec-1', 'stray.txt'))
    // With the stray gone, a second agent's full cycle leaves no folder at all.
    const other = bareAgent()
    await writeCredentials(other, 'bare', [local('rec-2')], [], 'g1')
    const otherStore = join(world.home, 'agent-credentials', agentCredentialKey(other))
    rmSync(other, { recursive: true })
    collectOrphanBareCredentials([])
    expect(existsSync(otherStore)).toBe(false)
    expect(lstatSync(join(world.home, 'agent-credentials')).isDirectory()).toBe(true)
  })
})

describe('matching a file slot', () => {
  type Rec = { id: string; name: string; type: string; serviceUri: string | null; relation: 'owned' | 'shared'; localUseAllowed: boolean; keyStatus: string | null; file?: { filename: string; size: number; sha256: string; mimeType: null } | null }
  const rec = (id: string, filename: string | null, over: Partial<Rec> = {}): Rec =>
    ({ id, name: id, type: 'file', serviceUri: null, relation: 'owned', localUseAllowed: true, keyStatus: null, file: filename ? { filename, size: 1, sha256: 'x', mimeType: null } : null, ...over })
  const slot = { name: 'client-cert', type: 'file', serviceUri: null, filename: 'client.pem' }

  it('takes a record holding the slot’s filename after the slot’s own tiers, as the kit reader does', () => {
    expect(autoMatch(slot, [rec('a', 'client.pem'), rec('b', 'other.pem')])?.id).toBe('a')
    expect(autoMatch(slot, [rec('client-cert', 'other.pem'), rec('a', 'client.pem')])?.id).toBe('client-cert')
    expect(slotCandidates(slot, [rec('a', 'client.pem'), rec('client-cert', 'x')]).map(r => r.id)).toEqual(['client-cert', 'a'])
    expect(autoMatch({ ...slot, filename: null }, [rec('a', 'client.pem')])).toBeNull()
    expect(autoMatch({ ...slot, type: 'api_token' }, [rec('a', 'client.pem', { type: 'api_token' })])).toBeNull()
    expect(autoMatch({ ...slot, serviceUri: 'vendor' }, [rec('a', 'client.pem'), rec('b', null, { serviceUri: 'other' })])?.id).toBe('a')
  })

  it('Core’s listed file_facts are taken only when well formed; absent, null or anything else is null', () => {
    const facts = { filename: 'client.pem', size: 42, sha256: 'A'.repeat(64) }
    expect(listedFileFacts(facts)).toEqual({ ...facts, sha256: 'a'.repeat(64) })
    expect(listedFileFacts({ ...facts, extra: 'ignored' })).toEqual({ ...facts, sha256: 'a'.repeat(64) })
    for (const bad of [undefined, null, 'client.pem', [facts], {}, { ...facts, filename: '../x' }, { ...facts, filename: '..' }, { ...facts, size: 0 }, { ...facts, size: 1.5 },
      { ...facts, size: '42' }, { ...facts, size: 1_048_577 }, { ...facts, sha256: 'x' }, { ...facts, sha256: null }]) expect(listedFileFacts(bad)).toBeNull()
  })

  it('the scanner judges the slot by the same tiers and reports its filename', () => {
    const attached = [{ ...rec('a', 'client.pem'), state: 'ready' }] as never[]
    const [state] = credentialStates({ credentials: [{ name: 'client-cert', type: 'file', filename: 'client.pem' }] } as never, new Set(), attached)
    expect(state).toMatchObject({ filename: 'client.pem', satisfied: true, attachment: { credentialId: 'a', state: 'ready' } })
  })
})
