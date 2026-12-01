import { sql } from 'kysely'
import { db } from '../../db/client'
import { localDateString } from '../../db/time'
import {
  listNativeCalendarEvents,
  type CalendarAttendee,
  type CalendarEvent,
} from '../../ipc/calendar'
import { normalizeEmail, trimToNull } from '../../text/normalize'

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

export interface ResolvedCalendarPerson {
  id: string
  fullName: string
}

const PLACEHOLDER_TITLES = new Set(['block', 'busy'])
const MIN_DAYS = 1
const MAX_DAYS = 365
const EMAIL_QUERY_BATCH_SIZE = 200

const URL_EXTRACT_RE = /https?:\/\/[^\s<>"']+/gi
const TRAILING_URL_PUNCTUATION_RE = /[.,;:!?\]}>'"]+$/
const GOOGLE_MEET_BLOCK_RE = /-::~[:~]{4,}::-[\s\S]*?-::~[:~]{4,}::-/g
const GOOGLE_MEET_TRAILING_RE = /-::~[:~]{4,}::-[\s\S]*$/g
const SCRIPT_STYLE_BLOCK_RE = /<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi
const HTML_ANCHOR_RE = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi
const HTML_STRONG_RE = /<(?:b|strong)\b[^>]*>([\s\S]*?)<\/(?:b|strong)>/gi
const HTML_EM_RE = /<(?:i|em)\b[^>]*>([\s\S]*?)<\/(?:i|em)>/gi
const HTML_BR_RE = /<br\s*\/?>/gi
const HTML_LI_OPEN_RE = /<li\b[^>]*>/gi
const HTML_LI_CLOSE_RE = /<\/li>(?!\s*<li\b)/gi
const HTML_PARAGRAPH_CLOSE_RE = /<\/(?:p|h[1-6]|blockquote|ul|ol)>/gi
const HTML_BLOCK_CLOSE_RE = /<\/(?:div|tr)>/gi
const HTML_TAG_RE = /<\/?(?!https?:\/\/|mailto:|[^<>\s]+@[^<>\s]+)[a-zA-Z][a-zA-Z0-9-]*(?:\s[^<>]*)?\/?>/g
const HTML_NUMERIC_ENTITY_RE = /&#(x?[0-9a-fA-F]+);/g

const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
  '&nbsp;': ' ',
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&apos;': "'",
  '&#39;': "'",
}

