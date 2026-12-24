import { z } from 'zod'
import { db, dbForDatabase } from '../../db/client'
import { execute } from '../../db/commands'
import type { DatabaseIdentity } from '../../db/identity'
import type { CalendarEvent } from '../../ipc/calendar'
import { normalizeEmail } from '../../text/normalize'
import {
  APPLE_CALENDAR_SOURCE_NAME,
  APPLE_CALENDAR_SOURCE_SLUG,
  calendarCopyKey,
  calendarDayKeyFromIso,
  normalizeTitleForCrossSourceMatch,
  type ExistingInteractionCandidate,
} from './archive-rules'

const MS_PER_HOUR = 3_600_000
const CANDIDATE_QUERY_PADDING_MS = 36 * MS_PER_HOUR
const SQL_IN_BATCH_SIZE = 200

export async function loadExistingOccurrenceKeys(
  identity: DatabaseIdentity,
  sourceId: string,
  occurrenceKeys: readonly string[],
): Promise<Set<string>> {
  const existing = new Set<string>()
  if (occurrenceKeys.length === 0) return existing

  const readDb = dbForDatabase(identity)
  for (let offset = 0; offset < occurrenceKeys.length; offset += SQL_IN_BATCH_SIZE) {
    const slice = occurrenceKeys.slice(offset, offset + SQL_IN_BATCH_SIZE)
    const rows = await readDb
      .selectFrom('externalIdentities')
      .select('externalId')
      .where('sourceId', '=', sourceId)
      .where('entityType', '=', 'interaction')
      .where('externalId', 'in', slice)
      .execute()
    for (const row of rows) {
      existing.add(row.externalId)
    }
  }
  return existing
}

const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/

function isAllDayInteractionRow(
  occurredAt: string,
  metadataJson: string | null,
): boolean {
  if (DATE_ONLY_RE.test(occurredAt.trim())) return true
  if (!metadataJson) return false
  try {
    const parsed: unknown = JSON.parse(metadataJson)
    return (
      typeof parsed === 'object' &&
      parsed !== null &&
      'allDay' in parsed &&
      (parsed as { allDay?: unknown }).allDay === true
    )
  } catch {
    return false
  }
}

function candidateWindow(events: readonly CalendarEvent[]): { startIso: string; endIso: string } {
  let minStart = events[0]!.startsAt
  let maxStart = events[0]!.startsAt
  for (const event of events) {
    if (event.startsAt < minStart) minStart = event.startsAt
    if (event.startsAt > maxStart) maxStart = event.startsAt
  }
  return {
    startIso: new Date(minStart - CANDIDATE_QUERY_PADDING_MS).toISOString(),
    endIso: new Date(maxStart + CANDIDATE_QUERY_PADDING_MS).toISOString(),
  }
}

const archivedIdentityMetadataSchema = z.object({
  calendarId: z.string(),
  startsAt: z.number(),
  endsAt: z.number(),
})

function parseArchivedIdentityMetadata(
  raw: string | null,
): z.infer<typeof archivedIdentityMetadataSchema> | null {
  if (!raw) return null
  try {
    return archivedIdentityMetadataSchema.safeParse(JSON.parse(raw)).data ?? null
  } catch {
    return null
  }
}

/**
 * Calendars each already-archived Apple Calendar meeting came from, keyed by
 * {@link calendarCopyKey}. The same invite on another calendar carries a different
 * event id, so the exact occurrence key cannot catch it once the selected
 * calendars change. Meetings the user archived in Local Brain are included so
 * another calendar's copy does not bring them back.
 */
export async function loadArchivedCalendarCopies(
  identity: DatabaseIdentity,
  events: readonly CalendarEvent[],
  sourceId: string,
): Promise<Map<string, Set<string>>> {
  const copies = new Map<string, Set<string>>()
  if (events.length === 0) return copies
  const { startIso, endIso } = candidateWindow(events)
  const rows = await dbForDatabase(identity)
    .selectFrom('externalIdentities as ei')
    .innerJoin('interactions as i', 'i.id', 'ei.entityId')
    .select(['i.title as title', 'ei.metadataJson as metadataJson'])
    .where('ei.sourceId', '=', sourceId)
    .where('ei.entityType', '=', 'interaction')
    .where('i.occurredAt', '>=', startIso)
    .where('i.occurredAt', '<=', endIso)
    .execute()
  for (const row of rows) {
    const metadata = parseArchivedIdentityMetadata(row.metadataJson)
    if (!row.title || !metadata) continue
    const key = calendarCopyKey(row.title, metadata.startsAt, metadata.endsAt)
    const calendarIds = copies.get(key)
    if (calendarIds) calendarIds.add(metadata.calendarId)
    else copies.set(key, new Set([metadata.calendarId]))
  }
  return copies
}

