import type { Compilable } from 'kysely'
import { dbForDatabase } from '../../db/client'
import { batch } from '../../db/commands'
import { activeDatabaseIdentity, type DatabaseIdentity } from '../../db/identity'
import { archiveRecord, updateRecord } from '../../db/records'
import { changesPersonProfile, planPersonInsert, planPersonUpdate } from './profile-records'
import { planUnresolvedParticipantRelink } from './relink-participants'
import {
  validateNewPerson,
  validatePersonPatch,
  type NewPerson,
  type PersonPatch,
} from './validators'

export type { NewPerson, PersonPatch } from './validators'

/** Statements linking unresolved participants to the primary handles just written, if any. */
async function primaryHandleRelinkStatements(
  personId: string,
  { primaryEmail, primaryPhone }: Pick<PersonPatch, 'primaryEmail' | 'primaryPhone'>,
  identity: DatabaseIdentity,
): Promise<Compilable[]> {
  if (!primaryEmail && !primaryPhone) return []
  const relink = await planUnresolvedParticipantRelink(
    personId,
    { emails: [primaryEmail], phones: [primaryPhone] },
    identity,
  )
  return relink.statements
}

/** Create a person and its profile chunks atomically, optionally pinned to a captured brain. */
export async function createPerson(
  input: NewPerson,
  expectedIdentity?: DatabaseIdentity,
): Promise<string> {
  // Validate before the identity read so bad input fails without any IPC.
  const values = validateNewPerson(input)
  const identity = expectedIdentity ?? (await activeDatabaseIdentity())
  const planned = await planPersonInsert(values, identity)
  const relink = await primaryHandleRelinkStatements(planned.id, planned.clean, identity)
  await batch([...planned.statements, ...relink], identity)
  return planned.id
}

/**
 * Update a person; profile-field patches refresh its search chunks atomically
 * and handle patches relink unresolved participants in the same transaction.
 * A supplied identity rejects stale work after a brain switch.
 */
export async function updatePerson(
  id: string,
  patch: PersonPatch,
  expectedIdentity?: DatabaseIdentity,
): Promise<number> {
  const clean = validatePersonPatch(patch)
  const changesProfile = changesPersonProfile(clean)
  if (!changesProfile && !clean.primaryEmail && !clean.primaryPhone) {
    return updateRecord('people', id, clean, expectedIdentity)
  }

  const identity = expectedIdentity ?? (await activeDatabaseIdentity())
  if (!changesProfile) {
    // `planPersonUpdate` only reads the row for profile patches, and a missing
    // person must not reach the participant relink.
    const existing = await dbForDatabase(identity)
      .selectFrom('people')
      .select('id')
      .where('id', '=', id)
      .executeTakeFirst()
    if (!existing) return 0
  }

  const planned = await planPersonUpdate(id, clean, identity)
  if (!planned) return 0
  const relink = await primaryHandleRelinkStatements(id, clean, identity)
  const [affected] = await batch([...planned.statements, ...relink], identity)
  return affected ?? 0
}

/** Soft-delete: archive rather than remove, so links and history survive. */
export function archivePerson(
  id: string,
  expectedIdentity?: DatabaseIdentity,
): Promise<number> {
  return archiveRecord('people', id, expectedIdentity)
}
