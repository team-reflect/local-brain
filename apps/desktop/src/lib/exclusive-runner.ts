/**
 * Create an independent process-wide mutex: each `fn` starts only after every
 * previously queued one has settled. A failure never breaks the chain, and each
 * caller observes only its own `fn`'s result. Separate runners do not wait on
 * each other.
 */
export function createExclusiveRunner(): <T>(fn: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve()
  return (fn) => {
    const run = tail.then(fn, fn)
    // Keep the chain progressing however `fn` settles; the swallow only governs
    // queue ordering, never what the caller sees.
    tail = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }
}
