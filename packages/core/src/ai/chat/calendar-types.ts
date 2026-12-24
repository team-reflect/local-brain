/** Maximum number of calendar events returned by Chat's calendar read tool. */
export const MAX_CHAT_CALENDAR_LIMIT = 50
/** Maximum attendees listed per calendar event, besides the organizer. */
export const MAX_CHAT_CALENDAR_ATTENDEES = 20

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
