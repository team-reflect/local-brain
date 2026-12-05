import { sql, type Compilable } from 'kysely'
import { db, dbForDatabase } from '../../db/client'
import { batch } from '../../db/commands'
import type { DatabaseIdentity } from '../../db/identity'
import { isValidEmail, normalizeEmail, normalizePhone, trimToNull } from '../../text/normalize'
import { recomputeRelationshipIntelligence } from '../relationships/recompute'

/** Handles to retroactively match against unresolved `interaction_participants`. */
export interface RelinkParticipantsInput {
  emails?: readonly (string | null | undefined)[]
  phones?: readonly (string | null | undefined)[]
}

/** Counts of unresolved participant rows linked or deduplicated. */
export interface RelinkParticipantsResult {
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
}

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
    const normalized = normalizePhone(trimmed)
    if (!trimmed || !normalized) continue
    const key = `phone:${normalized}`
    if (seen.has(key)) continue
    seen.add(key)
    entries.push({ kind: 'phone', raw: trimmed, normalized })
  }

  return entries
}

async function isEmailOwnedByOther(
  readDb: ReturnType<typeof dbForDatabase>,
  personId: string,
  normalizedEmail: string,
): Promise<boolean> {
  const directOwner = await readDb
    .selectFrom('people')
    .select('id')
    .where('archivedAt', 'is', null)
    .where('id', '!=', personId)
    .where(sql<boolean>`lower(trim(primary_email)) = ${normalizedEmail}`)
    .limit(1)
    .executeTakeFirst()
  if (directOwner) return true

  const secondaryOwner = await readDb
    .selectFrom('personEmails')
    .innerJoin('people', 'people.id', 'personEmails.personId')
    .select('personEmails.personId')
    .where('people.archivedAt', 'is', null)
    .where('personEmails.personId', '!=', personId)
    .where('personEmails.normalizedEmail', '=', normalizedEmail)
    .limit(1)
    .executeTakeFirst()
  return secondaryOwner !== undefined
}

async function isPhoneOwnedByOther(
  readDb: ReturnType<typeof dbForDatabase>,
  personId: string,
  normalizedPhone: string,
): Promise<boolean> {
  const secondaryOwner = await readDb
    .selectFrom('personPhones')
    .innerJoin('people', 'people.id', 'personPhones.personId')
    .select('personPhones.personId')
    .where('people.archivedAt', 'is', null)
    .where('personPhones.personId', '!=', personId)
    .where('personPhones.normalizedPhone', '=', normalizedPhone)
    .limit(1)
    .executeTakeFirst()
  if (secondaryOwner) return true

  const otherPrimaryPhones = await readDb
    .selectFrom('people')
    .select(['id', 'primaryPhone'])
    .where('archivedAt', 'is', null)
    .where('id', '!=', personId)
    .where('primaryPhone', 'is not', null)
    .execute()
  return otherPrimaryPhones.some((row) => normalizePhone(row.primaryPhone) === normalizedPhone)
}

/**
 * Retroactively link unresolved (`person_id IS NULL`) `interaction_participants`
 * rows matching a person's email or phone handles, then recompute
 * `people.last_interaction_at` when any rows were linked.
 *
 * Mirrors the Rust CLI `relink_participants_for_handle` helper: skips any
 * handle already owned by another active person, deduplicates multiple
 * unresolved rows for the same interaction, and never steals rows already
 * linked to another person.
 */
export async function relinkUnresolvedParticipantsForPerson(
  personId: string,
  input: RelinkParticipantsInput,
  identity: DatabaseIdentity,
): Promise<RelinkParticipantsResult> {
  const handles = collectHandles(input)
  if (handles.length === 0) return { updatedRows: 0, mergedRows: 0 }

  const readDb = dbForDatabase(identity)
  const matchedByRowId = new Map<string, MatchedParticipantRow>()

  const emailHandles = handles.filter((entry) => entry.kind === 'email')
  const phoneHandles = handles.filter((entry) => entry.kind === 'phone')

  for (const entry of emailHandles) {
    if (await isEmailOwnedByOther(readDb, personId, entry.normalized)) continue
    const rows = await readDb
      .selectFrom('interactionParticipants')
      .select(['id', 'interactionId', 'handle'])
      .where('personId', 'is', null)
      .where('normalizedHandle', '=', entry.normalized)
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
        })
      }
    }
  }

  const ownedPhones: NormalizedHandleEntry[] = []
  for (const entry of phoneHandles) {
    if (await isPhoneOwnedByOther(readDb, personId, entry.normalized)) continue
    ownedPhones.push(entry)
  }

  if (ownedPhones.length > 0) {
    const phoneByNormalized = new Map(ownedPhones.map((entry) => [entry.normalized, entry]))
    const candidateRows = await readDb
      .selectFrom('interactionParticipants')
      .select(['id', 'interactionId', 'handle', 'normalizedHandle'])
      .where('personId', 'is', null)
      .where('normalizedHandle', 'is not', null)
      .where('normalizedHandle', 'not like', '%@%')
      .orderBy('interactionId')
      .orderBy('createdAt')
      .orderBy('id')
      .execute()
    for (const row of candidateRows) {
      const normalized = normalizePhone(row.normalizedHandle)
      if (!normalized) continue
      const entry = phoneByNormalized.get(normalized)
      if (!entry || matchedByRowId.has(row.id)) continue
      matchedByRowId.set(row.id, {
        id: row.id,
        interactionId: row.interactionId,
        handle: row.handle,
        normalized: entry.normalized,
        rawHandle: entry.raw,
      })
    }
  }

  if (matchedByRowId.size === 0) return { updatedRows: 0, mergedRows: 0 }

  const byInteraction = new Map<string, MatchedParticipantRow[]>()
  for (const row of matchedByRowId.values()) {
    const list = byInteraction.get(row.interactionId) ?? []
    list.push(row)
    byInteraction.set(row.interactionId, list)
  }

  const interactionIds = [...byInteraction.keys()]
  const alreadyLinkedRows = await readDb
    .selectFrom('interactionParticipants')
    .select('interactionId')
    .where('personId', '=', personId)
    .where('interactionId', 'in', interactionIds)
    .execute()
  const alreadyLinked = new Set(alreadyLinkedRows.map((row) => row.interactionId))

  const statements: Compilable[] = []
  let updatedRows = 0
  let mergedRows = 0

  for (const [interactionId, rows] of byInteraction) {
    if (alreadyLinked.has(interactionId)) {
      for (const row of rows) {
        statements.push(db.deleteFrom('interactionParticipants').where('id', '=', row.id))
        mergedRows += 1
      }
      continue
    }

    const [keep, ...duplicates] = rows
    if (!keep) continue
    const nextHandle = trimToNull(keep.handle) ?? keep.rawHandle
    statements.push(
      db
        .updateTable('interactionParticipants')
        .set({
          personId,
          handle: nextHandle,
          normalizedHandle: keep.normalized,
        })
        .where('id', '=', keep.id),
    )
    updatedRows += 1

    for (const dup of duplicates) {
      statements.push(db.deleteFrom('interactionParticipants').where('id', '=', dup.id))
      mergedRows += 1
    }
  }

  if (statements.length > 0) {
    await batch(statements, identity)
  }
  if (updatedRows > 0) {
    await recomputeRelationshipIntelligence(personId, { databaseIdentity: identity })
  }

  return { updatedRows, mergedRows }
}
