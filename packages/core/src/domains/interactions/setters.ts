import { db, dbForDatabase } from '../../db/client'
import { updateContentRecord } from '../../db/content-records'
import { batch } from '../../db/commands'
import { activeDatabaseIdentity, type DatabaseIdentity } from '../../db/identity'
import { newId } from '../../db/id'
import { nowIso } from '../../db/time'
import { contentChunkProjection } from '../../ingest/content-projection'
import { isValidEmail, normalizePhone, trimToNull } from '../../text/normalize'
import { isPhoneShaped, listEmailOwnerIds, listPhoneOwnerIds } from '../people/handles'
import { recomputeRecencyUpdate, recomputeRelationshipIntelligence } from '../relationships/recompute'
import {
  validateInteractionPatch,
  validateNewInteraction,
  type InteractionPatch,
  type NewInteraction,
} from './validators'

export type { InteractionPatch, NewInteraction } from './validators'

export interface InteractionParticipantInput {
  personId?: string
  role?: string
  handle?: string
  displayName?: string
  sourceId?: string
}

function normalizeHandle(handle: string | undefined): string | undefined {
  const trimmed = trimToNull(handle)
  if (!trimmed) return undefined
  // Usernames keep their letters, like the CLI: only phone-shaped handles become digits.
  const phone = isPhoneShaped(trimmed) ? normalizePhone(trimmed) : null
  return phone ?? trimmed.toLowerCase()
}

/**
 * Link a participant given only an email or phone to the one active person who
 * holds it. A handle nobody or several people hold stays unresolved.
 */
async function resolveParticipantPerson(
  participant: InteractionParticipantInput,
  identity: DatabaseIdentity,
): Promise<InteractionParticipantInput> {
  const handle = normalizeHandle(participant.handle)
  if (trimToNull(participant.personId) !== null || handle === undefined) return participant
  const readDb = dbForDatabase(identity)
  let ownerIds: ReadonlySet<string>
  if (isValidEmail(handle)) ownerIds = await listEmailOwnerIds(readDb, handle)
  else if (isPhoneShaped(handle)) ownerIds = await listPhoneOwnerIds(readDb, handle)
  else return participant
  const [personId, ...others] = ownerIds
  return personId !== undefined && others.length === 0 ? { ...participant, personId } : participant
}

interface ParticipantRow {
  id: string
  interactionId: string
  personId?: string
  role?: string
  handle?: string
  normalizedHandle?: string
  displayName?: string
  sourceId?: string
}

/**
 * Build the insert values for one participant, normalizing handle/display name.
 * Returns undefined when the row would carry no identity (no personId, handle,
 * or display name), since migration 0006's CHECK requires at least one of
 * person_id / normalized_handle / display_name to be present.
 */
function buildParticipantRow(
  interactionId: string,
  participant: InteractionParticipantInput,
): ParticipantRow | undefined {
  const personId = trimToNull(participant.personId) ?? undefined
  const role = trimToNull(participant.role) ?? undefined
  const handle = trimToNull(participant.handle) ?? undefined
  const normalizedHandle = normalizeHandle(participant.handle)
  const displayName = trimToNull(participant.displayName) ?? undefined
  if (personId === undefined && normalizedHandle === undefined && displayName === undefined) {
    return undefined
  }
  return {
    id: newId(),
    interactionId,
    ...(personId !== undefined ? { personId } : {}),
    ...(role !== undefined ? { role } : {}),
    ...(handle !== undefined ? { handle } : {}),
    ...(normalizedHandle !== undefined ? { normalizedHandle } : {}),
    ...(displayName !== undefined ? { displayName } : {}),
    ...(participant.sourceId !== undefined ? { sourceId: participant.sourceId } : {}),
  }
}

/**
 * Identity key matching migration 0006's unique indexes plus the CLI's name-only
 * guard, so two participant inputs that would collapse to the same row dedupe to
 * one. Person rows key on `(interactionId, personId)`; handle rows on
 * `(interactionId, normalizedHandle, role)`; name-only rows on
 * `(interactionId, displayName, role)`. The DB only enforces uniqueness for the
 * first two — name-only rows have no covering index — so without this dedupe the
 * desktop batch path would persist duplicate identical unresolved participants
 * in a single create (the CLI guards the same case on re-import).
 */
function participantIdentityKey(row: ParticipantRow): string {
  if (row.personId !== undefined) return `person\u0000${row.personId}`
  const role = row.role ?? ''
  if (row.normalizedHandle !== undefined) return `handle\u0000${row.normalizedHandle}\u0000${role}`
  return `name\u0000${row.displayName ?? ''}\u0000${role}`
}

/**
 * Create an interaction, body chunks, and participant links in one Rust
 * transaction pinned to the captured brain. Participants given only an email or
 * phone are linked to its single active owner. Any failed statement rolls the
 * whole multi-table write back (see `db_batch`).
 */
export async function createInteraction(
  input: NewInteraction,
  participants: readonly InteractionParticipantInput[] = [],
  expectedIdentity?: DatabaseIdentity,
): Promise<string> {
  const values = validateNewInteraction(input)
  const identity = expectedIdentity ?? (await activeDatabaseIdentity())
  const id = newId()
  const resolved = await Promise.all(
    participants.map((participant) => resolveParticipantPerson(participant, identity)),
  )
  const rowsByIdentity = new Map<string, ParticipantRow>()
  for (const participant of resolved) {
    const row = buildParticipantRow(id, participant)
    if (row === undefined) continue
    const key = participantIdentityKey(row)
    // The first mention wins; a repeat only fills in what it left out.
    rowsByIdentity.set(key, { ...row, ...rowsByIdentity.get(key) })
  }
  const participantRows = [...rowsByIdentity.values()]
  const projection = await contentChunkProjection('interaction', id, values.bodyText, {
    databaseIdentity: identity,
    readExisting: false,
  })
  const statements = [
    db.insertInto('interactions').values({ ...values, id }),
    ...projection.statements,
    ...participantRows.map((row) => db.insertInto('interactionParticipants').values(row)),
  ]
  await batch(statements, identity)
  // Relationship hints update after a relevant interaction (Plan 05 step 9).
  // Runs after the interaction transaction commits so the recompute sees it.
  // Only the participants actually inserted (with a real personId) count.
  for (const row of participantRows) {
    if (row.personId !== undefined) {
      await recomputeRelationshipIntelligence(row.personId, { databaseIdentity: identity })
    }
  }
  return id
}

/**
 * Update an interaction, refreshing body chunks atomically when body text
 * changes. A supplied identity rejects stale work after a brain switch.
 */
export function updateInteraction(
  id: string,
  patch: InteractionPatch,
  expectedIdentity?: DatabaseIdentity,
): Promise<number> {
  return updateContentRecord('interactions', id, validateInteractionPatch(patch), expectedIdentity)
}

/** Soft-delete an interaction and rederive when its participants were last seen. */
export async function archiveInteraction(id: string): Promise<number> {
  const now = nowIso()
  const [affected] = await batch([
    db.updateTable('interactions').set({ archivedAt: now, updatedAt: now }).where('id', '=', id),
    recomputeRecencyUpdate(now).where(
      'id',
      'in',
      db
        .selectFrom('interactionParticipants')
        .select('personId')
        .where('interactionId', '=', id)
        .where('personId', 'is not', null)
        .$narrowType<{ personId: string }>(),
    ),
  ])
  return affected ?? 0
}
