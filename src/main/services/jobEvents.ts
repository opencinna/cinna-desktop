/**
 * A deleted Job brought back (`jobService.restore`). A listener registry rather
 * than an import, so `jobService` does not pull `jobScheduleService` and its
 * graph into everything that loads it; the schedule service subscribes as it
 * loads, which the scheduler and the schedule IPC both make happen at startup.
 */
/** The scope the restore ran in: the profile that owns the Job, the settings it reads. */
export interface JobRestoredScope { profileUserId: string; settingsUserId: string }
type JobRestoredListener = (scope: JobRestoredScope, jobId: string) => void
const listeners = new Set<JobRestoredListener>()

export function onJobRestored(listener: JobRestoredListener): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function emitJobRestored(scope: JobRestoredScope, jobId: string): void {
  for (const listener of listeners) listener(scope, jobId)
}
