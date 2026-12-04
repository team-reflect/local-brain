import { db, dbForDatabase } from '../../db/client'
import { batch, execute } from '../../db/commands'
import { newId } from '../../db/id'
import { activeDatabaseIdentity, type DatabaseIdentity } from '../../db/identity'
import { contentChunkProjection } from '../../ingest/content-projection'
import {
  getCalendarAuthorizationStatus,
  listNativeCalendarEvents,
  listNativeCalendars,
  type CalendarEvent,
} from '../../ipc/calendar'
import { normalizeEmail, squish, trimToNull } from '../../text/normalize'
import { recomputeRelationshipIntelligence } from '../relationships/recompute'
import {
  CALENDAR_SETTINGS_KEY,
  calendarSettingsSchema,
  defaultSelectedCalendarIds,
} from '../settings/calendar'
import { getSettingRaw } from '../settings/getters'
import {
  buildArchivedBodyText,
  buildParticipantRows,
  calendarDayKeyFromIso,
  calendarDayKeyFromMs,
  collectNonSelfEventIdentities,
  currentUserEmails,
  effectiveEventEndMs,
  hasOtherHumanParticipant,
  isExternalIdentityUniqueConflict,
  matchesExistingCandidate,
  normalizeCalendarIdList,
  normalizeTitleForCrossSourceMatch,
  shouldArchiveCompletedCalendarEvent,
  type ExistingInteractionCandidate,
} from './archive-rules'
import { filterDisplayableCalendarEvents, resolveCalendarPeopleByEmail } from './events'
import { cleanCalendarNotes, extractMeetingUrl, resolveDisplayLocation } from './notes'

export { shouldArchiveCompletedCalendarEvent } from './archive-rules'

/**
 * Selective archival of completed macOS Apple Calendar (EventKit) events into
 * durable SQLite `interactions`, with exact idempotency and cross-source
 * deduplication against Granola and legacy Google Calendar records.
 */

export const APPLE_CALENDAR_SOURCE_SLUG = 'apple_calendar'
export const APPLE_CALENDAR_SOURCE_NAME = 'Apple Calendar'

export interface ArchiveCompletedCalendarEventsOptions {
  /** Days before `now` to scan for completed events (default 30, clamped 1..90). */
  lookbackDays?: number
  /** Minutes after event end before archiving (default 15, non-negative). */
  settleMinutes?: number
  /** Reference timestamp for computing the archival window (defaults to `new Date()`). */
  now?: Date
  /** Pin all SQLite reads and writes to one captured brain identity. */
  expectedIdentity?: DatabaseIdentity
  /** Explicit EventKit calendar IDs to scan (overrides persisted selection). */
  calendarIds?: readonly string[]
}

export type ArchiveCompletedCalendarEventsStatus =
  | 'archived'
  | 'skipped_disabled'
  | 'skipped_unauthorized'
  | 'skipped_no_calendars'

export interface ArchiveCompletedCalendarEventsResult {
  status: ArchiveCompletedCalendarEventsStatus
  scanned: number
  archived: number
  skippedNoise: number
  skippedDuplicate: number
  archivedIds: string[]
}

const MS_PER_MINUTE = 60_000
const MS_PER_HOUR = 3_600_000
const MS_PER_DAY = 86_400_000
const DEFAULT_LOOKBACK_DAYS = 30
const MIN_LOOKBACK_DAYS = 1
const MAX_LOOKBACK_DAYS = 90
const DEFAULT_SETTLE_MINUTES = 15
const CANDIDATE_QUERY_PADDING_MS = 36 * MS_PER_HOUR
const SQL_IN_BATCH_SIZE = 200

function emptyResult(
  status: ArchiveCompletedCalendarEventsStatus,
  scanned = 0,
  skippedNoise = 0,
  skippedDuplicate = 0,
): ArchiveCompletedCalendarEventsResult {
  return { status, scanned, archived: 0, skippedNoise, skippedDuplicate, archivedIds: [] }
}

