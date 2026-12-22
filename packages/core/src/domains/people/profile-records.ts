import type { Compilable } from 'kysely'
import { db, dbForDatabase } from '../../db/client'
import { newId } from '../../db/id'
import type { DatabaseIdentity } from '../../db/identity'
import { nowIso } from '../../db/time'
import { contentChunkProjection } from '../../ingest/content-projection'
import { PERSON_PROFILE_COLUMNS, personProfileText } from '../../ingest/entity-profile'
import { planNewPersonHandles } from './handles'
import {
  validateNewPerson,
  validatePersonPatch,
  type NewPerson,
  type PersonPatch,
} from './validators'

/** A person insert compiled for a caller-owned atomic `batch(...)`. */
export interface PlannedPersonInsert {
  id: string
  /** The normalized values the insert statement writes. */
  clean: NewPerson
  statements: Compilable[]
}

/** True when a normalized patch touches a field in the profile search projection. */
export function changesPersonProfile(patch: PersonPatch): boolean {
  return PERSON_PROFILE_COLUMNS.some((column) => patch[column] !== undefined)
}

/**
 * Validate a new person and compile the insert, its primary email/phone handle
 * rows, and profile `content_chunks` statements for inclusion in an atomic `batch(...)`.
 */
export async function planPersonInsert(
  input: NewPerson,
  identity: DatabaseIdentity,
  id = newId(),
): Promise<PlannedPersonInsert> {
  const clean = validateNewPerson(input)
  const projection = await contentChunkProjection('person', id, personProfileText(clean), {
    databaseIdentity: identity,
    readExisting: false,
  })
  return {
    id,
    clean,
    statements: [
      db.insertInto('people').values({ ...clean, id }),
      ...(await planNewPersonHandles(id, clean, identity)),
      ...projection.statements,
    ],
  }
}

/**
 * Validate a person patch and compile the update + profile `content_chunks`
 * statements for inclusion in an atomic `batch(...)`. Returns `null` if a
 * profile patch targets a person that does not exist in `identity`; other
 * patches are planned without reading the row. Handle rows are the caller's to
 * sync: the self profile and a primary-handle patch follow different rules.
 */
export async function planPersonUpdate(
  id: string,
  patch: PersonPatch,
  identity: DatabaseIdentity,
): Promise<{ statements: Compilable[] } | null> {
  const clean = validatePersonPatch(patch)
  const updateStatement = db
    .updateTable('people')
    .set({ ...clean, updatedAt: nowIso() })
    .where('id', '=', id)

  if (!changesPersonProfile(clean)) return { statements: [updateStatement] }

  const existing = await dbForDatabase(identity)
    .selectFrom('people')
    .select(PERSON_PROFILE_COLUMNS)
    .where('id', '=', id)
    .executeTakeFirst()
  if (!existing) return null

  const projection = await contentChunkProjection(
    'person',
    id,
    personProfileText(existing, clean),
    { databaseIdentity: identity },
  )
  return { statements: [updateStatement, ...projection.statements] }
}
