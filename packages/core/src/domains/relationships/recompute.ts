import { db, dbForDatabase } from '../../db/client'
import { batch, execute } from '../../db/commands'
import { activeDatabaseIdentity, type DatabaseIdentity } from '../../db/identity'
import { nowIso } from '../../db/time'
import type { PersonPatch } from '../people/validators'

/**
 * Relationship-intelligence recompute (Plan 05 step 9). Derives a person's
 * last-interaction date purely from their interactions, then writes it onto the
 * `people` row. This is deterministic projection, not AI: it only summarizes
 * data the user already has.
 *
 * Fields it owns:
 * - `last_interaction_at`: the most recent dated interaction (null if none).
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
    .where('interactions.occurredAt', 'is not', null)
    .where('interactions.occurredAt', '<=', asOf)
    .select((eb) => eb.fn.max('interactions.occurredAt').as('lastAt'))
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
      .where('interactions.occurredAt', 'is not', null)
      .where('interactions.occurredAt', '<=', asOf)
      .groupBy('interactionParticipants.personId')
      .select((eb) => [
        'interactionParticipants.personId as personId',
        eb.fn.max('interactions.occurredAt').as('lastAt'),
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
