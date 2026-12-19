import { sql, type RawBuilder, type Selectable } from 'kysely'
import type { Affiliations, People, PersonEmails, PersonPhones } from '@local-brain/db'
import { db } from '../../db/client'
import { nowIso } from '../../db/time'

export type Person = Selectable<People> & {
  relationshipStrength: number | null
  /** Most recent non-archived past interaction timestamp (`<= now`), null when none. */
  lastSeenAt: string | null
}
export type PersonEmail = Selectable<PersonEmails>
export type PersonPhone = Selectable<PersonPhones>
export type PersonAffiliation = Selectable<Affiliations> & {
  organizationName: string | null
}

/** Sort order for {@link listPeople}. */
export type PeopleSort = 'strength' | 'recent' | 'name'

const PERSON_BASE_SELECT = [
  'people.id as id',
  'people.fullName as fullName',
  'people.preferredName as preferredName',
  'people.headline as headline',
  'people.summary as summary',
  'people.primaryEmail as primaryEmail',
  'people.primaryPhone as primaryPhone',
  'people.location as location',
  'people.city as city',
  'people.region as region',
  'people.country as country',
  'people.timezone as timezone',
  'people.linkedinUrl as linkedinUrl',
  'people.website as website',
  'people.isSelf as isSelf',
  'people.importantDatesJson as importantDatesJson',
  'people.notes as notes',
  'people.currentOrganizationId as currentOrganizationId',
  'people.currentTitle as currentTitle',
  'people.currentDepartment as currentDepartment',
  'people.roleFamily as roleFamily',
  'people.seniority as seniority',
  'people.createdAt as createdAt',
  'people.updatedAt as updatedAt',
  'people.archivedAt as archivedAt',
  'relationshipStrengths.relationshipStrength as relationshipStrength',
] as const

export interface ListPeopleOptions {
  /** Include archived people (default: false). */
  includeArchived?: boolean
  /**
   * Ordering for returned people (default: `'name'` for backwards compatibility):
   * - `'strength'`: `relationshipStrength DESC NULLS LAST, lastSeenAt DESC NULLS LAST, fullName ASC`
   * - `'recent'`: `lastSeenAt DESC NULLS LAST, relationshipStrength DESC NULLS LAST, fullName ASC`
   * - `'name'`: `fullName ASC`
   */
  sort?: PeopleSort
  /** Reference ISO 8601 timestamp for `lastSeenAt`/`lastInteractionAt` (defaults to current time). */
  asOf?: string
  limit?: number
}

export interface GetPersonOptions {
  /** Reference ISO 8601 timestamp for `lastSeenAt`/`lastInteractionAt` (defaults to current time). */
  asOf?: string
}

function cutoffSql(asOf?: string): RawBuilder<string> {
  return asOf !== undefined
    ? sql<string>`${asOf}`
    : sql.raw<string>("strftime('%Y-%m-%dT%H:%M:%fZ', 'now')")
}

function effectiveLastInteractionSql(cutoff: RawBuilder<string>): RawBuilder<string | null> {
  return sql<string | null>`CASE
    WHEN "past_interactions"."person_id" IS NOT NULL THEN "past_interactions"."last_past_at"
    WHEN "people"."last_interaction_at" IS NOT NULL AND "people"."last_interaction_at" <= ${cutoff} THEN "people"."last_interaction_at"
    ELSE NULL
  END`
}

interface BuildPersonQueryOptions {
  asOf?: string | undefined
  personId?: string
  selfOnly?: boolean
}

function buildPersonQuery(options: BuildPersonQueryOptions = {}) {
  const cutoff = cutoffSql(options.asOf)
  let pastInteractionsBase = db
    .selectFrom('interactionParticipants')
    .innerJoin('interactions', 'interactions.id', 'interactionParticipants.interactionId')
    .where('interactionParticipants.personId', 'is not', null)

  if (options.personId !== undefined) {
    pastInteractionsBase = pastInteractionsBase.where(
      'interactionParticipants.personId',
      '=',
      options.personId,
    )
  } else if (options.selfOnly) {
    pastInteractionsBase = pastInteractionsBase.where(
      'interactionParticipants.personId',
      'in',
      db.selectFrom('people').select('id').where('isSelf', '=', 1),
    )
  }

  const pastInteractions = pastInteractionsBase
    .groupBy('interactionParticipants.personId')
    .select((eb) => [
      'interactionParticipants.personId as personId',
      sql<string | null>`MAX(CASE WHEN ${eb.ref('interactions.archivedAt')} IS NULL AND ${eb.ref('interactions.occurredAt')} IS NOT NULL AND ${eb.ref('interactions.occurredAt')} <= ${cutoff} THEN ${eb.ref('interactions.occurredAt')} END)`.as(
        'lastPastAt',
      ),
    ])
    .as('pastInteractions')

  return db
    .selectFrom('people')
    .leftJoin('relationshipStrengths', 'relationshipStrengths.personId', 'people.id')
    .leftJoin(pastInteractions, 'pastInteractions.personId', 'people.id')
    .select(PERSON_BASE_SELECT)
    .select(effectiveLastInteractionSql(cutoff).as('lastInteractionAt'))
}

