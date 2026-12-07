import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RunHandle, RunOutcome } from './runExecutionService'
import type { RunSendPayload } from '../../shared/ipcPayloads'
import type { RunTarget } from '../../shared/chatRouting'

const start = vi.hoisted(() => vi.fn())
const answererOf = vi.hoisted(() => vi.fn((_chat?: unknown, _sent?: Pick<RunSendPayload, 'addressedAgentId'>): RunTarget => ({ kind: 'agent', agentId: 'agent-a' })))
const unresolvedHandoff = vi.hoisted(() => vi.fn(() => false))
const ownedChat = vi.hoisted(() => vi.fn((): unknown => ({ id: 'chat-1' })))
const warn = vi.hoisted(() => vi.fn())
const ownedWork = vi.hoisted(() => vi.fn(() => false))
vi.mock('./chatOwnedWork', () => ({ stopSettlesOwnedWork: ownedWork }))
vi.mock('./runExecutionService', () => ({ runExecutionService: { start, answererOf } }))
vi.mock('../db/taskHandoffs', () => ({ taskHandoffRepo: { unresolvedForChat: unresolvedHandoff } }))
vi.mock('../db/chats', () => ({ chatRepo: { getOwned: ownedChat } }))
vi.mock('../logger/logger', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn, error: () => {} })
}))

const { createRunQueueService } = await import('./runQueueService')
const { activeRunsByChat } = await import('./runExecutionState')
const { taskRunnersByChat } = await import('./taskRunnerState')
const { takeSentCommand, clearSentCommands } = await import('../db/sentCommands')

const CHAT = 'chat-1'
const SCOPE = { profileUserId: 'user-1', settingsUserId: 'settings-1' }

interface FakeRun {
  handle: RunHandle
  steer: ReturnType<typeof vi.fn>
  end(state: RunOutcome['state']): void
  /** The driver offers mid-turn delivery again, as an ACP turn does when its tool call ends. */
  offer(): void
  /** The turn parks on a question, or stops waiting on one. */
  ask(open?: boolean): void
}

let runs: FakeRun[] = []

function fakeRun(
  id: string,
  agentId: string | null = 'agent-a',
  steer: (content: string) => ReturnType<RunHandle['steer']> = async () => 'unavailable'
): FakeRun {
  let complete!: (outcome: RunOutcome) => void
  const steerFn = vi.fn(steer)
  let steerable = false
  let asking = false
  const listeners = new Set<() => void>()
  const handle: RunHandle = {
    id,
    agentId,
    accepted: Promise.resolve(),
    completed: new Promise<RunOutcome>((resolve) => { complete = resolve }),
    cancel: vi.fn(),
    steer: steerFn,
    get steerable() { return steerable },
    get askingQuestion() { return asking },
    onSteerable(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    }
  }
  const run = {
    handle,
    steer: steerFn,
    ask(open = true) { asking = open },
    offer() {
      steerable = true
      for (const listener of [...listeners]) listener()
    },
    end(state: RunOutcome['state']) {
      steerable = false
      listeners.clear()
      if (activeRunsByChat.get(CHAT) === handle) activeRunsByChat.delete(CHAT)
      complete({ state, text: '', runId: id, accepted: true, inputRequestIds: [] })
    }
  }
  runs.push(run)
  return run
}

/** A turn already running in the chat, started by someone else, answered by agent-a. */
function running(steer?: (content: string) => ReturnType<RunHandle['steer']>): FakeRun {
  const run = fakeRun('active', 'agent-a', steer)
  activeRunsByChat.set(CHAT, run.handle)
  return run
}

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))
const payload = (content: string, extra: Partial<RunSendPayload> = {}): RunSendPayload => ({ chatId: CHAT, content, ...extra })
const FILE_1 = { id: 'f1', filename: 'one.png', size: 1, mimeType: 'image/png', source: 'cinna' as const }
const FILE_2 = { id: 'f2', filename: 'two.pdf', size: 2, mimeType: 'application/pdf', source: 'cinna' as const }
const options = vi.fn((sent: RunSendPayload) => ({ observe: () => {}, sent }))

beforeEach(() => {
  runs = []
  activeRunsByChat.clear()
  taskRunnersByChat.clear()
  vi.clearAllMocks()
  unresolvedHandoff.mockReturnValue(false)
  ownedWork.mockReturnValue(false)
  ownedChat.mockReturnValue({ id: CHAT })
  answererOf.mockReturnValue({ kind: 'agent', agentId: 'agent-a' })
  start.mockImplementation((_scope, sent: RunSendPayload) => {
    const run = fakeRun(`started-${runs.length}`)
    activeRunsByChat.set(sent.chatId, run.handle)
    return run.handle
  })
})

const CHECK = { slug: 'check', name: 'Check', description: 'Run checks', command: '/run:check' }

describe('a queued message\'s command', () => {
  beforeEach(() => clearSentCommands())

  it('is remembered once for a queued message and forgotten when it is removed, taken back or edited', async () => {
    const service = createRunQueueService()
    running()
    const queued = await service.submit(SCOPE, payload('/run:check', { command: CHECK }), options) as { queuedId: string }
    // Nothing past the boundary sees it.
    expect(options).toHaveBeenCalledTimes(0)
    expect(service.remove(SCOPE, CHAT, queued.queuedId)).toBe(true)
    expect(takeSentCommand(CHAT, '/run:check')).toBeNull()

    const second = await service.submit(SCOPE, payload('/run:check', { command: CHECK }), options) as { queuedId: string }
    expect(service.take(SCOPE, CHAT)).toEqual([{ content: '/run:check' }])
    expect(takeSentCommand(CHAT, '/run:check')).toBeNull()
    expect(second.queuedId).toBeTruthy()

    const third = await service.submit(SCOPE, payload('/run:check', { command: CHECK }), options) as { queuedId: string }
    expect(service.edit(SCOPE, CHAT, third.queuedId, 'something else')).toBe(true)
    expect(takeSentCommand(CHAT, '/run:check')).toBeNull()
  })

  it('stays remembered for the row the drain saves', async () => {
    const service = createRunQueueService()
    running()
    await service.submit(SCOPE, payload('/run:check', { command: CHECK }), options)
    expect(takeSentCommand(CHAT, '/run:check')).toEqual(CHECK)
  })
})

