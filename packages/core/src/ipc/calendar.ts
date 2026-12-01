import { z } from 'zod'
import { toAppError } from '../errors'
import { getBridge } from './bridge'
import { call } from './invoke'

/**
 * Typed IPC bindings for live macOS EventKit calendar reads.
 *
 * Rust reads calendars and events on demand without syncing them into SQLite
 * and emits `calendar:changed` whenever EventKit reports an external change.
 */

export const CALENDAR_CHANGED_EVENT = 'calendar:changed'

export const calendarAuthorizationStatusSchema = z.enum([
  'notDetermined',
  'restricted',
  'denied',
  'fullAccess',
  'writeOnly',
  'unsupported',
])

export type CalendarAuthorizationStatus = z.infer<typeof calendarAuthorizationStatusSchema>

export const calendarTypeSchema = z.enum([
  'local',
  'calDav',
  'exchange',
  'subscription',
  'birthday',
  'unknown',
])

export type CalendarType = z.infer<typeof calendarTypeSchema>

export const calendarInfoSchema = z.object({
  id: z.string(),
  title: z.string(),
  source: z.string(),
  color: z.string().nullable(),
  isSubscribed: z.boolean(),
  allowsContentModifications: z.boolean(),
  calendarType: calendarTypeSchema,
})

export type CalendarInfo = z.infer<typeof calendarInfoSchema>

export const calendarAttendeeStatusSchema = z.enum([
  'accepted',
  'declined',
  'tentative',
  'pending',
  'unknown',
])

export type CalendarAttendeeStatus = z.infer<typeof calendarAttendeeStatusSchema>

export const calendarAttendeeSchema = z.object({
  name: z.string(),
  email: z.string().nullable(),
  isCurrentUser: z.boolean(),
  isPerson: z.boolean(),
  status: calendarAttendeeStatusSchema,
})

export type CalendarAttendee = z.infer<typeof calendarAttendeeSchema>

export const calendarAvailabilitySchema = z.enum([
  'busy',
  'free',
  'tentative',
  'unavailable',
  'notSupported',
])

export type CalendarAvailability = z.infer<typeof calendarAvailabilitySchema>

export const calendarEventSchema = z.object({
  id: z.string(),
  calendarId: z.string(),
  calendarTitle: z.string(),
  calendarSource: z.string(),
  calendarColor: z.string().nullable(),
  title: z.string(),
  startsAt: z.number(),
  endsAt: z.number(),
  allDay: z.boolean(),
  recurring: z.boolean(),
  availability: calendarAvailabilitySchema,
  canceled: z.boolean(),
  location: z.string().nullable(),
  url: z.string().nullable(),
  notes: z.string().nullable(),
  organizer: calendarAttendeeSchema.nullable(),
  attendees: z.array(calendarAttendeeSchema),
})

export type CalendarEvent = z.infer<typeof calendarEventSchema>

export interface CalendarRange {
  /** Inclusive range start in Unix epoch milliseconds. */
  start: number
  /** Exclusive range end in Unix epoch milliseconds. */
  end: number
}

const calendarInfoListSchema = z.array(calendarInfoSchema)
const calendarEventListSchema = z.array(calendarEventSchema)
const booleanSchema = z.boolean()
// Tauri commands returning `()` serialize as JSON `null`; accept and discard it.
const voidSchema = z.unknown()

/** Read the host OS calendar authorization state without prompting the user. */
export function getCalendarAuthorizationStatus(): Promise<CalendarAuthorizationStatus> {
  return call('calendar_authorization_status', {}, calendarAuthorizationStatusSchema)
}

/** Request full macOS EventKit calendar access and resolve with whether access was granted. */
export function requestCalendarAccess(): Promise<boolean> {
  return call('calendar_request_access', {}, booleanSchema)
}

/** List every event calendar currently configured on the host OS. */
export function listNativeCalendars(): Promise<CalendarInfo[]> {
  return call('calendar_list_calendars', {}, calendarInfoListSchema)
}

/** List raw native events overlapping `range` from the requested `calendarIds`. */
export function listNativeCalendarEvents(
  range: CalendarRange,
  calendarIds: readonly string[],
): Promise<CalendarEvent[]> {
  return call(
    'calendar_list_events',
    {
      start: range.start,
      end: range.end,
      calendarIds: [...calendarIds],
    },
    calendarEventListSchema,
  )
}

/** Open macOS System Settings directly to Privacy & Security → Calendars. */
export async function openCalendarSystemSettings(): Promise<void> {
  await call('calendar_open_system_settings', {}, voidSchema)
}

/**
 * Subscribe to native `calendar:changed` notifications emitted when EventKit
 * reports calendar edits, account syncs, or permission updates.
 *
 * Returns a no-op unsubscribe callback when the active IPC bridge does not
 * expose event listening (e.g., headless test bridges).
 */
export async function subscribeCalendarChanged(listener: () => void): Promise<() => void> {
  const bridge = getBridge()
  if (!bridge.listen) {
    return () => undefined
  }

  try {
    return await bridge.listen(CALENDAR_CHANGED_EVENT, () => {
      listener()
    })
  } catch (error) {
    throw toAppError(error)
  }
}
