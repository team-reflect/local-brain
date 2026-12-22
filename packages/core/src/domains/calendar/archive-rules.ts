import { newId } from '../../db/id'
import { localDateString } from '../../db/time'
import { normalizeText } from '../../ingest/chunk'
import type { CalendarAttendee, CalendarEvent } from '../../ipc/calendar'
import { normalizeEmail, normalizeName, squish, trimToNull } from '../../text/normalize'
import { addLocalDays, startOfLocalDay } from './date-range'
import { isDeclinedByCurrentUser, type ResolvedCalendarPerson } from './events'
import { cleanCalendarNotes, extractMeetingUrl, resolveDisplayLocation } from './notes'

/**
 * Pure filtering, cross-source deduplication matching, and payload-shaping
 * helpers for selective Apple Calendar archival.
 */

const CROSS_SOURCE_MATCH_WINDOW_MS = 15 * 60_000
const MIN_MEANINGFUL_NOTES_CHARS = 20

const ALWAYS_SKIP_PLACEHOLDER_TITLES = new Set([
  'block',
  'busy',
  'hold',
  'focus',
  'focus time',
  'ooo',
  'out of office',
  'dnd',
  'do not disturb',
  'reminder',
  'commute',
])

const SOLO_ROUTINE_TITLES = new Set(['lunch'])

const TRAVEL_BOOKING_APPOINTMENT_TITLE_RE =
  /\b(?:flight|flights|fly|flying|depart|departure|arrival|layover|airport|boarding|train|eurostar|amtrak|ferry|cruise|trip|travel|hotel|stay|staying|airbnb|vrbo|resort|lodge|inn|check[- ]?in|check[- ]?out|checkin|checkout|reservation|booking|booked|dinner|supper|brunch|breakfast|drinks|cocktails|wedding|concert|theater|theatre|opera|museum|tour|doctor|dr\.?|dentist|dental|orthodontist|therapist|therapy|psychiatrist|dermatologist|optometrist|ophthalmologist|pediatrician|physical|check[- ]?up|exam|lab\s+work|blood\s+(?:test|draw)|vaccination|vaccine|clinic|hospital|surgery|vet|veterinarian|appointment|appt|haircut|salon|massage|spa|inspection|closing|notary|interview)\b|\b(?:lunch|coffee|tea|meal)\s+(?:with|w\/|at|@)\s*\S/i

const COMMON_TITLE_PREFIX_RE = /^(?:(?:calendar|event|meeting|call|granola|invite|invitation)\s*:\s*)+/i
const DATE_ONLY_RE = /^(\d{4}-\d{2}-\d{2})$/
const UTC_MIDNIGHT_RE = /^(\d{4}-\d{2}-\d{2})T00:00:00(?:\.0+)?Z$/

export interface ExistingInteractionCandidate {
  id: string
  occurredAtMs: number | null
  endedAtMs: number | null
  isAllDay: boolean
  calendarDay: string | null
  normalizedTitle: string
  nonSelfEmails: Set<string>
  nonSelfPersonIds: Set<string>
}

export interface ParticipantInsertRow {
  id: string
  interactionId: string
  personId?: string
  role: 'organizer' | 'attendee'
  handle?: string
  normalizedHandle?: string
  displayName?: string
  sourceId: string
}

export function normalizeCalendarIdList(ids: readonly string[]): string[] {
  const seen = new Set<string>()
  const normalized: string[] = []
  for (const raw of ids) {
    const trimmed = raw.trim()
    if (trimmed.length > 0 && !seen.has(trimmed)) {
      seen.add(trimmed)
      normalized.push(trimmed)
    }
  }
  return normalized
}

export function currentUserEmails(event: CalendarEvent): Set<string> {
  const emails = new Set<string>()
  if (event.organizer?.isCurrentUser) {
    const email = normalizeEmail(event.organizer.email)
    if (email) emails.add(email)
  }
  for (const attendee of event.attendees) {
    if (attendee.isCurrentUser) {
      const email = normalizeEmail(attendee.email)
      if (email) emails.add(email)
    }
  }
  return emails
}

function isOtherHuman(
  participant: CalendarAttendee | null | undefined,
  selfEmails: ReadonlySet<string>,
): boolean {
  if (!participant || !participant.isPerson || participant.isCurrentUser) {
    return false
  }
  const email = normalizeEmail(participant.email)
  return !(email && selfEmails.has(email))
}

export function hasOtherHumanParticipant(
  event: CalendarEvent,
  selfEmails: ReadonlySet<string>,
): boolean {
  if (isOtherHuman(event.organizer, selfEmails)) {
    return true
  }
  return event.attendees.some((attendee) => isOtherHuman(attendee, selfEmails))
}

