vi.mock('../host/runtimeHost', async () => {
  const { createDesktopHost } = await import('../host/desktop/runtimeHost')
  return { runtimeHost: createDesktopHost() }
})
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createTestDatabase, type TestDatabase } from '../db/testSupport/nodeSqlite'

/** Status mutes through the service and the real repo, on a real database with the production migrations. */

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../../..')

vi.mock('electron', () => ({
  net: { fetch: vi.fn() },
  app: { isPackaged: false, getAppPath: () => repoRoot, getVersion: () => '0.0.0-test', on: () => undefined }
}))
vi.mock('../logger/logger', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} })
}))
vi.mock('../security/keystore', () => ({ encryptApiKey: vi.fn(), decryptApiKey: vi.fn() }))
vi.mock('../agents/a2a-client', () => ({
  fetchAgentCard: vi.fn(),
  resolveProtocol: vi.fn(),
  AgentCardFetchError: class AgentCardFetchError extends Error {},
  A2aHttpError: class A2aHttpError extends Error {}
}))
vi.mock('../auth/cinna-tokens', () => ({ getCinnaAccessToken: vi.fn() }))
vi.mock('../auth/cinna-oauth', () => ({ CinnaReauthRequired: class CinnaReauthRequired extends Error {} }))
vi.mock('./cinna-http', () => ({ cinnaFetch: vi.fn() }))
vi.mock('./localAgents/localAgentService', () => ({ localAgentService: {} }))
vi.mock('./agentReadinessService', () => ({
  agentReadinessService: { peek: vi.fn(), kick: vi.fn(), forget: vi.fn() }
}))

const holder = vi.hoisted(() => ({ current: null as TestDatabase | null }))
vi.mock('../db/client', () => ({
  getDb: () => {
    if (!holder.current) throw new Error('test database not initialised')
    return holder.current.db
  },
  getRawSqlite: () => {
    if (!holder.current) throw new Error('test database not initialised')
    return holder.current.sqlite
  }
}))

const { agentService } = await import('./agentService')
const { agentStatusService } = await import('./agentStatusService')
const { onPublishedEvent } = await import('../host/events')
const { AGENT_STATUS_MUTES_CHANNEL } = await import('../../shared/agentStatus')
const { agentRepo } = await import('../db/agents')
const { userRepo } = await import('../db/users')

const DEFAULT = '__default__'
const ALICE = 'alice'
const BOB = 'bob'

function folder(id: string): Parameters<typeof agentRepo.replaceFolderIndex>[2][number] {
  return {
    id,
    name: id,
    description: null,
    localPath: `/w/Local/${id}`,
    remoteMetadata: {
      entrypoint_prompt: null,
      example_prompts: [],
      session_mode: null,
      ui_color_preset: null,
      protocol_versions: []
    },
    launcher: 'opencode'
  }
}

const A = 'folder:a'
const B = 'folder:b'

const as = (profileUserId: string): { defaultUserId: string; profileUserId: string } => ({ defaultUserId: DEFAULT, profileUserId })
const muted = (profile: string): string[] => agentStatusService.listMuted(profile).sort()

beforeEach(() => {
  holder.current = createTestDatabase()
  agentRepo.replaceFolderIndex(DEFAULT, 'r1', [folder(A), folder(B)])
})

afterEach(() => {
  holder.current?.close()
  holder.current = null
})

describe('agent status mutes', () => {
  it('mutes and unmutes per profile, answering and publishing the new list', () => {
    const seen: unknown[] = []
    const off = onPublishedEvent(AGENT_STATUS_MUTES_CHANNEL, (ids) => seen.push(ids))
    expect(agentStatusService.setMuted(as(ALICE), A, true)).toEqual([A])
    expect(agentStatusService.setMuted(as(ALICE), A, true)).toEqual([A])
    expect(muted(BOB)).toEqual([])
    expect(agentStatusService.setMuted(as(ALICE), A, false)).toEqual([])
    off()
    expect(seen).toEqual([[A], [A], []])
  })

  it('refuses an unknown agent', () => {
    expect(() => agentStatusService.setMuted(as(ALICE), 'folder:nope', true)).toThrow('Agent not found')
    expect(muted(ALICE)).toEqual([])
  })

  it('follows a stamped folder agent, and goes with a deleted agent or profile', () => {
    const local = agentRepo.create(DEFAULT, { name: 'Local A2A', protocol: 'a2a' })
    for (const profile of [ALICE, BOB]) {
      agentStatusService.setMuted(as(profile), A, true)
      agentStatusService.setMuted(as(profile), local.id, true)
    }
    agentRepo.rekeyFolderRow(DEFAULT, A, 'folder:stamped')
    agentService.delete(DEFAULT, local.id)
    expect(muted(ALICE)).toEqual(['folder:stamped'])
    userRepo.deleteWithCascade(ALICE)
    expect(muted(ALICE)).toEqual([])
    expect(muted(BOB)).toEqual(['folder:stamped'])
  })
})
