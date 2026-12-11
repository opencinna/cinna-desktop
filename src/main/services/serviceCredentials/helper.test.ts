import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, copyFileSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { localBundle, localComplete, localFieldsOf, validateLocal } from './transforms'
import { renderBrokerFiles, renderFiles } from './files'
const kit = vi.hoisted(() => ({ templateRoot: '', agents: [] as { id: string; kind: string; path: string }[] }))
vi.mock('../../kit/contractStore', () => ({ getTemplateRoot: () => kit.templateRoot }))
vi.mock('../localAgents/localAgentService', () => ({ localAgentService: { get: (_: string, id: string) => kit.agents.find(a => a.id === id) } }))
import { credentialHelper } from './helper'
const folders: string[] = []
afterEach(() => { for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true }) })
it('reads refreshed arrays, explicit slots, placeholders and typed env fallbacks without merging', () => {
  const folder = mkdtempSync(join(tmpdir(), 'credential-reader-')); folders.push(folder)
  mkdirSync(join(folder, 'scripts')); mkdirSync(join(folder, 'credentials'))
  copyFileSync('resources/cinna-agent-kit/templates/agent/scripts/cinna_credentials.py', join(folder, 'scripts/cinna_credentials.py'))
  writeFileSync(join(folder, 'cinna-agent.json'), JSON.stringify({ credentials: [{ name: 'Mail', type: 'email_imap', env_prefix: 'MAIL_' }] }))
  writeFileSync(join(folder, 'credentials/.env'), 'MAIL_PORT=993\nMAIL_IS_SSL=true\nMAIL_LOGIN=file\n')
  const code = `
import json
from pathlib import Path
from cinna_credentials import get_credential, by_slot, require_slot, CredentialError
assert get_credential('email_imap') == {'port': 993, 'is_ssl': True, 'login': 'environment'}
p = Path('credentials/credentials.json')
entry = {'id': 'fixture', 'name': 'Mail', 'type': 'email_imap', 'service_uri': 'inbox', 'is_placeholder': False, 'credential_data': {'login': 'attached'}}
p.write_text(json.dumps([entry]))
assert get_credential('Mail') == {'login': 'attached'}
assert require_slot('inbox', 'email_imap') == {'login': 'attached'}
assert by_slot('Mail') is None
entry['credential_data']['login'] = 'rotated'
p.write_text(json.dumps({'credentials': [entry]}))
assert require_slot('inbox')['login'] == 'rotated'
entry['is_placeholder'] = True
p.write_text(json.dumps([entry]))
assert get_credential('Mail') is None
try:
    require_slot('inbox')
    raise AssertionError('placeholder accepted')
except CredentialError:
    pass
p.unlink()
Path('credentials.json').write_text(json.dumps({'Mail': {'login': 'legacy'}}))
assert get_credential('Mail', 'login') == 'legacy'
`
  execFileSync('python3', ['-c', code], { cwd: folder, env: { ...process.env, PYTHONPATH: join(folder, 'scripts'), MAIL_LOGIN: 'environment', CINNA_SLOTS_FILE: '', CINNA_CREDENTIALS_PATH: '' } })
})
it('matches the Core token and service-account delivery fixtures', () => {
  const token = { name: 'API', type: 'api_token' as const, serviceUri: 'slot', values: { api_token_type: 'custom', api_token_template: 'X-Key: prefix {TOKEN}', api_token: 'fixture-secret' } }
  expect(localBundle('token', token, validateLocal(token)).entry.credential_data).toEqual({ http_header_name: 'X-Key', http_header_value: 'prefix fixture-secret', http_query_name: null, http_query_value: null, auth_scheme: 'custom', params: {}, secret_param_keys: [], service_uri: 'slot' })
  const sa = { name: 'SA', type: 'google_service_account' as const, values: { type: 'service_account', project_id: 'fixture', private_key: 'private-fixture', client_email: 'fixture@example.test' } }
  const bundle = localBundle('sa', sa, validateLocal(sa))
  expect(bundle.service_account_file).toEqual(sa.values)
  expect(bundle.entry.credential_data).toEqual({ file_path: 'credentials/sa/credentials.json', project_id: 'fixture', client_email: 'fixture@example.test' })
  expect(bundle.entry.is_placeholder).toBe(false)
})