function withSafeLastSeen<
  Row extends Selectable<People> & { relationshipStrength: number | null },
>(row: Row, asOf: string): Person {
  const raw = row.lastInteractionAt ?? null
  const safeLastSeen = raw !== null && raw <= asOf ? raw : null
  return {
    ...row,
    lastInteractionAt: safeLastSeen,
    lastSeenAt: safeLastSeen,
  }
}

/** People ordered by name (default), relationship strength, or recent interaction. Hides archived rows unless asked. */
export async function listPeople(options: ListPeopleOptions = {}): Promise<Person[]> {
  const cutoffIso = options.asOf ?? nowIso()
  const cutoff = cutoffSql(options.asOf)
  const lastSeenExpr = effectiveLastInteractionSql(cutoff)
  let query = buildPersonQuery({ asOf: options.asOf })
  if (!options.includeArchived) {
    query = query.where('people.archivedAt', 'is', null)
  }

  const sort = options.sort ?? 'name'
  if (sort === 'strength') {
    query = query
      .orderBy(sql<number>`"relationship_strengths"."relationship_strength" IS NULL`, 'asc')
      .orderBy('relationshipStrengths.relationshipStrength', 'desc')
      .orderBy(sql<number>`(${lastSeenExpr}) IS NULL`, 'asc')
      .orderBy(lastSeenExpr, 'desc')
      .orderBy('people.fullName', 'asc')
  } else if (sort === 'recent') {
    query = query
      .orderBy(sql<number>`(${lastSeenExpr}) IS NULL`, 'asc')
      .orderBy(lastSeenExpr, 'desc')
      .orderBy(sql<number>`"relationship_strengths"."relationship_strength" IS NULL`, 'asc')
      .orderBy('relationshipStrengths.relationshipStrength', 'desc')
      .orderBy('people.fullName', 'asc')
  } else {
    query = query.orderBy('people.fullName', 'asc')
  }

  if (options.limit !== undefined) {
    query = query.limit(options.limit)
  }

  const rows = await query.execute()
  return rows.map((row) => withSafeLastSeen(row, cutoffIso))
}

export async function getPerson(
  id: string,
  options: GetPersonOptions = {},
): Promise<Person | undefined> {
  const cutoffIso = options.asOf ?? nowIso()
  const row = await buildPersonQuery({ asOf: options.asOf, personId: id })
    .where('people.id', '=', id)
    .executeTakeFirst()
  return row ? withSafeLastSeen(row, cutoffIso) : undefined
}

/** The user's own profile (the `is_self = 1` row), if one exists. */
export async function getSelf(options: GetPersonOptions = {}): Promise<Person | undefined> {
  const cutoffIso = options.asOf ?? nowIso()
  const row = await buildPersonQuery({ asOf: options.asOf, selfOnly: true })
    .where('people.isSelf', '=', 1)
    .executeTakeFirst()
  return row ? withSafeLastSeen(row, cutoffIso) : undefined
}

export function listPersonEmails(personId: string): Promise<PersonEmail[]> {
  return db
    .selectFrom('personEmails')
    .selectAll()
    .where('personId', '=', personId)
    .orderBy('isPrimary', 'desc')
    .orderBy('email', 'asc')
    .execute()
}

export function listPersonPhones(personId: string): Promise<PersonPhone[]> {
  return db
    .selectFrom('personPhones')
    .selectAll()
    .where('personId', '=', personId)
    .orderBy('isPrimary', 'desc')
    .orderBy('phone', 'asc')
    .execute()
}

/** Person-organization history, current/primary roles first. */
export function listPersonAffiliations(personId: string): Promise<PersonAffiliation[]> {
  return db
    .selectFrom('affiliations')
    .leftJoin('organizations', 'organizations.id', 'affiliations.organizationId')
    .selectAll('affiliations')
    .select('organizations.name as organizationName')
    .where('affiliations.personId', '=', personId)
    .orderBy('affiliations.isCurrent', 'desc')
    .orderBy('affiliations.isPrimary', 'desc')
    .orderBy('affiliations.startedOn', 'desc')
    .orderBy('organizations.name', 'asc')
    .execute()
}

/** Minimal identity and role for directory grouping. */
export type DirectoryAffiliation = Pick<PersonAffiliation, 'personId' | 'organizationId' | 'isCurrent' | 'title'> & {
  organizationName: string
  personName: string
}

/** Active directory records and their affiliations, primary current roles first. */
export function listDirectoryAffiliations(): Promise<DirectoryAffiliation[]> {
  return db
    .selectFrom('affiliations')
    .innerJoin('organizations', 'organizations.id', 'affiliations.organizationId')
    .innerJoin('people', 'people.id', 'affiliations.personId')
    .select([
      'affiliations.personId',
      'affiliations.organizationId',
      'affiliations.isCurrent',
      'affiliations.title',
      'organizations.name as organizationName',
      'people.fullName as personName',
    ])
    .where('people.archivedAt', 'is', null)
    .where('organizations.archivedAt', 'is', null)
    .orderBy('affiliations.isCurrent', 'desc')
    .orderBy('affiliations.isPrimary', 'desc')
    .orderBy('affiliations.startedOn', 'desc')
    .orderBy('organizations.name')
    .execute()
}
