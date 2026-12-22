import type { Compilable } from 'kysely'
import { db, dbForDatabase } from '../../db/client'
import { batch, execute } from '../../db/commands'
import { activeDatabaseIdentity } from '../../db/identity'
import { nowIso } from '../../db/time'
import { contentChunkProjection } from '../../ingest/content-projection'
import { PERSON_PROFILE_COLUMNS, personProfileText } from '../../ingest/entity-profile'
import type { NavigableRecordType } from '../../retrieval/types'
import { ValidationError } from '../../validation'
import { recomputeRecencyUpdate } from '../relationships/recompute'

/**
 * Correction setter for typed record links (Plan 05 step 8 — "unlink wrong
 * person/org/project/task"). Extraction and ingestion connect records through the
 * typed join tables; from any detail page the user can sever one wrong link.
 *
 * Links are *undirected* here: `unlinkRecords(person, project)` and
 * `unlinkRecords(project, person)` resolve to the same join table. Each pair maps
 * to a single delete (or, for the project↔task relation that lives on
 * `tasks.project_id`, a single clearing update), so the write is inherently
 * atomic. Memory links are corrected separately (see memories/setters).
 */

/** Record kinds that participate in the typed join tables. */
export type LinkableKind = NavigableRecordType

export interface LinkRef {
  kind: LinkableKind
  id: string
}

type IdFor = (kind: LinkableKind) => string
type Unlinker = (id: IdFor) => Compilable

/**
 * One unlinker per non-asset relation, keyed by the two kinds sorted alphabetically
 * so lookup is order-independent. Asset links share one polymorphic table, and
 * affiliations feed the person's search chunk, so {@link unlinkRecords} handles
 * both directly.
 */
const UNLINKERS: Record<string, Unlinker> = {
  'person|project': (id) =>
    db
      .deleteFrom('projectPeople')
      .where('personId', '=', id('person'))
      .where('projectId', '=', id('project')),
  'person|task': (id) =>
    db
      .deleteFrom('taskPeople')
      .where('personId', '=', id('person'))
      .where('taskId', '=', id('task')),
  'interaction|person': (id) =>
    db
      .deleteFrom('interactionParticipants')
      .where('personId', '=', id('person'))
      .where('interactionId', '=', id('interaction')),
  'document|person': (id) =>
    db
      .deleteFrom('documentPeople')
      .where('personId', '=', id('person'))
      .where('documentId', '=', id('document')),
  'organization|project': (id) =>
    db
      .deleteFrom('projectOrganizations')
      .where('organizationId', '=', id('organization'))
      .where('projectId', '=', id('project')),
  'document|organization': (id) =>
    db
      .deleteFrom('documentOrganizations')
      .where('organizationId', '=', id('organization'))
      .where('documentId', '=', id('document')),
  'interaction|organization': (id) =>
    db
      .deleteFrom('interactionOrganizations')
      .where('organizationId', '=', id('organization'))
      .where('interactionId', '=', id('interaction')),
  'organization|task': (id) =>
    db
      .deleteFrom('taskOrganizations')
      .where('organizationId', '=', id('organization'))
      .where('taskId', '=', id('task')),
  // The project↔task relation lives on tasks.project_id, not a join table.
  'project|task': (id) =>
    db
      .updateTable('tasks')
      .set({ projectId: null, updatedAt: nowIso() })
      .where('id', '=', id('task'))
      .where('projectId', '=', id('project')),
  'document|project': (id) =>
    db
      .deleteFrom('projectDocuments')
      .where('projectId', '=', id('project'))
      .where('documentId', '=', id('document')),
  'interaction|project': (id) =>
    db
      .deleteFrom('projectInteractions')
      .where('projectId', '=', id('project'))
      .where('interactionId', '=', id('interaction')),
  'document|task': (id) =>
    db
      .deleteFrom('taskDocuments')
      .where('taskId', '=', id('task'))
      .where('documentId', '=', id('document')),
  'interaction|task': (id) =>
    db
      .deleteFrom('taskInteractions')
      .where('taskId', '=', id('task'))
      .where('interactionId', '=', id('interaction')),
  'document|interaction': (id) =>
    db
      .deleteFrom('documentInteractions')
      .where('documentId', '=', id('document'))
      .where('interactionId', '=', id('interaction')),
}