it('does not use a token for a different declared service even when the type matches', () => {
  const folder = mkdtempSync(join(tmpdir(), 'credential-slots-')); folders.push(folder)
  mkdirSync(join(folder, 'scripts')); mkdirSync(join(folder, 'credentials'))
  copyFileSync('resources/cinna-agent-kit/templates/agent/scripts/cinna_credentials.py', join(folder, 'scripts/cinna_credentials.py'))
  const code = `
import json
from pathlib import Path
from cinna_credentials import get_credential
manifest = Path('cinna-agent.json')
manifest.write_text(json.dumps({'credentials': [{'name': 'Slack', 'type': 'api_token'}]}))
entry = {'name': 'GitHub', 'type': 'api_token', 'service_uri': 'github', 'is_placeholder': False, 'credential_data': {'http_header_name': 'Authorization', 'http_header_value': 'Bearer fixture-github'}}
p = Path('credentials/credentials.json')
p.write_text(json.dumps([entry]))
assert get_credential('Slack') is None
entry['name'] = 'Slack'
p.write_text(json.dumps([entry]))
assert get_credential('Slack') == {'http_header_name': 'Authorization', 'http_header_value': 'Bearer fixture-github'}
manifest.write_text(json.dumps({'credentials': [{'name': 'Slack', 'type': 'api_token', 'service_uri': 'slack-workspace'}]}))
assert get_credential('Slack') is None
entry['service_uri'] = 'slack-workspace'
p.write_text(json.dumps([entry]))
assert get_credential('Slack') == {'http_header_name': 'Authorization', 'http_header_value': 'Bearer fixture-github'}
entry['type'] = 'email_imap'
p.write_text(json.dumps([entry]))
assert get_credential('Slack') is None
`
  execFileSync('python3', ['-c', code], { cwd: folder, env: { ...process.env, PYTHONPATH: join(folder, 'scripts'), CINNA_SLOTS_FILE: '', CINNA_CREDENTIALS_PATH: '' } })
})

it('offers the bundled credential reader to a folder whose reader is older or unversioned', () => {
  const root = mkdtempSync(join(tmpdir(), 'credential-helper-')); folders.push(root)
  const helperFile = (dir: string, body: string) => { mkdirSync(join(dir, 'scripts'), { recursive: true }); writeFileSync(join(dir, 'scripts/cinna_credentials.py'), body); return dir }
  kit.templateRoot = helperFile(join(root, 'bundle'), 'import json\nHELPER_VERSION = "1.7.0"\n')
  const agent = (id: string, body: string | null) => { const path = join(root, id); mkdirSync(path); if (body !== null) helperFile(path, body); kit.agents.push({ id, kind: 'kit', path }) }
  agent('old', 'HELPER_VERSION = "1.4.0"\n'); agent('same', 'HELPER_VERSION = "1.7.0"\n'); agent('newer', "HELPER_VERSION = '1.8.0'\n")
  agent('unversioned', 'def get_credential(): pass\n'); agent('absent', null)
  kit.agents.push({ id: 'bare', kind: 'bare', path: root })
  expect(credentialHelper.status('old')?.needsUpdate).toBe(true)
  expect(credentialHelper.status('unversioned')?.needsUpdate).toBe(true)
  expect(credentialHelper.status('same')?.needsUpdate).toBe(false)
  expect(credentialHelper.status('newer')?.needsUpdate).toBe(false)
  expect(credentialHelper.status('absent')).toBeNull()
  expect(credentialHelper.status('bare')).toBeNull()
})

