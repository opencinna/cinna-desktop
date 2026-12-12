import { describe, expect, it } from 'vitest'
import { StreamPartsAccumulator } from './streamPartsAccumulator'
import type { RunDeltaEvent } from '../../shared/runEvents'

it('updates a tool by identity after its permission and decision have arrived', () => {
  const accumulator = new StreamPartsAccumulator()
  const events: unknown[] = []
  const port = { postMessage: (event: unknown) => { events.push(event) } }
  const tool = (text: string) => ({ kind: 'text', text, metadata: {
    'cinna.content_kind': 'tool', 'cinna.tool_name': 'bash', 'cinna.tool_id': 'call-1'
  } })
  const ask = { kind: 'text', text: 'Allow?', metadata: {
    'cinna.content_kind': 'tool', 'cinna.tool_name': 'permission', 'cinna.tool_id': 'permission-1'
  } }
  const decision = { kind: 'text', text: 'Allowed', metadata: {
    'cinna.content_kind': 'tool_result', 'cinna.tool_id': 'permission-1'
  } }
  accumulator.ingestMessage({ messageId: 'm', parts: [tool('Run command'), ask, decision] }, port)
  accumulator.ingestMessage({ messageId: 'm', parts: [tool('Run command: pwd'), ask, decision] }, port)
  expect(accumulator.snapshotParts()).toHaveLength(3)
  expect(accumulator.snapshotParts()[0]).toMatchObject({ toolId: 'call-1', text: 'Run command: pwd' })
  expect(events).toHaveLength(4)
})

it('hides a half-written attach tag only in a mid-stream snapshot', () => {
  // The quit flush saves a part once and never revisits it, so the tag's first
  // half must not reach the row. Mutation: drop `opts` in `snapshotParts` → fails.
  const accumulator = new StreamPartsAccumulator()
  const port = { postMessage: () => {} }
  accumulator.ingestMessage({ messageId: 'm', parts: [{ kind: 'text', text: 'See <cinna_attach>/reports/q3' }] }, port)
  expect(accumulator.snapshotParts({ streaming: true })).toEqual([{ kind: 'text', text: 'See ' }])
  expect(accumulator.snapshotParts()[0]).toMatchObject({ text: 'See <cinna_attach>/reports/q3' })
})

