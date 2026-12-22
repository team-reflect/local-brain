import { sql } from 'kysely'
import { readDatabase } from '../../db/client'
import type { DatabaseIdentity } from '../../db/identity'
import { localDateString } from '../../db/time'
import {
  listNativeCalendarEvents,
  type CalendarAttendee,
  type CalendarEvent,
} from '../../ipc/calendar'
import { normalizeEmail, trimToNull } from '../../text/normalize'
import {
  addLocalDays,
  resolveCalendarDateRange,
  startOfLocalDay,
  type CalendarDateRangeInput,
} from './date-range'
import { cleanCalendarNotes, extractMeetingUrl, resolveDisplayLocation } from './notes'

export {
  resolveCalendarDateRange,
  type CalendarDateRangeInput,
  type ResolvedCalendarDateRange,
} from './date-range'
export { cleanCalendarNotes, extractMeetingUrl } from './notes'

/**
 * Live calendar display policy, video link extraction, note cleaning, and
 * Local Brain CRM person enrichment for native EventKit events.
 */

export interface LiveCalendarAttendee extends CalendarAttendee {
  /** Matched non-archived Local Brain person ID, or `null` if unknown. */
  personId: string | null
  /** Matched Local Brain person full name, or `null` if unknown. */
  personName: string | null
}

export interface LiveCalendarEvent extends Omit<CalendarEvent, 'organizer' | 'attendees'> {
  /** Stable per-occurrence key (`${id}:${startsAt}`), safe for recurring events. */
  occurrenceKey: string
  /** Extracted video conference URL (Zoom, Google Meet, Teams, etc.), if present. */
  meetingUrl: string | null
  /** Physical or room location, or `null` when `location` only holds `meetingUrl`. */
  displayLocation: string | null
  /** Human-readable notes with Google Meet boilerplate and HTML markup cleaned. */
  cleanNotes: string | null
  organizer: LiveCalendarAttendee | null
  attendees: LiveCalendarAttendee[]
}

export interface ListLiveUpcomingEventsOptions {
  /** Number of local days to query starting from local midnight of `now` (clamped to 1..365). */
  days: number
  /** Native EventKit calendar identifiers to include. */
  calendarIds: readonly string[]
  /** Reference timestamp for computing the local day window (defaults to `new Date()`). */
  now?: Date
}

export interface ListLiveCalendarEventsInRangeOptions extends CalendarDateRangeInput {
  /** Native EventKit calendar identifiers to include. */
  calendarIds: readonly string[]
  /** Optional case-insensitive text filter matched across title, location, notes, calendar, and people. */
  query?: string
  /** Max events to return (clamped to 1..200; defaults to 50). */
  limit?: number
  /** Optional pinned database identity for CRM person resolution. */
  databaseIdentity?: DatabaseIdentity
}

export interface ResolvedCalendarPerson {
  id: string
  fullName: string
}

const PLACEHOLDER_TITLES = new Set(['block', 'busy'])
const MIN_DAYS = 1
const MAX_DAYS = 365
const DEFAULT_RANGE_LIMIT = 50
const MAX_RANGE_LIMIT = 200
const EMAIL_QUERY_BATCH_SIZE = 200

/** Stable key for one occurrence of a (possibly recurring) event; also its durable external id. */
export function calendarOccurrenceKey(event: Pick<CalendarEvent, 'id' | 'startsAt'>): string {
  return `${event.id}:${event.startsAt}`
}

/** True when the current user explicitly declined this event. */
export function isDeclinedByCurrentUser(event: CalendarEvent): boolean {
  return event.attendees.some(
    (attendee) => attendee.isCurrentUser && attendee.status === 'declined',
  )
}

function isDisplayableEvent(event: CalendarEvent): boolean {
  if (event.canceled || isDeclinedByCurrentUser(event)) {
    return false
  }
  const normalizedTitle = event.title.trim().toLowerCase()
  if (normalizedTitle.length === 0 || PLACEHOLDER_TITLES.has(normalizedTitle)) {
    return false
  }
  return true
}

function duplicatePreferenceScore(event: CalendarEvent): number {
  if (event.organizer?.isCurrentUser) return 3
  if (event.attendees.some((attendee) => attendee.isCurrentUser && attendee.status === 'accepted')) {
    return 2
  }
  if (
    event.attendees.some((attendee) => attendee.isCurrentUser && attendee.status === 'tentative')
  ) {
    return 1
  }
  return 0
}

function compareCalendarEvents(first: CalendarEvent, second: CalendarEvent): number {
  const firstDay = localDateString(new Date(first.startsAt))
  const secondDay = localDateString(new Date(second.startsAt))
  if (firstDay !== secondDay) {
    return firstDay.localeCompare(secondDay)
  }
  if (first.allDay !== second.allDay) {
    return first.allDay ? -1 : 1
  }
  if (first.startsAt !== second.startsAt) {
    return first.startsAt - second.startsAt
  }
  return first.title.localeCompare(second.title)
}

