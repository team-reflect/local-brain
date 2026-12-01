import type { Compilable } from 'kysely'
import { db } from '../../db/client'
import { execute } from '../../db/commands'
import type { DatabaseIdentity } from '../../db/identity'
import { nowIso } from '../../db/time'

/** Build a single atomic settings upsert statement for `execute()` or `batch()`. */
export function setSettingQuery(
  key: string,
  value: unknown,
  updatedAt = nowIso(),
): Compilable {
  const valueJson = JSON.stringify(value ?? null)
  return db
    .insertInto('settings')
    .values({ key, valueJson, updatedAt })
    .onConflict((oc) => oc.column('key').doUpdateSet({ valueJson, updatedAt }))
}

/**
 * Upsert a settings key. The value is JSON-encoded into `value_json`. SQLite
 * `ON CONFLICT` keeps this a single atomic write. Pass `identity` when the
 * setting belongs to a longer asynchronous workflow; the native boundary then
 * rejects the write if another brain became active meanwhile.
 */
export async function setSetting(
  key: string,
  value: unknown,
  identity?: DatabaseIdentity,
): Promise<void> {
  await execute(setSettingQuery(key, value), identity)
}

export async function deleteSetting(key: string): Promise<number> {
  return execute(db.deleteFrom('settings').where('key', '=', key))
}