function hasMeaningfulNotes(cleanNotes: string | null): boolean {
  return cleanNotes !== null && cleanNotes.replace(/\s+/g, '').length >= MIN_MEANINGFUL_NOTES_CHARS
}

export function normalizeTitleForCrossSourceMatch(title: string | null | undefined): string {
  if (!title) return ''
  return normalizeName(title.trim().replace(COMMON_TITLE_PREFIX_RE, ''))
}

export function calendarDayKeyFromIso(iso: string): string | null {
  const trimmed = iso.trim()
  const dateOnly = DATE_ONLY_RE.exec(trimmed)
  if (dateOnly?.[1]) return dateOnly[1]
  const utcMidnight = UTC_MIDNIGHT_RE.exec(trimmed)
  if (utcMidnight?.[1]) return utcMidnight[1]
  const ms = Date.parse(trimmed)
  return Number.isNaN(ms) ? null : localDateString(new Date(ms))
}

export function calendarDayKeyFromMs(ms: number): string {
  const date = new Date(ms)
  const utcMidnight = UTC_MIDNIGHT_RE.exec(date.toISOString())
  if (
    utcMidnight?.[1] &&
    !(date.getHours() === 0 && date.getMinutes() === 0 && date.getSeconds() === 0)
  ) {
    return utcMidnight[1]
  }
  return localDateString(date)
}

/**
 * Pure signal filter deciding whether a completed Apple Calendar event carries
 * durable personal/CRM value worth archiving into SQLite `interactions`.
 */
export function shouldArchiveCompletedCalendarEvent(event: CalendarEvent): boolean {
  if (event.canceled || isDeclinedByCurrentUser(event)) {
    return false
  }

  const trimmedTitle = event.title.trim()
  if (trimmedTitle.length === 0) {
    return false
  }

  const normalizedTitle = normalizeName(trimmedTitle)
  if (normalizedTitle.length === 0 || ALWAYS_SKIP_PLACEHOLDER_TITLES.has(normalizedTitle)) {
    return false
  }

  const selfEmails = currentUserEmails(event)
  const otherHuman = hasOtherHumanParticipant(event, selfEmails)
  if (!otherHuman && SOLO_ROUTINE_TITLES.has(normalizedTitle)) {
    return false
  }
  if (otherHuman) {
    return true
  }

  const meetingUrl = extractMeetingUrl(event)
  if (meetingUrl !== null) {
    return true
  }
  if (resolveDisplayLocation(event.location, meetingUrl) !== null) {
    return true
  }
  if (hasMeaningfulNotes(cleanCalendarNotes(event.notes))) {
    return true
  }

  return TRAVEL_BOOKING_APPOINTMENT_TITLE_RE.test(trimmedTitle)
}

export function buildArchivedBodyText(
  cleanNotes: string | null,
  displayLocation: string | null,
  meetingUrl: string | null,
): string | null {
  const sections: string[] = []
  if (cleanNotes) sections.push(cleanNotes)

  const details: string[] = []
  if (displayLocation) details.push(`Location: ${displayLocation}`)
  if (meetingUrl && (!cleanNotes || !cleanNotes.includes(meetingUrl))) {
    details.push(`Meeting link: ${meetingUrl}`)
  }
  if (details.length > 0) sections.push(details.join('\n'))

  if (sections.length === 0) return null
  const normalized = normalizeText(sections.join('\n\n'))
  return normalized.length > 0 ? normalized : null
}

export function buildParticipantRows(
  interactionId: string,
  event: CalendarEvent,
  peopleByEmail: ReadonlyMap<string, ResolvedCalendarPerson>,
  sourceId: string,
): ParticipantInsertRow[] {
  const ordered: Array<{ participant: CalendarAttendee; role: 'organizer' | 'attendee' }> = []
  if (event.organizer?.isPerson) {
    ordered.push({ participant: event.organizer, role: 'organizer' })
  }
  for (const attendee of event.attendees) {
    if (attendee.isPerson) {
      ordered.push({ participant: attendee, role: 'attendee' })
    }
  }

  const seenPersonIds = new Set<string>()
  const seenHandles = new Set<string>()
  const seenNames = new Set<string>()
  const rows: ParticipantInsertRow[] = []

  for (const { participant, role } of ordered) {
    const normalizedHandle = normalizeEmail(participant.email) ?? undefined
    const handle = trimToNull(participant.email) ?? undefined
    const matched = normalizedHandle ? peopleByEmail.get(normalizedHandle) : undefined
    const personId = matched?.id
    const displayName = trimToNull(participant.name) ?? matched?.fullName ?? undefined

    if (personId === undefined && normalizedHandle === undefined && displayName === undefined) {
      continue
    }
    if (personId !== undefined && seenPersonIds.has(personId)) continue
    if (normalizedHandle !== undefined && seenHandles.has(normalizedHandle)) continue
    const nameKey = displayName?.toLowerCase()
    if (
      personId === undefined &&
      normalizedHandle === undefined &&
      nameKey !== undefined &&
      seenNames.has(nameKey)
    ) {
      continue
    }

    if (personId !== undefined) seenPersonIds.add(personId)
    if (normalizedHandle !== undefined) seenHandles.add(normalizedHandle)
    if (nameKey !== undefined) seenNames.add(nameKey)

    rows.push({
      id: newId(),
      interactionId,
      role,
      sourceId,
      ...(personId !== undefined ? { personId } : {}),
      ...(handle !== undefined ? { handle } : {}),
      ...(normalizedHandle !== undefined ? { normalizedHandle } : {}),
      ...(displayName !== undefined ? { displayName } : {}),
    })
  }

  return rows
}

