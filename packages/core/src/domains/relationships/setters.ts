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

  const explicitDirection = input.direction !== undefined
  const rawFrom = input.fromPersonId.trim()
  const rawTo = input.toPersonId.trim()

  const findExisting = async () => {
    const exact = await readDb
      .selectFrom('personRelationships')
      .selectAll()
      .where('kind', '=', validated.kind)
      .where('fromPersonId', '=', validated.fromPersonId)
      .where('toPersonId', '=', validated.toPersonId)
      .executeTakeFirst()
    if (exact) return exact

    // If caller omitted direction, also check an existing undirected row stored
    // under canonical order (e.g. a previously saved undirected `mentor`), or
    // legacy reverse-ordered undirected rows. Never match a stored directed
    // reverse row when upserting an undirected relationship.
    if (validated.direction === 'undirected') {
      return readDb
        .selectFrom('personRelationships')
        .selectAll()
        .where('kind', '=', validated.kind)
        .where('direction', '=', 'undirected')
        .where('fromPersonId', '=', validated.toPersonId)
        .where('toPersonId', '=', validated.fromPersonId)
        .executeTakeFirst()
    }

    if (!explicitDirection) {
      const canonical = canonicalizeRelationshipEndpoints(rawFrom, rawTo, 'undirected')
      return readDb
        .selectFrom('personRelationships')
        .selectAll()
        .where('kind', '=', validated.kind)
        .where('direction', '=', 'undirected')
        .where((eb) =>
          eb.or([
            eb.and([
              eb('fromPersonId', '=', canonical.fromPersonId),
              eb('toPersonId', '=', canonical.toPersonId),
            ]),
            eb.and([
              eb('fromPersonId', '=', canonical.toPersonId),
              eb('toPersonId', '=', canonical.fromPersonId),
            ]),
          ]),
        )
        .executeTakeFirst()
    }

    return undefined
  }

  const updateExistingRow = async (
    existing: Awaited<ReturnType<typeof findExisting>> & object,
  ): Promise<PersonRelationship | null> => {
    const updateValues: Updateable<PersonRelationships> = {
      updatedAt: nowIso(),
    }
    // Only write direction and endpoints when the caller explicitly provided
    // direction (or when repairing a legacy reverse-ordered undirected row), so
    // a notes-only upsert cannot clobber a concurrent direction change.
    if (explicitDirection) {
      const endpoints =
        validated.direction === 'undirected'
          ? canonicalizeRelationshipEndpoints(rawFrom, rawTo, 'undirected')
          : { fromPersonId: validated.fromPersonId, toPersonId: validated.toPersonId }
      updateValues.fromPersonId = endpoints.fromPersonId
      updateValues.toPersonId = endpoints.toPersonId
      updateValues.direction = validated.direction
    }
    if (input.strength !== undefined) updateValues.strength = validated.strength
    if (input.confidence !== undefined) updateValues.confidence = validated.confidence
    if (input.startedOn !== undefined) updateValues.startedOn = validated.startedOn
    if (input.endedOn !== undefined) updateValues.endedOn = validated.endedOn
    if (input.notes !== undefined) updateValues.notes = validated.notes
    if (input.evidenceRefId !== undefined) updateValues.evidenceRefId = validated.evidenceRefId
    if (input.sourceId !== undefined) updateValues.sourceId = validated.sourceId

    const affected = await execute(
      db
        .updateTable('personRelationships')
        .set(updateValues)
        .where('id', '=', existing.id)
        .where('kind', '=', validated.kind),
      identity,
    )
    if (affected === 0) return null

    const updated = await getPersonRelationship(existing.id, identity)
    if (!updated) {
      throw new Error(`person_relationships row ${existing.id} disappeared after update`)
    }
    return updated
  }

  const existing = await findExisting()
  if (existing) {
    const updated = await updateExistingRow(existing)
    if (updated) return updated
  }

  const now = nowIso()
  const id = newId()
  try {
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
  } catch (error) {
    // Handle concurrent insert races on the unique key by re-reading and updating.
    const raced = await findExisting()
    if (raced) {
      const updated = await updateExistingRow(raced)
      if (updated) return updated
    }
    throw error
  }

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
