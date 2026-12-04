import { db } from '../../db/client'
import { execute } from '../../db/commands'
import type { DatabaseIdentity } from '../../db/identity'
import { isAppError } from '../../errors'
import { recomputeRelationshipIntelligence } from '../relationships/recompute'
import { getSettingRaw } from '../settings/getters'
import { setSetting } from '../settings/setters'

/**
 * Persisted retry queue for people whose relationship intelligence still needs
 * recomputation after a partially failed calendar archive pass. Only populated
 * when a recompute fails; cleared once drained.
 */
export const ARCHIVE_PENDING_RECOMPUTE_KEY = 'calendar.archivePendingRecompute.v1'

export function parsePendingRecomputePersonIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const ids: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (trimmed.length > 0 && !seen.has(trimmed)) {
      seen.add(trimmed)
      ids.push(trimmed)
    }
  }
  return ids
}

export async function readPendingRecomputePersonIds(
  identity: DatabaseIdentity,
): Promise<string[]> {
  const raw = await getSettingRaw(ARCHIVE_PENDING_RECOMPUTE_KEY, identity)
  return parsePendingRecomputePersonIds(raw)
}

export async function writePendingRecomputePersonIds(
  personIds: readonly string[],
  identity: DatabaseIdentity,
): Promise<void> {
  if (personIds.length === 0) {
    await execute(
      db.deleteFrom('settings').where('key', '=', ARCHIVE_PENDING_RECOMPUTE_KEY),
      identity,
    )
    return
  }
  await setSetting(ARCHIVE_PENDING_RECOMPUTE_KEY, [...new Set(personIds)], identity)
}

/**
 * Recompute relationship intelligence for all `personIds` (union of any
 * previously pending IDs and newly touched IDs). Any IDs whose recomputation
 * fails are persisted under {@link ARCHIVE_PENDING_RECOMPUTE_KEY} so the next
 * archive pass can retry them independently of event deduplication.
 */
export async function drainPendingRelationshipRecomputes(
  personIds: ReadonlySet<string>,
  hadPersistedPending: boolean,
  identity: DatabaseIdentity,
  asOf: string,
  onRelationshipsRecomputed?: (count: number) => void,
): Promise<number> {
  const remaining = new Set(personIds)
  let recomputedCount = 0
  let hasError = false
  let firstError: unknown

  try {
    for (const personId of personIds) {
      try {
        await recomputeRelationshipIntelligence(personId, { databaseIdentity: identity, asOf })
        remaining.delete(personId)
        recomputedCount += 1
      } catch (error) {
        if (isAppError(error) && error.kind === 'stale') {
          throw error
        }
        if (!hasError) {
          hasError = true
          firstError = error
        }
      }
    }

    if (remaining.size > 0) {
      try {
        await writePendingRecomputePersonIds([...remaining], identity)
      } catch {
        // Best-effort persistence; preserve the original recompute failure.
      }
    } else if (hadPersistedPending) {
      await writePendingRecomputePersonIds([], identity)
    }

    if (hasError) {
      throw firstError
    }
    return recomputedCount
  } finally {
    if (recomputedCount > 0) {
      onRelationshipsRecomputed?.(recomputedCount)
    }
  }
}
