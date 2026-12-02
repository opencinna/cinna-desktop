import { describe, expect, it } from 'vitest'
import type { AgentRow } from '../../db/agents'
import { agentsSharingLogin } from './driverOf'

type Row = Pick<AgentRow, 'id' | 'enabled' | 'driver' | 'driverConfig'>

const row = (id: string, launcher: string, over: Partial<Row> = {}): Row =>
  ({ id, enabled: true, driver: 'acp', driverConfig: { launcher }, ...over }) as Row

describe('agentsSharingLogin — a refused login is the engine’s', () => {
  const failing = row('a', 'codex')
  const rows: Row[] = [
    failing,
    row('b', 'codex'),
    row('c', 'claude'),
    row('d', 'codex', { enabled: false }),
    row('e', 'codex', { driverConfig: { launcher: 'codex', transport: 'websocket' } }),
    row('f', 'codex'),
    row('g', 'codex', { driver: 'a2a' })
  ]
  const noVault = (): boolean => false

  it('re-checks every enabled host agent on the same engine, the failing one first', () => {
    // Mutation: re-check the failing agent only, and the agents beside it keep
    // offering Send on a login that is gone.
    expect(agentsSharingLogin(failing, 'codex', rows, noVault).map((r) => r.id)).toEqual(['a', 'b', 'f'])
  })

  it('leaves vault agents out, and a vault agent’s or a custom launcher’s refusal concerns only itself', () => {
    const vault = (id: string): boolean => id === 'f' || id === 'v'
    expect(agentsSharingLogin(failing, 'codex', rows, vault).map((r) => r.id)).toEqual(['a', 'b'])
    expect(agentsSharingLogin(row('v', 'codex'), 'codex', rows, vault).map((r) => r.id)).toEqual(['v'])
    expect(agentsSharingLogin(row('x', 'custom'), 'custom', [...rows, row('y', 'custom')], noVault).map((r) => r.id)).toEqual(['x'])
  })
})