describe('replay', () => {
  const toolPart = (text: string, meta: Record<string, unknown> = {}) => ({ kind: 'text', text, metadata: {
    'cinna.content_kind': 'tool', 'cinna.tool_name': 'askuserquestion', ...meta
  } })
  const textPart = (text: string) => ({ kind: 'text', text, metadata: { 'cinna.content_kind': 'text' } })
  const QUESTION = 'Using tool: askuserquestion\n1 question'

  function setup() {
    const accumulator = new StreamPartsAccumulator()
    const events: { text: string }[] = []
    const port = { postMessage: (event: { text: string }) => { events.push(event) } }
    return { accumulator, events, port }
  }

  it('skips a replayed part that names the same tool id, whatever its text', () => {
    // Mutation: ignore `replay` in `ingest` → the part text doubles.
    const { accumulator, events, port } = setup()
    accumulator.ingestMessage({ messageId: 'working', parts: [toolPart(QUESTION, { 'cinna.tool_id': 'q-1' })] }, port)
    accumulator.ingestMessage({ messageId: 'final', parts: [toolPart('Using tool: askuserquestion', { 'cinna.tool_id': 'q-1' })] }, port, { replay: true })
    expect(accumulator.snapshotParts()).toEqual([{ kind: 'tool', text: QUESTION, toolName: 'askuserquestion', toolId: 'q-1' }])
    expect(events).toHaveLength(1)
  })

  it('skips a replayed part with no tool id by kind, tool name and text', () => {
    const { accumulator, events, port } = setup()
    const input = { questions: [{ question: 'Which env?' }] }
    accumulator.ingestMessage({ messageId: 'working', parts: [toolPart(QUESTION, { 'cinna.tool_input': input })] }, port)
    accumulator.ingestMessage({ messageId: 'final', parts: [toolPart(QUESTION, { 'cinna.tool_input': input })] }, port, { replay: true })
    expect(accumulator.snapshotParts()).toEqual([{ kind: 'tool', text: QUESTION, toolName: 'askuserquestion', toolInput: input }])
    expect(events).toHaveLength(1)
  })

  it('still ingests a replayed part that matches nothing, and a second copy of a matched one', () => {
    const { accumulator, events, port } = setup()
    accumulator.ingestMessage({ messageId: 'working', parts: [textPart('Hello'), toolPart(QUESTION)] }, port)
    accumulator.ingestMessage({
      messageId: 'final',
      parts: [toolPart(QUESTION), toolPart('Using tool: askuserquestion\n2 questions'), toolPart(QUESTION, { 'cinna.tool_input': { a: 1 } })]
    }, port, { replay: true })
    // A differing input is a different call; so is the second copy — the first
    // accumulated part answers only once.
    expect(accumulator.snapshotParts().map((p) => p.text)).toEqual([
      'Hello',
      `${QUESTION}Using tool: askuserquestion\n2 questions${QUESTION}`
    ])
    expect(events).toHaveLength(4)
  })

  it('does not skip a different input when both parts carry one', () => {
    const { accumulator, port } = setup()
    accumulator.ingestMessage({ messageId: 'a', parts: [toolPart(QUESTION, { 'cinna.tool_input': { a: 1 } })] }, port)
    accumulator.ingestMessage({ messageId: 'b', parts: [textPart('between'), toolPart(QUESTION, { 'cinna.tool_input': { a: 2 } })] }, port, { replay: true })
    expect(accumulator.snapshotParts().map((p) => p.kind)).toEqual(['tool', 'text', 'tool'])
  })

  it('merges a repeated part as before without replay', () => {
    const { accumulator, events, port } = setup()
    accumulator.ingestMessage({ messageId: 'working', parts: [toolPart(QUESTION, { 'cinna.tool_id': 'q-1' })] }, port)
    accumulator.ingestMessage({ messageId: 'final', parts: [toolPart(QUESTION, { 'cinna.tool_id': 'q-1' })] }, port)
    expect(accumulator.snapshotParts()).toEqual([{ kind: 'tool', text: QUESTION + QUESTION, toolName: 'askuserquestion', toolId: 'q-1' }])
    expect(events).toHaveLength(2)
  })

  it('skips a replayed notice with the same text', () => {
    const { accumulator, port } = setup()
    const notice = { kind: 'text', text: 'Starting up', metadata: { 'cinna.content_kind': 'notice' } }
    accumulator.ingestMessage({ messageId: 'a', parts: [notice] }, port)
    accumulator.ingestMessage({ messageId: 'b', parts: [notice] }, port, { replay: true })
    expect(accumulator.snapshotNotices().map((n) => n.text)).toEqual(['Starting up'])
  })

  it('opens each notice part with `newPart`, so two notices in a row stay two live blocks and two rows', () => {
    // Mutation: drop the `newPart` spread on notice deltas → the renderer joins them into one block.
    const { accumulator, events, port } = setup()
    const warn = (text: string) => ({ kind: 'text', text, metadata: { 'cinna.content_kind': 'notice', 'cinna.notice_tone': 'warning' } })
    const info = (text: string) => ({ kind: 'text', text, metadata: { 'cinna.content_kind': 'notice' } })
    accumulator.ingestMessage({ messageId: 'a', parts: [warn('First.'), warn('Second.'), info('Third.'), info('Fourth.')] }, port)
    expect(events.map((event) => (event as { newPart?: boolean }).newPart)).toEqual([true, true, true, true])
    expect(accumulator.snapshotNotices().map((n) => n.text)).toEqual(['First.', 'Second.', 'Third.', 'Fourth.'])
  })

  it('keeps a warning notice’s tone on its delta and through the snapshot; info stays bare', () => {
    const { accumulator, events, port } = setup()
    const info = { kind: 'text', text: 'Starting up', metadata: { 'cinna.content_kind': 'notice' } }
    const warn = (text: string) => ({ kind: 'text', text, metadata: { 'cinna.content_kind': 'notice', 'cinna.notice_tone': 'warning' } })
    accumulator.ingestMessage({ messageId: 'a', parts: [info, warn('No reply')] }, port)
    accumulator.ingestMessage({ messageId: 'a', parts: [info, warn('No reply from Gemini')] }, port)
    expect(events).toEqual([
      { type: 'delta', kind: 'notice', text: 'Starting up', newPart: true },
      { type: 'delta', kind: 'notice', text: 'No reply', tone: 'warning', newPart: true },
      { type: 'delta', kind: 'notice', text: ' from Gemini', tone: 'warning' }
    ])
    expect(accumulator.snapshotNotices()).toEqual([
      { partKey: 'msg:a:0', text: 'Starting up' },
      { partKey: 'msg:a:1', text: 'No reply from Gemini', tone: 'warning' }
    ])
  })
})