async function loadExistingOccurrenceKeys(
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

async function loadExistingInteractionCandidates(
  identity: DatabaseIdentity,
  events: readonly CalendarEvent[],
): Promise<ExistingInteractionCandidate[]> {
  if (events.length === 0) return []

  let minStart = events[0]!.startsAt
  let maxStart = events[0]!.startsAt
  for (const event of events) {
    if (event.startsAt < minStart) minStart = event.startsAt
    if (event.startsAt > maxStart) maxStart = event.startsAt
  }

  const queryStartIso = new Date(minStart - CANDIDATE_QUERY_PADDING_MS).toISOString()
  const queryEndIso = new Date(maxStart + CANDIDATE_QUERY_PADDING_MS).toISOString()
  const readDb = dbForDatabase(identity)

  const interactionRows = await readDb
    .selectFrom('interactions')
    .select(['id', 'title', 'occurredAt'])
    .where('archivedAt', 'is', null)
    .where('kind', 'in', ['meeting', 'event'])
    .where('occurredAt', 'is not', null)
    .where('occurredAt', '>=', queryStartIso)
    .where('occurredAt', '<=', queryEndIso)
    .execute()

  if (interactionRows.length === 0) return []

  const candidates = new Map<string, ExistingInteractionCandidate>()
  const interactionIds: string[] = []
  for (const row of interactionRows) {
    if (!row.occurredAt) continue
    const parsedMs = Date.parse(row.occurredAt)
    candidates.set(row.id, {
      id: row.id,
      occurredAtMs: Number.isNaN(parsedMs) ? null : parsedMs,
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

async function ensureAppleCalendarSourceId(identity: DatabaseIdentity): Promise<string> {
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

/**
 * Scan recently completed Apple Calendar events from the user's selected
 * calendars and selectively archive high-signal events into SQLite
 * `interactions`, with exact idempotency and cross-source deduplication.
 */
export async function archiveCompletedCalendarEvents(
  options: ArchiveCompletedCalendarEventsOptions = {},
): Promise<ArchiveCompletedCalendarEventsResult> {
  const identity = options.expectedIdentity ?? (await activeDatabaseIdentity())
  const rawSettings = await getSettingRaw(CALENDAR_SETTINGS_KEY, identity)
  const settings = calendarSettingsSchema.parse(rawSettings)

  if (!settings.enabled || !settings.archivePastEvents) {
    return emptyResult('skipped_disabled')
  }

  const authStatus = await getCalendarAuthorizationStatus()
  if (authStatus !== 'fullAccess') {
    return emptyResult('skipped_unauthorized')
  }

  const calendarIds =
    options.calendarIds !== undefined
      ? normalizeCalendarIdList(options.calendarIds)
      : settings.selectedCalendarIds !== null
        ? settings.selectedCalendarIds
        : defaultSelectedCalendarIds(await listNativeCalendars())

  if (calendarIds.length === 0) {
    return emptyResult('skipped_no_calendars')
  }

  const now = options.now ?? new Date()
  const nowMs = now.getTime()
  const nowIsoStr = now.toISOString()
  const rawLookback =
    options.lookbackDays !== undefined && Number.isFinite(options.lookbackDays)
      ? Math.floor(options.lookbackDays)
      : DEFAULT_LOOKBACK_DAYS
  const lookbackDays = Math.max(MIN_LOOKBACK_DAYS, Math.min(MAX_LOOKBACK_DAYS, rawLookback))
  const rawSettle =
    options.settleMinutes !== undefined && Number.isFinite(options.settleMinutes)
      ? Math.floor(options.settleMinutes)
      : DEFAULT_SETTLE_MINUTES
  const settleMinutes = Math.max(0, rawSettle)

  const cutoffMs = nowMs - settleMinutes * MS_PER_MINUTE
  const windowStartMs = nowMs - lookbackDays * MS_PER_DAY
  if (cutoffMs <= windowStartMs) {
    return emptyResult('archived')
  }

  const rawEvents = await listNativeCalendarEvents(
    { start: windowStartMs, end: cutoffMs },
    calendarIds,
  )
  const completed = filterDisplayableCalendarEvents(rawEvents).filter(
    (event) => effectiveEventEndMs(event) <= cutoffMs,
  )

  const eligible: CalendarEvent[] = []
  let skippedNoise = 0
  for (const event of completed) {
    if (shouldArchiveCompletedCalendarEvent(event)) {
      eligible.push(event)
    } else {
      skippedNoise += 1
    }
  }

  if (eligible.length === 0) {
    return emptyResult('archived', completed.length, skippedNoise, 0)
  }

  const readDb = dbForDatabase(identity)
  const existingSource = await readDb
    .selectFrom('sources')
    .select('id')
    .where('slug', '=', APPLE_CALENDAR_SOURCE_SLUG)
    .executeTakeFirst()

  const occurrenceKeys = eligible.map((event) => `${event.id}:${event.startsAt}`)
  const existingOccurrenceKeys = existingSource
    ? await loadExistingOccurrenceKeys(identity, existingSource.id, occurrenceKeys)
    : new Set<string>()

  const allHumanEmails: string[] = []
  for (const event of eligible) {
    if (event.organizer?.isPerson && event.organizer.email) {
      allHumanEmails.push(event.organizer.email)
    }
    for (const attendee of event.attendees) {
      if (attendee.isPerson && attendee.email) {
        allHumanEmails.push(attendee.email)
      }
    }
  }

  const [peopleByEmail, existingCandidates] = await Promise.all([
    resolveCalendarPeopleByEmail(allHumanEmails, identity),
    loadExistingInteractionCandidates(identity, eligible),
  ])

  const toArchive: CalendarEvent[] = []
  let skippedDuplicate = 0

  for (const event of eligible) {
    const occurrenceKey = `${event.id}:${event.startsAt}`
    if (existingOccurrenceKeys.has(occurrenceKey)) {
      skippedDuplicate += 1
      continue
    }

    const normalizedEventTitle = normalizeTitleForCrossSourceMatch(event.title)
    const nonSelf = collectNonSelfEventIdentities(event, peopleByEmail)
    const isDuplicate = existingCandidates.some((candidate) =>
      matchesExistingCandidate(
        event,
        normalizedEventTitle,
        nonSelf.emails,
        nonSelf.personIds,
        candidate,
      ),
    )

    if (isDuplicate) {
      skippedDuplicate += 1
      continue
    }

    toArchive.push(event)
    existingOccurrenceKeys.add(occurrenceKey)
    existingCandidates.push({
      id: occurrenceKey,
      occurredAtMs: event.startsAt,
      calendarDay: calendarDayKeyFromMs(event.startsAt),
      normalizedTitle: normalizedEventTitle,
      nonSelfEmails: nonSelf.emails,
      nonSelfPersonIds: nonSelf.personIds,
    })
  }

  if (toArchive.length === 0) {
    return emptyResult('archived', completed.length, skippedNoise, skippedDuplicate)
  }

  const appleCalendarSourceId =
    existingSource?.id ?? (await ensureAppleCalendarSourceId(identity))
  const archivedIds: string[] = []
  const touchedPersonIds = new Set<string>()

  for (const event of toArchive) {
    const interactionId = newId()
    const externalIdentityId = newId()
    const occurrenceKey = `${event.id}:${event.startsAt}`
    const selfEmails = currentUserEmails(event)
    const otherHuman = hasOtherHumanParticipant(event, selfEmails)
    const meetingUrl = extractMeetingUrl(event)
    const displayLocation = resolveDisplayLocation(event.location, meetingUrl)
    const cleanNotes = cleanCalendarNotes(event.notes)
    const title = squish(event.title)
    const bodyText = buildArchivedBodyText(cleanNotes, displayLocation, meetingUrl)
    const kind = otherHuman || meetingUrl !== null ? 'meeting' : 'event'
    const originalUrl = meetingUrl ?? trimToNull(event.url)
    const durationSeconds = Math.max(0, Math.round((event.endsAt - event.startsAt) / 1000))
    const metadataJson = JSON.stringify({
      provider: APPLE_CALENDAR_SOURCE_SLUG,
      calendarId: event.calendarId,
      calendarTitle: event.calendarTitle,
      calendarSource: event.calendarSource,
      allDay: event.allDay,
      recurring: event.recurring,
      location: displayLocation,
      meetingUrl,
    })

    const participantRows = buildParticipantRows(
      interactionId,
      event,
      peopleByEmail,
      appleCalendarSourceId,
    )
    const chunkInput = bodyText ? `${title}\n\n${bodyText}` : title
    const projection = await contentChunkProjection('interaction', interactionId, chunkInput, {
      databaseIdentity: identity,
      readExisting: false,
    })

    const rawEndedAt = effectiveEventEndMs(event)
    try {
      await batch(
        [
          db.insertInto('interactions').values({
            id: interactionId,
            kind,
            title,
            bodyText,
            occurredAt: new Date(event.startsAt).toISOString(),
            endedAt: new Date(rawEndedAt).toISOString(),
            durationSeconds,
            location: displayLocation,
            externalId: occurrenceKey,
            originalUrl,
            metadataJson,
          }),
          ...projection.statements,
          ...participantRows.map((row) => db.insertInto('interactionParticipants').values(row)),
          db.insertInto('externalIdentities').values({
            id: externalIdentityId,
            entityType: 'interaction',
            entityId: interactionId,
            sourceId: appleCalendarSourceId,
            kind: 'event',
            externalId: occurrenceKey,
            url: originalUrl,
            metadataJson: JSON.stringify({
              calendarId: event.calendarId,
              calendarTitle: event.calendarTitle,
              eventId: event.id,
              startsAt: event.startsAt,
              endsAt: rawEndedAt,
            }),
          }),
          db.insertInto('recordProvenance').values({
            id: newId(),
            recordType: 'interaction',
            recordId: interactionId,
            provenanceKind: 'imported',
            sourceId: appleCalendarSourceId,
            externalIdentityId,
            originalUrl,
            importedAt: nowIsoStr,
            metadataJson: JSON.stringify({
              provider: APPLE_CALENDAR_SOURCE_SLUG,
              calendarId: event.calendarId,
              calendarTitle: event.calendarTitle,
              occurrenceKey,
            }),
          }),
        ],
        identity,
      )
    } catch (error) {
      if (isExternalIdentityUniqueConflict(error)) {
        skippedDuplicate += 1
        continue
      }
      throw error
    }
    archivedIds.push(interactionId)

    for (const row of participantRows) {
      if (row.personId !== undefined) touchedPersonIds.add(row.personId)
    }
  }

  for (const personId of touchedPersonIds) {
    await recomputeRelationshipIntelligence(personId, { databaseIdentity: identity, asOf: nowIsoStr })
  }

  return {
    status: 'archived',
    scanned: completed.length,
    archived: archivedIds.length,
    skippedNoise,
    skippedDuplicate,
    archivedIds,
  }
}