export async function loadExistingInteractionCandidates(
  identity: DatabaseIdentity,
  events: readonly CalendarEvent[],
  excludeSourceId: string | null,
): Promise<ExistingInteractionCandidate[]> {
  if (events.length === 0) return []

  const { startIso, endIso } = candidateWindow(events)
  const readDb = dbForDatabase(identity)

  let query = readDb
    .selectFrom('interactions')
    .select(['id', 'title', 'occurredAt', 'endedAt', 'metadataJson'])
    .where('archivedAt', 'is', null)
    .where('kind', 'in', ['meeting', 'event'])
    .where('occurredAt', 'is not', null)
    .where('occurredAt', '>=', startIso)
    .where('occurredAt', '<=', endIso)

  if (excludeSourceId !== null) {
    query = query.where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom('externalIdentities as ei')
            .select('ei.id')
            .where('ei.entityType', '=', 'interaction')
            .whereRef('ei.entityId', '=', 'interactions.id')
            .where('ei.sourceId', '=', excludeSourceId),
        ),
      ),
    )
  }

  const interactionRows = await query.execute()
  if (interactionRows.length === 0) return []

  const candidates = new Map<string, ExistingInteractionCandidate>()
  const interactionIds: string[] = []
  for (const row of interactionRows) {
    if (!row.occurredAt) continue
    const parsedMs = Date.parse(row.occurredAt)
    const parsedEndMs = row.endedAt ? Date.parse(row.endedAt) : Number.NaN
    candidates.set(row.id, {
      id: row.id,
      occurredAtMs: Number.isNaN(parsedMs) ? null : parsedMs,
      endedAtMs: Number.isNaN(parsedEndMs) ? null : parsedEndMs,
      isAllDay: isAllDayInteractionRow(row.occurredAt, row.metadataJson),
      calendarDay: calendarDayKeyFromIso(row.occurredAt),
      normalizedTitle: normalizeTitleForCrossSourceMatch(row.title),
      nonSelfEmails: new Set<string>(),
      nonSelfPersonIds: new Set<string>(),
    })
    interactionIds.push(row.id)
  }

  for (let offset = 0; offset < interactionIds.length; offset += SQL_IN_BATCH_SIZE) {
    const slice = interactionIds.slice(offset, offset + SQL_IN_BATCH_SIZE)
    const participantRows = await readDb
      .selectFrom('interactionParticipants as ip')
      .leftJoin('people as p', 'p.id', 'ip.personId')
      .select([
        'ip.interactionId as interactionId',
        'ip.personId as personId',
        'ip.handle as handle',
        'ip.normalizedHandle as normalizedHandle',
        'p.isSelf as isSelf',
        'p.primaryEmail as primaryEmail',
      ])
      .where('ip.interactionId', 'in', slice)
      .execute()

    for (const row of participantRows) {
      if (row.isSelf === 1) continue
      const candidate = candidates.get(row.interactionId)
      if (!candidate) continue
      if (row.personId) candidate.nonSelfPersonIds.add(row.personId)
      for (const rawEmail of [row.normalizedHandle, row.handle, row.primaryEmail]) {
        if (rawEmail && rawEmail.includes('@')) {
          const email = normalizeEmail(rawEmail)
          if (email) candidate.nonSelfEmails.add(email)
        }
      }
    }
  }

  return [...candidates.values()]
}

/** Find or create the Apple Calendar `sources` row, tolerating a concurrent insert. */
export async function ensureAppleCalendarSourceId(
  identity: DatabaseIdentity,
): Promise<string> {
  const readDb = dbForDatabase(identity)
  const existing = await readDb
    .selectFrom('sources')
    .select('id')
    .where('slug', '=', APPLE_CALENDAR_SOURCE_SLUG)
    .executeTakeFirst()
  if (existing) return existing.id

  const candidateId = `source_${APPLE_CALENDAR_SOURCE_SLUG}`
  await execute(
    db
      .insertInto('sources')
      .values({
        id: candidateId,
        slug: APPLE_CALENDAR_SOURCE_SLUG,
        name: APPLE_CALENDAR_SOURCE_NAME,
        description: 'Completed events selectively archived from macOS Apple Calendar (EventKit).',
      })
      .onConflict((conflict) => conflict.column('slug').doNothing()),
    identity,
  )

  const resolved = await readDb
    .selectFrom('sources')
    .select('id')
    .where('slug', '=', APPLE_CALENDAR_SOURCE_SLUG)
    .executeTakeFirst()
  return resolved?.id ?? candidateId
}