export function collectNonSelfEventIdentities(
  event: CalendarEvent,
  peopleByEmail: ReadonlyMap<string, ResolvedCalendarPerson>,
): { emails: Set<string>; personIds: Set<string> } {
  const selfEmails = currentUserEmails(event)
  const emails = new Set<string>()
  const personIds = new Set<string>()

  const inspect = (participant: CalendarAttendee | null | undefined): void => {
    if (!isOtherHuman(participant, selfEmails) || !participant) return
    const email = normalizeEmail(participant.email)
    if (!email) return
    emails.add(email)
    const matched = peopleByEmail.get(email)
    if (matched) personIds.add(matched.id)
  }

  inspect(event.organizer)
  for (const attendee of event.attendees) {
    inspect(attendee)
  }

  return { emails, personIds }
}

export function matchesExistingCandidate(
  event: CalendarEvent,
  normalizedEventTitle: string,
  eventNonSelfEmails: ReadonlySet<string>,
  eventNonSelfPersonIds: ReadonlySet<string>,
  candidate: ExistingInteractionCandidate,
): boolean {
  if (event.allDay) {
    if (!candidate.isAllDay) return false
    const sameDay =
      candidate.calendarDay !== null && calendarDayKeyFromMs(event.startsAt) === candidate.calendarDay
    if (!sameDay) return false
    // All-day events span the whole day, so match only by normalized title against
    // other all-day/date-only records to avoid collapsing into a same-day timed meeting.
    return normalizedEventTitle.length > 0 && normalizedEventTitle === candidate.normalizedTitle
  }

  // A date-only row parses as UTC midnight, which is an arbitrary local time and
  // can land on an unrelated meeting.
  if (candidate.isAllDay) return false
  if (candidate.occurredAtMs === null) return false
  const startDiff = Math.abs(candidate.occurredAtMs - event.startsAt)
  if (startDiff > CROSS_SOURCE_MATCH_WINDOW_MS) return false

  // When both timed events have known end timestamps, disjoint back-to-back
  // events (e.g. 10:00–10:05 and 10:10–10:40) cannot be the same meeting.
  const eventEndMs = effectiveEventEndMs(event)
  if (
    candidate.endedAtMs !== null &&
    candidate.endedAtMs > candidate.occurredAtMs &&
    eventEndMs > event.startsAt
  ) {
    const overlaps = candidate.endedAtMs > event.startsAt && eventEndMs > candidate.occurredAtMs
    if (!overlaps) return false
  }

  if (normalizedEventTitle.length > 0 && normalizedEventTitle === candidate.normalizedTitle) {
    return true
  }
  for (const email of eventNonSelfEmails) {
    if (candidate.nonSelfEmails.has(email)) return true
  }
  for (const personId of eventNonSelfPersonIds) {
    if (candidate.nonSelfPersonIds.has(personId)) return true
  }
  return false
}

/** Identity of one meeting regardless of which calendar's copy it came from. */
export function calendarCopyKey(title: string, startsAt: number, endsAt: number): string {
  return `${squish(title).toLowerCase()}|${startsAt}|${endsAt}`
}

export function effectiveEventEndMs(event: CalendarEvent): number {
  // Defensive guard: if EventKit returned a nil `endDate` for an all-day event,
  // `endsAt` falls back to `startsAt` (00:00 local). Treat it as ending at the
  // end of that local day so an in-progress all-day event is never archived early.
  if (event.allDay && event.endsAt <= event.startsAt) {
    return addLocalDays(startOfLocalDay(new Date(event.startsAt)), 1).getTime() - 1
  }
  return event.endsAt
}

export function isExternalIdentityUniqueConflict(error: unknown): boolean {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === 'object' &&
          error !== null &&
          'message' in error &&
          typeof (error as { message?: unknown }).message === 'string'
        ? String((error as { message: string }).message)
        : typeof error === 'string'
          ? error
          : ''
  const lower = message.toLowerCase()
  return lower.includes('unique constraint failed') && lower.includes('external_identities')
}
