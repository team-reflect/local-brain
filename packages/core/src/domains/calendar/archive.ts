import { db, dbForDatabase } from '../../db/client'
import { batch } from '../../db/commands'
import { newId } from '../../db/id'
import { activeDatabaseIdentity, type DatabaseIdentity } from '../../db/identity'
import { isAppError } from '../../errors'
import { contentChunkProjection } from '../../ingest/content-projection'
import {
  getCalendarAuthorizationStatus,
  listNativeCalendarEvents,
  listNativeCalendars,
  type CalendarEvent,
} from '../../ipc/calendar'
import { squish, trimToNull } from '../../text/normalize'
import {
  CALENDAR_SETTINGS_KEY,
  calendarSettingsSchema,
  defaultSelectedCalendarIds,
} from '../settings/calendar'
import { getSettingRaw } from '../settings/getters'
import {
  drainPendingRelationshipRecomputes,
  readPendingRecomputePersonIds,
} from './archive-recompute'
import {
  buildArchivedBodyText,
  buildParticipantRows,
  calendarCopyKey,
  collectNonSelfEventIdentities,
  currentUserEmails,
  effectiveEventEndMs,
  hasOtherHumanParticipant,
  isExternalIdentityUniqueConflict,
  matchesExistingCandidate,
  normalizeCalendarIdList,
  normalizeTitleForCrossSourceMatch,
  shouldArchiveCompletedCalendarEvent,
} from './archive-rules'
import {
  ensureAppleCalendarSourceId,
  loadArchivedCalendarCopies,
  loadExistingInteractionCandidates,
  loadExistingOccurrenceKeys,
} from './archive-store'
import { filterDisplayableCalendarEvents, resolveCalendarPeopleByEmail } from './events'
import { cleanCalendarNotes, extractMeetingUrl, resolveDisplayLocation } from './notes'

export { shouldArchiveCompletedCalendarEvent } from './archive-rules'

/**
 * Selective archival of completed macOS Apple Calendar (EventKit) events into
 * durable SQLite `interactions`, with exact idempotency and cross-source
 * deduplication against existing meetings and events (such as Granola notes).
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
  /** Optional callback invoked immediately after each event commits to SQLite. */
  onEventArchived?: (interactionId: string) => void
  /** Optional callback invoked when relationship intelligence recomputes succeed. */
  onRelationshipsRecomputed?: (count: number) => void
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
const MS_PER_DAY = 86_400_000
const DEFAULT_LOOKBACK_DAYS = 30
const MIN_LOOKBACK_DAYS = 1
const MAX_LOOKBACK_DAYS = 90
const DEFAULT_SETTLE_MINUTES = 15

function emptyResult(
  status: ArchiveCompletedCalendarEventsStatus,
  scanned = 0,
  skippedNoise = 0,
  skippedDuplicate = 0,
): ArchiveCompletedCalendarEventsResult {
  return { status, scanned, archived: 0, skippedNoise, skippedDuplicate, archivedIds: [] }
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

  const persistedPendingIds = await readPendingRecomputePersonIds(identity)
  const hadPersistedPending = persistedPendingIds.length > 0

  if (eligible.length === 0) {
    if (hadPersistedPending) {
      await drainPendingRelationshipRecomputes(
        new Set(persistedPendingIds),
        true,
        identity,
        nowIsoStr,
        options.onRelationshipsRecomputed,
      )
    }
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

  const [peopleByEmail, existingCandidates, archivedCopies] = await Promise.all([
    resolveCalendarPeopleByEmail(allHumanEmails, identity),
    loadExistingInteractionCandidates(identity, eligible, existingSource?.id ?? null),
    existingSource
      ? loadArchivedCalendarCopies(identity, eligible, existingSource.id)
      : new Map<string, Set<string>>(),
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
    // Same-title events on one calendar are distinct; across calendars they are
    // copies of one invite, as in filterDisplayableCalendarEvents.
    const copyCalendarIds = archivedCopies.get(
      calendarCopyKey(event.title, event.startsAt, effectiveEventEndMs(event)),
    )
    const isDuplicate =
      [...(copyCalendarIds ?? [])].some((calendarId) => calendarId !== event.calendarId) ||
      existingCandidates.some((candidate) =>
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
  }

  if (toArchive.length === 0) {
    if (hadPersistedPending) {
      await drainPendingRelationshipRecomputes(
        new Set(persistedPendingIds),
        true,
        identity,
        nowIsoStr,
        options.onRelationshipsRecomputed,
      )
    }
    return emptyResult('archived', completed.length, skippedNoise, skippedDuplicate)
  }

  const appleCalendarSourceId =
    existingSource?.id ??
    (await ensureAppleCalendarSourceId(
      identity,
      APPLE_CALENDAR_SOURCE_SLUG,
      APPLE_CALENDAR_SOURCE_NAME,
    ))
  const archivedIds: string[] = []
  const touchedPersonIds = new Set<string>(persistedPendingIds)
  let hasLoopError = false
  let loopError: unknown

  for (const event of toArchive) {
    try {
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
      const rawEndedAt = effectiveEventEndMs(event)
      const durationSeconds = Math.max(0, Math.round((rawEndedAt - event.startsAt) / 1000))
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
      options.onEventArchived?.(interactionId)
    } catch (error) {
      if (!hasLoopError) {
        hasLoopError = true
        loopError = error
      }
      // The brain changed underneath this pass, so no later write can succeed.
      // Anything else is specific to this event and must not block the rest.
      if (isAppError(error) && error.kind === 'stale') {
        loopError = error
        break
      }
    }
  }

  const isStaleLoopError = hasLoopError && isAppError(loopError) && loopError.kind === 'stale'
  if (!isStaleLoopError && (touchedPersonIds.size > 0 || hadPersistedPending)) {
    try {
      await drainPendingRelationshipRecomputes(
        touchedPersonIds,
        hadPersistedPending,
        identity,
        nowIsoStr,
        options.onRelationshipsRecomputed,
      )
    } catch (recomputeError) {
      if (!hasLoopError) throw recomputeError
    }
  }
  if (hasLoopError) {
    throw loopError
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
