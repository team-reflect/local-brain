import type { Compilable } from 'kysely'
import {
  validateNewOrganization,
  validateOrganizationPatch,
  type NewOrganization,
  type OrganizationPatch,
} from '../domains/organizations/validators'
import {
  validateNewPerson,
  validatePersonPatch,
  type NewPerson,
  type PersonPatch,
} from '../domains/people/validators'
import { planNewPersonHandles, planPrimaryHandleChanges } from '../domains/people/handles'
import { planUnresolvedParticipantRelink } from '../domains/people/relink-participants'
import { contentChunkProjection } from '../ingest/content-projection'
import {
  ORGANIZATION_PROFILE_COLUMNS,
  PERSON_PROFILE_COLUMNS,
  organizationProfileText,
  personProfileText,
} from '../ingest/entity-profile'
import { db, dbForDatabase } from './client'
import { batch } from './commands'
import { newId } from './id'
import { activeDatabaseIdentity, type DatabaseIdentity } from './identity'
import { updateRecord } from './records'
import { nowIso } from './time'

export interface PlannedProfileInsert<T> {
  id: string
  clean: T
  statements: Compilable[]
}

/**
 * Validate a new person and compile the insert, its primary email/phone handle
 * rows, and profile `content_chunks` statements for inclusion in an atomic `batch(...)`.
 */
export async function planPersonInsert(
  input: NewPerson,
  identity: DatabaseIdentity,
  id = newId(),
): Promise<PlannedProfileInsert<NewPerson>> {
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
 * Validate a new organization and compile the insert + profile `content_chunks`
 * statements for inclusion in an atomic `batch(...)`.
 */
export async function planOrganizationInsert(
  input: NewOrganization,
  identity: DatabaseIdentity,
  id = newId(),
): Promise<PlannedProfileInsert<NewOrganization>> {
  const clean = validateNewOrganization(input)
  const projection = await contentChunkProjection(
    'organization',
    id,
    organizationProfileText(clean),
    {
      databaseIdentity: identity,
      readExisting: false,
    },
  )
  return {
    id,
    clean,
    statements: [
      db.insertInto('organizations').values({ ...clean, id }),
      ...projection.statements,
    ],
  }
}

/** Create a person and its profile chunks atomically in one captured brain. */
export async function createPersonProfileRecord(
  input: NewPerson,
  expectedIdentity?: DatabaseIdentity,
): Promise<string> {
  const clean = validateNewPerson(input)
  const identity = expectedIdentity ?? (await activeDatabaseIdentity())
  const planned = await planPersonInsert(clean, identity)
  const relink =
    planned.clean.primaryEmail || planned.clean.primaryPhone
      ? await planUnresolvedParticipantRelink(
          planned.id,
          { emails: [planned.clean.primaryEmail], phones: [planned.clean.primaryPhone] },
          identity,
        )
      : null
  await batch([...planned.statements, ...(relink?.statements ?? [])], identity)
  return planned.id
}

/** Create an organization and its profile chunks atomically in one captured brain. */
export async function createOrganizationProfileRecord(
  input: NewOrganization,
  expectedIdentity?: DatabaseIdentity,
): Promise<string> {
  const clean = validateNewOrganization(input)
  const identity = expectedIdentity ?? (await activeDatabaseIdentity())
  const planned = await planOrganizationInsert(clean, identity)
  await batch(planned.statements, identity)
  return planned.id
}

export interface PlannedProfileUpdate<T> {
  clean: T
  statements: Compilable[]
}

/**
 * Validate a person patch and compile the update + profile `content_chunks`
 * statements for inclusion in an atomic `batch(...)`. Returns `null` if the
 * person does not exist in `identity`. Handle rows are the caller's to sync:
 * the self profile and a primary-handle patch follow different rules.
 */
export async function planPersonUpdate(
  id: string,
  patch: PersonPatch,
  identity: DatabaseIdentity,
): Promise<PlannedProfileUpdate<PersonPatch> | null> {
  const clean = validatePersonPatch(patch)
  const changesProfile = PERSON_PROFILE_COLUMNS.some((column) => clean[column] !== undefined)
  const updateStatement = db
    .updateTable('people')
    .set({ ...clean, updatedAt: nowIso() })
    .where('id', '=', id)

  if (!changesProfile) {
    return { clean, statements: [updateStatement] }
  }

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
  return {
    clean,
    statements: [updateStatement, ...projection.statements],
  }
}

/**
 * Update a person; profile-field patches refresh search chunks and primary
 * email/phone patches sync their handle rows atomically in the captured brain.
 * Non-profile edits skip the chunk projection.
 */
export async function updatePersonProfileRecord(
  id: string,
  patch: PersonPatch,
  expectedIdentity?: DatabaseIdentity,
): Promise<number> {
  const clean = validatePersonPatch(patch)
  const changesProfile = PERSON_PROFILE_COLUMNS.some((column) => clean[column] !== undefined)
  const changesHandles = clean.primaryEmail !== undefined || clean.primaryPhone !== undefined
  if (!changesProfile && !changesHandles) {
    return updateRecord('people', id, clean, expectedIdentity)
  }

  const identity = expectedIdentity ?? (await activeDatabaseIdentity())
  const planned = await planPersonUpdate(id, clean, identity)
  if (!planned) return 0
  if (!changesHandles) {
    const [affected] = await batch(planned.statements, identity)
    return affected ?? 0
  }

  const previous = await dbForDatabase(identity)
    .selectFrom('people')
    .select(['primaryEmail', 'primaryPhone'])
    .where('id', '=', id)
    .executeTakeFirst()
  if (!previous) return 0

  const handles = await planPrimaryHandleChanges(id, previous, clean, identity)
  const relink = await planUnresolvedParticipantRelink(
    id,
    { emails: [clean.primaryEmail], phones: [clean.primaryPhone] },
    identity,
  )
  const [affected] = await batch(
    [...planned.statements, ...handles, ...relink.statements],
    identity,
  )
  return affected ?? 0
}

/**
 * Update an organization; profile-field patches refresh search chunks atomically
 * in the captured brain. Non-profile edits skip the chunk projection.
 */
export async function updateOrganizationProfileRecord(
  id: string,
  patch: OrganizationPatch,
  expectedIdentity?: DatabaseIdentity,
): Promise<number> {
  const clean = validateOrganizationPatch(patch)
  const changesProfile = ORGANIZATION_PROFILE_COLUMNS.some(
    (column) => clean[column] !== undefined,
  )
  if (!changesProfile) return updateRecord('organizations', id, clean, expectedIdentity)

  const identity = expectedIdentity ?? (await activeDatabaseIdentity())
  const existing = await dbForDatabase(identity)
    .selectFrom('organizations')
    .select(ORGANIZATION_PROFILE_COLUMNS)
    .where('id', '=', id)
    .executeTakeFirst()
  if (!existing) return 0

  const projection = await contentChunkProjection(
    'organization',
    id,
    organizationProfileText(existing, clean),
    { databaseIdentity: identity },
  )
  const [affected] = await batch(
    [
      db
        .updateTable('organizations')
        .set({ ...clean, updatedAt: nowIso() })
        .where('id', '=', id),
      ...projection.statements,
    ],
    identity,
  )
  return affected ?? 0
}