describe('runQueueService.submit', () => {
  it('starts a turn when nothing is running', async () => {
    const service = createRunQueueService()
    const result = await service.submit(SCOPE, payload('hello'), options)
    expect(result).toEqual({ kind: 'started', runId: 'started-0' })
    expect(start).toHaveBeenCalledWith(SCOPE, payload('hello'), { observe: expect.any(Function), sent: payload('hello') })
    expect(service.list(SCOPE, CHAT)).toEqual({ items: [], held: false })
  })

  it('queues behind a running turn that cannot be steered', async () => {
    const service = createRunQueueService()
    const listener = vi.fn()
    service.onChange(listener)
    const active = running()
    const result = await service.submit(SCOPE, payload('also this'), options)
    expect(active.steer).toHaveBeenCalledWith('also this')
    expect(result).toEqual({ kind: 'queued', queuedId: expect.any(String) })
    expect(start).not.toHaveBeenCalled()
    expect(service.list(SCOPE, CHAT)).toEqual({
      items: [{ id: (result as { queuedId: string }).queuedId, content: 'also this', createdAt: expect.any(Number) }],
      held: false
    })
    expect(listener).toHaveBeenCalledWith(CHAT, service.list(SCOPE, CHAT))
  })

  it('hands the message to a turn that takes it mid-flight, and queues nothing', async () => {
    const service = createRunQueueService()
    running(async () => 'injected')
    expect(await service.submit(SCOPE, payload('steer'), options)).toEqual({ kind: 'injected' })
    expect(answererOf).toHaveBeenCalledWith({ id: CHAT }, payload('steer'))
    expect(service.list(SCOPE, CHAT).items).toEqual([])
  })

  it('says so when the turn could only save the message as a row of its own, and queues nothing', async () => {
    const service = createRunQueueService()
    running(async () => 'saved')
    expect(await service.submit(SCOPE, payload('late steer'), options)).toEqual({ kind: 'injected', saved: true })
    expect(service.list(SCOPE, CHAT).items).toEqual([])
    expect(start).not.toHaveBeenCalled()
  })

  it('never steers a message that would go to another agent than the running turn’s', async () => {
    const service = createRunQueueService()
    const active = running(async () => 'injected')
    answererOf.mockReturnValue({ kind: 'agent', agentId: 'agent-b' })
    const result = await service.submit(SCOPE, payload('for b', { addressedAgentId: 'agent-b' }), options)
    expect(active.steer).not.toHaveBeenCalled()
    expect(result).toEqual({ kind: 'queued', queuedId: expect.any(String) })
  })

  it('does not steer past a message already queued, so the order the user sent in holds', async () => {
    const service = createRunQueueService()
    let takes = false
    const active = running(async () => (takes ? 'injected' : 'unavailable'))
    await service.submit(SCOPE, payload('first'), options)
    takes = true
    expect(await service.submit(SCOPE, payload('second'), options)).toEqual({ kind: 'queued', queuedId: expect.any(String) })
    expect(active.steer).toHaveBeenCalledTimes(1)
    expect(service.list(SCOPE, CHAT).items.map((item) => item.content)).toEqual(['first', 'second'])
  })

  it.each(['completed', 'needs_input'] as const)('sends the messages for one agent as one start when the turn ends %s', async (state) => {
    const service = createRunQueueService()
    const active = running()
    await service.submit(SCOPE, payload('first', { addressedAgentId: 'agent-a' }), options)
    await service.submit(SCOPE, payload('second', { addressedAgentId: 'agent-a' }), options)
    active.end(state)
    await flush()
    const merged = { chatId: CHAT, content: 'first\n\nsecond', addressedAgentId: 'agent-a' }
    expect(start).toHaveBeenCalledTimes(1)
    expect(start).toHaveBeenCalledWith(SCOPE, merged, { observe: expect.any(Function), sent: merged })
    expect(options).toHaveBeenLastCalledWith(merged)
    expect(service.list(SCOPE, CHAT)).toEqual({ items: [], held: false })
  })

  it('sends each run of messages to the agent it was addressed to, one turn after another', async () => {
    const service = createRunQueueService()
    answererOf.mockImplementation((_chat, sent) => ({ kind: 'agent', agentId: sent?.addressedAgentId ?? 'agent-a' }))
    const active = running()
    for (const [content, address] of [['a1', 'agent-a'], ['a2', 'agent-a'], ['b1', 'agent-b'], ['a3', 'agent-a']]) {
      await service.submit(SCOPE, payload(content, { addressedAgentId: address }), options)
    }
    active.end('completed')
    await flush()
    expect(start.mock.calls.map((call) => call[1])).toEqual([{ chatId: CHAT, content: 'a1\n\na2', addressedAgentId: 'agent-a' }])
    expect(service.list(SCOPE, CHAT).items.map((item) => item.content)).toEqual(['b1', 'a3'])

    runs.at(-1)!.end('completed')
    await flush()
    runs.at(-1)!.end('completed')
    await flush()
    expect(start.mock.calls.map((call) => [call[1].content, call[1].addressedAgentId])).toEqual([
      ['a1\n\na2', 'agent-a'], ['b1', 'agent-b'], ['a3', 'agent-a']
    ])
    expect(service.list(SCOPE, CHAT).items).toEqual([])
  })

  it('drains a slash command as a turn of its own, never joined to the messages beside it', async () => {
    const service = createRunQueueService()
    const active = running()
    for (const content of ['note', '/commit-commands:commit "Q1 plan"', 'thanks, also check the logs', '/logout', 'after']) {
      await service.submit(SCOPE, payload(content, { addressedAgentId: 'agent-a' }), options)
    }
    active.end('completed')
    await flush()
    for (let i = 0; i < 4; i++) {
      runs.at(-1)!.end('completed')
      await flush()
    }
    expect(start.mock.calls.map((call) => call[1].content)).toEqual([
      'note', '/commit-commands:commit "Q1 plan"', 'thanks, also check the logs', '/logout', 'after'
    ])
    expect(service.list(SCOPE, CHAT).items).toEqual([])
  })

  it('hands a slash command to the running turn alone, then what follows it', async () => {
    const service = createRunQueueService()
    const active = running()
    for (const content of ['one', 'two', '/p:c 12 high', 'three', 'four']) await service.submit(SCOPE, payload(content), options)
    active.steer.mockImplementation(async () => 'injected')
    active.offer()
    await flush()
    // The first call is `one` offered on its own when it was sent, and refused.
    expect(active.steer.mock.calls.map((call) => call[0])).toEqual(['one', 'one\n\ntwo', '/p:c 12 high', 'three\n\nfour'])
    expect(service.list(SCOPE, CHAT).items).toEqual([])
  })

  it('sends an unaddressed message to the agent it would have gone to when it was queued', async () => {
    const service = createRunQueueService()
    // The human rule: the agent the message addresses, else the one the last user row did.
    let lastAddressed = 'agent-a'
    answererOf.mockImplementation((_chat, sent) => ({ kind: 'agent', agentId: sent?.addressedAgentId ?? lastAddressed }))
    const answered: string[] = []
    start.mockImplementation((_scope, sent: RunSendPayload) => {
      // `start` resolves the answerer again, and the user row it saves addresses that agent.
      const target = answererOf(undefined, sent)
      const agentId = target.kind === 'agent' ? target.agentId : lastAddressed
      answered.push(agentId)
      lastAddressed = agentId
      const run = fakeRun(`started-${runs.length}`, agentId)
      activeRunsByChat.set(sent.chatId, run.handle)
      return run.handle
    })
    const active = running()
    await service.submit(SCOPE, payload('first'), options)
    await service.submit(SCOPE, payload('for b', { addressedAgentId: 'agent-b' }), options)
    await service.submit(SCOPE, payload('again'), options)
    active.end('completed')
    await flush()
    runs.at(-1)!.end('completed')
    await flush()
    runs.at(-1)!.end('completed')
    await flush()
    expect(start.mock.calls.map((call) => call[1].content)).toEqual(['first', 'for b', 'again'])
    expect(answered).toEqual(['agent-a', 'agent-b', 'agent-a'])
  })

  it.each(['canceled', 'failed', 'budget'] as const)('holds the queue and sends nothing when the turn ends %s', async (state) => {
    const service = createRunQueueService()
    const active = running()
    await service.submit(SCOPE, payload('wait'), options)
    active.end(state)
    await flush()
    expect(start).not.toHaveBeenCalled()
    expect(service.list(SCOPE, CHAT)).toMatchObject({ items: [{ content: 'wait' }], held: true })
  })

  it('holds the items when the drained start is refused', async () => {
    const service = createRunQueueService()
    const active = running()
    await service.submit(SCOPE, payload('wait'), options)
    start.mockImplementationOnce(() => { throw new Error('Chat not found') })
    active.end('completed')
    await flush()
    expect(service.list(SCOPE, CHAT)).toMatchObject({ items: [{ content: 'wait' }], held: true })
  })

  it('sends at once when the turn ended while the steer was being asked', async () => {
    const service = createRunQueueService()
    const active = running(async () => {
      active.end('completed')
      await flush()
      return 'unavailable'
    })
    const result = await service.submit(SCOPE, payload('late'), options)
    expect(result).toEqual({ kind: 'queued', queuedId: expect.any(String) })
    expect(start).toHaveBeenCalledWith(SCOPE, { chatId: CHAT, content: 'late', addressedAgentId: 'agent-a' }, expect.anything())
    expect(service.list(SCOPE, CHAT).items).toEqual([])
  })

  it('lets start refuse a chat an autonomous task owns, without steering or queueing', async () => {
    const service = createRunQueueService()
    const active = running()
    taskRunnersByChat.set(CHAT, { userId: 'user-1', taskId: 'task-1', id: 'r', working: true, cancel: () => {} })
    start.mockImplementationOnce(() => {
      throw new Error('This conversation belongs to an autonomous task. Answer in the Inbox or use the task controls.')
    })
    await expect(service.submit(SCOPE, payload('hi'), options)).rejects.toThrow('belongs to an autonomous task')
    expect(active.steer).not.toHaveBeenCalled()
    expect(service.list(SCOPE, CHAT).items).toEqual([])
  })

  it('queues a message with files instead of steering it, even for the running turn’s own agent', async () => {
    const service = createRunQueueService()
    const active = running(async () => 'injected')
    const result = await service.submit(SCOPE, payload('see file', { attachments: [FILE_1] }), options)
    expect(active.steer).not.toHaveBeenCalled()
    expect(result).toEqual({ kind: 'queued', queuedId: expect.any(String) })
    expect(service.list(SCOPE, CHAT).items).toEqual([
      { id: (result as { queuedId: string }).queuedId, content: 'see file', createdAt: expect.any(Number), attachments: [FILE_1] }
    ])
  })

  it('accepts a files-only message while a turn runs, and still refuses one with neither text nor files', async () => {
    const service = createRunQueueService()
    running()
    expect(await service.submit(SCOPE, payload('  ', { attachments: [FILE_1] }), options)).toEqual({ kind: 'queued', queuedId: expect.any(String) })
    await expect(service.submit(SCOPE, payload('  ', { attachments: [] }), options)).rejects.toThrow('Type a message to send while the turn runs.')
    expect(service.list(SCOPE, CHAT).items.map((item) => item.attachments)).toEqual([[FILE_1]])
  })

  it('drains files with the messages, joining only the non-empty texts', async () => {
    const service = createRunQueueService()
    const active = running()
    await service.submit(SCOPE, payload('first'), options)
    await service.submit(SCOPE, payload('', { attachments: [FILE_1] }), options)
    await service.submit(SCOPE, payload('third', { attachments: [FILE_2] }), options)
    active.end('completed')
    await flush()
    const merged = { chatId: CHAT, content: 'first\n\nthird', attachments: [FILE_1, FILE_2], addressedAgentId: 'agent-a' }
    expect(start).toHaveBeenCalledTimes(1)
    expect(start).toHaveBeenCalledWith(SCOPE, merged, { observe: expect.any(Function), sent: merged })
  })

  it('drains the latest dashboard context with the messages, and never shows it in the queue', async () => {
    const service = createRunQueueService()
    const active = running()
    const older = { dashboardId: 'd1', dashboard: 'Sales', focused: { tileId: 't1', component: 'deals', skill: null, title: 'Deals', params: {}, selection: [], dataAge: null, summary: 'old' }, alsoYours: [], otherTiles: [] }
    const newer = { ...older, focused: { ...older.focused, summary: 'new' } }
    await service.submit(SCOPE, payload('first', { dashboardContext: older }), options)
    await service.submit(SCOPE, payload('second', { dashboardContext: newer }), options)
    await service.submit(SCOPE, payload('third'), options)
    expect(service.list(SCOPE, CHAT).items.every((item) => !('dashboardContext' in item))).toBe(true)
    active.end('completed')
    await flush()
    expect(start).toHaveBeenCalledWith(SCOPE, expect.objectContaining({ content: 'first\n\nsecond\n\nthird', dashboardContext: newer }), expect.anything())
  })

  it('never steers a message carrying dashboard context into the running turn; the drain delivers it', async () => {
    const service = createRunQueueService()
    const active = running(async () => 'injected')
    const context = { dashboardId: 'd1', dashboard: 'Sales', focused: { tileId: 't1', component: 'deals', skill: null, title: 'Deals', params: {}, selection: [], dataAge: null, summary: 's' }, alsoYours: [], otherTiles: [] }
    expect(await service.submit(SCOPE, payload('why?', { dashboardContext: context }), options)).toEqual({ kind: 'queued', queuedId: expect.any(String) })
    expect(active.steer).not.toHaveBeenCalled()
    // A re-offer mid-turn does not hand it over either.
    active.offer()
    await flush()
    expect(active.steer).not.toHaveBeenCalled()
    active.end('completed')
    await flush()
    expect(start).toHaveBeenCalledWith(SCOPE, expect.objectContaining({ content: 'why?', dashboardContext: context }), expect.anything())
  })

  it('a re-offer hands over plain messages only up to the first one with dashboard context', async () => {
    const service = createRunQueueService()
    const active = running()
    const context = { dashboardId: 'd1', dashboard: 'Sales', focused: { tileId: 't1', component: 'deals', skill: null, title: 'Deals', params: {}, selection: [], dataAge: null, summary: 's' }, alsoYours: [], otherTiles: [] }
    await service.submit(SCOPE, payload('plain'), options)
    await service.submit(SCOPE, payload('with context', { dashboardContext: context }), options)
    active.steer.mockImplementation(async () => 'injected')
    active.offer()
    await flush()
    expect(active.steer.mock.calls.map((call) => call[0])).toEqual(['plain', 'plain'])
    expect(service.list(SCOPE, CHAT).items.map((item) => item.content)).toEqual(['with context'])
  })

  it('keeps the files of a drain whose start is refused, held', async () => {
    const service = createRunQueueService()
    const active = running()
    await service.submit(SCOPE, payload('see', { attachments: [FILE_1] }), options)
    start.mockImplementationOnce(() => { throw new Error('Chat not found') })
    active.end('completed')
    await flush()
    expect(service.list(SCOPE, CHAT)).toMatchObject({ items: [{ content: 'see', attachments: [FILE_1] }], held: true })
  })

  it('refuses a chat the profile does not own', async () => {
    const service = createRunQueueService()
    running()
    // Neither the profile nor the default profile (whose chats every profile sees) owns it.
    ownedChat.mockReturnValueOnce(undefined).mockReturnValueOnce(undefined)
    await expect(service.submit(SCOPE, payload('hi'), options)).rejects.toThrow('Chat not found')
  })
})

