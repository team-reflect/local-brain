import type { Selectable } from 'kysely'
import type { PersonRelationships } from '@local-brain/db'
import { db, dbForDatabase } from '../../db/client'
import type { DatabaseIdentity } from '../../db/identity'
import {
  effectiveRelationshipStrength,
  type RelationshipDirection,
  type RelationshipRole,
} from './validators'

/** A durable row in `person_relationships` with narrowed `direction`. */
export type PersonRelationship = Omit<Selectable<PersonRelationships>, 'direction'> & {
  direction: RelationshipDirection
}

/** A person-to-person relationship projected from one person's perspective. */
export interface PersonRelationshipView {
  id: string
  personId: string
  otherPersonId: string
  otherPersonName: string
  otherPersonHeadline: string | null
  otherPersonStrength: number | null
  kind: string
  direction: RelationshipDirection
  role: RelationshipRole
  strength: number | null
  effectiveStrength: number
  confidence: number | null
  startedOn: string | null
  endedOn: string | null
  notes: string | null
  evidenceRefId: string | null
  createdAt: string
  updatedAt: string
}

function toPersonRelationship(row: Selectable<PersonRelationships>): PersonRelationship {
  return {
    ...row,
    direction: row.direction === 'directed' ? 'directed' : 'undirected',
  }
}

/** Load a single durable person-to-person relationship by id. */
export async function getPersonRelationship(
  id: string,
  databaseIdentity?: DatabaseIdentity,
): Promise<PersonRelationship | undefined> {
  const readDb = databaseIdentity ? dbForDatabase(databaseIdentity) : db
  const row = await readDb
    .selectFrom('personRelationships')
    .selectAll()
    .where('id', '=', id)
    .executeTakeFirst()
  return row ? toPersonRelationship(row) : undefined
}

/**
 * List explicit relationships involving `personId`, projected from their
 * perspective. Archived counterparties are excluded. Active relationships sort
 * first by effective strength descending, then by counterparty name.
 */
export async function listPersonRelationships(
  personId: string,
): Promise<PersonRelationshipView[]> {
  const rows = await db
    .selectFrom('personRelationships')
    .selectAll()
    .where((eb) =>
      eb.or([eb('fromPersonId', '=', personId), eb('toPersonId', '=', personId)]),
    )
    .execute()

  if (rows.length === 0) return []

  const otherIds = [
    ...new Set(
      rows.map((row) => (row.fromPersonId === personId ? row.toPersonId : row.fromPersonId)),
    ),
  ]

  const counterparties = await db
    .selectFrom('people')
    .leftJoin('relationshipStrengths', 'relationshipStrengths.personId', 'people.id')
    .select([
      'people.id as id',
      'people.fullName as fullName',
      'people.headline as headline',
      'relationshipStrengths.relationshipStrength as relationshipStrength',
    ])
    .where('people.id', 'in', otherIds)
    .where('people.archivedAt', 'is', null)
    .execute()

  const counterpartyById = new Map(counterparties.map((person) => [person.id, person]))
  const views: PersonRelationshipView[] = []

  for (const row of rows) {
    const isOutgoing = row.fromPersonId === personId
    const otherPersonId = isOutgoing ? row.toPersonId : row.fromPersonId
    const counterparty = counterpartyById.get(otherPersonId)
    if (!counterparty) continue

    const direction: RelationshipDirection =
      row.direction === 'directed' ? 'directed' : 'undirected'
    const role: RelationshipRole =
      direction === 'undirected' ? 'mutual' : isOutgoing ? 'outgoing' : 'incoming'

    views.push({
      id: row.id,
      personId,
      otherPersonId,
      otherPersonName: counterparty.fullName,
      otherPersonHeadline: counterparty.headline,
      otherPersonStrength: counterparty.relationshipStrength,
      kind: row.kind,
      direction,
      role,
      strength: row.strength,
      effectiveStrength: effectiveRelationshipStrength(row.kind, row.strength),
      confidence: row.confidence,
      startedOn: row.startedOn,
      endedOn: row.endedOn,
      notes: row.notes,
      evidenceRefId: row.evidenceRefId,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    })
  }

  return views.sort((a, b) => {
    const aEnded = a.endedOn !== null ? 1 : 0
    const bEnded = b.endedOn !== null ? 1 : 0
    if (aEnded !== bEnded) return aEnded - bEnded
    if (b.effectiveStrength !== a.effectiveStrength) {
      return b.effectiveStrength - a.effectiveStrength
    }
    const nameCmp = a.otherPersonName.localeCompare(b.otherPersonName)
    if (nameCmp !== 0) return nameCmp
    return a.kind.localeCompare(b.kind)
  })
}

/** List all explicit relationships whose endpoints are both non-archived people. */
export async function listAllPersonRelationships(): Promise<PersonRelationship[]> {
  const rows = await db
    .selectFrom('personRelationships')
    .innerJoin('people as fromPerson', (join) =>
      join
        .onRef('fromPerson.id', '=', 'personRelationships.fromPersonId')
        .on('fromPerson.archivedAt', 'is', null),
    )
    .innerJoin('people as toPerson', (join) =>
      join
        .onRef('toPerson.id', '=', 'personRelationships.toPersonId')
        .on('toPerson.archivedAt', 'is', null),
    )
    .selectAll('personRelationships')
    .orderBy('personRelationships.updatedAt', 'desc')
    .orderBy('personRelationships.id', 'asc')
    .execute()

  return rows.map(toPersonRelationship)
}