/**
 * Filter raw native calendar events to displayable occurrences, deduplicate
 * repeated or cross-calendar copies (preferring the calendar where the current
 * user is organizer/accepted), keep all-day events, and sort chronologically
 * with all-day events first on each local day.
 */
export function filterDisplayableCalendarEvents(events: readonly CalendarEvent[]): CalendarEvent[] {
  const kept: CalendarEvent[] = []
  const byOccurrenceKey = new Map<string, number>()
  const bySemanticKey = new Map<string, number[]>()

  for (const event of events) {
    if (!isDisplayableEvent(event)) {
      continue
    }

    const occurrenceKey = calendarOccurrenceKey(event)
    const semanticKey = `${event.title.trim().toLowerCase()}|${event.allDay ? '1' : '0'}|${event.startsAt}|${event.endsAt}`

    let existingIndex = byOccurrenceKey.get(occurrenceKey)
    if (existingIndex === undefined) {
      // Only collapse distinct IDs across different calendars (e.g. a shared invite
      // appearing on two enabled accounts); keep distinct events on the same calendar
      // so same-title conflicts stay visible.
      const semanticCandidates = bySemanticKey.get(semanticKey)
      if (semanticCandidates) {
        existingIndex = semanticCandidates.find((idx) => {
          const candidate = kept[idx]
          return candidate !== undefined && candidate.calendarId !== event.calendarId
        })
      }
    }

    if (existingIndex === undefined) {
      const nextIndex = kept.length
      kept.push(event)
      byOccurrenceKey.set(occurrenceKey, nextIndex)
      const list = bySemanticKey.get(semanticKey)
      if (list) {
        list.push(nextIndex)
      } else {
        bySemanticKey.set(semanticKey, [nextIndex])
      }
      continue
    }

    const existing = kept[existingIndex]
    if (existing && duplicatePreferenceScore(event) > duplicatePreferenceScore(existing)) {
      kept[existingIndex] = event
      byOccurrenceKey.set(occurrenceKey, existingIndex)
    }
  }

  return kept.sort(compareCalendarEvents)
}

/**
 * Batch-resolve normalized attendee/organizer emails against non-archived Local
 * Brain people (`person_emails` joined with `people`).
 */
export async function resolveCalendarPeopleByEmail(
  emails: readonly string[],
  databaseIdentity?: DatabaseIdentity,
): Promise<Map<string, ResolvedCalendarPerson>> {
  const uniqueEmails: string[] = []
  const seen = new Set<string>()
  for (const rawEmail of emails) {
    const normalized = normalizeEmail(rawEmail)
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized)
      uniqueEmails.push(normalized)
    }
  }

  const resolved = new Map<string, ResolvedCalendarPerson>()
  if (uniqueEmails.length === 0) {
    return resolved
  }

  const readDb = readDatabase(databaseIdentity)

  for (let offset = 0; offset < uniqueEmails.length; offset += EMAIL_QUERY_BATCH_SIZE) {
    const batch = uniqueEmails.slice(offset, offset + EMAIL_QUERY_BATCH_SIZE)
    const rows = await readDb
      .selectFrom('personEmails')
      .innerJoin('people', 'people.id', 'personEmails.personId')
      .select([
        'personEmails.normalizedEmail as normalizedEmail',
        'people.id as id',
        'people.fullName as fullName',
      ])
      .where('people.archivedAt', 'is', null)
      .where('personEmails.normalizedEmail', 'in', batch)
      .orderBy('personEmails.isPrimary', 'desc')
      .orderBy('people.fullName', 'asc')
      .execute()

    for (const row of rows) {
      const key = normalizeEmail(row.normalizedEmail)
      if (key && !resolved.has(key)) {
        resolved.set(key, { id: row.id, fullName: row.fullName })
      }
    }

    const unmatched = batch.filter((email) => !resolved.has(email))
    if (unmatched.length > 0) {
      const primaryRows = await readDb
        .selectFrom('people')
        .select(['people.id as id', 'people.fullName as fullName', 'people.primaryEmail as primaryEmail'])
        .where('people.archivedAt', 'is', null)
        .where(sql<string>`lower(people.primary_email)`, 'in', unmatched)
        .orderBy('people.fullName', 'asc')
        .execute()

      for (const row of primaryRows) {
        const key = normalizeEmail(row.primaryEmail)
        if (key && !resolved.has(key)) {
          resolved.set(key, { id: row.id, fullName: row.fullName })
        }
      }
    }
  }

  return resolved
}

