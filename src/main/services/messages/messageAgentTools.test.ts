import { describe, expect, it, vi } from 'vitest'

const world = vi.hoisted(() => ({ supported: false }))
vi.mock('./messageService', () => ({
  messagesSupport: { supportedNow: () => ({ supported: world.supported }) },
  messageApprovals: {},
  searchMessageRecipients: vi.fn()
}))
vi.mock('../delegationService', () => ({ validateSession: vi.fn() }))
vi.mock('../../auth/chatScope', () => ({ visibleChat: () => undefined }))
vi.mock('../../db/userMessages', () => ({ userMessageOriginRepo: { record: vi.fn() } }))
vi.mock('../cinna-http', () => ({ cinnaSend: vi.fn() }))

const { messageToolProviderFor } = await import('./messageAgentTools')
const session = { scope: { profileUserId: 'p1', settingsUserId: 's' }, chatId: 'c', agentId: 'folder:a' }

describe('messageToolProviderFor (V9)', () => {
  it('offers no tool while the profile’s core does not carry messages, and messages_send once it does', () => {
    world.supported = false
    expect(messageToolProviderFor(session)).toBeNull()
    world.supported = true
    expect(messageToolProviderFor(session)?.getTools().map((tool) => tool.name)).toEqual(['messages_send'])
  })
})
