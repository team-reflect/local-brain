import { sql, type Compilable } from 'kysely'
import { db, dbForDatabase } from '../../db/client'
import type { DatabaseIdentity } from '../../db/identity'
import { newId } from '../../db/id'
import { nowIso } from '../../db/time'
import { normalizeEmail, normalizePhone, trimToNull } from '../../text/normalize'
import type { NewPerson, PersonPatch } from './validators'

type ReadDb = ReturnType<typeof dbForDatabase>

// A number of five or more digits may carry an extension; a scheme may precede it.
const PHONE_SHAPE_RE =
  /^(?:(?:tel|sms|whatsapp):)?(?:['"\s+()\-./0-9]+|(?:[^a-z0-9@]*[0-9]){5,}[^a-z0-9@]*(?:extension|ext|x)[^a-z@]*)$/i

/**
 * Only treat strings of phone punctuation + digits (plus optional surrounding
 * quotes from legacy imports, a `tel:`-style scheme, or an extension) as
 * phone-shaped so alphanumeric account IDs containing digits never collide with
 * phone numbers. Twin of `phone_handle` in the CLI's participants/relink.rs.
 */
export function isPhoneShaped(raw: string | null | undefined): boolean {
  if (!raw) return false
  const trimmed = raw.trim()
  if (trimmed.length === 0) return false
  return PHONE_SHAPE_RE.test(trimmed) && normalizePhone(trimmed) !== null
}

/** Active people holding a normalized email as their primary or any handle row. */
export async function listEmailOwnerIds(
  readDb: ReadDb,
  normalizedEmail: string,
): Promise<Set<string>> {
  const [primaryOwners, handleOwners] = await Promise.all([
    readDb
      .selectFrom('people')
      .select('id')
      .where('archivedAt', 'is', null)
      .where(sql<boolean>`lower(trim(primary_email)) = ${normalizedEmail}`)
      .execute(),
    readDb
      .selectFrom('personEmails')
      .innerJoin('people', 'people.id', 'personEmails.personId')
      .select('personEmails.personId as id')
      .where('people.archivedAt', 'is', null)
      .where('personEmails.normalizedEmail', '=', normalizedEmail)
      .execute(),
  ])
  return new Set([...primaryOwners, ...handleOwners].map((row) => row.id))
}

/** Active people holding a digits-only phone as their primary or any handle row. */
export async function listPhoneOwnerIds(
  readDb: ReadDb,
  normalizedPhone: string,
): Promise<Set<string>> {
  const [primaryPhones, handleOwners] = await Promise.all([
    readDb
      .selectFrom('people')
      .select(['id', 'primaryPhone'])
      .where('archivedAt', 'is', null)
      .where('primaryPhone', 'is not', null)
      .execute(),
    readDb
      .selectFrom('personPhones')
      .innerJoin('people', 'people.id', 'personPhones.personId')
      .select('personPhones.personId as id')
      .where('people.archivedAt', 'is', null)
      .where('personPhones.normalizedPhone', '=', normalizedPhone)
      .execute(),
  ])
  const primaryOwners = primaryPhones.filter(
    (row) => isPhoneShaped(row.primaryPhone) && normalizePhone(row.primaryPhone) === normalizedPhone,
  )
  return new Set([...primaryOwners, ...handleOwners].map((row) => row.id))
}

/** Whether any active person other than `personId` is among a handle's owners. */
export function ownedByOther(ownerIds: ReadonlySet<string>, personId: string): boolean {
  return [...ownerIds].some((id) => id !== personId)
}

interface HandleValue {
  value: string
  normalized: string
}

function emailHandle(email: string | null | undefined): HandleValue | null {
  const value = trimToNull(email)
  const normalized = normalizeEmail(value)
  return value && normalized ? { value, normalized } : null
}

/** Like the CLI, a phone without digits falls back to its raw text as the key. */
function phoneHandle(phone: string | null | undefined): HandleValue | null {
  const value = trimToNull(phone)
  return value ? { value, normalized: normalizePhone(value) ?? value } : null
}

function insertEmail(personId: string, handle: HandleValue, isPrimary: 0 | 1) {
  return db.insertInto('personEmails').values({
    id: newId(),
    personId,
    email: handle.value,
    normalizedEmail: handle.normalized,
    isPrimary,
  })
}

function insertPhone(personId: string, handle: HandleValue, isPrimary: 0 | 1) {
  return db.insertInto('personPhones').values({
    id: newId(),
    personId,
    phone: handle.value,
    normalizedPhone: handle.normalized,
    isPrimary,
  })
}

/** An email another active person holds stays off this person's handle rows, as in the CLI. */
async function canHoldEmail(
  personId: string,
  handle: HandleValue,
  identity: DatabaseIdentity,
): Promise<boolean> {
  return !ownedByOther(await listEmailOwnerIds(dbForDatabase(identity), handle.normalized), personId)
}

/** Handle rows for a new person's primary email and phone. */
export async function planNewPersonHandles(
  personId: string,
  person: Pick<NewPerson, 'primaryEmail' | 'primaryPhone'>,
  identity: DatabaseIdentity,
): Promise<Compilable[]> {
  const email = emailHandle(person.primaryEmail)
  const phone = phoneHandle(person.primaryPhone)
  return [
    ...(email && (await canHoldEmail(personId, email, identity))
      ? [insertEmail(personId, email, 1)]
      : []),
    ...(phone ? [insertPhone(personId, phone, 1)] : []),
  ]
}

/**
 * Keep `person_emails` / `person_phones` in step with a patch to the primary
 * columns. A changed value becomes the primary handle and the previous one stays
 * as a secondary, including one that so far existed only in the column. A
 * cleared value removes the handle that was primary.
 */
export async function planPrimaryHandleChanges(
  personId: string,
  previous: { primaryEmail: string | null; primaryPhone: string | null },
  patch: Pick<PersonPatch, 'primaryEmail' | 'primaryPhone'>,
  identity: DatabaseIdentity,
): Promise<Compilable[]> {
  return [
    ...(patch.primaryEmail !== undefined
      ? await planPrimaryEmailChange(
          personId,
          emailHandle(previous.primaryEmail),
          emailHandle(patch.primaryEmail),
          identity,
        )
      : []),
    ...(patch.primaryPhone !== undefined
      ? planPrimaryPhoneChange(
          personId,
          phoneHandle(previous.primaryPhone),
          phoneHandle(patch.primaryPhone),
        )
      : []),
  ]
}

async function planPrimaryEmailChange(
  personId: string,
  previous: HandleValue | null,
  next: HandleValue | null,
  identity: DatabaseIdentity,
): Promise<Compilable[]> {
  const updatedAt = nowIso()
  const demote = db
    .updateTable('personEmails')
    .set({ isPrimary: 0, updatedAt })
    .where('personId', '=', personId)
    .where('isPrimary', '=', 1)
  if (!next) {
    const remove = db.deleteFrom('personEmails').where('personId', '=', personId)
    return [
      previous
        ? remove.where('normalizedEmail', '=', previous.normalized)
        : remove.where('isPrimary', '=', 1),
      demote,
    ]
  }
  return [
    demote,
    // A correction must not leave this person holding someone else's address.
    ...(previous && (await canHoldEmail(personId, previous, identity))
      ? [insertEmail(personId, previous, 0).onConflict((conflict) => conflict.doNothing())]
      : []),
    ...((await canHoldEmail(personId, next, identity))
      ? [
          insertEmail(personId, next, 1).onConflict((conflict) =>
            conflict
              .columns(['personId', 'normalizedEmail'])
              .doUpdateSet({ isPrimary: 1, updatedAt }),
          ),
        ]
      : [
          // Not ours to add, but a row this person already has is still the primary.
          db
            .updateTable('personEmails')
            .set({ isPrimary: 1, updatedAt })
            .where('personId', '=', personId)
            .where('normalizedEmail', '=', next.normalized),
        ]),
  ]
}

function planPrimaryPhoneChange(
  personId: string,
  previous: HandleValue | null,
  next: HandleValue | null,
): Compilable[] {
  const updatedAt = nowIso()
  const demote = db
    .updateTable('personPhones')
    .set({ isPrimary: 0, updatedAt })
    .where('personId', '=', personId)
    .where('isPrimary', '=', 1)
  if (!next) {
    const remove = db.deleteFrom('personPhones').where('personId', '=', personId)
    return [
      previous
        ? remove.where('normalizedPhone', '=', previous.normalized)
        : remove.where('isPrimary', '=', 1),
      demote,
    ]
  }
  return [
    demote,
    ...(previous
      ? [insertPhone(personId, previous, 0).onConflict((conflict) => conflict.doNothing())]
      : []),
    insertPhone(personId, next, 1).onConflict((conflict) =>
      conflict
        .columns(['personId', 'normalizedPhone'])
        .doUpdateSet({ phone: next.value, isPrimary: 1, updatedAt }),
    ),
  ]
}
