import type { Compilable } from 'kysely'
import { db } from '../../db/client'
import { newId } from '../../db/id'
import type { DatabaseIdentity } from '../../db/identity'
import { contentChunkProjection } from '../../ingest/content-projection'
import type { CalendarEvent } from '../../ipc/calendar'
import { squish, trimToNull } from '../../text/normalize'
import {
  APPLE_CALENDAR_SOURCE_SLUG,
  buildArchivedBodyText,
  buildParticipantRows,
  currentUserEmails,
  effectiveEventEndMs,
  hasOtherHumanParticipant,
} from './archive-rules'
import { calendarOccurrenceKey, type ResolvedCalendarPerson } from './events'
import { cleanCalendarNotes, extractMeetingUrl, resolveDisplayLocation } from './notes'

export interface EventArchiveContext {
  identity: DatabaseIdentity
  /** `sources.id` of the Apple Calendar source row. */
  sourceId: string
  peopleByEmail: ReadonlyMap<string, ResolvedCalendarPerson>
  /** ISO timestamp recorded as the provenance import time. */
  importedAt: string
}

/** One calendar event compiled for an atomic `batch(...)`. */
export interface PlannedEventArchive {
  interactionId: string
  /** Matched people whose relationship recency must be recomputed after commit. */
  personIds: string[]
  statements: Compilable[]
}

/**
 * Compile the interaction, search chunks, participants, external identity, and
 * provenance rows that archive one completed calendar event. Unlike other
 * interaction writes, the search text here includes the title.
 */
export async function planEventArchive(
  event: CalendarEvent,
  { identity, sourceId, peopleByEmail, importedAt }: EventArchiveContext,
): Promise<PlannedEventArchive> {
  const interactionId = newId()
  const externalIdentityId = newId()
  const occurrenceKey = calendarOccurrenceKey(event)
  const meetingUrl = extractMeetingUrl(event)
  const displayLocation = resolveDisplayLocation(event.location, meetingUrl)
  const title = squish(event.title)
  const bodyText = buildArchivedBodyText(
    cleanCalendarNotes(event.notes),
    displayLocation,
    meetingUrl,
  )
  const isMeeting =
    hasOtherHumanParticipant(event, currentUserEmails(event)) || meetingUrl !== null
  const originalUrl = meetingUrl ?? trimToNull(event.url)
  const endedAtMs = effectiveEventEndMs(event)

  const participantRows = buildParticipantRows(interactionId, event, peopleByEmail, sourceId)
  const projection = await contentChunkProjection(
    'interaction',
    interactionId,
    bodyText ? `${title}\n\n${bodyText}` : title,
    { databaseIdentity: identity, readExisting: false },
  )

  return {
    interactionId,
    personIds: participantRows.flatMap((row) => (row.personId !== undefined ? [row.personId] : [])),
    statements: [
      db.insertInto('interactions').values({
        id: interactionId,
        kind: isMeeting ? 'meeting' : 'event',
        title,
        bodyText,
        occurredAt: new Date(event.startsAt).toISOString(),
        endedAt: new Date(endedAtMs).toISOString(),
        durationSeconds: Math.max(0, Math.round((endedAtMs - event.startsAt) / 1000)),
        location: displayLocation,
        externalId: occurrenceKey,
        originalUrl,
        metadataJson: JSON.stringify({
          provider: APPLE_CALENDAR_SOURCE_SLUG,
          calendarId: event.calendarId,
          calendarTitle: event.calendarTitle,
          calendarSource: event.calendarSource,
          allDay: event.allDay,
          recurring: event.recurring,
          location: displayLocation,
          meetingUrl,
        }),
      }),
      ...projection.statements,
      ...participantRows.map((row) => db.insertInto('interactionParticipants').values(row)),
      db.insertInto('externalIdentities').values({
        id: externalIdentityId,
        entityType: 'interaction',
        entityId: interactionId,
        sourceId,
        kind: 'event',
        externalId: occurrenceKey,
        url: originalUrl,
        metadataJson: JSON.stringify({
          calendarId: event.calendarId,
          calendarTitle: event.calendarTitle,
          eventId: event.id,
          startsAt: event.startsAt,
          endsAt: endedAtMs,
        }),
      }),
      db.insertInto('recordProvenance').values({
        id: newId(),
        recordType: 'interaction',
        recordId: interactionId,
        provenanceKind: 'imported',
        sourceId,
        externalIdentityId,
        originalUrl,
        importedAt,
        metadataJson: JSON.stringify({
          provider: APPLE_CALENDAR_SOURCE_SLUG,
          calendarId: event.calendarId,
          calendarTitle: event.calendarTitle,
          occurrenceKey,
        }),
      }),
    ],
  }
}
