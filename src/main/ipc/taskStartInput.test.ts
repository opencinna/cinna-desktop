import { describe, it, expect } from 'vitest'
import { parseTaskStartInput } from './taskStartInput'
import { TaskError } from '../errors'
import { TASK_START_ATTACHMENTS_MAX, TASK_START_MESSAGE_MAX } from '../../shared/tasks'

describe('the task page composer’s start input', () => {
  it('rebuilds a valid input field by field', () => {
    expect(parseTaskStartInput({ message: 'Go', files: { paths: ['/a'] }, noteIds: ['n1'], extra: 'dropped' }))
      .toEqual({ message: 'Go', files: { paths: ['/a'] }, noteIds: ['n1'] })
  })

  it('ignores a scope the payload still carries', () => {
    expect(parseTaskStartInput({ files: { scope: 'disk', paths: ['/a'] } })).toEqual({ files: { paths: ['/a'] } })
    expect(parseTaskStartInput({ files: { scope: 'local', paths: ['/a'] } })).toEqual({ files: { paths: ['/a'] } })
  })

  it('reads nothing, a blank message and empty lists as no input', () => {
    expect(parseTaskStartInput(undefined)).toEqual({})
    expect(parseTaskStartInput(null)).toEqual({})
    expect(parseTaskStartInput({ message: '   \n', files: { paths: [] }, noteIds: [] })).toEqual({})
  })

  it.each([
    ['not an object', 'hello'],
    ['a message that is not text', { message: 42 }],
    ['a message over the limit', { message: 'x'.repeat(TASK_START_MESSAGE_MAX + 1) }],
    ['files that are not a list', { files: { paths: 'a' } }],
    ['a path that is not text', { files: { paths: [3] } }],
    ['too many files', { files: { paths: Array.from({ length: TASK_START_ATTACHMENTS_MAX + 1 }, (_, i) => `/f${i}`) } }],
    ['a note id that is not text', { noteIds: [null] }],
    ['too many notes', { noteIds: Array.from({ length: TASK_START_ATTACHMENTS_MAX + 1 }, (_, i) => `n${i}`) }]
  ])('refuses %s with a sentence', (_name, payload) => {
    let caught: unknown
    try { parseTaskStartInput(payload) } catch (error) { caught = error }
    expect(caught).toBeInstanceOf(TaskError)
    expect((caught as TaskError).code).toBe('invalid_input')
    expect((caught as TaskError).message).toMatch(/\.$/)
  })
})