describe('runQueueService, handing queued messages to a turn that can take them again', () => {
  type SteerAnswer = Awaited<ReturnType<RunHandle['steer']>>
  /** The turn's answer to the next steer, given by hand. */
  function answeredByHand(run: FakeRun): (outcome: SteerAnswer) => void {
    let answer!: (outcome: SteerAnswer) => void
    run.steer.mockImplementation(() => new Promise<SteerAnswer>((resolve) => { answer = resolve }))
    return (outcome) => answer(outcome)
  }

  it('sends what was queued while the turn could not take it, as one message, once it can — and tells the view first', async () => {
    const service = createRunQueueService()
    const active = running()
    await service.submit(SCOPE, payload('first'), options)
    await service.submit(SCOPE, payload('second'), options)
    const order: string[] = []
    service.onChange((_chatId, view) => order.push(`view: ${view.items.map((item) => item.content).join(', ')}`))
    active.steer.mockImplementation(async (content: string) => { order.push(`steer: ${content}`); return 'injected' })
    active.offer()
    await flush()
    expect(order).toEqual(['view: ', 'steer: first\n\nsecond'])
    expect(service.list(SCOPE, CHAT)).toEqual({ items: [], held: false })
    active.end('completed')
    await flush()
    expect(start).not.toHaveBeenCalled()
  })

  it('sends a message refused while a tool call ran as soon as it is queued, when the call ended during that steer', async () => {
    // The re-offer came while the steer was asked and found nothing queued yet.
    const active = running(async () => { active.offer(); return 'unavailable' })
    const service = createRunQueueService()
    expect(await service.submit(SCOPE, payload('2+2?'), options)).toEqual({ kind: 'queued', queuedId: expect.any(String) })
    await flush()
    expect(active.steer).toHaveBeenCalledTimes(2)
    expect(active.steer).toHaveBeenLastCalledWith('2+2?')
  })

  it('puts the messages back at the head, in order and ahead of one queued meanwhile, when the turn will not take them', async () => {
    const service = createRunQueueService()
    const active = running()
    await service.submit(SCOPE, payload('one'), options)
    await service.submit(SCOPE, payload('two'), options)
    const before = service.list(SCOPE, CHAT).items
    const answer = answeredByHand(active)
    active.offer()
    expect(service.list(SCOPE, CHAT).items).toEqual([])
    await service.submit(SCOPE, payload('three'), options)
    const listener = vi.fn()
    service.onChange(listener)
    answer('unavailable')
    await flush()
    const after = service.list(SCOPE, CHAT)
    expect(after.items.slice(0, 2)).toEqual(before)
    expect(after.items.map((item) => item.content)).toEqual(['one', 'two', 'three'])
    expect(after.held).toBe(false)
    expect(listener).toHaveBeenCalledWith(CHAT, after)
    // The direct steer of "one" and the flush; not asked again until the turn offers anew.
    expect(active.steer).toHaveBeenCalledTimes(2)
  })

  it('queues a message sent while a flush waits for its answer behind it, and sends it next', async () => {
    const service = createRunQueueService()
    const active = running()
    await service.submit(SCOPE, payload('one'), options)
    const answer = answeredByHand(active)
    active.offer()
    expect(await service.submit(SCOPE, payload('two'), options)).toEqual({ kind: 'queued', queuedId: expect.any(String) })
    expect(active.steer.mock.calls.map((call) => call[0])).toEqual(['one', 'one'])
    active.steer.mockImplementation(async () => 'injected')
    answer('injected')
    await flush()
    expect(active.steer.mock.calls.map((call) => call[0])).toEqual(['one', 'one', 'two'])
    expect(service.list(SCOPE, CHAT).items).toEqual([])
  })

  it('queues a message sent during a flush even once the turn has ended, and drains it after the flushed ones', async () => {
    const service = createRunQueueService()
    const active = running()
    await service.submit(SCOPE, payload('one'), options)
    const answer = answeredByHand(active)
    active.offer()
    active.end('completed')
    await flush()
    expect(await service.submit(SCOPE, payload('two'), options)).toEqual({ kind: 'queued', queuedId: expect.any(String) })
    expect(start).not.toHaveBeenCalled()
    answer('unavailable')
    await flush()
    expect(start.mock.calls.map((call) => call[1].content)).toEqual(['one\n\ntwo'])
  })

  it.each([['canceled', true], ['failed', true], ['completed', false]] as const)(
    'applies a turn that ended %s while the flush waited, once the flushed messages are back', async (state, holds) => {
      const service = createRunQueueService()
      const active = running()
      await service.submit(SCOPE, payload('wait'), options)
      const answer = answeredByHand(active)
      active.offer()
      active.end(state)
      await flush()
      expect(service.list(SCOPE, CHAT)).toEqual({ items: [], held: false })
      answer('unavailable')
      await flush()
      if (holds) {
        expect(start).not.toHaveBeenCalled()
        expect(service.list(SCOPE, CHAT)).toMatchObject({ items: [{ content: 'wait' }], held: true })
      } else {
        expect(start).toHaveBeenCalledWith(SCOPE, { chatId: CHAT, content: 'wait', addressedAgentId: 'agent-a' }, expect.anything())
        expect(service.list(SCOPE, CHAT)).toEqual({ items: [], held: false })
      }
    })

  it('never hands the running turn a message queued for another agent', async () => {
    const service = createRunQueueService()
    answererOf.mockImplementation((_chat, sent) => ({ kind: 'agent', agentId: sent?.addressedAgentId ?? 'agent-a' }))
    const active = running()
    await service.submit(SCOPE, payload('for b', { addressedAgentId: 'agent-b' }), options)
    await service.submit(SCOPE, payload('for a', { addressedAgentId: 'agent-a' }), options)
    active.steer.mockImplementation(async () => 'injected')
    active.offer()
    await flush()
    expect(active.steer).not.toHaveBeenCalled()
    expect(service.list(SCOPE, CHAT).items.map((item) => item.content)).toEqual(['for b', 'for a'])
  })

  it('hands over the leading messages for the turn’s agent and stops at one for another agent', async () => {
    const service = createRunQueueService()
    answererOf.mockImplementation((_chat, sent) => ({ kind: 'agent', agentId: sent?.addressedAgentId ?? 'agent-a' }))
    const active = running()
    for (const [content, address] of [['a1', 'agent-a'], ['a2', 'agent-a'], ['b1', 'agent-b'], ['a3', 'agent-a']]) {
      await service.submit(SCOPE, payload(content, { addressedAgentId: address }), options)
    }
    active.steer.mockClear().mockImplementation(async () => 'injected')
    active.offer()
    await flush()
    expect(active.steer.mock.calls.map((call) => call[0])).toEqual(['a1\n\na2'])
    expect(service.list(SCOPE, CHAT).items.map((item) => item.content)).toEqual(['b1', 'a3'])
  })

  it('hands over the leading texts and stops before the first message with files, which drains after the turn', async () => {
    const service = createRunQueueService()
    const active = running()
    await service.submit(SCOPE, payload('a1'), options)
    await service.submit(SCOPE, payload('a2'), options)
    await service.submit(SCOPE, payload('with file', { attachments: [FILE_1] }), options)
    await service.submit(SCOPE, payload('a3'), options)
    active.steer.mockClear().mockImplementation(async () => 'injected')
    active.offer()
    await flush()
    expect(active.steer.mock.calls.map((call) => call[0])).toEqual(['a1\n\na2'])
    expect(service.list(SCOPE, CHAT).items.map((item) => item.content)).toEqual(['with file', 'a3'])
    // A file-bearing head is never handed over, however often the turn offers.
    active.offer()
    await flush()
    expect(active.steer).toHaveBeenCalledTimes(1)
    active.end('completed')
    await flush()
    expect(start.mock.calls.map((call) => call[1])).toEqual([
      { chatId: CHAT, content: 'with file\n\na3', attachments: [FILE_1], addressedAgentId: 'agent-a' }
    ])
  })

  const elapse = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
  const TWICE = expect.stringContaining('may reach the agent twice')

  it('stops waiting for a hand-over the ended turn never answers, and drains the messages in order after the grace', async () => {
    const service = createRunQueueService({ flushGraceMs: 50 })
    const active = running()
    await service.submit(SCOPE, payload('one'), options)
    await service.submit(SCOPE, payload('two'), options)
    const answer = answeredByHand(active)
    active.offer()
    active.end('completed')
    await flush()
    expect(await service.submit(SCOPE, payload('three'), options)).toEqual({ kind: 'queued', queuedId: expect.any(String) })
    expect(start).not.toHaveBeenCalled()
    await elapse(100)
    expect(start.mock.calls.map((call) => call[1].content)).toEqual(['one\n\ntwo\n\nthree'])
    expect(service.list(SCOPE, CHAT)).toEqual({ items: [], held: false })
    // The abandoned steer answers after all: said, and nothing else.
    answer('injected')
    await flush()
    expect(warn).toHaveBeenCalledWith(TWICE, expect.anything())
    expect(start).toHaveBeenCalledTimes(1)
  })

  it('holds the messages of a hand-over never answered when the turn ended stopped', async () => {
    const service = createRunQueueService({ flushGraceMs: 50 })
    const active = running()
    await service.submit(SCOPE, payload('wait'), options)
    answeredByHand(active)
    active.offer()
    active.end('canceled')
    await elapse(100)
    expect(start).not.toHaveBeenCalled()
    expect(service.list(SCOPE, CHAT)).toMatchObject({ items: [{ content: 'wait' }], held: true })
  })

  it('takes a hand-over the ended turn answers inside the grace as delivered, and sends nothing more', async () => {
    const service = createRunQueueService({ flushGraceMs: 100 })
    const active = running()
    await service.submit(SCOPE, payload('one'), options)
    const answer = answeredByHand(active)
    active.offer()
    active.end('completed')
    await flush()
    answer('injected')
    await flush()
    expect(service.list(SCOPE, CHAT)).toEqual({ items: [], held: false })
    await elapse(150)
    expect(start).not.toHaveBeenCalled()
    expect(service.list(SCOPE, CHAT)).toEqual({ items: [], held: false })
    expect(warn).not.toHaveBeenCalledWith(TWICE, expect.anything())
  })
})

