import { describe, expect, it } from 'vitest'
import { jobRouting, JOB_NO_AGENT_MESSAGE } from './jobRouting'

const conducts = (ids: string[]) => (id: string) => ids.includes(id)

describe('jobRouting', () => {
  it('has no route for a job with no agent, connectors or not', () => {
    expect(jobRouting({ agentIds: [], mcpIds: [], canConduct: () => true })).toEqual({ router: 'none' })
    expect(jobRouting({ agentIds: [], mcpIds: ['m'], canConduct: () => true })).toEqual({ router: 'none' })
    expect(JOB_NO_AGENT_MESSAGE).toBe('Add an agent to run this job.')
  })

  it('goes direct to a lone agent, whether or not it can conduct', () => {
    expect(jobRouting({ agentIds: ['a'], mcpIds: [], canConduct: () => false })).toEqual({ router: 'direct', rootAgentId: 'a' })
    expect(jobRouting({ agentIds: ['a'], mcpIds: [], canConduct: () => true })).toEqual({ router: 'direct', rootAgentId: 'a' })
  })

  it('coordinates one agent with connectors', () => {
    expect(jobRouting({ agentIds: ['a'], mcpIds: ['m'], canConduct: conducts(['a']) })).toEqual({ router: 'coordinator', rootAgentId: 'a' })
    expect(jobRouting({ agentIds: ['a'], mcpIds: ['m'], canConduct: conducts([]) })).toEqual({ router: 'coordinator', rootAgentId: null })
  })

  it('coordinates several agents, conducted by the first in order that can conduct', () => {
    expect(jobRouting({ agentIds: ['a', 'b'], mcpIds: [], canConduct: conducts(['a', 'b']) })).toEqual({ router: 'coordinator', rootAgentId: 'a' })
    expect(jobRouting({ agentIds: ['b', 'a'], mcpIds: [], canConduct: conducts(['a', 'b']) })).toEqual({ router: 'coordinator', rootAgentId: 'b' })
    expect(jobRouting({ agentIds: ['remote', 'local', 'other'], mcpIds: [], canConduct: conducts(['local', 'other']) }))
      .toEqual({ router: 'coordinator', rootAgentId: 'local' })
  })

  it('leaves the Default runtime to conduct when every agent is remote', () => {
    expect(jobRouting({ agentIds: ['r1', 'r2'], mcpIds: ['m'], canConduct: () => false })).toEqual({ router: 'coordinator', rootAgentId: null })
  })

  it('never routes by hand: no shape produces human', () => {
    for (const agentIds of [[], ['a'], ['a', 'b'], ['a', 'b', 'c']]) {
      for (const mcpIds of [[], ['m']]) {
        for (const can of [() => true, () => false]) {
          expect(jobRouting({ agentIds, mcpIds, canConduct: can }).router).not.toBe('human')
        }
      }
    }
  })
})
