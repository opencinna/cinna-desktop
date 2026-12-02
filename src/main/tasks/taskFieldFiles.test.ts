import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { TaskDto } from '../../shared/tasks'
import { createTaskFieldFileResolver } from './taskFieldFiles'

const USER = 'profile-1'
const OTHER_USER = 'profile-2'

let root: string
let assigneeDir: string
let ownerDir: string
let outsideDir: string
let handovers: { userId: string; handoverId: string; agentId: string; folderPath: string }[]

function write(path: string, body = 'x'): string {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, body)
  return path
}

function task(fields: Record<string, unknown>, extra: Partial<TaskDto> = {}): TaskDto {
  return {
    id: 't1',
    assignee: { kind: 'agent', agentId: 'assignee', name: 'Assignee' },
    customFields: fields,
    file: null,
    ...extra
  } as unknown as TaskDto
}

const resolve = () =>
  createTaskFieldFileResolver({
    locateAgentDir: (id) => (id === 'assignee' ? assigneeDir : id === 'owner' ? ownerDir : null),
    handoversById: (userId, handoverId) =>
      handovers.filter((row) => row.userId === userId && row.handoverId === handoverId),
    home: () => root
  })

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'cinna-field-files-')))
  assigneeDir = join(root, 'assignee')
  ownerDir = join(root, 'owner')
  outsideDir = join(root, 'elsewhere')
  for (const dir of [assigneeDir, ownerDir, outsideDir]) mkdirSync(dir, { recursive: true })
  handovers = []
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('task field files', () => {
  it('links a file inside the assignee folder, absolute or relative', async () => {
    const notes = write(join(assigneeDir, 'docs', 'notes.md'))
    const out = await resolve()(USER, task({ notes, rel: 'docs/notes.md', home: '~/assignee/docs/notes.md' }))
    expect(out.notes).toEqual({ value: notes, agentId: 'assignee', path: notes, displayPath: 'docs/notes.md', taskFile: false })
    expect(out.rel).toEqual({ value: 'docs/notes.md', agentId: 'assignee', path: notes, displayPath: 'docs/notes.md', taskFile: false })
    expect(out.home?.path).toBe(notes)
  })

  it('gives a credentials file the folder-relative path the credential rule reads', async () => {
    const secret = write(join(assigneeDir, 'credentials', 'token.json'))
    const out = await resolve()(USER, task({ secret }))
    expect(out.secret?.displayPath).toBe('credentials/token.json')
  })

  it('leaves a directory, a missing file, an outside file and non-strings as text', async () => {
    write(join(outsideDir, 'secret.md'))
    const out = await resolve()(
      USER,
      task({
        dir: join(assigneeDir),
        missing: join(assigneeDir, 'nope.md'),
        outside: join(outsideDir, 'secret.md'),
        escape: '../elsewhere/secret.md',
        count: 3,
        multi: `${join(assigneeDir, 'a')}\nb`
      })
    )
    expect(out).toEqual({})
  })

  it('links a handover file in another agent folder through the agent that owns it', async () => {
    const brief = write(join(ownerDir, '.cinna', 'handovers', 'h-1', 'brief.md'))
    handovers.push({ userId: USER, handoverId: 'h-1', agentId: 'owner', folderPath: join(ownerDir, '.cinna', 'handovers', 'h-1') })
    const out = await resolve()(USER, task({ handover_file: brief }))
    expect(out.handover_file).toEqual({ value: brief, agentId: 'owner', path: brief, displayPath: '.cinna/handovers/h-1/brief.md', taskFile: false })
  })

  it('does not link through a handover row of another profile', async () => {
    const brief = write(join(ownerDir, '.cinna', 'handovers', 'h-1', 'brief.md'))
    handovers.push({ userId: OTHER_USER, handoverId: 'h-1', agentId: 'owner', folderPath: join(ownerDir, '.cinna', 'handovers', 'h-1') })
    expect(await resolve()(USER, task({ handover_file: brief }))).toEqual({})
  })

  it('does not link a handover path whose row agent folder does not hold it', async () => {
    const brief = write(join(outsideDir, '.cinna', 'handovers', 'h-1', 'brief.md'))
    handovers.push({ userId: USER, handoverId: 'h-1', agentId: 'owner', folderPath: join(outsideDir, '.cinna', 'handovers', 'h-1') })
    expect(await resolve()(USER, task({ handover_file: brief }))).toEqual({})
  })

  it('marks the task file, inside the folder or outside every folder', async () => {
    const inside = write(join(assigneeDir, '.cinna', 'tasks', 't1.md'))
    const out = await resolve()(USER, task({ file: inside }, { file: { path: inside, readOnlyFields: [], blockedBy: [] } }))
    expect(out.file).toEqual({ value: inside, agentId: 'assignee', path: inside, displayPath: '.cinna/tasks/t1.md', taskFile: true })

    const outside = write(join(outsideDir, 't2.md'))
    const out2 = await resolve()(
      USER,
      task({ file: outside }, { assignee: { kind: 'model', agentId: null, name: null }, file: { path: outside, readOnlyFields: [], blockedBy: [] } })
    )
    expect(out2.file).toEqual({ value: outside, agentId: '', path: outside, displayPath: outside, taskFile: true })
  })

  it('skips relative values when the assignee has no folder', async () => {
    write(join(assigneeDir, 'notes.md'))
    const out = await resolve()(USER, task({ rel: 'notes.md' }, { assignee: { kind: 'agent', agentId: 'vaulted', name: 'V' } }))
    expect(out).toEqual({})
  })
})
