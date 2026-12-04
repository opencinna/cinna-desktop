import { describe, expect, it, vi } from 'vitest'

/**
 * A dashboard component's agent resolves the same skills a session of the
 * agent is handed: a plugin turned off for the agent on this computer
 * (`agent_addon_off`) brings none of its skills.
 */

vi.mock('../../host/runtimeHost', () => ({
  runtimeHost: { isPackaged: false, getAppPath: () => process.cwd(), resourcesPath: '', getPath: () => '/nonexistent' }
}))
vi.mock('../../logger/logger', () => ({ createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }) }))
vi.mock('../localAgents/localAgentService', () => ({ localAgentService: { list: () => ({ agents: [] }) } }))
const OFF = vi.hoisted(() => new Set(['docs-plugin']))
vi.mock('../../db/agentAddonOff', () => ({ pluginsOffFor: (agentId: string) => (agentId === 'folder:a' ? OFF : new Set()) }))
const deliverable = vi.hoisted(() => vi.fn((_dir: string, _manifest: unknown, _off?: ReadonlySet<string>) => [] as unknown[]))
vi.mock('../agentSkillsPlugin', () => ({ kitAgentDeliverableSkills: deliverable }))

const { componentAgentFrom } = await import('./dashboardService')

describe('componentAgentFrom', () => {
  it('resolves the agent’s skills without the plugins turned off for it', () => {
    const agent = { id: 'folder:a', path: '/agents/a', manifest: { id: 'm' }, credentials: [] } as never
    componentAgentFrom(agent).skills?.()
    expect(deliverable).toHaveBeenCalledWith('/agents/a', { id: 'm' }, OFF)
  })
})