const NAMED_HTML_ENTITY_RE = /&(?:nbsp|amp|lt|gt|quot|apos|#39);/gi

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

    const occurrenceKey = `${event.id}:${event.startsAt}`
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

function stripTrailingUrlPunctuation(rawUrl: string): string {
  let cleaned = rawUrl.replace(/&amp;/gi, '&').replace(TRAILING_URL_PUNCTUATION_RE, '')
  while (cleaned.endsWith(')')) {
    const opens = (cleaned.match(/\(/g) ?? []).length
    const closes = (cleaned.match(/\)/g) ?? []).length
    if (closes > opens) {
      cleaned = cleaned.slice(0, -1).replace(TRAILING_URL_PUNCTUATION_RE, '')
    } else {
      break
    }
  }
  return cleaned
}

function scoreMeetingUrl(rawUrl: string): number {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return 0
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return 0
  }

  const host = parsed.hostname.toLowerCase()
  const path = parsed.pathname.toLowerCase()
  const hasPath = path.length > 1

  if (host === 'meet.google.com') {
    return hasPath ? 2 : 0
  }

  if (host === 'zoom.us' || host.endsWith('.zoom.us') || host.endsWith('.zoom.gov')) {
    if (/^\/(?:j|my|s|w|wc)\//.test(path)) return 2
    if (
      hasPath &&
      !/^\/(?:download|support|privacy|terms|u|signin|signup|pricing)(?:\/|$)/.test(path)
    ) {
      return 1
    }
    return 0
  }

  if (host === 'teams.microsoft.com') {
    return path.startsWith('/l/meetup-join') || path.startsWith('/meet') ? 2 : 0
  }

  if (host === 'teams.live.com') {
    return path.startsWith('/meet') ? 2 : 0
  }

  if (host === 'whereby.com' || host.endsWith('.whereby.com')) {
    return hasPath ? 2 : 0
  }

  if (host === 'cal.com' || host.endsWith('.cal.com')) {
    if (path.startsWith('/video/') || path.startsWith('/meet/')) return 2
    if (hasPath && !/^\/(?:pricing|docs|blog|login|signup)(?:\/|$)/.test(path)) return 1
    return 0
  }

  if (host === 'webex.com' || host.endsWith('.webex.com')) {
    if (hasPath && !/^\/(?:downloads|support|pricing)(?:\/|$)/.test(path)) return 2
    return 0
  }

  if (host === 'facetime.apple.com') {
    return path.startsWith('/join') || hasPath ? 2 : 0
  }

  return 0
}

function findScoredMeetingUrlInText(
  text: string | null | undefined,
): { url: string; score: number } | null {
  if (!text) return null
  const matches = text.match(URL_EXTRACT_RE)
  if (!matches) return null

  let bestUrl: string | null = null
  let bestScore = 0
  for (const match of matches) {
    const candidate = stripTrailingUrlPunctuation(match)
    const score = scoreMeetingUrl(candidate)
    if (score > bestScore) {
      bestScore = score
      bestUrl = candidate
    }
  }
  return bestUrl ? { url: bestUrl, score: bestScore } : null
}

/**
 * Extract the best video-meeting link (Zoom, Google Meet, Microsoft Teams,
 * Whereby, Cal.com, Webex, FaceTime) across an event's `url`, `location`, and
 * `notes`, choosing the highest-scoring link and breaking ties by field order.
 */
export function extractMeetingUrl(
  event: Pick<CalendarEvent, 'url' | 'location' | 'notes'>,
): string | null {
  let best: { url: string; score: number } | null = null
  for (const field of [event.url, event.location, event.notes]) {
    const candidate = findScoredMeetingUrlInText(field)
    if (candidate && (!best || candidate.score > best.score)) {
      best = candidate
    }
  }
  return best?.url ?? null
}

function resolveDisplayLocation(
  location: string | null | undefined,
  meetingUrl: string | null,
): string | null {
  const trimmed = trimToNull(location)
  if (!trimmed) return null
  if (!meetingUrl) return trimmed

  const unwrapped = trimmed.replace(/^<(.+)>$/, '$1').trim()
  const normalizedLocation = unwrapped.replace(/\/+$/, '')
  const normalizedMeeting = meetingUrl.replace(/\/+$/, '')
  if (normalizedLocation === normalizedMeeting) {
    return null
  }
  return trimmed
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(NAMED_HTML_ENTITY_RE, (entity) => NAMED_HTML_ENTITIES[entity.toLowerCase()] ?? entity)
    .replace(HTML_NUMERIC_ENTITY_RE, (full, digits: string) => {
      const codePoint =
        digits.startsWith('x') || digits.startsWith('X')
          ? Number.parseInt(digits.slice(1), 16)
          : Number.parseInt(digits, 10)
      if (!Number.isFinite(codePoint) || codePoint < 0 || codePoint > 0x10ffff) {
        return full
      }
      return String.fromCodePoint(codePoint)
    })
}

/**
 * Clean calendar event notes into readable Markdown/plain text by converting
 * common HTML tags/entities and stripping Google Meet boilerplate dividers.
 */
export function cleanCalendarNotes(notes: string | null | undefined): string | null {
  if (!notes) return null

  let text = notes.replace(/\r\n?/g, '\n').replace(SCRIPT_STYLE_BLOCK_RE, '')

  text = text.replace(HTML_ANCHOR_RE, (_full, href: string, rawLabel: string) => {
    const cleanHref = decodeHtmlEntities(href.trim())
    const cleanLabel = decodeHtmlEntities(rawLabel.replace(HTML_TAG_RE, '')).trim()
    if (!cleanHref) return cleanLabel
    if (
      cleanLabel.length === 0 ||
      cleanLabel.replace(/\/+$/, '') === cleanHref.replace(/\/+$/, '')
    ) {
      return cleanHref
    }
    return `[${cleanLabel}](${cleanHref})`
  })

  text = text
    .replace(HTML_STRONG_RE, (_full, inner: string) => {
      const cleaned = inner.replace(HTML_TAG_RE, '').trim()
      return cleaned.length > 0 ? `**${cleaned}**` : ''
    })
    .replace(HTML_EM_RE, (_full, inner: string) => {
      const cleaned = inner.replace(HTML_TAG_RE, '').trim()
      return cleaned.length > 0 ? `*${cleaned}*` : ''
    })
    .replace(HTML_BR_RE, '\n')
    .replace(HTML_LI_CLOSE_RE, '\n')
    .replace(HTML_LI_OPEN_RE, '\n- ')
    .replace(HTML_PARAGRAPH_CLOSE_RE, '\n\n')
    .replace(HTML_BLOCK_CLOSE_RE, '\n')
    .replace(HTML_TAG_RE, '')

  text = decodeHtmlEntities(text)
    .replace(/\u00a0/g, ' ')
    .replace(GOOGLE_MEET_BLOCK_RE, '')
    .replace(GOOGLE_MEET_TRAILING_RE, '')

  const normalized = text
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  return normalized.length > 0 ? normalized : null
}

/**
 * Batch-resolve normalized attendee/organizer emails against non-archived Local
 * Brain people (`person_emails` joined with `people`).
 */
export async function resolveCalendarPeopleByEmail(
  emails: readonly string[],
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

  for (let offset = 0; offset < uniqueEmails.length; offset += EMAIL_QUERY_BATCH_SIZE) {
    const batch = uniqueEmails.slice(offset, offset + EMAIL_QUERY_BATCH_SIZE)
    const rows = await db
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
      const primaryRows = await db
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

function startOfLocalDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 0, 0, 0, 0)
}

function addLocalDays(date: Date, days: number): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days, 0, 0, 0, 0)
}

/**
 * Fetch live upcoming EventKit events across `[startOfLocalDay(now), startOfLocalDay(now) + days]`,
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
  const end = addLocalDays(start, clampedDays)

  const rawEvents = await listNativeCalendarEvents(
    { start: start.getTime(), end: end.getTime() - 1 },
    options.calendarIds,
  )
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

  const peopleByEmail = await resolveCalendarPeopleByEmail(emails)

  return displayable.map((event) => {
    const meetingUrl = extractMeetingUrl(event)
    return {
      ...event,
      occurrenceKey: `${event.id}:${event.startsAt}`,
      meetingUrl,
      displayLocation: resolveDisplayLocation(event.location, meetingUrl),
      cleanNotes: cleanCalendarNotes(event.notes),
      organizer: event.organizer ? enrichAttendee(event.organizer, peopleByEmail) : null,
      attendees: event.attendees.map((attendee) => enrichAttendee(attendee, peopleByEmail)),
    }
  })
}