describe('runQueueService take, remove, edit and clear', () => {
  it('take returns the texts in order and clears the queue, held or not', async () => {
    const service = createRunQueueService()
    const active = running()
    await service.submit(SCOPE, payload('one'), options)
    await service.submit(SCOPE, payload('two'), options)
    active.end('canceled')
    await flush()
    expect(service.take(SCOPE, CHAT)).toEqual([{ content: 'one' }, { content: 'two' }])
    expect(service.list(SCOPE, CHAT)).toEqual({ items: [], held: false })
    expect(service.take(SCOPE, CHAT)).toEqual([])
  })

  it('take gives back each message’s files with its text', async () => {
    const service = createRunQueueService()
    const active = running()
    await service.submit(SCOPE, payload('one'), options)
    await service.submit(SCOPE, payload('', { attachments: [FILE_1, FILE_2] }), options)
    active.end('canceled')
    await flush()
    expect(service.take(SCOPE, CHAT)).toEqual([{ content: 'one' }, { content: '', attachments: [FILE_1, FILE_2] }])
  })

  it('remove drops one message and the rest still send', async () => {
    const service = createRunQueueService()
    const active = running()
    const first = await service.submit(SCOPE, payload('one'), options) as { queuedId: string }
    await service.submit(SCOPE, payload('two'), options)
    expect(service.remove(SCOPE, CHAT, first.queuedId)).toBe(true)
    expect(service.remove(SCOPE, CHAT, first.queuedId)).toBe(false)
    active.end('completed')
    await flush()
    expect(start).toHaveBeenCalledWith(SCOPE, { chatId: CHAT, content: 'two', addressedAgentId: 'agent-a' }, expect.anything())
  })

  it('edit replaces a queued message’s text and tells the renderer', async () => {
    const service = createRunQueueService()
    const listener = vi.fn()
    const active = running()
    const queued = await service.submit(SCOPE, payload('draft'), options) as { queuedId: string }
    service.onChange(listener)
    expect(service.edit(SCOPE, CHAT, queued.queuedId, 'final')).toBe(true)
    expect(listener).toHaveBeenCalledWith(CHAT, {
      items: [{ id: queued.queuedId, content: 'final', createdAt: expect.any(Number) }],
      held: false
    })
    expect(service.list(SCOPE, CHAT).items.map((item) => item.content)).toEqual(['final'])
    active.end('completed')
    await flush()
    expect(start).toHaveBeenCalledWith(SCOPE, { chatId: CHAT, content: 'final', addressedAgentId: 'agent-a' }, expect.anything())
  })

  it('edit answers false for a message that is no longer queued, and refuses empty text', async () => {
    const service = createRunQueueService()
    const active = running()
    const queued = await service.submit(SCOPE, payload('draft'), options) as { queuedId: string }
    expect(() => service.edit(SCOPE, CHAT, queued.queuedId, '  ')).toThrow('cannot be empty')
    active.end('completed')
    await flush()
    expect(service.edit(SCOPE, CHAT, queued.queuedId, 'too late')).toBe(false)
    expect(start).toHaveBeenCalledWith(SCOPE, { chatId: CHAT, content: 'draft', addressedAgentId: 'agent-a' }, expect.anything())
  })

  it('edit allows empty text only on a message that carries files', async () => {
    const service = createRunQueueService()
    const active = running()
    const plain = await service.submit(SCOPE, payload('text'), options) as { queuedId: string }
    const withFile = await service.submit(SCOPE, payload('caption', { attachments: [FILE_1] }), options) as { queuedId: string }
    expect(() => service.edit(SCOPE, CHAT, plain.queuedId, '')).toThrow('cannot be empty')
    expect(service.edit(SCOPE, CHAT, withFile.queuedId, '')).toBe(true)
    expect(service.list(SCOPE, CHAT).items[1]).toMatchObject({ content: '', attachments: [FILE_1] })
    active.end('completed')
    await flush()
    expect(start.mock.calls.map((call) => call[1])).toEqual([
      { chatId: CHAT, content: 'text', attachments: [FILE_1], addressedAgentId: 'agent-a' }
    ])
  })

  it('clear forgets a chat’s queue', async () => {
    const service = createRunQueueService()
    const active = running()
    await service.submit(SCOPE, payload('one'), options)
    service.clear(SCOPE.profileUserId, CHAT)
    expect(service.list(SCOPE, CHAT)).toEqual({ items: [], held: false })
    active.end('completed')
    await flush()
    expect(start).not.toHaveBeenCalled()
  })

  it('is cleared when the chat or the profile is removed', async () => {
    const { taskRunnerBridge } = await import('./taskRunnerBridge')
    const { runQueueService } = await import('./runQueueService')
    running()
    await runQueueService.submit(SCOPE, payload('one'), options)
    taskRunnerBridge.chatRemoved(SCOPE.profileUserId, CHAT)
    expect(runQueueService.list(SCOPE, CHAT).items).toEqual([])
    await runQueueService.submit(SCOPE, payload('two'), options)
    taskRunnerBridge.profileRemoved(SCOPE.profileUserId)
    expect(runQueueService.list(SCOPE, CHAT).items).toEqual([])
  })

  it('keeps one profile’s queue apart from another’s', async () => {
    const service = createRunQueueService()
    running()
    await service.submit(SCOPE, payload('mine'), options)
    expect(service.list({ profileUserId: 'user-2', settingsUserId: 's' }, CHAT).items).toEqual([])
  })
})

