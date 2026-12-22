/** Runs each task after every previously enqueued one has settled. */
export type SerialQueue = <T>(task: () => Promise<T>) => Promise<T>

/**
 * Create an in-process mutex for asynchronous read-then-write workflows. Each
 * caller observes its own task's result; a failed task never blocks later ones.
 *
 * Create one queue per protected resource, at module scope. A task must not
 * enqueue onto its own queue and await it, which would deadlock.
 */
export function createSerialQueue(): SerialQueue {
  let tail: Promise<unknown> = Promise.resolve()

  return function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = tail.then(task, task)
    // Swallowing here only governs ordering; the caller still sees rejections.
    tail = run.catch(() => undefined)
    return run
  }
}
