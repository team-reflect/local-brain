import { sql, type Compilable } from 'kysely'
import { db, dbForDatabase } from '../../db/client'
import type { DatabaseIdentity } from '../../db/identity'
import { nowIso } from '../../db/time'
import { isValidEmail, normalizeEmail, normalizePhone, trimToNull } from '../../text/normalize'
import { recomputeRecencyUpdate } from '../relationships/recompute'
import { isPhoneShaped, listEmailOwnerIds, listPhoneOwnerIds, ownedByOther } from './handles'

/** Handles to retroactively match against unresolved `interaction_participants`. */
export interface RelinkParticipantsInput {
  emails?: readonly (string | null | undefined)[]
  phones?: readonly (string | null | undefined)[]
}

/** Planned SQL statements and counts for unresolved participant relinking. */
export interface PlannedParticipantRelink {
  statements: Compilable[]
  updatedRows: number
  mergedRows: number
}

interface NormalizedHandleEntry {
  kind: 'email' | 'phone'
  raw: string
  normalized: string
}

interface MatchedParticipantRow {
  id: string
  interactionId: string
  handle: string | null
  normalized: string
  rawHandle: string
  role: string
  isCanonical: boolean
}

const SQLITE_IN_CHUNK_SIZE = 400

function collectHandles(input: RelinkParticipantsInput): NormalizedHandleEntry[] {
  const entries: NormalizedHandleEntry[] = []
  const seen = new Set<string>()

  for (const rawEmail of input.emails ?? []) {
    const trimmed = trimToNull(rawEmail)
    const normalized = normalizeEmail(trimmed)
    if (!trimmed || !normalized || !isValidEmail(normalized)) continue
    const key = `email:${normalized}`
    if (seen.has(key)) continue
    seen.add(key)
    entries.push({ kind: 'email', raw: trimmed, normalized })
  }

  for (const rawPhone of input.phones ?? []) {
    const trimmed = trimToNull(rawPhone)
    const normalized = isPhoneShaped(trimmed) ? normalizePhone(trimmed) : null
    if (!trimmed || !normalized) continue
    const key = `phone:${normalized}`
    if (seen.has(key)) continue
    seen.add(key)
    entries.push({ kind: 'phone', raw: trimmed, normalized })
  }

  return entries
}

async function findAlreadyLinkedInteractions(
  readDb: ReturnType<typeof dbForDatabase>,
  personId: string,
  interactionIds: readonly string[],
): Promise<Set<string>> {
  const linked = new Set<string>()
  for (let start = 0; start < interactionIds.length; start += SQLITE_IN_CHUNK_SIZE) {
    const chunk = interactionIds.slice(start, start + SQLITE_IN_CHUNK_SIZE)
    const rows = await readDb
      .selectFrom('interactionParticipants')
      .select('interactionId')
      .where('personId', '=', personId)
      .where('interactionId', 'in', chunk)
      .execute()
    for (const row of rows) {
      linked.add(row.interactionId)
    }
  }
  return linked
}

function handleSlot(interactionId: string, normalizedHandle: string, role: string): string {
  return `${interactionId}\0${normalizedHandle}\0${role}`
}

/**
 * `(interaction, handle, role)` slots already held by a resolved participant. The
 * unique handle index allows one row per slot, so a legacy row for the same handle
 * cannot be rewritten to its canonical form there.
 */
async function findOccupiedHandleSlots(
  readDb: ReturnType<typeof dbForDatabase>,
  interactionIds: readonly string[],
  normalizedHandles: readonly string[],
): Promise<Set<string>> {
  const occupied = new Set<string>()
  for (let start = 0; start < interactionIds.length; start += SQLITE_IN_CHUNK_SIZE) {
    const rows = await readDb
      .selectFrom('interactionParticipants')
      .select(['interactionId', 'normalizedHandle', 'role'])
      .where('personId', 'is not', null)
      .where('interactionId', 'in', interactionIds.slice(start, start + SQLITE_IN_CHUNK_SIZE))
      .where('normalizedHandle', 'in', normalizedHandles)
      .execute()
    for (const row of rows) {
      if (row.normalizedHandle === null) continue
      occupied.add(handleSlot(row.interactionId, row.normalizedHandle, row.role ?? ''))
    }
  }
  return occupied
}

