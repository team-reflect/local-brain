import { db, dbForDatabase } from '../../db/client'
import { batch } from '../../db/commands'
import { activeDatabaseIdentity, type DatabaseIdentity } from '../../db/identity'
import { archiveRecord, updateRecord } from '../../db/records'
import { nowIso } from '../../db/time'
import { contentChunkProjection } from '../../ingest/content-projection'
import { ORGANIZATION_PROFILE_COLUMNS, organizationProfileText } from '../../ingest/entity-profile'
import { planOrganizationInsert } from './profile-records'
import {
  validateNewOrganization,
  validateOrganizationPatch,
  type NewOrganization,
  type OrganizationPatch,
} from './validators'

export type { NewOrganization, OrganizationPatch } from './validators'

/** Create an organization and its profile chunks atomically, optionally pinned to a captured brain. */
export async function createOrganization(
  input: NewOrganization,
  expectedIdentity?: DatabaseIdentity,
): Promise<string> {
  // Validate before the identity read so bad input fails without any IPC. The
  // plan validates again; `normalizeDomain` is not idempotent, so both count.
  const values = validateNewOrganization(input)
  const identity = expectedIdentity ?? (await activeDatabaseIdentity())
  const planned = await planOrganizationInsert(values, identity)
  await batch(planned.statements, identity)
  return planned.id
}

/**
 * Update an organization; profile-field patches refresh search chunks atomically.
 * A supplied identity rejects stale work after a brain switch.
 */
export async function updateOrganization(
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

/** Soft-delete: archive rather than remove, so links and history survive. */
export function archiveOrganization(
  id: string,
  expectedIdentity?: DatabaseIdentity,
): Promise<number> {
  return archiveRecord('organizations', id, expectedIdentity)
}
