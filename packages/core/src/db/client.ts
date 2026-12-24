import { createDb } from '@local-brain/db'
import { toAppError } from '../errors'
import { getBridge } from '../ipc/bridge'
import { expectedDatabaseArgs, type DatabaseIdentity } from './identity'

async function invokeDbQuery(args: Record<string, unknown>): Promise<unknown> {
  try {
    return await getBridge().invoke('db_query', args)
  } catch (error) {
    throw toAppError(error)
  }
}

/**
 * The app-wide Kysely instance. Reads compile to `{ sql, params }` in TypeScript
 * and run through the Rust-owned SQLite connection via the `db_query` command.
 * Writes never execute through Kysely's driver — domain setters `.compile()`
 * their insert/update/delete and send the SQL to `db_execute`/`db_batch`, where
 * Rust owns the transaction (see `commands.ts` and the architecture rules in
 * docs/plans/02). The CamelCasePlugin maps camelCase identifiers to the
 * snake_case schema and back on result rows.
 */
export const db = createDb((sql, params) => invokeDbQuery({ sql, params }))

/** A read-only Kysely client whose every query is rejected after a brain switch. */
export function dbForDatabase(identity: DatabaseIdentity): ReturnType<typeof createDb> {
  return createDb((sql, params) =>
    invokeDbQuery({ sql, params, ...expectedDatabaseArgs(identity) }),
  )
}

/**
 * The read client for an operation that may be pinned: identity-guarded when a
 * brain was captured, otherwise the app-wide {@link db}.
 */
export function readDatabase(identity?: DatabaseIdentity): ReturnType<typeof createDb> {
  return identity ? dbForDatabase(identity) : db
}