/**
 * Plan statements that retroactively link unresolved (`person_id IS NULL`)
 * `interaction_participants` rows matching a person's email or phone handles
 * and refresh `people.last_interaction_at` inside the caller's atomic batch.
 *
 * Mirrors the Rust CLI `relink_participants_for_handle` helper: skips handles
 * owned by another active person, guards every mutation with `person_id IS NULL`,
 * deduplicates multiple unresolved rows per interaction, and never steals rows
 * already linked to another person.
 */
export async function planUnresolvedParticipantRelink(
  personId: string,
  input: RelinkParticipantsInput,
  identity: DatabaseIdentity,
): Promise<PlannedParticipantRelink> {
  const handles = collectHandles(input)
  if (handles.length === 0) return { statements: [], updatedRows: 0, mergedRows: 0 }

  const readDb = dbForDatabase(identity)
  const matchedByRowId = new Map<string, MatchedParticipantRow>()

  const emailHandles = handles.filter((entry) => entry.kind === 'email')
  const phoneHandles = handles.filter((entry) => entry.kind === 'phone')

  for (const entry of emailHandles) {
    if (ownedByOther(await listEmailOwnerIds(readDb, entry.normalized), personId)) continue
    const rows = await readDb
      .selectFrom('interactionParticipants')
      .select(['id', 'interactionId', 'handle', 'normalizedHandle', 'role'])
      .where('personId', 'is', null)
      .where((eb) =>
        eb.or([
          eb('normalizedHandle', '=', entry.normalized),
          eb.and([
            eb('normalizedHandle', 'is', null),
            sql<boolean>`lower(trim(handle)) = ${entry.normalized}`,
          ]),
        ]),
      )
      .orderBy('interactionId')
      .orderBy('createdAt')
      .orderBy('id')
      .execute()
    for (const row of rows) {
      if (!matchedByRowId.has(row.id)) {
        matchedByRowId.set(row.id, {
          id: row.id,
          interactionId: row.interactionId,
          handle: row.handle,
          normalized: entry.normalized,
          rawHandle: entry.raw,
          role: row.role ?? '',
          isCanonical: row.normalizedHandle === entry.normalized,
        })
      }
    }
  }

  const ownedPhones: NormalizedHandleEntry[] = []
  for (const entry of phoneHandles) {
    if (ownedByOther(await listPhoneOwnerIds(readDb, entry.normalized), personId)) continue
    ownedPhones.push(entry)
  }

  if (ownedPhones.length > 0) {
    const phoneByNormalized = new Map(ownedPhones.map((entry) => [entry.normalized, entry]))
    const normalizedPhones = [...phoneByNormalized.keys()]

    // 1. Direct indexed match on already-normalized digit handles.
    const exactRows = await readDb
      .selectFrom('interactionParticipants')
      .select(['id', 'interactionId', 'handle', 'normalizedHandle', 'role'])
      .where('personId', 'is', null)
      .where('normalizedHandle', 'in', normalizedPhones)
      .orderBy('interactionId')
      .orderBy('createdAt')
      .orderBy('id')
      .execute()
    for (const row of exactRows) {
      const entry = row.normalizedHandle ? phoneByNormalized.get(row.normalizedHandle) : undefined
      if (!entry || matchedByRowId.has(row.id)) continue
      matchedByRowId.set(row.id, {
        id: row.id,
        interactionId: row.interactionId,
        handle: row.handle,
        normalized: entry.normalized,
        rawHandle: entry.raw,
        role: row.role ?? '',
        isCanonical: true,
      })
    }

    // 2. Fallback scan restricted to legacy non-digit formatted phone handles or
    //    rows whose normalized_handle is NULL (never transferring normalized
    //    unrelated phones or emails into JavaScript).
    const legacyRows = await readDb
      .selectFrom('interactionParticipants')
      .select(['id', 'interactionId', 'handle', 'normalizedHandle', 'role'])
      .where('personId', 'is', null)
      .where((eb) =>
        eb.or([
          eb.and([
            eb('normalizedHandle', 'is not', null),
            eb('normalizedHandle', 'not like', '%@%'),
            sql<boolean>`normalized_handle GLOB '*[^0-9]*'`,
          ]),
          eb.and([
            eb('normalizedHandle', 'is', null),
            eb('handle', 'is not', null),
            eb('handle', 'not like', '%@%'),
          ]),
        ]),
      )
      .orderBy('interactionId')
      .orderBy('createdAt')
      .orderBy('id')
      .execute()
    for (const row of legacyRows) {
      const candidate = row.normalizedHandle ?? row.handle
      if (!isPhoneShaped(candidate)) continue
      const normalized = normalizePhone(candidate)
      if (!normalized) continue
      const entry = phoneByNormalized.get(normalized)
      if (!entry || matchedByRowId.has(row.id)) continue
      matchedByRowId.set(row.id, {
        id: row.id,
        interactionId: row.interactionId,
        handle: row.handle,
        normalized: entry.normalized,
        rawHandle: entry.raw,
        role: row.role ?? '',
        isCanonical: false,
      })
    }
  }

  if (matchedByRowId.size === 0) return { statements: [], updatedRows: 0, mergedRows: 0 }

  const byInteraction = new Map<string, MatchedParticipantRow[]>()
  for (const row of matchedByRowId.values()) {
    const list = byInteraction.get(row.interactionId) ?? []
    list.push(row)
    byInteraction.set(row.interactionId, list)
  }

  const interactionIds = [...byInteraction.keys()]
  const alreadyLinked = await findAlreadyLinkedInteractions(readDb, personId, interactionIds)

  const occupiedSlots = await findOccupiedHandleSlots(
    readDb,
    interactionIds,
    handles.map((entry) => entry.normalized),
  )

  const statements: Compilable[] = []
  let updatedRows = 0
  let mergedRows = 0

  for (const [interactionId, rows] of byInteraction) {
    if (alreadyLinked.has(interactionId)) {
      for (const row of rows) {
        statements.push(
          db
            .deleteFrom('interactionParticipants')
            .where('id', '=', row.id)
            .where('personId', 'is', null),
        )
        mergedRows += 1
      }
      continue
    }

    // Prefer an already-canonical row as survivor so updating `normalizedHandle`
    // can never collide with a sibling canonical row on `idx_interaction_participants_handle_role`.
    const keepIndex = Math.max(
      0,
      rows.findIndex((row) => row.isCanonical),
    )
    const keep = rows[keepIndex]
    if (!keep) continue
    const duplicates = rows.filter((_, index) => index !== keepIndex)
    const nextHandle = trimToNull(keep.handle) ?? keep.rawHandle
    statements.push(
      db
        .updateTable('interactionParticipants')
        .set({
          personId,
          handle: nextHandle,
          ...(occupiedSlots.has(handleSlot(interactionId, keep.normalized, keep.role))
            ? {}
            : { normalizedHandle: keep.normalized }),
        })
        .where('id', '=', keep.id)
        .where('personId', 'is', null),
    )
    updatedRows += 1

    for (const dup of duplicates) {
      statements.push(
        db
          .deleteFrom('interactionParticipants')
          .where('id', '=', dup.id)
          .where('personId', 'is', null)
          .where((eb) =>
            eb.exists(
              db
                .selectFrom('interactionParticipants')
                .select('id')
                .where('id', '=', keep.id)
                .where('personId', '=', personId),
            ),
          ),
      )
      mergedRows += 1
    }
  }

  if (updatedRows > 0) {
    statements.push(recomputeRecencyUpdate(nowIso()).where('id', '=', personId))
  }

  return { statements, updatedRows, mergedRows }
}
