/** A read bounded by a deadline: the read goes on in the background and fills its caches. */

export const MISSED = Symbol('missed')

/** `work`'s value, or {@link MISSED} when it has not settled within `ms` (the work itself goes on). */
export function within<T>(work: Promise<T>, ms: number): Promise<T | typeof MISSED> {
  if (ms <= 0) {
    work.catch(() => undefined)
    return Promise.resolve(MISSED)
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(MISSED), ms)
    timer.unref?.()
    work.then(value => { clearTimeout(timer); resolve(value) }, error => { clearTimeout(timer); reject(error) })
  })
}
