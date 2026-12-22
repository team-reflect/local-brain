import type { Compilable } from 'kysely'
import { db, dbForDatabase } from '../../db/client'
import { batch } from '../../db/commands'
import { newId } from '../../db/id'
import {
  activeDatabaseIdentity,
  assertActiveDatabaseIdentity,
  type DatabaseIdentity,
} from '../../db/identity'
import { planPersonInsert, planPersonUpdate } from '../../db/profile-records'
import { nowIso } from '../../db/time'
import { normalizeEmail, squish } from '../../text/normalize'
import { requireText } from '../../validation'
import { getSelf } from './getters'
import { planUnresolvedParticipantRelink } from './relink-participants'

/** Input for creating or updating the brain's single `is_self = 1` profile. */
export interface UpsertSelfProfileInput {
  fullName: string
  emails?: readonly string[] | undefined
  /** Explicit removals from the reviewed form. Preserve handles added concurrently. */
  removeEmails?: readonly string[]
}

/** Identifier of the created or updated self person record. */
export type UpsertSelfProfileResult = string

/**
 * Process-local serialization queue so overlapping `upsertSelfProfile` calls
 * never interleave their read/plan/commit snapshots across `people` and
 * `person_emails`.
 */
let selfProfileWriteQueue: Promise<void> = Promise.resolve()

function enqueueSelfProfileWrite<T>(task: () => Promise<T>): Promise<T> {
  const result = selfProfileWriteQueue.then(task, task)
  selfProfileWriteQueue = result.then(
    () => undefined,
    () => undefined,
  )
  return result
}

function normalizeUniqueEmails(emails?: readonly string[]): string[] {
  if (!emails) return []
  const seen = new Set<string>()
  const normalized: string[] = []
  for (const raw of emails) {
    const email = normalizeEmail(raw)
    if (!email || seen.has(email)) continue
    seen.add(email)
    normalized.push(email)
  }
  return normalized
}

/**
 * Create or update the brain's single `is_self = 1` person profile and sync
 * provided email handles in `person_emails`.
 *
 * - When `emails` is omitted (`undefined`), existing `primary_email` and
 *   `person_emails` rows are left unchanged.
 * - When `emails` is an explicit empty array (`[]`), `people.primary_email` is
 *   cleared to `null`. All handles are removed unless `removeEmails` limits removal.
 * - When `emails` is non-empty, handles outside `removeEmails` are preserved while missing
 *   handles are inserted and the first unique normalized email becomes
 *   `people.primary_email` and the single `is_primary = 1` handle.
 */
export function upsertSelfProfile(
  input: UpsertSelfProfileInput,
  expectedIdentity?: DatabaseIdentity,
): Promise<UpsertSelfProfileResult> {
  return enqueueSelfProfileWrite(() => runUpsertSelfProfile(input, expectedIdentity))
}

async function runUpsertSelfProfile(
  input: UpsertSelfProfileInput,
  expectedIdentity?: DatabaseIdentity,
): Promise<UpsertSelfProfileResult> {
  const fullName = squish(requireText('full name', input.fullName))
  const emailsProvided = input.emails !== undefined
  const emails = normalizeUniqueEmails(input.emails)
  const primaryEmail = emails[0] ?? null

  const identity = expectedIdentity ?? (await activeDatabaseIdentity())
  if (expectedIdentity) {
    await assertActiveDatabaseIdentity(expectedIdentity)
  }

  const existing = await getSelf()
  if (!existing) {
    const planned = await planPersonInsert(
      {
        fullName,
        isSelf: 1,
        primaryEmail,
      },
      identity,
    )

    const statements: Compilable[] = [
      ...planned.statements,
      ...emails.map((email, index) =>
        db.insertInto('personEmails').values({
          id: newId(),
          personId: planned.id,
          email,
          normalizedEmail: email,
          isPrimary: index === 0 ? 1 : 0,
        })
          // The person insert already wrote the primary address.
          .onConflict((conflict) => conflict.columns(['personId', 'normalizedEmail']).doNothing()),
      ),
    ]
    const relink =
      emails.length > 0
        ? await planUnresolvedParticipantRelink(planned.id, { emails }, identity)
        : null
    await batch([...statements, ...(relink?.statements ?? [])], identity)
    return planned.id
  }

  const patch = emailsProvided ? { fullName, primaryEmail } : { fullName }
  const plannedUpdate = await planPersonUpdate(existing.id, patch, identity)
  if (!plannedUpdate) {
    throw new Error(`Self profile ${existing.id} no longer exists`)
  }

  const statements: Compilable[] = [...plannedUpdate.statements]

  const removed = normalizeUniqueEmails(input.removeEmails).filter((email) => !emails.includes(email))
  if (emailsProvided && removed.length > 0) {
    statements.push(
      db.deleteFrom('personEmails').where('personId', '=', existing.id).where('normalizedEmail', 'in', removed),
    )
  }
  if (emailsProvided && emails.length === 0 && input.removeEmails === undefined) {
    statements.push(db.deleteFrom('personEmails').where('personId', '=', existing.id))
  } else if (emailsProvided && primaryEmail === null) {
    statements.push(
      db
        .updateTable('personEmails')
        .set({ isPrimary: 0, updatedAt: nowIso() })
        .where('personId', '=', existing.id)
        .where('isPrimary', '=', 1),
    )
  } else if (primaryEmail !== null) {
    const currentEmails = await dbForDatabase(identity)
      .selectFrom('personEmails')
      .select(['id', 'normalizedEmail', 'isPrimary'])
      .where('personId', '=', existing.id)
      .execute()

    const byNormalized = new Map(currentEmails.map((row) => [row.normalizedEmail, row]))
    const updatedAt = nowIso()

    const hasOtherPrimary = currentEmails.some(
      (row) => row.isPrimary === 1 && row.normalizedEmail !== primaryEmail,
    )
    if (hasOtherPrimary) {
      statements.push(
        db
          .updateTable('personEmails')
          .set({ isPrimary: 0, updatedAt })
          .where('personId', '=', existing.id)
          .where('isPrimary', '=', 1)
          .where('normalizedEmail', '!=', primaryEmail),
      )
    }

    for (const email of emails) {
      const shouldBePrimary = email === primaryEmail ? 1 : 0
      const current = byNormalized.get(email)
      if (current) {
        if (shouldBePrimary === 1 && current.isPrimary !== 1) {
          statements.push(
            db
              .updateTable('personEmails')
              .set({ isPrimary: 1, updatedAt })
              .where('id', '=', current.id),
          )
        }
      } else {
        statements.push(
          db.insertInto('personEmails').values({
            id: newId(),
            personId: existing.id,
            email,
            normalizedEmail: email,
            isPrimary: shouldBePrimary,
          }),
        )
      }
    }
  }

  const relink =
    emails.length > 0
      ? await planUnresolvedParticipantRelink(existing.id, { emails }, identity)
      : null
  await batch([...statements, ...(relink?.statements ?? [])], identity)
  return existing.id
}
