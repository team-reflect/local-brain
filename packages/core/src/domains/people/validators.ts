import type { People } from '@local-brain/db'
import type { NewRecord, RecordPatch } from '../../db/records'
import { normalizeEmail, squish, trimToNull } from '../../text/normalize'
import { requireText } from '../../validation'

export type NewPerson = NewRecord<People>
export type PersonPatch = RecordPatch<People>

function normalizePersonFields<T extends NewPerson | PersonPatch>(input: T): T {
  const out = { ...input }
  if (input.fullName !== undefined) out.fullName = squish(requireText('full name', input.fullName))
  if (input.preferredName !== undefined) out.preferredName = trimToNull(input.preferredName)
  if (input.headline !== undefined) out.headline = trimToNull(input.headline)
  if (input.primaryEmail !== undefined) out.primaryEmail = normalizeEmail(input.primaryEmail)
  if (input.primaryPhone !== undefined) out.primaryPhone = trimToNull(input.primaryPhone)
  if (input.location !== undefined) out.location = trimToNull(input.location)
  if (input.summary !== undefined) out.summary = trimToNull(input.summary)
  if (input.notes !== undefined) out.notes = trimToNull(input.notes)
  return out
}

/**
 * Normalize and validate a person write. `fullName` is `NOT NULL` in SQLite but
 * the schema still accepts `""`; this rejects that and folds emails to a single
 * comparison form so duplicate detection (`extraction/match.ts`) and storage
 * agree. Returns a cleaned copy — pure, so it is unit-tested directly.
 */
export function validateNewPerson(input: NewPerson): NewPerson {
  const clean = normalizePersonFields(input)
  return { ...clean, fullName: requireText('full name', clean.fullName) }
}

export function validatePersonPatch(patch: PersonPatch): PersonPatch {
  return normalizePersonFields(patch)
}