describe('subagent lanes', () => {
  const lane = { 'cinna.parent_tool_id': 'agent-1' }
  const text = (t: string, meta: Record<string, unknown> = {}) => ({ kind: 'text', text: t, metadata: { 'cinna.content_kind': 'text', ...meta } })

  it('keeps the parent’s paragraph whole across a subagent’s tool call and result', () => {
    // The real session: parent delta, child tool, child result, parent delta.
    // Mutation: drop `parentToolId` from `continuingPartIndex` → three parent parts.
    const accumulator = new StreamPartsAccumulator()
    const events: { kind: string; text: string; parentToolId?: string }[] = []
    const port = { postMessage: (event: { kind: string; text: string; parentToolId?: string }) => { events.push(event) } }
    accumulator.ingestArtifact({ artifactId: 'p1', parts: [text('the Florian Rockenhä')] }, port)
    accumulator.ingestArtifact({ artifactId: 'c1', parts: [{ kind: 'text', text: 'Bash: psql', metadata: { 'cinna.content_kind': 'tool', 'cinna.tool_name': 'Bash', 'cinna.tool_id': 'bash-1', ...lane } }] }, port)
    accumulator.ingestArtifact({ artifactId: 'c2', parts: [{ kind: 'text', text: 'ok', metadata: { 'cinna.content_kind': 'tool_result', 'cinna.tool_id': 'bash-1', ...lane } }] }, port)
    accumulator.ingestArtifact({ artifactId: 'c3', parts: [text('Confirmed "pg".', lane)] }, port)
    // The same source part grows (ACP re-sends the whole message), so it continues.
    accumulator.ingestArtifact({ artifactId: 'p1', parts: [text('the Florian Rockenhäuser / Traffective')] }, port)
    const parts = accumulator.snapshotParts()
    expect(parts.filter((p) => !p.parentToolId)).toEqual([{ kind: 'text', text: 'the Florian Rockenhäuser / Traffective' }])
    expect(parts.filter((p) => p.parentToolId === 'agent-1').map((p) => p.kind)).toEqual(['tool', 'tool_result', 'text'])
    // Mutation: add child text to `answer` → the child's words reach the preview.
    expect(accumulator.answerText()).toBe('the Florian Rockenhäuser / Traffective')
    expect(events.map((e) => e.parentToolId)).toEqual([undefined, 'agent-1', 'agent-1', 'agent-1', undefined])
  })

  it('applies a continuation boundary to every lane', () => {
    const accumulator = new StreamPartsAccumulator()
    const port = { postMessage: () => {} }
    accumulator.ingestArtifact({ artifactId: 'c1', parts: [text('child before', lane)] }, port)
    accumulator.breakContinuation()
    accumulator.ingestArtifact({ artifactId: 'c2', parts: [text('child after', lane)] }, port)
    expect(accumulator.snapshotParts().map((p) => p.text)).toEqual(['child before', 'child after'])
  })
})

describe('lanes: a different source part after another lane', () => {
  const lane = { 'cinna.parent_tool_id': 'agent-1' }
  const text = (t: string, meta: Record<string, unknown> = {}) => ({ kind: 'text', text: t, metadata: { 'cinna.content_kind': 'text', ...meta } })

  it('starts a new part, and says so on the delta', () => {
    // Mutation: drop the source check in `appendToList` → "launchedCommand completed".
    const accumulator = new StreamPartsAccumulator()
    const events: { text: string; newPart?: true }[] = []
    const port = { postMessage: (event: { text: string; newPart?: true }) => { events.push(event) } }
    accumulator.ingestMessage({ messageId: 'm1', parts: [text('launched')] }, port)
    accumulator.ingestMessage({ messageId: 'm1', parts: [text('launched'), text('Bash', lane)] }, port)
    accumulator.ingestMessage({ messageId: 'm2', parts: [text('Command completed')] }, port)
    expect(accumulator.snapshotParts().filter((p) => !p.parentToolId).map((p) => p.text)).toEqual(['launched', 'Command completed'])
    expect(events.map((e) => e.newPart)).toEqual([undefined, undefined, true])
  })

  it('is unchanged without lanes: a new source part still continues the last part', () => {
    const accumulator = new StreamPartsAccumulator()
    const events: { text: string; newPart?: true }[] = []
    const port = { postMessage: (event: { text: string; newPart?: true }) => { events.push(event) } }
    accumulator.ingestMessage({ messageId: 'm1', parts: [text('one ')] }, port)
    accumulator.ingestMessage({ messageId: 'm2', parts: [text('two')] }, port)
    expect(accumulator.snapshotParts()).toEqual([{ kind: 'text', text: 'one two' }])
    expect(events.every((e) => !('newPart' in e))).toBe(true)
  })
})

