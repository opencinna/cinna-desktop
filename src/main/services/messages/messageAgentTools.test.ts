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

const { messageToolProviderFor, postMessage } = await import('./messageAgentTools')
const { cinnaSend } = await import('../cinna-http')
const session = { scope: { profileUserId: 'p1', settingsUserId: 's' }, chatId: 'c', agentId: 'folder:a' }

describe('messageToolProviderFor (V9)', () => {
  it('offers no tool while the profile’s core does not carry messages, and messages_send once it does', () => {
    world.supported = false
    expect(messageToolProviderFor(session)).toBeNull()
    world.supported = true
    expect(messageToolProviderFor(session)?.getTools().map((tool) => tool.name)).toEqual(['messages_send'])
  })

  it('gives the message POST a 100 s request timeout', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    vi.mocked(cinnaSend).mockResolvedValue({ status: 201, ok: true, body: null, retryAfter: null })
    await postMessage('p1', { data: Buffer.from('x'), contentType: 'multipart/form-data; boundary=b' })
    expect(timeout).toHaveBeenCalledWith(100_000)
    expect(vi.mocked(cinnaSend).mock.calls[0][2].signal).toBeInstanceOf(AbortSignal)
    timeout.mockRestore()
  })
})
