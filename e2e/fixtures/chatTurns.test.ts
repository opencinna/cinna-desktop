import { describe, expect, it } from 'vitest'
import { chatTurns } from './chatTurns'

const notice = (kind: string) => [{ kind: 'cinna_notice', text: '', notice: { kind } }]

describe('chatTurns', () => {
  it('does not count the building-mode status line as a turn (B1 run 2)', () => {
    const got = chatTurns([
      { role: 'user', content: 'connect to our ERP' },
      { role: 'assistant', content: 'Switching to building mode.' },
      { role: 'system', content: 'Switched this chat to building mode', parts: notice('building_mode') },
      { role: 'tool_call', content: '', toolName: 'capabilities_propose' },
      { role: 'assistant', content: 'Proposed.' }
    ])
    expect(got.turns).toBe(1)
    expect(got.answers).toEqual(['Switching to building mode.\nProposed.'])
    expect(got.tools).toEqual(['1:capabilities_propose'])
  })

  it('counts a capability continuation as the next turn', () => {
    const got = chatTurns([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'a' },
      { role: 'system', content: '[Cinna] ready', parts: notice('capability_proposal') },
      { role: 'assistant', content: 'b' }
    ])
    expect(got.turns).toBe(2)
    expect(got.answers).toEqual(['a', 'b'])
  })
})