describe('runQueueService.sendNow', () => {
  it('stops the running turn and drains the queue from its head instead of holding it', async () => {
    const service = createRunQueueService()
    const active = running()
    await service.submit(SCOPE, payload('first'), options)
    const second = await service.submit(SCOPE, payload('second'), options) as { queuedId: string }
    expect(service.sendNow(SCOPE, CHAT, second.queuedId)).toBe(true)
    expect(active.handle.cancel).toHaveBeenCalledTimes(1)
    expect(start).not.toHaveBeenCalled()
    active.end('canceled')
    await flush()
    const merged = { chatId: CHAT, content: 'first\n\nsecond', addressedAgentId: 'agent-a' }
    expect(start).toHaveBeenCalledTimes(1)
    expect(start).toHaveBeenCalledWith(SCOPE, merged, { observe: expect.any(Function), sent: merged })
    expect(service.list(SCOPE, CHAT)).toEqual({ items: [], held: false })
  })

  it('answers false and stops nothing for a message that is not queued', async () => {
    const service = createRunQueueService()
    const active = running()
    await service.submit(SCOPE, payload('first'), options)
    expect(service.sendNow(SCOPE, CHAT, 'nope')).toBe(false)
    expect(active.handle.cancel).not.toHaveBeenCalled()
    // Nor does a later plain Stop drain.
    active.end('canceled')
    await flush()
    expect(start).not.toHaveBeenCalled()
    expect(service.list(SCOPE, CHAT).held).toBe(true)
  })

  it('answers false for a held queue', async () => {
    const service = createRunQueueService()
    const active = running()
    const queued = await service.submit(SCOPE, payload('wait'), options) as { queuedId: string }
    active.end('canceled')
    await flush()
    expect(service.sendNow(SCOPE, CHAT, queued.queuedId)).toBe(false)
    expect(start).not.toHaveBeenCalled()
    expect(service.list(SCOPE, CHAT)).toMatchObject({ items: [{ content: 'wait' }], held: true })
  })

  it.each(['failed', 'budget'] as const)('still holds the queue when the stopped turn ends %s', async (state) => {
    const service = createRunQueueService()
    const active = running()
    const queued = await service.submit(SCOPE, payload('wait'), options) as { queuedId: string }
    service.sendNow(SCOPE, CHAT, queued.queuedId)
    active.end(state)
    await flush()
    expect(start).not.toHaveBeenCalled()
    expect(service.list(SCOPE, CHAT)).toMatchObject({ items: [{ content: 'wait' }], held: true })
  })

  it('is not carried into a later turn: a plain Stop then still holds', async () => {
    const service = createRunQueueService()
    const active = running()
    const queued = await service.submit(SCOPE, payload('first'), options) as { queuedId: string }
    service.sendNow(SCOPE, CHAT, queued.queuedId)
    active.end('canceled')
    await flush()
    expect(start).toHaveBeenCalledTimes(1)
    const drained = runs.at(-1)!
    await service.submit(SCOPE, payload('second'), options)
    drained.end('canceled')
    await flush()
    expect(start).toHaveBeenCalledTimes(1)
    expect(service.list(SCOPE, CHAT)).toMatchObject({ items: [{ content: 'second' }], held: true })
  })

  it('is not carried past a turn that ended on its own before the stop reached it', async () => {
    const service = createRunQueueService()
    answererOf.mockImplementation((_chat, sent) => ({ kind: 'agent', agentId: sent?.addressedAgentId ?? 'agent-a' }))
    const active = running()
    await service.submit(SCOPE, payload('first'), options)
    const second = await service.submit(SCOPE, payload('second', { addressedAgentId: 'agent-b' }), options) as { queuedId: string }
    service.sendNow(SCOPE, CHAT, second.queuedId)
    active.end('completed')
    await flush()
    expect(start).toHaveBeenCalledTimes(1)
    // The drained turn is stopped by hand: what is left holds.
    runs.at(-1)!.end('canceled')
    await flush()
    expect(start).toHaveBeenCalledTimes(1)
    expect(service.list(SCOPE, CHAT).held).toBe(true)
  })

  it('drains once a hand-over in flight is answered, when the turn was stopped meanwhile', async () => {
    const service = createRunQueueService()
    const active = running()
    await service.submit(SCOPE, payload('one'), options)
    let answer!: (outcome: Awaited<ReturnType<RunHandle['steer']>>) => void
    active.steer.mockImplementation(() => new Promise((resolve) => { answer = resolve }))
    active.offer()
    const two = await service.submit(SCOPE, payload('two'), options) as { queuedId: string }
    expect(service.sendNow(SCOPE, CHAT, two.queuedId)).toBe(true)
    expect(active.handle.cancel).toHaveBeenCalledTimes(1)
    active.end('canceled')
    await flush()
    expect(start).not.toHaveBeenCalled()
    answer('unavailable')
    await flush()
    expect(start.mock.calls.map((call) => call[1].content)).toEqual(['one\n\ntwo'])
    expect(service.list(SCOPE, CHAT)).toEqual({ items: [], held: false })
  })

  it('drains at once when no turn is running and no hand-over is in flight', async () => {
    const service = createRunQueueService()
    const active = running()
    const queued = await service.submit(SCOPE, payload('first'), options) as { queuedId: string }
    // The turn left without its ending reaching the queue yet.
    activeRunsByChat.delete(CHAT)
    expect(service.sendNow(SCOPE, CHAT, queued.queuedId)).toBe(true)
    expect(active.handle.cancel).not.toHaveBeenCalled()
    expect(start.mock.calls.map((call) => call[1].content)).toEqual(['first'])
  })
})

