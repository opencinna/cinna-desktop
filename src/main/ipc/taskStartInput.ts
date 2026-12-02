import { TaskError } from '../errors'
import { TASK_START_ATTACHMENTS_MAX, TASK_START_MESSAGE_MAX, type TaskStartInput } from '../../shared/tasks'

/**
 * The task page composer's addition to a start (`task:start`, and Run next for
 * a named task), rebuilt field by field. A blank message is no message; an
 * empty file or note list is none. Anything else malformed is refused with a
 * sentence the composer shows. Its own module, beside `task.ipc.ts`'s
 * payload parsers, because `taskDispatch.ipc.ts` takes it too.
 */
export function parseTaskStartInput(payload: unknown): TaskStartInput {
  if (payload === undefined || payload === null) return {}
  const refuse = (reason: string): never => { throw new TaskError('invalid_input', reason) }
  if (typeof payload !== 'object' || Array.isArray(payload)) refuse('The message to start this task with is not valid.')
  const raw = payload as Record<string, unknown>
  const input: TaskStartInput = {}
  if (raw.message !== undefined && raw.message !== null) {
    if (typeof raw.message !== 'string') refuse('The message to start this task with must be text.')
    const message = raw.message as string
    if (message.length > TASK_START_MESSAGE_MAX) refuse('The message is too long to start this task with.')
    if (message.trim()) input.message = message
  }
  if (raw.files !== undefined && raw.files !== null) {
    const files = raw.files as { scope?: unknown; paths?: unknown }
    if (typeof files !== 'object' || (files.scope !== 'cinna' && files.scope !== 'local') || !Array.isArray(files.paths) ||
      files.paths.some((path) => typeof path !== 'string' || !path)) {
      refuse('The files to start this task with are not valid.')
    }
    const paths = files.paths as string[]
    if (paths.length > TASK_START_ATTACHMENTS_MAX) refuse(`A task starts with at most ${TASK_START_ATTACHMENTS_MAX} files.`)
    if (paths.length > 0) input.files = { scope: files.scope as 'cinna' | 'local', paths: [...paths] }
  }
  if (raw.noteIds !== undefined && raw.noteIds !== null) {
    if (!Array.isArray(raw.noteIds) || raw.noteIds.some((id) => typeof id !== 'string' || !id)) {
      refuse('The notes to start this task with are not valid.')
    }
    const noteIds = raw.noteIds as string[]
    if (noteIds.length > TASK_START_ATTACHMENTS_MAX) refuse(`A task starts with at most ${TASK_START_ATTACHMENTS_MAX} notes.`)
    if (noteIds.length > 0) input.noteIds = [...noteIds]
  }
  return input
}
