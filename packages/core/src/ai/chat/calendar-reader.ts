import type { DatabaseIdentity } from '../../db/identity'
import {
  listLiveCalendarEventsInRange,
  resolveCalendarDateRange,
  type LiveCalendarAttendee,
  type LiveCalendarEvent,
} from '../../domains/calendar/events'
import {
  DEFAULT_CALENDAR_SETTINGS,
  defaultSelectedCalendarIds,
  getCalendarSettings,
} from '../../domains/settings/calendar'
import { isAppError } from '../../errors'
import { getCalendarAuthorizationStatus, listNativeCalendars } from '../../ipc/calendar'
import { trimToNull } from '../../text/normalize'
import { ValidationError } from '../../validation'
import { readDatabaseCalendarEvents, truncateChatCalendarNotes } from './calendar-reader-db'

/** Default number of calendar events returned by Chat's calendar read tool. */
export const DEFAULT_CHAT_CALENDAR_LIMIT = 30
/** Maximum number of calendar events returned by Chat's calendar read tool. */
export const MAX_CHAT_CALENDAR_LIMIT = 50

const MAX_CHAT_CALENDAR_ATTENDEES = 20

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
    cleanNotes: truncateChatCalendarNotes(event.cleanNotes),
  }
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
