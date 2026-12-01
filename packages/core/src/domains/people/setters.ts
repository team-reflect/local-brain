import type { DatabaseIdentity } from '../../db/identity'
import {
  createPersonProfileRecord,
  updatePersonProfileRecord,
} from '../../db/profile-records'
import { archiveRecord } from '../../db/records'
import type { NewPerson, PersonPatch } from './validators'

export type { NewPerson, PersonPatch } from './validators'

/** Create a person and its profile chunks atomically, optionally pinned to a captured brain. */
export function createPerson(
  input: NewPerson,
  expectedIdentity?: DatabaseIdentity,
): Promise<string> {
  return createPersonProfileRecord(input, expectedIdentity)
}

/**
 * Update a person; profile-field patches refresh its search chunks atomically.
 * A supplied identity rejects stale work after a brain switch.
 */
export function updatePerson(
  id: string,
  patch: PersonPatch,
  expectedIdentity?: DatabaseIdentity,
): Promise<number> {
  return updatePersonProfileRecord(id, patch, expectedIdentity)
}

/** Soft-delete: archive rather than remove, so links and history survive. */
export function archivePerson(
  id: string,
  expectedIdentity?: DatabaseIdentity,
): Promise<number> {
  return archiveRecord('people', id, expectedIdentity)
}