it('updates an older repositories helper with the reader, and only what is old', async () => {
  const root = mkdtempSync(join(tmpdir(), 'repos-helper-')); folders.push(root)
  const agent = (id: string, files: Record<string, string>): string => {
    const path = join(root, id)
    mkdirSync(join(path, 'scripts'), { recursive: true })
    for (const [name, body] of Object.entries(files)) writeFileSync(join(path, 'scripts', name), body)
    kit.agents.push({ id, kind: 'kit', path })
    return path
  }
  const read = (path: string, name: string): string => readFileSync(join(path, 'scripts', name), 'utf8')
  const old = 'HELPER_VERSION = "0.1.0"\n', current = 'HELPER_VERSION = "99.0.0"\n# mine\n'
  // The reader's bundled version is kept from the first read of this file's run.
  kit.templateRoot = agent('bundle-2', { 'cinna_credentials.py': 'HELPER_VERSION = "1.7.0"\n', 'cinna_repos.py': 'HELPER_VERSION = "1.40.0"\n' })
  const stale = agent('repos-old', { 'cinna_credentials.py': current, 'cinna_repos.py': old })
  expect(credentialHelper.status('repos-old')?.needsUpdate).toBe(true)
  await credentialHelper.update('repos-old', credentialHelper.status('repos-old')!.stamp!)
  expect(read(stale, 'cinna_repos.py')).toContain('1.40.0')
  expect(read(stale, 'cinna_credentials.py')).toBe(current)
  expect(credentialHelper.status('repos-old')?.needsUpdate).toBe(false)
  agent('repos-none', { 'cinna_credentials.py': current })
  agent('repos-mine', { 'cinna_credentials.py': current, 'cinna_repos.py': 'print(1)\n' })
  expect(credentialHelper.status('repos-none')?.needsUpdate).toBe(false)
  expect(credentialHelper.status('repos-mine')?.needsUpdate).toBe(false)
  const both = agent('both-old', { 'cinna_credentials.py': old, 'cinna_repos.py': old })
  await credentialHelper.update('both-old', credentialHelper.status('both-old')!.stamp!)
  expect(read(both, 'cinna_credentials.py')).toContain('1.7.0')
  expect(read(both, 'cinna_repos.py')).toContain('1.40.0')
})

it('offers an outdated repositories helper in a folder with no reader, and never creates a reader', async () => {
  const root = mkdtempSync(join(tmpdir(), 'repos-helper-noreader-')); folders.push(root)
  const agent = (id: string, files: Record<string, string>): string => {
    const path = join(root, id)
    mkdirSync(join(path, 'scripts'), { recursive: true })
    for (const [name, body] of Object.entries(files)) writeFileSync(join(path, 'scripts', name), body)
    kit.agents.push({ id, kind: 'kit', path })
    return path
  }
  const old = 'HELPER_VERSION = "0.1.0"\n'
  kit.templateRoot = agent('bundle-3', { 'cinna_credentials.py': 'HELPER_VERSION = "1.7.0"\n', 'cinna_repos.py': 'HELPER_VERSION = "1.40.0"\n' })
  const heard: string[] = []
  const off = credentialHelper.onUpdated((id) => heard.push(id))
  try {
    const stale = agent('nr-old', { 'cinna_repos.py': old })
    const status = credentialHelper.status('nr-old')
    expect(status).toMatchObject({ needsUpdate: true, stamp: expect.objectContaining({ size: old.length }) })
    await credentialHelper.update('nr-old', status!.stamp!)
    expect(readFileSync(join(stale, 'scripts/cinna_repos.py'), 'utf8')).toContain('1.40.0')
    expect(existsSync(join(stale, 'scripts/cinna_credentials.py'))).toBe(false)
    expect(heard).toEqual([])
    expect(credentialHelper.status('nr-old')).toBeNull()
    agent('nr-current', { 'cinna_repos.py': 'HELPER_VERSION = "99.0.0"\n' }); agent('nr-mine', { 'cinna_repos.py': 'print(1)\n' }); agent('nr-none', {})
    for (const id of ['nr-current', 'nr-mine', 'nr-none']) expect(credentialHelper.status(id)).toBeNull()
    // The reader appears between status and update: the stamp is of another file, so it is refused.
    const raced = agent('nr-race', { 'cinna_repos.py': old })
    const first = credentialHelper.status('nr-race')!
    writeFileSync(join(raced, 'scripts/cinna_credentials.py'), 'HELPER_VERSION = "0.1.0"\n')
    await expect(credentialHelper.update('nr-race', first.stamp!)).rejects.toThrow('changed since it was opened')
    expect(readFileSync(join(raced, 'scripts/cinna_repos.py'), 'utf8')).toBe(old)
    // With a reader, a reader update still fires the listeners.
    const status2 = credentialHelper.status('nr-race')!
    await credentialHelper.update('nr-race', status2.stamp!)
    expect(heard).toEqual(['nr-race'])
  } finally { off() }
})

