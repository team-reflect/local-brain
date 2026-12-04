import type { Updateable } from 'kysely'
import type { PersonRelationships } from '@local-brain/db'
import { db, dbForDatabase } from '../../db/client'
import { execute } from '../../db/commands'
import { newId } from '../../db/id'
import type { DatabaseIdentity } from '../../db/identity'
import { nowIso } from '../../db/time'
import { getPersonRelationship, type PersonRelationship } from './getters'
import {
  canonicalizeRelationshipEndpoints,
  validateNewPersonRelationship,
  validatePersonRelationshipPatch,
  type NewPersonRelationship,
  type PersonRelationshipPatch,
} from './validators'

export interface PersonRelationshipWriteOptions {
  /** Reject the write if the active brain changes before execution. */
  databaseIdentity?: DatabaseIdentity
}

/**
 * Create or update a durable `(fromPersonId, toPersonId, kind)` edge in
 * `person_relationships`. Undirected edges are canonicalized so
 * `fromPersonId < toPersonId` before lookup and write.
 */
export async function upsertPersonRelationship(
  input: NewPersonRelationship,
  options: PersonRelationshipWriteOptions = {},
): Promise<PersonRelationship> {
  const validated = validateNewPersonRelationship(input)
  const identity = options.databaseIdentity
  const readDb = identity ? dbForDatabase(identity) : db

  const existing = await readDb
    .selectFrom('personRelationships')
    .selectAll()
    .where('kind', '=', validated.kind)
    .where((eb) =>
      validated.direction === 'undirected'
        ? eb.or([
            eb.and([
              eb('fromPersonId', '=', validated.fromPersonId),
              eb('toPersonId', '=', validated.toPersonId),
            ]),
            eb.and([
              eb('fromPersonId', '=', validated.toPersonId),
              eb('toPersonId', '=', validated.fromPersonId),
            ]),
          ])
        : eb.and([
            eb('fromPersonId', '=', validated.fromPersonId),
            eb('toPersonId', '=', validated.toPersonId),
          ]),
    )
    .executeTakeFirst()

  const now = nowIso()

  if (existing) {
    const updateValues: {
      fromPersonId: string
      toPersonId: string
      direction: string
      strength?: number | null
      confidence?: number | null
      startedOn?: string | null
      endedOn?: string | null
      notes?: string | null
      evidenceRefId?: string | null
      sourceId?: string | null
      updatedAt: string
    } = {
      fromPersonId: validated.fromPersonId,
      toPersonId: validated.toPersonId,
      direction: validated.direction,
      updatedAt: now,
    }
    if (input.strength !== undefined) updateValues.strength = validated.strength
    if (input.confidence !== undefined) updateValues.confidence = validated.confidence
    if (input.startedOn !== undefined) updateValues.startedOn = validated.startedOn
    if (input.endedOn !== undefined) updateValues.endedOn = validated.endedOn
    if (input.notes !== undefined) updateValues.notes = validated.notes
    if (input.evidenceRefId !== undefined) updateValues.evidenceRefId = validated.evidenceRefId
    if (input.sourceId !== undefined) updateValues.sourceId = validated.sourceId

    await execute(
      db.updateTable('personRelationships').set(updateValues).where('id', '=', existing.id),
      identity,
    )

    const updated = await getPersonRelationship(existing.id, identity)
    if (!updated) {
      throw new Error(`person_relationships row ${existing.id} disappeared after update`)
    }
    return updated
  }

  const id = newId()
  await execute(
    db.insertInto('personRelationships').values({
      id,
      fromPersonId: validated.fromPersonId,
      toPersonId: validated.toPersonId,
      kind: validated.kind,
      direction: validated.direction,
      strength: validated.strength,
      confidence: validated.confidence,
      startedOn: validated.startedOn,
      endedOn: validated.endedOn,
      notes: validated.notes,
      evidenceRefId: validated.evidenceRefId,
      sourceId: validated.sourceId,
      createdAt: now,
      updatedAt: now,
    }),
    identity,
  )

  const created = await getPersonRelationship(id, identity)
  if (!created) {
    throw new Error(`person_relationships row ${id} disappeared after insert`)
  }
  return created
}

/**
 * Update an existing `person_relationships` row by id. When changing
 * `direction` to `'undirected'`, endpoints are canonicalized if needed.
 * Returns the affected row count.
 */
export async function updatePersonRelationship(
  id: string,
  patch: PersonRelationshipPatch,
  options: PersonRelationshipWriteOptions = {},
): Promise<number> {
  const clean = validatePersonRelationshipPatch(patch)
  const identity = options.databaseIdentity
  const values: Updateable<PersonRelationships> = { ...clean, updatedAt: nowIso() }

  if (clean.direction === 'undirected') {
    const existing = await getPersonRelationship(id, identity)
    if (!existing) return 0
    const endpoints = canonicalizeRelationshipEndpoints(
      existing.fromPersonId,
      existing.toPersonId,
      'undirected',
    )
    values.fromPersonId = endpoints.fromPersonId
    values.toPersonId = endpoints.toPersonId
  }

  return execute(
    db.updateTable('personRelationships').set(values).where('id', '=', id),
    identity,
  )
}

/** Permanently delete a `person_relationships` row by id. Returns the affected row count. */
export function deletePersonRelationship(
  id: string,
  options: PersonRelationshipWriteOptions = {},
): Promise<number> {
  return execute(
    db.deleteFrom('personRelationships').where('id', '=', id),
    options.databaseIdentity,
  )
}
