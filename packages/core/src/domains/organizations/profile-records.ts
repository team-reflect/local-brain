import type { Compilable } from 'kysely'
import { db } from '../../db/client'
import { newId } from '../../db/id'
import type { DatabaseIdentity } from '../../db/identity'
import { contentChunkProjection } from '../../ingest/content-projection'
import { organizationProfileText } from '../../ingest/entity-profile'
import { validateNewOrganization, type NewOrganization } from './validators'

/** An organization insert compiled for a caller-owned atomic `batch(...)`. */
export interface PlannedOrganizationInsert {
  id: string
  /** The normalized values the insert statement writes. */
  clean: NewOrganization
  statements: Compilable[]
}

/**
 * Validate a new organization and compile the insert + profile `content_chunks`
 * statements for inclusion in an atomic `batch(...)`.
 */
export async function planOrganizationInsert(
  input: NewOrganization,
  identity: DatabaseIdentity,
  id = newId(),
): Promise<PlannedOrganizationInsert> {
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
