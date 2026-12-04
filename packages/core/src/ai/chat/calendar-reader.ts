import { sql, type RawBuilder } from 'kysely'
import { z } from 'zod'
import { db, dbForDatabase } from '../../db/client'
import type { DatabaseIdentity } from '../../db/identity'
import { localDateString } from '../../db/time'
import {
  cleanCalendarNotes,
  extractMeetingUrl,
  listLiveCalendarEventsInRange,
  resolveCalendarDateRange,
  type LiveCalendarAttendee,
  type LiveCalendarEvent,
} from '../../domains/calendar/events'
import { resolveDisplayLocation } from '../../domains/calendar/notes'
import {
  DEFAULT_CALENDAR_SETTINGS,
  defaultSelectedCalendarIds,
  getCalendarSettings,
} from '../../domains/settings/calendar'
import { isAppError } from '../../errors'
import { getCalendarAuthorizationStatus, listNativeCalendars } from '../../ipc/calendar'
import { toLikePattern } from '../../retrieval/match-query'
import { trimToNull } from '../../text/normalize'
import { ValidationError } from '../../validation'

/** Default number of calendar events returned by Chat's calendar read tool. */
export const DEFAULT_CHAT_CALENDAR_LIMIT = 30
/** Maximum number of calendar events returned by Chat's calendar read tool. */
export const MAX_CHAT_CALENDAR_LIMIT = 50

const MAX_CHAT_CALENDAR_NOTES_CHARS = 320
const MAX_CHAT_CALENDAR_ATTENDEES = 20
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/

/** Options for reading calendar events in Desktop Chat. */
export interface ChatCalendarReadOptions {
  /** Inclusive start bound (`YYYY-MM-DD` local date or ISO-8601 timestamp). */
  after?: string
  /** Inclusive end bound (`YYYY-MM-DD` local date or ISO-8601 timestamp). */
  before?: string
  /** Optional case-insensitive text filter across title, location, notes, calendar, and people. */
  query?: string
  /** Maximum events to return (clamped to `1..MAX_CHAT_CALENDAR_LIMIT`). */
  limit?: number
  /** Reference timestamp for computing date defaults (defaults to `new Date()`). */
  now?: Date
  /** Optional pinned database identity for SQLite reads. */
  databaseIdentity?: DatabaseIdentity
}

/** Concise attendee/organizer shape returned to Chat. */
export interface ChatCalendarAttendee {
  name: string | null
  email: string | null
  status: string | null
  isCurrentUser: boolean
  personId: string | null
  personName: string | null
}

/** Bounded, structured calendar event returned to Chat. */
export interface ChatCalendarEvent {
  /** Present only for SQLite fallback rows so Chat citations map to real stored records. */
  recordType?: 'interaction'
  recordId?: string
  recordRef?: string
  title: string
  /** Local-offset ISO-8601 timestamp for live EventKit events, or stored timestamp for SQLite rows. */
  startsAt: string
  endsAt: string | null
  allDay: boolean
  calendarTitle: string | null
  displayLocation: string | null
  meetingUrl: string | null
  organizer: ChatCalendarAttendee | null
  attendees: ChatCalendarAttendee[]
  cleanNotes: string | null
}

/** Structured result returned by Chat's `get_calendar_events` read tool. */
export interface ChatCalendarResult {
  calendarSource: 'eventkit' | 'database'
  after: string
  before: string
  query?: string
  count: number
  events: ChatCalendarEvent[]
}

const interactionCalendarMetadataSchema = z
  .object({
    calendarTitle: z.string().nullish(),
    allDay: z.boolean().nullish(),
  })
  .passthrough()

interface DatabaseCalendarRow {
  id: string
  title: string | null
  occurredAt: string
  endedAt: string | null
  location: string | null
  originalUrl: string | null
  summary: string | null
  bodyText: string | null
  metadataJson: string | null
  updatedAt: string
  isAllDay: number | null
  venueName: string | null
  address: string | null
}

interface DatabaseParticipantRow {
  interactionId: string
  role: string | null
  handle: string | null
  displayName: string | null
  personId: string | null
  personName: string | null
  isSelf: number | null
}

function formatLocalIsoTimestamp(epochMs: number): string {
  const date = new Date(epochMs)
  const year = String(date.getFullYear()).padStart(4, '0')
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  const hours = String(date.getHours()).padStart(2, '0')
  const minutes = String(date.getMinutes()).padStart(2, '0')
  const seconds = String(date.getSeconds()).padStart(2, '0')
  const offsetMinutes = -date.getTimezoneOffset()
  const sign = offsetMinutes >= 0 ? '+' : '-'
  const absOffset = Math.abs(offsetMinutes)
  const offsetHours = String(Math.floor(absOffset / 60)).padStart(2, '0')
  const offsetMins = String(absOffset % 60).padStart(2, '0')
  return `${year}-${month}-${day}T${hours}:${minutes}:${seconds}${sign}${offsetHours}:${offsetMins}`
}

