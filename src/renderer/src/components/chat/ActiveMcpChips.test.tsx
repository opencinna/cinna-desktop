import { render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'

const onDemand = vi.hoisted(() => ({ ids: ['mine', 'gh'] as string[], status: {} as Record<string, string> }))
vi.mock('../../hooks/useMcp', () => ({
  useMcpProviders: () => ({
    data: ['mode', 'gh', 'mine', 'quiet'].map((id) => ({ id, name: id.toUpperCase(), status: onDemand.status[id] ?? 'connected', error: onDemand.status[id] === 'error' ? 'spawn ENOENT' : undefined }))
  }),
  useChatOnDemandMcps: () => ({ data: onDemand.ids.map((mcpProviderId) => ({ mcpProviderId })) }),
  useRemoveOnDemandMcp: () => ({ mutateAsync: vi.fn() })
}))
import { ActiveMcpChips } from './ActiveMcpChips'

const chipNames = (): (string | null)[] => screen.queryAllByText(/^(MODE|GH|MINE|QUIET)$/).map((chip) => chip.textContent)

it('leaves the bound agent’s addons out of the strip, and an on-demand row for one of them too', () => {
  onDemand.ids = ['mine', 'gh']
  onDemand.status = {}
  render(<ActiveMcpChips chatId="c1" baselineIds={['mode']} agentAddonIds={['gh']} />)
  expect(chipNames()).toEqual(['MODE', 'MINE'])
  expect(screen.queryByText('GH')).toBeNull()
  // Only the user's own engagement can be removed here.
  expect(screen.queryByRole('button', { name: 'Remove MCP MODE from this chat' })).toBeNull()
  expect(screen.getByRole('button', { name: 'Remove MCP MINE from this chat' })).toBeTruthy()
})

it('draws an on-demand row for a connector the agent turned off as the user’s own engagement', () => {
  // `quiet` is attached to the agent but off: the composer leaves it out of `agentAddonIds`.
  onDemand.ids = ['quiet']
  render(<ActiveMcpChips chatId="c1" baselineIds={[]} agentAddonIds={['gh']} />)
  expect(chipNames()).toEqual(['QUIET'])
  expect(screen.getByRole('button', { name: 'Remove MCP QUIET from this chat' })).toBeTruthy()
  expect(screen.getByTitle('MCP "QUIET" engaged for this chat')).toBeTruthy()
})

it('keeps the mode’s baseline chip, locked, when the agent has the same connector', () => {
  onDemand.ids = []
  render(<ActiveMcpChips pendingIds={[]} onRemovePending={vi.fn()} baselineIds={['gh']} agentAddonIds={['gh']} />)
  expect(chipNames()).toEqual(['GH'])
  expect(screen.getByTitle(/MCP "GH" comes with this chat mode/)).toBeTruthy()
})

it('draws nothing when the only connectors are the agent’s own', () => {
  onDemand.ids = []
  const { container } = render(<ActiveMcpChips pendingIds={['gh']} onRemovePending={vi.fn()} baselineIds={[]} agentAddonIds={['gh']} />)
  expect(container.textContent).toBe('')
})

it('draws an agent addon whose connect failed, locked with its red dot; connecting or idle ones stay hidden', () => {
  onDemand.ids = []
  onDemand.status = { gh: 'error', quiet: 'connecting', mine: 'disconnected' }
  render(<ActiveMcpChips chatId="c1" baselineIds={[]} agentAddonIds={['gh', 'quiet', 'mine']} agentName="Alpha" />)
  expect(chipNames()).toEqual(['GH'])
  expect(screen.getByTitle(/MCP "GH" comes with the agent Alpha/)).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Remove MCP GH from this chat' })).toBeNull()
  expect(screen.getByLabelText('GH: spawn ENOENT')).toBeTruthy()
  onDemand.status = {}
})