function relationKey(a: LinkableKind, b: LinkableKind): string {
  return [a, b].sort().join('|')
}

/**
 * Delete one person's matching affiliations and rebuild their profile chunk in
 * the same transaction: a delete trigger rederives the person's current title,
 * department, role family, and seniority from the roles that remain.
 */
async function deleteAffiliations(
  personId: string,
  removes: (affiliation: { id: string; organizationId: string }) => boolean,
): Promise<number> {
  const identity = await activeDatabaseIdentity()
  const readDb = dbForDatabase(identity)
  const [person, affiliations] = await Promise.all([
    readDb
      .selectFrom('people')
      .select(PERSON_PROFILE_COLUMNS)
      .where('id', '=', personId)
      .executeTakeFirst(),
    readDb
      .selectFrom('affiliations')
      .select(['id', 'organizationId', 'isCurrent'])
      .where('personId', '=', personId)
      .execute(),
  ])
  const removed = affiliations.filter(removes)
  if (!person || removed.length === 0) return 0

  // The trigger clears the cached role only when the current affiliation goes (at
  // most one is current); removing a past role leaves the cache as it is.
  const endsCurrentRole = removed.some((row) => row.isCurrent === 1)
  const projection = await contentChunkProjection(
    'person',
    personId,
    personProfileText(
      person,
      endsCurrentRole
        ? { currentTitle: null, currentDepartment: null, roleFamily: null, seniority: null }
        : {},
    ),
    { databaseIdentity: identity },
  )
  const [affected] = await batch(
    [
      db.deleteFrom('affiliations').where(
        'id',
        'in',
        removed.map((row) => row.id),
      ),
      ...projection.statements,
    ],
    identity,
  )
  return affected ?? 0
}

/**
 * Remove one role a person holds at an organization, keeping any other roles
 * there. Resolves to the number of affiliations removed.
 */
export function unlinkAffiliation(personId: string, affiliationId: string): Promise<number> {
  return deleteAffiliations(personId, (affiliation) => affiliation.id === affiliationId)
}

/**
 * Sever the link between two records, whichever order they are given. Throws if
 * the two kinds have no typed relation. Resolves to the number of rows removed
 * (0 if they were not actually linked). A person and organization lose every
 * role between them; use {@link unlinkAffiliation} for a single role. Unlinking a
 * person from an interaction also rederives when they were last seen.
 */
export async function unlinkRecords(a: LinkRef, b: LinkRef): Promise<number> {
  if (a.kind !== b.kind && (a.kind === 'asset' || b.kind === 'asset')) {
    const asset = a.kind === 'asset' ? a : b
    const target = a.kind === 'asset' ? b : a
    return execute(
      db
        .deleteFrom('assetLinks')
        .where('assetId', '=', asset.id)
        .where('recordType', '=', target.kind)
        .where('recordId', '=', target.id),
    )
  }

  const idByKind: Partial<Record<LinkableKind, string>> = { [a.kind]: a.id, [b.kind]: b.id }
  const idFor: IdFor = (kind) => {
    const id = idByKind[kind]
    if (id === undefined) throw new ValidationError(`missing ${kind} id for unlink`)
    return id
  }

  const key = relationKey(a.kind, b.kind)
  if (key === 'organization|person') {
    const organizationId = idFor('organization')
    return deleteAffiliations(
      idFor('person'),
      (affiliation) => affiliation.organizationId === organizationId,
    )
  }

  const unlinker = UNLINKERS[key]
  if (!unlinker) {
    throw new ValidationError(`no typed link between ${a.kind} and ${b.kind}`)
  }
  const unlink = unlinker(idFor)
  if (key !== 'interaction|person') return execute(unlink)
  const [affected] = await batch([
    unlink,
    recomputeRecencyUpdate(nowIso()).where('id', '=', idFor('person')),
  ])
  return affected ?? 0
}
