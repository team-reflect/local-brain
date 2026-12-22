import {
  activeDatabaseIdentity,
  databaseIdentitiesEqual,
  type DatabaseIdentity,
} from '@local-brain/core'

/**
 * Whether `expected` is still the open brain (same path and connection
 * generation). Returns `false` when the active identity cannot be read, so
 * callers drop the result instead of applying it to an unknown brain.
 */
export async function isDatabaseIdentityActive(expected: DatabaseIdentity): Promise<boolean> {
  try {
    return databaseIdentitiesEqual(expected, await activeDatabaseIdentity())
  } catch {
    return false
  }
}