function truncateNotes(text: string | null): string | null {
  if (!text) return null
  const normalized = text.replace(/\n{3,}/g, '\n\n').trim()
  if (normalized.length === 0) return null
  if (normalized.length <= MAX_CHAT_CALENDAR_NOTES_CHARS) return normalized
  return `${normalized.slice(0, MAX_CHAT_CALENDAR_NOTES_CHARS - 1).trimEnd()}…`
}

function mapLiveAttendee(attendee: LiveCalendarAttendee): ChatCalendarAttendee {
  return {
    name: trimToNull(attendee.name),
    email: trimToNull(attendee.email),
    status: attendee.status,
    isCurrentUser: attendee.isCurrentUser,
    personId: attendee.personId,
    personName: attendee.personName,
  }
}

function mapLiveEvent(event: LiveCalendarEvent): ChatCalendarEvent {
  const personAttendees = event.attendees
    .filter((attendee) => attendee.isPerson)
    .slice(0, MAX_CHAT_CALENDAR_ATTENDEES)
    .map(mapLiveAttendee)

  return {
    title: trimToNull(event.title) ?? '(Untitled event)',
    startsAt: formatLocalIsoTimestamp(event.startsAt),
    endsAt: formatLocalIsoTimestamp(event.endsAt),
    allDay: event.allDay,
    calendarTitle: trimToNull(event.calendarTitle),
    displayLocation: event.displayLocation,
    meetingUrl: event.meetingUrl,
    organizer: event.organizer && event.organizer.isPerson ? mapLiveAttendee(event.organizer) : null,
    attendees: personAttendees,
    cleanNotes: truncateNotes(event.cleanNotes),
  }
}

function parseCalendarMetadata(raw: string | null): {
  calendarTitle: string | null
  allDay: boolean | null
} {
  if (!raw) return { calendarTitle: null, allDay: null }
  try {
    const parsed = interactionCalendarMetadataSchema.safeParse(JSON.parse(raw))
    if (!parsed.success) return { calendarTitle: null, allDay: null }
    return {
      calendarTitle: trimToNull(parsed.data.calendarTitle),
      allDay: parsed.data.allDay ?? null,
    }
  } catch {
    return { calendarTitle: null, allDay: null }
  }
}

function normalizedDatabaseDedupeKey(occurredAt: string, title: string | null): string | null {
  const timeKey = occurredAt.trim().slice(0, 16)
  const rawTitle = (title ?? '').trim().toLowerCase()
  const stripped = rawTitle.startsWith('calendar:') ? rawTitle.slice('calendar:'.length).trim() : rawTitle
  const collapsed = stripped.replace(/\s+/g, ' ')
  if (!timeKey || !collapsed) return null
  return `${timeKey}|${collapsed}`
}

function databaseEventRichness(event: ChatCalendarEvent, rawTitle: string | null): number {
  let score = 0
  if (event.displayLocation) score += 3
  if (event.meetingUrl) score += 2
  if (event.endsAt) score += 2
  if (event.cleanNotes) score += 2
  if (event.attendees.length > 0 || event.organizer !== null) score += 2
  if (event.calendarTitle) score += 1
  if (rawTitle && !rawTitle.trim().toLowerCase().startsWith('calendar:')) score += 1
  return score
}