describe('a tool call’s later input', () => {
  const tool = (text: string, input?: Record<string, unknown>) => ({ kind: 'text', text, metadata: {
    'cinna.content_kind': 'tool', 'cinna.tool_name': 'Skill', 'cinna.tool_id': 'toolu_skill',
    ...(input ? { 'cinna.tool_input': input } : {})
  } })

  it('is stored when the narration did not grow', () => {
    // Claude's adapter opens a Skill call with `rawInput: {}` and names the
    // skill in a later `tool_call_update`. Mutation: restore `if (!delta) return`
    // and the part keeps no input.
    const calls: unknown[] = []
    const accumulator = new StreamPartsAccumulator({ onToolCall: (call) => { calls.push(call) } })
    const events: unknown[] = []
    const port = { postMessage: (event: unknown) => { events.push(event) } }
    accumulator.ingestMessage({ messageId: 'm', parts: [tool('Skill')] }, port)
    accumulator.ingestMessage({ messageId: 'm', parts: [tool('Skill', { skill: 'ledger-bot:erp-check' })] }, port)
    expect(accumulator.snapshotParts()).toEqual([
      { kind: 'tool', text: 'Skill', toolName: 'Skill', toolId: 'toolu_skill', toolInput: { skill: 'ledger-bot:erp-check' } }
    ])
    // The input goes out as a delta with no text, so the live block shows it.
    // Mutation: drop the port post in `refreshToolInput` → one event.
    expect(events).toEqual([
      expect.objectContaining({ text: 'Skill', toolId: 'toolu_skill' }),
      { type: 'delta', kind: 'tool', text: '', toolName: 'Skill', toolInput: { skill: 'ledger-bot:erp-check' }, toolId: 'toolu_skill' }
    ])
    expect(calls).toEqual([{ partKey: 'msg:m:0', name: 'Skill', input: { skill: 'ledger-bot:erp-check' } }])
  })

  it('replaces the same call’s earlier input', () => {
    const accumulator = new StreamPartsAccumulator()
    const port = { postMessage: () => {} }
    accumulator.ingestMessage({ messageId: 'm', parts: [tool('Skill', { skill: 'a' })] }, port)
    accumulator.ingestMessage({ messageId: 'm', parts: [tool('Skill', { skill: 'a', args: 'x' })] }, port)
    accumulator.ingestMessage({ messageId: 'm', parts: [tool('Skill: a', { skill: 'a', args: 'xy' })] }, port)
    expect(accumulator.snapshotParts()[0]).toMatchObject({ text: 'Skill: a', toolInput: { skill: 'a', args: 'xy' } })
  })

  it('posts nothing when the input did not change, and an empty input never replaces a filled one', () => {
    const accumulator = new StreamPartsAccumulator()
    const events: unknown[] = []
    const port = { postMessage: (event: unknown) => { events.push(event) } }
    accumulator.ingestMessage({ messageId: 'm', parts: [tool('Skill', { skill: 'a' })] }, port)
    accumulator.ingestMessage({ messageId: 'm', parts: [tool('Skill', { skill: 'a' })] }, port)
    accumulator.ingestMessage({ messageId: 'm', parts: [tool('Skill', {})] }, port)
    accumulator.ingestMessage({ messageId: 'm', parts: [tool('Skill: a', {})] }, port)
    expect(events).toHaveLength(2)
    expect(accumulator.snapshotParts()[0]).toMatchObject({ text: 'Skill: a', toolInput: { skill: 'a' } })
  })
})

describe('cutTrailingText', () => {
  const port = { postMessage: () => {} }
  const text = (t: string) => ({ kind: 'text', text: t })
  const tool = { kind: 'text', text: 'Run', metadata: { 'cinna.content_kind': 'tool', 'cinna.tool_name': 'bash', 'cinna.tool_id': 't1' } }

  it('removes a trailing part that is the whole notice, from the parts and the answer', () => {
    const accumulator = new StreamPartsAccumulator()
    accumulator.ingestMessage({ messageId: 'a', parts: [text('Before.'), tool] }, port)
    accumulator.ingestMessage({ messageId: 'b', parts: [text('NOTICE')] }, port)
    expect(accumulator.trailingText()).toBe('NOTICE')
    accumulator.cutTrailingText('')
    expect(accumulator.snapshotParts().map((part) => part.text)).toEqual(['Before.', 'Run'])
    expect(accumulator.answerText()).toBe('Before.')
  })

  it('shortens a part the notice was merged into', () => {
    const accumulator = new StreamPartsAccumulator()
    accumulator.ingestMessage({ messageId: 'a', parts: [text('Done.')] }, port)
    accumulator.ingestMessage({ messageId: 'b', parts: [text('\n\nNOTICE')] }, port)
    expect(accumulator.trailingText()).toBe('Done.\n\nNOTICE')
    accumulator.cutTrailingText('Done.')
    expect(accumulator.snapshotParts()).toEqual([{ kind: 'text', text: 'Done.' }])
    expect(accumulator.answerText()).toBe('Done.')
  })

  it('reads and cuts nothing when the last part is not the agent’s text', () => {
    const accumulator = new StreamPartsAccumulator()
    accumulator.ingestMessage({ messageId: 'a', parts: [text('Before.'), tool] }, port)
    expect(accumulator.trailingText()).toBeNull()
    accumulator.cutTrailingText('')
    expect(accumulator.snapshotParts()).toHaveLength(2)
    expect(accumulator.answerText()).toBe('Before.')
  })
})