it('resolves a plugin slot the agent declares too by its slot name and its Service URI', () => {
  const folder = mkdtempSync(join(tmpdir(), 'credential-double-')); folders.push(folder)
  mkdirSync(join(folder, 'scripts')); mkdirSync(join(folder, 'credentials'))
  copyFileSync('resources/cinna-agent-kit/templates/agent/scripts/cinna_credentials.py', join(folder, 'scripts/cinna_credentials.py'))
  writeFileSync(join(folder, 'cinna-agent.json'), JSON.stringify({ credentials: [{ name: 'company-account', type: 'oauth2_app', service_uri: 'https://do.example.com' }] }))
  // The attached record's own name is neither the slot's name nor its URI.
  writeFileSync(join(folder, 'credentials/credentials.json'), JSON.stringify([{ id: 'c-1', name: 'My account', type: 'oauth2_app', service_uri: 'https://do.example.com', is_placeholder: false,
    credential_data: { access_token: 'fixture-access-token', expires_at: Math.floor(Date.now() / 1000) + 3600 } }]))
  const code = `
from cinna_credentials import require_credential, require_slot, access_token
assert require_credential('company-account')['access_token'] == 'fixture-access-token'
assert require_slot('https://do.example.com', 'oauth2_app')['access_token'] == 'fixture-access-token'
assert access_token('https://do.example.com') == 'fixture-access-token'
assert access_token('company-account') == 'fixture-access-token'
`
  execFileSync('python3', ['-c', code], { cwd: folder, env: { ...process.env, PYTHONPATH: join(folder, 'scripts'), CINNA_SLOTS_FILE: '', CINNA_CREDENTIALS_PATH: '', CINNA_SLOTS_BROKER_URL: '', CINNA_CREDENTIALS_URL: '' } })
})