async function readDatabaseCalendarEvents(
  after: string,
  before: string,
  startMs: number,
  endMs: number,
  query: string | undefined,
  limit: number,
  databaseIdentity?: DatabaseIdentity,
): Promise<ChatCalendarEvent[]> {
  const readDb = databaseIdentity ? dbForDatabase(databaseIdentity) : db
  const startIso = new Date(startMs).toISOString()
  const endIso = new Date(endMs).toISOString()
  const afterDate = DATE_ONLY_RE.test(after) ? after : localDateString(new Date(startMs))
  const beforeDate = DATE_ONLY_RE.test(before) ? before : localDateString(new Date(endMs))

  const clauses: RawBuilder<unknown>[] = [
    sql`interactions.archived_at IS NULL`,
    sql`interactions.kind IN ('event', 'meeting')`,
    sql`interactions.occurred_at IS NOT NULL`,
    sql`(
      (length(interactions.occurred_at) = 10 AND interactions.occurred_at >= ${afterDate} AND interactions.occurred_at <= ${beforeDate})
      OR (length(interactions.occurred_at) > 10 AND julianday(interactions.occurred_at) >= julianday(${startIso}) AND julianday(interactions.occurred_at) <= julianday(${endIso}))
    )`,
  ]

  const likePattern = query ? toLikePattern(query.toLowerCase()) : null
  if (likePattern) {
    clauses.push(sql`(
      lower(COALESCE(interactions.title, '')) LIKE ${likePattern} ESCAPE '\\'
      OR lower(COALESCE(interactions.location, '')) LIKE ${likePattern} ESCAPE '\\'
      OR lower(COALESCE(interactions.summary, '')) LIKE ${likePattern} ESCAPE '\\'
      OR lower(COALESCE(interactions.body_text, '')) LIKE ${likePattern} ESCAPE '\\'
      OR lower(COALESCE(ied.venue_name, '')) LIKE ${likePattern} ESCAPE '\\'
      OR lower(COALESCE(ied.address, '')) LIKE ${likePattern} ESCAPE '\\'
      OR EXISTS (
        SELECT 1
        FROM interaction_participants ip
        LEFT JOIN people p ON p.id = ip.person_id AND p.archived_at IS NULL
        WHERE ip.interaction_id = interactions.id
          AND (
            lower(COALESCE(p.full_name, '')) LIKE ${likePattern} ESCAPE '\\'
            OR lower(COALESCE(ip.display_name, '')) LIKE ${likePattern} ESCAPE '\\'
            OR lower(COALESCE(ip.handle, '')) LIKE ${likePattern} ESCAPE '\\'
          )
      )
    )`)
  }

  const fetchLimit = Math.min(limit * 3, MAX_CHAT_CALENDAR_LIMIT * 3)
  const rows = (
    await sql<DatabaseCalendarRow>`
      SELECT
        interactions.id AS "id",
        interactions.title AS "title",
        interactions.occurred_at AS "occurredAt",
        interactions.ended_at AS "endedAt",
        interactions.location AS "location",
        interactions.original_url AS "originalUrl",
        interactions.summary AS "summary",
        substr(interactions.body_text, 1, 1600) AS "bodyText",
        interactions.metadata_json AS "metadataJson",
        interactions.updated_at AS "updatedAt",
        ied.is_all_day AS "isAllDay",
        ied.venue_name AS "venueName",
        ied.address AS "address"
      FROM interactions
      LEFT JOIN interaction_event_details ied ON ied.interaction_id = interactions.id
      WHERE ${sql.join(clauses, sql` AND `)}
      ORDER BY interactions.occurred_at ASC, interactions.id ASC
      LIMIT ${fetchLimit}
    `.execute(readDb)
  ).rows

  if (rows.length === 0) {
    return []
  }

  const interactionIds = rows.map((row) => row.id)
  const participantRows = (
    await sql<DatabaseParticipantRow>`
      SELECT
        ip.interaction_id AS "interactionId",
        ip.role AS "role",
        ip.handle AS "handle",
        ip.display_name AS "displayName",
        p.id AS "personId",
        p.full_name AS "personName",
        p.is_self AS "isSelf"
      FROM interaction_participants ip
      LEFT JOIN people p ON p.id = ip.person_id AND p.archived_at IS NULL
      WHERE ip.interaction_id IN (${sql.join(interactionIds.map((id) => sql`${id}`))})
      ORDER BY ip.id ASC
    `.execute(readDb)
  ).rows

  const participantsByInteraction = new Map<string, DatabaseParticipantRow[]>()
  for (const participant of participantRows) {
    const list = participantsByInteraction.get(participant.interactionId)
    if (list) {
      list.push(participant)
    } else {
      participantsByInteraction.set(participant.interactionId, [participant])
    }
  }

  const winners: Array<{
    event: ChatCalendarEvent
    richness: number
    updatedAt: string
  }> = []
  const byDedupeKey = new Map<string, number>()

  for (const row of rows) {
    const metadata = parseCalendarMetadata(row.metadataJson)
    const rawLocation =
      trimToNull(row.location) ??
      trimToNull([trimToNull(row.venueName), trimToNull(row.address)].filter(Boolean).join(', '))
    const meetingUrl = extractMeetingUrl({
      url: row.originalUrl,
      location: rawLocation,
      notes: row.bodyText,
    })
    const displayLocation = resolveDisplayLocation(rawLocation, meetingUrl)
    const cleanNotes = truncateNotes(cleanCalendarNotes(trimToNull(row.summary) ?? row.bodyText))

    const rawParticipants = participantsByInteraction.get(row.id) ?? []
    let organizer: ChatCalendarAttendee | null = null
    const attendees: ChatCalendarAttendee[] = []
    for (const participant of rawParticipants) {
      const mapped: ChatCalendarAttendee = {
        name: trimToNull(participant.displayName) ?? trimToNull(participant.personName),
        email: trimToNull(participant.handle),
        status: null,
        isCurrentUser: participant.isSelf === 1,
        personId: participant.personId,
        personName: participant.personName,
      }
      if (!organizer && participant.role?.toLowerCase() === 'organizer') {
        organizer = mapped
      } else if (attendees.length < MAX_CHAT_CALENDAR_ATTENDEES) {
        attendees.push(mapped)
      }
    }

    const event: ChatCalendarEvent = {
      recordType: 'interaction',
      recordId: row.id,
      recordRef: `interaction:${row.id}`,
      title: trimToNull(row.title) ?? '(Untitled event)',
      startsAt: row.occurredAt,
      endsAt: row.endedAt,
      allDay: row.isAllDay === 1 || metadata.allDay === true,
      calendarTitle: metadata.calendarTitle,
      displayLocation,
      meetingUrl,
      organizer,
      attendees,
      cleanNotes,
    }

    const richness = databaseEventRichness(event, row.title)
    const dedupeKey = normalizedDatabaseDedupeKey(row.occurredAt, row.title)
    if (!dedupeKey) {
      winners.push({ event, richness, updatedAt: row.updatedAt })
      continue
    }

    const existingIndex = byDedupeKey.get(dedupeKey)
    if (existingIndex === undefined) {
      byDedupeKey.set(dedupeKey, winners.length)
      winners.push({ event, richness, updatedAt: row.updatedAt })
      continue
    }

    const existing = winners[existingIndex]
    if (
      existing &&
      (richness > existing.richness ||
        (richness === existing.richness && row.updatedAt > existing.updatedAt))
    ) {
      winners[existingIndex] = { event, richness, updatedAt: row.updatedAt }
    }
  }

  return winners.slice(0, limit).map((entry) => entry.event)
}

