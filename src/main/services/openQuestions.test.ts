import { describe, expect, it } from 'vitest'
import { createOpenQuestions } from './openQuestions'
import type { RunEvent } from '../../shared/runEvents'

const question = (requestId: string, resume: 'reply' | 'next_message' = 'reply'): RunEvent =>
  ({ type: 'needs_input', requestId, resume, request: { kind: 'question', questions: [] } })
const resolved = (requestId: string): RunEvent => ({ type: 'input_resolved', requestId, resolution: { kind: 'rejected' } })

describe('createOpenQuestions', () => {
  it('is open until every question is resolved', () => {
    const open = createOpenQuestions()
    open.track(question('q1'))
    open.track(question('q2'))
    open.track(resolved('q1'))
    expect(open.any).toBe(true)
    open.track(resolved('q2'))
    expect(open.any).toBe(false)
  })

  it('ignores permission asks, next-message questions and the artifact Publish and message Send cards', () => {
    const open = createOpenQuestions()
    open.track({ type: 'needs_input', requestId: 'p', resume: 'reply', request: { kind: 'permission', action: 'bash', resources: [] } })
    open.track(question('n', 'next_message'))
    open.track(question('art_call-1'))
    open.track(question('msg_call-1'))
    expect(open.any).toBe(false)
  })
})
