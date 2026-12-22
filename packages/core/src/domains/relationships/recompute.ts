import { sql } from 'kysely'
import { db, dbForDatabase } from '../../db/client'
import { batch, execute } from '../../db/commands'
import { activeDatabaseIdentity, type DatabaseIdentity } from '../../db/identity'
import { julianDaySql } from '../../db/julian-day'
import { nowIso } from '../../db/time'
import type { PersonPatch } from '../people/validators'

/**
 * Relationship-intelligence recompute (Plan 05 step 9). Derives a person's
 * last-interaction date purely from their interactions, then writes it onto the
 * `people` row. This is deterministic projection, not AI: it only summarizes
 * data the user already has.
 *
 * Fields it owns:
 * - `last_interaction_at`: the most recent past interaction (null if none).
 *
 * It never touches `important_dates_json` (no field in the current schema
 * supplies birthdays / anniversaries to derive — see the build notes).
 * Relationship strength is a SELECT-only SQL view (`relationship_strengths`),
 * so no agent can persist an arbitrary value onto a person row.
 */

export interface RecomputeOptions {
  /** Timestamp used for updated_at; defaults to {@link nowIso}. Injected for tests. */
  asOf?: string
  /** Reject derived writes if the active brain changes during recomputation. */
  databaseIdentity?: DatabaseIdentity
}

/**
 * When an interaction counts for recency: an undated one by when it was recorded.
 * Must match the CLI's `compute_last_interaction_at`, which writes the same column.
 */
const occurredAt = sql<string>`COALESCE("interactions"."occurred_at", "interactions"."created_at")`
const occurredDay = julianDaySql(occurredAt)

function occurredBy(asOf: string) {
  return sql<boolean>`${occurredDay} <= julianday(${asOf})`
}

/**
 * An update that rederives `last_interaction_at` for active, non-self people
 * from the interactions present when it runs. Narrow it to the affected people
 * and batch it after the write that changed their interactions.
 */
export function recomputeRecencyUpdate(asOf: string) {
  return db
    .updateTable('people')
    .set({
      lastInteractionAt: sql<string | null>`(
        SELECT ${occurredAt}
        FROM interactions
        JOIN interaction_participants ip ON ip.interaction_id = "interactions"."id"
        WHERE ip.person_id = people.id
          AND "interactions"."archived_at" IS NULL
          AND ${occurredBy(asOf)}
        ORDER BY ${occurredDay} DESC, "interactions"."id" DESC
        LIMIT 1
      )`,
      updatedAt: asOf,
    })
    .where('isSelf', '=', 0)
    .where('archivedAt', 'is', null)
}

/** Recompute and persist one person's relationship hints. No-op for unknown/self rows. */
export async function recomputeRelationshipIntelligence(
  personId: string,
  options: RecomputeOptions = {},
): Promise<void> {
  const asOf = options.asOf ?? nowIso()
  const readDb = options.databaseIdentity ? dbForDatabase(options.databaseIdentity) : db

  const person = await readDb
    .selectFrom('people')
    .select(['id'])
    .where('id', '=', personId)
    .where('isSelf', '=', 0)
    .executeTakeFirst()
  if (!person) return

  const lastRow = await readDb
    .selectFrom('interactions')
    .innerJoin('interactionParticipants', 'interactionParticipants.interactionId', 'interactions.id')
    .where('interactionParticipants.personId', '=', personId)
    .where('interactions.archivedAt', 'is', null)
    .where(occurredBy(asOf))
    .select(occurredAt.as('lastAt'))
    .orderBy(occurredDay, 'desc')
    .orderBy('interactions.id', 'desc')
    .limit(1)
    .executeTakeFirst()

  const lastInteractionAt = lastRow?.lastAt ?? null

  const patch: PersonPatch = {
    lastInteractionAt,
    updatedAt: asOf,
  }

  await execute(
    db.updateTable('people').set(patch).where('id', '=', personId),
    options.databaseIdentity,
  )
}

/**
 * Recompute every non-archived, non-self person in one grouped read + one
 * atomic batch transaction. Returns the number recomputed.
 */
export async function recomputeAllRelationships(options: RecomputeOptions = {}): Promise<number> {
  const identity = options.databaseIdentity ?? (await activeDatabaseIdentity())
  const asOf = options.asOf ?? nowIso()
  const readDb = dbForDatabase(identity)

  const [people, latestRows] = await Promise.all([
    readDb
      .selectFrom('people')
      .select('id')
      .where('isSelf', '=', 0)
      .where('archivedAt', 'is', null)
      .execute(),
    readDb
      .selectFrom('interactions')
      .innerJoin('interactionParticipants', 'interactionParticipants.interactionId', 'interactions.id')
      .where('interactionParticipants.personId', 'is not', null)
      .where('interactions.archivedAt', 'is', null)
      .where(occurredBy(asOf))
      .groupBy('interactionParticipants.personId')
      .select([
        'interactionParticipants.personId as personId',
        // SQLite takes these bare columns from the row that supplied MAX().
        occurredAt.as('lastAt'),
        sql<number>`MAX(${occurredDay})`.as('lastDay'),
      ])
      .execute(),
  ])

  if (people.length === 0) return 0

  const lastByPerson = new Map<string, string | null>()
  for (const row of latestRows) {
    if (row.personId !== null) {
      lastByPerson.set(row.personId, row.lastAt ?? null)
    }
  }

  await batch(
    people.map((person) =>
      db
        .updateTable('people')
        .set({
          lastInteractionAt: lastByPerson.get(person.id) ?? null,
          updatedAt: asOf,
        })
        .where('id', '=', person.id),
    ),
    identity,
  )
  return people.length
}