/**
 * Read calendar events for Desktop Chat.
 *
 * Uses live Apple Calendar (EventKit) when `settings['calendar.v1'].enabled === true`
 * and macOS authorization is `'fullAccess'`. Otherwise — or if live EventKit fails —
 * falls back cleanly to non-archived SQLite calendar/meeting interactions.
 */
export async function readChatCalendarEvents(
  options: ChatCalendarReadOptions = {},
): Promise<ChatCalendarResult> {
  const range = resolveCalendarDateRange({
    ...(options.after !== undefined ? { after: options.after } : {}),
    ...(options.before !== undefined ? { before: options.before } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  })
  const query = trimToNull(options.query) ?? undefined
  const limit =
    options.limit === undefined || !Number.isFinite(options.limit)
      ? DEFAULT_CHAT_CALENDAR_LIMIT
      : Math.max(1, Math.min(MAX_CHAT_CALENDAR_LIMIT, Math.floor(options.limit)))

  let settings = DEFAULT_CALENDAR_SETTINGS
  try {
    settings = await getCalendarSettings(options.databaseIdentity)
  } catch (error) {
    if (isAppError(error) && error.kind === 'stale') {
      throw error
    }
  }

  if (settings.enabled) {
    try {
      const authStatus = await getCalendarAuthorizationStatus()
      if (authStatus === 'fullAccess') {
        const calendarIds =
          settings.selectedCalendarIds !== null
            ? settings.selectedCalendarIds
            : defaultSelectedCalendarIds(await listNativeCalendars())

        if (calendarIds.length === 0) {
          return {
            calendarSource: 'eventkit',
            after: range.after,
            before: range.before,
            ...(query ? { query } : {}),
            count: 0,
            events: [],
          }
        }

        const liveEvents = await listLiveCalendarEventsInRange({
          after: range.after,
          before: range.before,
          calendarIds,
          ...(query ? { query } : {}),
          limit,
          ...(options.now !== undefined ? { now: options.now } : {}),
          ...(options.databaseIdentity !== undefined
            ? { databaseIdentity: options.databaseIdentity }
            : {}),
        })
        const events = liveEvents.map(mapLiveEvent)
        return {
          calendarSource: 'eventkit',
          after: range.after,
          before: range.before,
          ...(query ? { query } : {}),
          count: events.length,
          events,
        }
      }
    } catch (error) {
      if (error instanceof ValidationError || (isAppError(error) && error.kind === 'stale')) {
        throw error
      }
      // Fall back to stored SQLite calendar/meeting interactions when EventKit is unavailable.
    }
  }

  const events = await readDatabaseCalendarEvents(
    range.after,
    range.before,
    range.startMs,
    range.endMs,
    query,
    limit,
    options.databaseIdentity,
  )
  return {
    calendarSource: 'database',
    after: range.after,
    before: range.before,
    ...(query ? { query } : {}),
    count: events.length,
    events,
  }
}