it('a local api_token delivers core’s materialize payload (C2) for every scheme, and keeps what was entered out of every file', () => {
  const save = (serviceUri: string | undefined, values: Record<string, unknown>) => {
    const input = { name: 'API', type: 'api_token' as const, ...(serviceUri ? { serviceUri } : {}), values }
    return localBundle('token', input, validateLocal(input))
  }
  // Core's samples (contract-note.md), byte for byte.
  expect(save('https://api.example.com', { api_token: 'tok', params: [{ key: 'org', value: 'acme', secret: false }] }).entry.credential_data)
    .toEqual({ http_header_name: 'Authorization', http_header_value: 'Bearer tok', http_query_name: null, http_query_value: null, auth_scheme: 'bearer', service_uri: 'https://api.example.com', params: { org: 'acme' }, secret_param_keys: [] })
  expect(save('https://api.example.com', { api_token: 'tok', api_token_type: 'custom', api_token_template: 'X-Api-Key: {TOKEN}', params: [{ key: 'client_secret', value: 's3cr3t', secret: true }] }).entry.credential_data)
    .toEqual({ http_header_name: 'X-Api-Key', http_header_value: 'tok', http_query_name: null, http_query_value: null, auth_scheme: 'custom', service_uri: 'https://api.example.com', params: { client_secret: 's3cr3t' }, secret_param_keys: ['client_secret'] })
  const basic = save('https://org.example.net', { api_token: 'tok', api_token_type: 'basic', basic_username: '{param.email}', params: [{ key: 'email', value: 'me@org.com', secret: false }], declared_fields: [{ key: 'email', label: 'Email' }] })
  expect(basic.entry.credential_data)
    .toEqual({ http_header_name: 'Authorization', http_header_value: 'Basic bWVAb3JnLmNvbTp0b2s=', http_query_name: null, http_query_value: null, auth_scheme: 'basic', service_uri: 'https://org.example.net', params: { email: 'me@org.com' }, secret_param_keys: [] })
  expect(save('https://maps.example.com', { api_token: 'tok', api_token_type: 'query', query_param_name: 'api_key', params: [{ key: 'region', value: 'eu' }] }).entry.credential_data)
    .toEqual({ http_header_name: null, http_header_value: null, http_query_name: 'api_key', http_query_value: 'tok', auth_scheme: 'query', service_uri: 'https://maps.example.com', params: { region: 'eu' }, secret_param_keys: [] })
  // No Service URI: none in credential_data either.
  expect(save(undefined, { api_token: 'tok' }).entry.credential_data).not.toHaveProperty('service_uri')
  // Read back as entered (Replace, Reveal), declared fields normalised.
  expect(localFieldsOf(basic)).toEqual({ api_token: 'tok', api_token_type: 'basic', basic_username: '{param.email}', params: [{ key: 'email', value: 'me@org.com', secret: false }], declared_fields: [{ key: 'email', label: 'Email', required: true, secret: false }] })
  expect(basic.entry.is_placeholder).toBe(false)
  // A required declared field left empty: incomplete, as core's missing_fields.
  expect(save(undefined, { api_token: 'tok', params: [{ key: 'email', value: '' }], declared_fields: [{ key: 'email' }] }).entry.is_placeholder).toBe(true)
  expect(localComplete('api_token', { api_token: 'tok', api_token_type: 'query' })).toBe(false)
  // The entered values never reach an agent: only `entry` is rendered.
  for (const text of [String(renderFiles('/agent', 'kit', [basic], []).get('credentials.json')), renderBrokerFiles([basic], []).get('credentials.json')!]) {
    expect(text).not.toContain('local_values')
    expect(text).not.toContain('{param.email}')
    expect(JSON.parse(text)[0].credential_data).toMatchObject({ auth_scheme: 'basic', params: { email: 'me@org.com' }, secret_param_keys: [] })
  }
  // An api_token record from before contract 1.39.0 (no local_values) still reads back from its header.
  const old = { ...basic, local_values: undefined, entry: { ...basic.entry, credential_data: { http_header_name: 'X-Key', http_header_value: 'v' } } }
  expect(localFieldsOf(old)).toEqual({ api_token: 'v', api_token_type: 'custom', api_token_template: 'X-Key: {TOKEN}' })
})

it('validateLocal refuses an api_token as core does and takes the two lists for api_token only', () => {
  const refusal = (type: 'api_token' | 'odoo', values: Record<string, unknown>) => { try { return validateLocal({ name: 'x', type, values }) } catch (e) { return (e as Error).message } }
  expect(refusal('api_token', { api_token: 't', api_token_type: 'basic' })).toBe("basic_username is required for api_token_type 'basic'")
  expect(refusal('api_token', { api_token: 't', params: [{ key: 'a' }, { key: 'a' }] })).toBe("duplicate param key 'a'")
  expect(refusal('api_token', { api_token: 't', declared_fields: 'email' })).toBe('Invalid credential field.')
  expect(refusal('odoo', { url: 'u', params: [{ key: 'a' }], declared_fields: [] })).toEqual({ url: 'u' })
  expect(refusal('api_token', { api_token: 't', params: [{ key: 'pin', value: '1', secret: false }], declared_fields: [{ key: 'pin', secret: true }] }))
    .toEqual({ api_token: 't', params: [{ key: 'pin', value: '1', secret: true }], declared_fields: [{ key: 'pin', label: 'pin', required: true, secret: true }] })
})