describe('runQueueService.submit while the turn waits on a question', () => {
  it('stops the turn and sends the message as the next one, never steering it', async () => {
    const service = createRunQueueService()
    const active = running(async () => 'injected')
    active.offer()
    active.ask()
    expect(await service.submit(SCOPE, payload('neither, use teal'), options)).toMatchObject({ kind: 'queued' })
    expect(active.steer).not.toHaveBeenCalled()
    expect(active.handle.cancel).toHaveBeenCalledTimes(1)
    active.end('canceled')
    await flush()
    expect(start.mock.calls.map((call) => call[1].content)).toEqual(['neither, use teal'])
    expect(service.list(SCOPE, CHAT)).toEqual({ items: [], held: false })
  })

  it('takes messages already queued along, in order', async () => {
    const service = createRunQueueService()
    const active = running()
    await service.submit(SCOPE, payload('first'), options)
    expect(active.handle.cancel).not.toHaveBeenCalled()
    active.ask()
    await service.submit(SCOPE, payload('second', { attachments: [FILE_1] }), options)
    active.end('canceled')
    await flush()
    expect(start.mock.calls.map((call) => [call[1].content, call[1].attachments])).toEqual([['first\n\nsecond', [FILE_1]]])
  })

  it('only queues where a stop would settle work owned elsewhere, and for a tile prompt', async () => {
    const service = createRunQueueService()
    const active = running()
    active.ask()
    ownedWork.mockReturnValue(true)
    await service.submit(SCOPE, payload('for the job'), options)
    ownedWork.mockReturnValue(false)
    await service.submit(SCOPE, payload('from a tile', { keepQuestion: true }), options)
    expect(active.handle.cancel).not.toHaveBeenCalled()
    expect(service.list(SCOPE, CHAT).items).toHaveLength(2)
  })

  it('leaves the question open for a message to another agent', async () => {
    const service = createRunQueueService()
    answererOf.mockReturnValue({ kind: 'agent', agentId: 'agent-b' })
    const active = running()
    active.ask()
    await service.submit(SCOPE, payload('for b'), options)
    expect(active.handle.cancel).not.toHaveBeenCalled()
    expect(service.list(SCOPE, CHAT).items).toHaveLength(1)
  })

  it('only queues once the question is answered', async () => {
    const service = createRunQueueService()
    const active = running()
    active.ask()
    active.ask(false)
    await service.submit(SCOPE, payload('later'), options)
    expect(active.handle.cancel).not.toHaveBeenCalled()
  })
})
