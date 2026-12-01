import type { DatabaseIdentity } from '../../db/identity'
import {
  createOrganizationProfileRecord,
  updateOrganizationProfileRecord,
} from '../../db/profile-records'
import { archiveRecord } from '../../db/records'
import type { NewOrganization, OrganizationPatch } from './validators'

export type { NewOrganization, OrganizationPatch } from './validators'

/** Create an organization and its profile chunks atomically, optionally pinned to a captured brain. */
export function createOrganization(
  input: NewOrganization,
  expectedIdentity?: DatabaseIdentity,
): Promise<string> {
  return createOrganizationProfileRecord(input, expectedIdentity)
}

/**
 * Update an organization; profile-field patches refresh search chunks atomically.
 * A supplied identity rejects stale work after a brain switch.
 */
export function updateOrganization(
  id: string,
  patch: OrganizationPatch,
  expectedIdentity?: DatabaseIdentity,
): Promise<number> {
  return updateOrganizationProfileRecord(id, patch, expectedIdentity)
}

/** Soft-delete: archive rather than remove, so links and history survive. */
export function archiveOrganization(
  id: string,
  expectedIdentity?: DatabaseIdentity,
): Promise<number> {
  return archiveRecord('organizations', id, expectedIdentity)
}