function enrichAttendee(
  attendee: CalendarAttendee,
  peopleByEmail: ReadonlyMap<string, ResolvedCalendarPerson>,
): LiveCalendarAttendee {
  const normalized = normalizeEmail(attendee.email)
  const matched = normalized ? peopleByEmail.get(normalized) : undefined
  return {
    ...attendee,
    personId: matched?.id ?? null,
    personName: matched?.fullName ?? null,
  }
}

function liveEventMatchesQuery(event: LiveCalendarEvent, queryLower: string): boolean {
  const fields: Array<string | null | undefined> = [
    event.title,
    event.displayLocation,
    event.location,
    event.cleanNotes,
    event.calendarTitle,
    event.calendarSource,
    event.organizer?.name,
    event.organizer?.email,
    event.organizer?.personName,
  ]
  for (const field of fields) {
    if (field && field.toLowerCase().includes(queryLower)) {
      return true
    }
  }
  for (const attendee of event.attendees) {
    if (
      attendee.name.toLowerCase().includes(queryLower) ||
      (attendee.email && attendee.email.toLowerCase().includes(queryLower)) ||
      (attendee.personName && attendee.personName.toLowerCase().includes(queryLower))
    ) {
      return true
    }
  }
  return false
}

async function enrichDisplayableCalendarEvents(
  rawEvents: readonly CalendarEvent[],
  databaseIdentity?: DatabaseIdentity,
): Promise<LiveCalendarEvent[]> {
  const displayable = filterDisplayableCalendarEvents(rawEvents)

  const emails: string[] = []
  for (const event of displayable) {
    if (event.organizer?.email) {
      emails.push(event.organizer.email)
    }
    for (const attendee of event.attendees) {
      if (attendee.email) {
        emails.push(attendee.email)
      }
    }
  }

  const peopleByEmail = await resolveCalendarPeopleByEmail(emails, databaseIdentity)

  return displayable.map((event) => {
    const meetingUrl = extractMeetingUrl(event)
    return {
      ...event,
      occurrenceKey: calendarOccurrenceKey(event),
      meetingUrl,
      displayLocation: resolveDisplayLocation(event.location, meetingUrl),
      cleanNotes: cleanCalendarNotes(event.notes),
      organizer: event.organizer ? enrichAttendee(event.organizer, peopleByEmail) : null,
      attendees: event.attendees.map((attendee) => enrichAttendee(attendee, peopleByEmail)),
    }
  })
}

/**
 * Fetch live upcoming EventKit events across `[startOfLocalDay(now), startOfLocalDay(now) + days)`,
 * apply display filtering and deduplication, extract meeting links and cleaned notes,
 * and enrich attendees/organizers with matching Local Brain people in one batched query.
 */
export async function listLiveUpcomingEvents(
  options: ListLiveUpcomingEventsOptions,
): Promise<LiveCalendarEvent[]> {
  if (options.calendarIds.length === 0) {
    return []
  }

  const clampedDays = Math.max(MIN_DAYS, Math.min(MAX_DAYS, Math.floor(options.days)))
  const now = options.now ?? new Date()
  const start = startOfLocalDay(now)
  const startMs = start.getTime()
  const endMs = addLocalDays(start, clampedDays).getTime()

  const rawEvents = await listNativeCalendarEvents(
    { start: startMs, end: endMs - 1 },
    options.calendarIds,
  )
  // Exclude events ending at midnight but keep those starting at midnight.
  const inWindow = rawEvents.filter(
    (event) => event.startsAt < endMs && (event.startsAt >= startMs || event.endsAt > startMs),
  )
  return enrichDisplayableCalendarEvents(inWindow)
}

/**
 * Fetch live EventKit events across an arbitrary date/timestamp range (past or future),
 * reusing display filtering, cross-calendar deduplication, video-link extraction,
 * note cleaning, and batched Local Brain person enrichment.
 */
export async function listLiveCalendarEventsInRange(
  options: ListLiveCalendarEventsInRangeOptions,
): Promise<LiveCalendarEvent[]> {
  const range = resolveCalendarDateRange({
    ...(options.after !== undefined ? { after: options.after } : {}),
    ...(options.before !== undefined ? { before: options.before } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  })
  if (options.calendarIds.length === 0) {
    return []
  }

  const rawEvents = await listNativeCalendarEvents(
    { start: range.startMs, end: range.endMs },
    options.calendarIds,
  )
  const enriched = await enrichDisplayableCalendarEvents(rawEvents, options.databaseIdentity)

  const normalizedQuery = trimToNull(options.query)?.toLowerCase() ?? null
  const matched = normalizedQuery
    ? enriched.filter((event) => liveEventMatchesQuery(event, normalizedQuery))
    : enriched

  const clampedLimit =
    options.limit === undefined || !Number.isFinite(options.limit)
      ? DEFAULT_RANGE_LIMIT
      : Math.max(1, Math.min(MAX_RANGE_LIMIT, Math.floor(options.limit)))
  return matched.slice(0, clampedLimit)
}
