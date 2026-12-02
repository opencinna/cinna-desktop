import { describe, expect, it } from 'vitest'
import type { TaskDto } from '../../../shared/tasks'
import { keepFieldFiles } from './useTasks'

const FILES = { brief: { value: '/a/brief.md', agentId: 'folder:a', path: '/a/brief.md', displayPath: 'brief.md', taskFile: false } }
const task = (extra: Partial<TaskDto> = {}): TaskDto => ({ id: 't1', ...extra }) as TaskDto

describe('keepFieldFiles', () => {
  it('keeps the read’s map when a write result carries none', () => {
    expect(keepFieldFiles(task({ fieldFiles: FILES }), task()).fieldFiles).toBe(FILES)
  })
  it('takes the incoming map when there is one', () => {
    const next = task({ fieldFiles: {} })
    expect(keepFieldFiles(task({ fieldFiles: FILES }), next)).toBe(next)
  })
  it('never carries a map across tasks', () => {
    expect(keepFieldFiles(task({ fieldFiles: FILES }), task({ id: 't2' })).fieldFiles).toBeUndefined()
  })
})
