import { assertActiveDatabaseIdentity, type DatabaseIdentity } from '../../db/identity'

/**
 * Run a Chat tool read against the brain its turn started in: check before
 * reading, and again before the result can reach the model. Unpinned when no
 * identity is given.
 */
export async function guardedRead<T>(
  identity: DatabaseIdentity | undefined,
  read: () => Promise<T>,
): Promise<T> {
  if (identity) await assertActiveDatabaseIdentity(identity)
  const result = await read()
  if (identity) await assertActiveDatabaseIdentity(identity)
  return result
}