describe('message_draft parts', () => {
  const draftPart = (id: string, title: string, status = 'pending', prefix = 'Message to approve') => ({
    kind: 'text', text: `${prefix}: ${title}`, metadata: {
      'cinna.content_kind': 'message_draft',
      'cinna.message_draft': { draft_id: id, status, to: 'Ana', title }
    }
  })
  const say = (t: string) => ({ kind: 'text', text: t, metadata: { 'cinna.content_kind': 'text' } })
  const sendCall = { kind: 'text', text: 'Using tool: messages_send', metadata: {
    'cinna.content_kind': 'tool', 'cinna.tool_name': 'mcp__cinna__messages_send', 'cinna.tool_id': 'call-1'
  } }

  function setup() {
    const accumulator = new StreamPartsAccumulator()
    const events: RunDeltaEvent[] = []
    const port = { postMessage: (event: RunDeltaEvent) => { events.push(event) } }
    return { accumulator, events, port }
  }

  it('is its own part with the draft, posted whole, and left out of the answer text', () => {
    // Mutation: drop 'message_draft' from VALID_KINDS → the line reads as text and joins the answer.
    const { accumulator, events, port } = setup()
    accumulator.ingestMessage({ messageId: 'm', parts: [say('I drafted it.'), sendCall, draftPart('d-1', 'Q3 numbers')] }, port)
    const parts = accumulator.snapshotParts()
    expect(parts.at(-1)).toEqual({
      kind: 'message_draft', text: 'Message to approve: Q3 numbers',
      draft: { draftId: 'd-1', status: 'pending', to: 'Ana', title: 'Q3 numbers' }
    })
    expect(accumulator.answerText()).toBe('I drafted it.')
    expect(events.at(-1)).toEqual({
      type: 'delta', kind: 'message_draft', text: 'Message to approve: Q3 numbers',
      draft: { draftId: 'd-1', status: 'pending', to: 'Ana', title: 'Q3 numbers' }, newPart: true
    })
  })

  it('never merges two drafts in a row', () => {
    const { accumulator, port } = setup()
    accumulator.ingestMessage({ messageId: 'm', parts: [draftPart('d-1', 'One'), draftPart('d-2', 'Two')] }, port)
    expect(accumulator.snapshotParts().map((p) => p.draft?.draftId)).toEqual(['d-1', 'd-2'])
  })

  it('takes a draft once, whatever message repeats it; a repeat only refreshes its status', () => {
    // Mutation: drop the held-part lookup in `ingestDraftPart` → the replayed draft is a second card.
    const { accumulator, events, port } = setup()
    accumulator.ingestMessage({ messageId: 'live', parts: [draftPart('d-1', 'Q3')] }, port)
    accumulator.ingestMessage({ messageId: 'history', parts: [sendCall, draftPart('d-1', 'Q3', 'sent', 'Message sent')] }, port, { replay: true })
    accumulator.ingestMessage({ messageId: 'final', parts: [draftPart('d-1', 'Q3', 'sent', 'Message sent')] }, port)
    const drafts = accumulator.snapshotParts().filter((p) => p.kind === 'message_draft')
    expect(drafts).toHaveLength(1)
    expect(drafts[0].draft?.status).toBe('sent')
    expect(events.filter((e) => e.kind === 'message_draft')).toHaveLength(1)
  })

  it('drops a draft part with no draft id', () => {
    const { accumulator, port } = setup()
    accumulator.ingestMessage({ messageId: 'm', parts: [{ kind: 'text', text: 'Message to approve: X', metadata: { 'cinna.content_kind': 'message_draft' } }] }, port)
    expect(accumulator.snapshotParts()).toEqual([])
  })
})
