import { db, dbForDatabase } from '../db/client'
import type { DatabaseIdentity } from '../db/identity'
import { squish } from '../text/normalize'
import type { LinkEntityType, LinkSource } from './source-links'

/**
 * Store-facing helpers for {@link applyExtraction}: the pre-apply reads it needs
 * to merge deterministically (source chunks, prior affiliations/tasks/memory
 * claims). The source-record ↔ entity join topology (loading existing links and
 * building the link inserts) lives in {@link ./source-links}, shared with
 * ingestion; this file re-exports it so apply callers have one import.
 */

export {
  loadSourceLinks,
  sourceLinkStatement,
  type SourceLinks,
  type LinkEntityType,
} from './source-links'

/** The source record an extraction result is being applied to. */
export type ApplySource = LinkSource

/** A typed entity the model resolved to an existing-or-new row. */
export type EntityType = LinkEntityType

export interface Resolved {
  type: EntityType
  id: string
}

/** Map a source record's chunk indexes to chunk ids, for resolving evidence refs. */
export async function loadChunkMap(
  source: ApplySource,
  databaseIdentity?: DatabaseIdentity,
): Promise<Map<number, string>> {
  const rows = await (databaseIdentity ? dbForDatabase(databaseIdentity) : db)
    .selectFrom('contentChunks')
    .select(['chunkIndex', 'id'])
    .where('recordType', '=', source.recordType)
    .where('recordId', '=', source.recordId)
    .execute()
  return new Map(rows.map((row) => [row.chunkIndex, row.id]))
}

/** One stored affiliation, as far as merging an extracted one needs to know. */
export interface AffiliationRow {
  id: string
  personId: string
  organizationId: string
  title: string | null
  isCurrent: number
  endedOn: string | null
}

/** Every existing affiliation of the given people. */
export async function loadAffiliations(
  personIds: readonly string[],
  databaseIdentity?: DatabaseIdentity,
): Promise<AffiliationRow[]> {
  if (personIds.length === 0) return []
  return (databaseIdentity ? dbForDatabase(databaseIdentity) : db)
    .selectFrom('affiliations')
    .select(['id', 'personId', 'organizationId', 'title', 'isCurrent', 'endedOn'])
    .where('personId', 'in', personIds)
    .orderBy('updatedAt', 'desc')
    .orderBy('id', 'desc')
    .execute()
}

/** The role cached on a person, which may be known without any affiliation. */
export interface CurrentRole {
  currentOrganizationId: string | null
  currentTitle: string | null
  currentDepartment: string | null
  roleFamily: string | null
  seniority: string | null
}

/** Cached roles of the given people, leaving out anyone without one. */
export async function loadCurrentRoles(
  personIds: readonly string[],
  databaseIdentity?: DatabaseIdentity,
): Promise<Map<string, CurrentRole>> {
  if (personIds.length === 0) return new Map()
  const rows = await (databaseIdentity ? dbForDatabase(databaseIdentity) : db)
    .selectFrom('people')
    .select([
      'id',
      'currentOrganizationId',
      'currentTitle',
      'currentDepartment',
      'roleFamily',
      'seniority',
    ])
    .where('id', 'in', personIds)
    .execute()
  return new Map(
    rows
      .filter(({ id: _id, ...role }) => Object.values(role).some((value) => value?.trim()))
      .map(({ id, ...role }) => [id, role]),
  )
}

/** Existing `from\0to\0kind` relationship keys touching any of the given people. */
export async function loadRelationshipKeys(
  personIds: readonly string[],
  databaseIdentity?: DatabaseIdentity,
): Promise<Set<string>> {
  if (personIds.length === 0) return new Set()
  const rows = await (databaseIdentity ? dbForDatabase(databaseIdentity) : db)
    .selectFrom('personRelationships')
    .select(['fromPersonId', 'toPersonId', 'kind'])
    .where((eb) =>
      eb.or([eb('fromPersonId', 'in', personIds), eb('toPersonId', 'in', personIds)]),
    )
    .execute()
  return new Set(rows.map((row) => `${row.fromPersonId}\u0000${row.toPersonId}\u0000${row.kind}`))
}

/** Non-archived tasks as candidates for duplicate-title avoidance. */
export function loadTaskCandidates(
  databaseIdentity?: DatabaseIdentity,
): Promise<{ id: string; title: string; status: string }[]> {
  return (databaseIdentity ? dbForDatabase(databaseIdentity) : db)
    .selectFrom('tasks')
    .where('archivedAt', 'is', null)
    .select(['id', 'title', 'status'])
    .execute()
}

/** Normalized claim text of every non-archived memory, for duplicate avoidance. */
export async function loadMemoryClaims(databaseIdentity?: DatabaseIdentity): Promise<Set<string>> {
  const rows = await (databaseIdentity ? dbForDatabase(databaseIdentity) : db)
    .selectFrom('memories')
    .where('archivedAt', 'is', null)
    .select('claim')
    .execute()
  return new Set(rows.map((row) => squish(row.claim).toLowerCase()))
}
