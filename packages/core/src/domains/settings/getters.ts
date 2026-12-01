import type { ZodType } from 'zod'
import { db, dbForDatabase } from '../../db/client'
import type { DatabaseIdentity } from '../../db/identity'

/**
 * The `settings` table is a typed key/value store: `value_json` holds a JSON
 * document per key. Product policy (model boundary, storage path)
 * reads/writes through these helpers and the typed accessors in `model.ts`.
 * Provider *secrets* never live here — those belong in the OS keychain (Plan 08).
 */

export async function getSettingRaw(
  key: string,
  identity?: DatabaseIdentity,
): Promise<unknown> {
  const readDb = identity ? dbForDatabase(identity) : db
  const row = await readDb
    .selectFrom('settings')
    .select('valueJson')
    .where('key', '=', key)
    .executeTakeFirst()
  if (!row) return undefined
  try {
    return JSON.parse(row.valueJson) as unknown
  } catch {
    return undefined
  }
}

export async function getSetting<T>(
  key: string,
  fallback: T,
  identity?: DatabaseIdentity,
): Promise<T> {
  const value = await getSettingRaw(key, identity)
  return value === undefined ? fallback : (value as T)
}

/** Read a settings key and validate its JSON value with Zod, falling back on missing/invalid data. */
export async function getValidatedSetting<T>(
  key: string,
  schema: ZodType<T, unknown>,
  fallback: T,
  identity?: DatabaseIdentity,
): Promise<T> {
  const raw = await getSettingRaw(key, identity)
  if (raw === undefined) return fallback
  const parsed = schema.safeParse(raw)
  return parsed.success ? parsed.data : fallback
}

export interface SettingEntry {
  key: string
  value: unknown
}

export async function listSettings(): Promise<SettingEntry[]> {
  const rows = await db
    .selectFrom('settings')
    .select(['key', 'valueJson'])
    .orderBy('key', 'asc')
    .execute()
  return rows.map((row) => {
    let value: unknown
    try {
      value = JSON.parse(row.valueJson)
    } catch {
      value = null
    }
    return { key: row.key, value }
  })
}
