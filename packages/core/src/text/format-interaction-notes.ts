import { cleanCalendarNotes } from '../domains/calendar/events'

/**
 * Clean human-facing formatting for historical SQLite interaction `bodyText`.
 *
 * Strips ingestion artifacts (YAML frontmatter, Reflect UUID pipe prefixes)
 * and rewrites legacy Google Calendar dump formats (both line-based dumps and
 * raw JSON event payloads) into clean Markdown suitable for direct rendering.
 * Normal prose and Markdown are returned intact.
 */

const MULTILINE_FRONTMATTER_RE = /^\s*---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/
const INLINE_FRONTMATTER_RE = /^\s*---\s+(?=[\s\S]*?:)[\s\S]*?\s+---(?:\s+|$)/
const LINE_UUID_PIPE_RE = /^([ \t]*)[0-9a-f][0-9a-f-]{5,}[ \t]*\|[ \t]*/gim

const LEGACY_HEADER_LINE_RE =
  /^(Source calendar|Calendar source|Event ID|Calendar event ID|Updated|Start|End|Location|Description|Attendees):[ \t]*(.*)$/i
const LEGACY_CALENDAR_SOURCE_RE = /^(?:Source calendar|Calendar source|Calendar event ID):/im
const LEGACY_STRONG_HEADER_RE = /^(?:Source calendar|Calendar source|Event ID|Calendar event ID):/im
const LEGACY_FIELD_HEADER_RE = /^(?:Start|End|Location|Description|Attendees|Updated):/im
const LEGACY_TIME_FIELD_RE = /^(?:Start|End):[ \t]*(.+)$/im
const LEGACY_JSON_START_RE = /^Start:[ \t]*\{/im
const LEGACY_JSON_ATTENDEES_RE = /^Attendees:[ \t]*\[[ \t]*\{/im

const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const ISO_OFFSET_RE = /([+-])(\d{2}):?(\d{2})$/

interface LegacyCalendarTime {
  dateTime?: string
  date?: string
  timeZone?: string
}

interface LegacyCalendarAttendee {
  displayName?: string
  email?: string
  organizer?: boolean
  responseStatus?: string
}

interface LegacyCalendarDump {
  title: string | null
  start: LegacyCalendarTime | null
  end: LegacyCalendarTime | null
  location: string | null
  description: string | null
  attendees: LegacyCalendarAttendee[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readOptionalString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function parseLegacyTime(value: unknown): LegacyCalendarTime | null {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return null
    if (trimmed.startsWith('{')) {
      try {
        return parseLegacyTime(JSON.parse(trimmed) as unknown)
      } catch {
        return { dateTime: trimmed }
      }
    }
    return DATE_ONLY_RE.test(trimmed) ? { date: trimmed } : { dateTime: trimmed }
  }

  if (!isRecord(value)) return null
  const dateTime = readOptionalString(value, 'dateTime')
  const date = readOptionalString(value, 'date')
  const timeZone = readOptionalString(value, 'timeZone')
  if (!dateTime && !date) return null
  const result: LegacyCalendarTime = {}
  if (dateTime !== undefined) result.dateTime = dateTime
  if (date !== undefined) result.date = date
  if (timeZone !== undefined) result.timeZone = timeZone
  return result
}

function parseAttendeeObject(item: unknown): LegacyCalendarAttendee | null {
  if (!isRecord(item)) return null
  const displayName =
    readOptionalString(item, 'displayName') ?? readOptionalString(item, 'name')
  const email = readOptionalString(item, 'email')
  if (!displayName && !email) return null
  const organizer = item['organizer'] === true
  const responseStatus =
    readOptionalString(item, 'responseStatus') ?? readOptionalString(item, 'status')
  const attendee: LegacyCalendarAttendee = {}
  if (displayName !== undefined) attendee.displayName = displayName
  if (email !== undefined) attendee.email = email
  if (organizer) attendee.organizer = true
  if (responseStatus !== undefined) attendee.responseStatus = responseStatus
  return attendee
}

function parseLegacyAttendees(value: unknown): LegacyCalendarAttendee[] {
  let rawList: unknown = value
  if (typeof rawList === 'string') {
    const trimmed = rawList.trim()
    if (!trimmed) return []
    try {
      rawList = JSON.parse(trimmed) as unknown
    } catch {
      return []
    }
  }
  if (!Array.isArray(rawList)) return []

  const attendees: LegacyCalendarAttendee[] = []
  for (const item of rawList) {
    const parsed = parseAttendeeObject(item)
    if (parsed) {
      attendees.push(parsed)
    }
  }
  return attendees
}

function formatDateOnly(isoDate: string): string {
  const match = DATE_ONLY_RE.exec(isoDate)
  if (!match) return isoDate
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const utcMidday = new Date(Date.UTC(year, month - 1, day, 12, 0, 0))
  const formatted = new Intl.DateTimeFormat('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(utcMidday)
  return `${formatted} (all day)`
}

function formatWithIanaTimeZone(date: Date, timeZone: string): string | null {
  try {
    return new Intl.DateTimeFormat('en-US', {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZone,
      timeZoneName: 'short',
    }).format(date)
  } catch {
    return null
  }
}

function formatLegacyCalendarTime(time: LegacyCalendarTime): string {
  if (time.date && !time.dateTime) {
    return formatDateOnly(time.date)
  }

  const rawDateTime = time.dateTime
  if (!rawDateTime) return ''

  const parsedMs = Date.parse(rawDateTime)
  if (Number.isNaN(parsedMs)) {
    return rawDateTime
  }
  const date = new Date(parsedMs)

  if (time.timeZone) {
    const formatted = formatWithIanaTimeZone(date, time.timeZone)
    if (formatted) return formatted
  }

  if (rawDateTime.endsWith('Z') || rawDateTime.endsWith('z')) {
    const formatted = formatWithIanaTimeZone(date, 'UTC')
    if (formatted) return formatted
  }

  const offsetMatch = ISO_OFFSET_RE.exec(rawDateTime)
  if (offsetMatch) {
    const sign = offsetMatch[1] === '-' ? -1 : 1
    const hours = Number(offsetMatch[2])
    const minutes = Number(offsetMatch[3])
    const offsetMs = sign * (hours * 60 + minutes) * 60_000
    const shifted = new Date(parsedMs + offsetMs)
    const wallClock = new Intl.DateTimeFormat('en-US', {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZone: 'UTC',
    }).format(shifted)
    const offsetLabel = `UTC${offsetMatch[1]}${hours}${minutes > 0 ? `:${offsetMatch[3]}` : ''}`
    return `${wallClock} (${offsetLabel})`
  }

  return new Intl.DateTimeFormat('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(date)
}

function formatAttendeeStatus(status: string | undefined): string | null {
  if (!status) return null
  switch (status.toLowerCase()) {
    case 'needsaction':
    case 'pending':
      return 'pending'
    case 'accepted':
      return 'accepted'
    case 'declined':
      return 'declined'
    case 'tentative':
      return 'tentative'
    default:
      return status.toLowerCase()
  }
}

function formatAttendeeLine(attendee: LegacyCalendarAttendee): string {
  let label: string
  if (
    attendee.displayName &&
    attendee.email &&
    attendee.displayName.toLowerCase() !== attendee.email.toLowerCase()
  ) {
    label = `${attendee.displayName} (${attendee.email})`
  } else {
    label = attendee.displayName ?? attendee.email ?? ''
  }

  const tags: string[] = []
  if (attendee.organizer) {
    tags.push('organizer')
  }
  const status = formatAttendeeStatus(attendee.responseStatus)
  if (status) {
    tags.push(status)
  }

  return tags.length > 0 ? `- ${label} — ${tags.join(', ')}` : `- ${label}`
}

function renderLegacyCalendarDump(dump: LegacyCalendarDump): string {
  const blocks: string[] = []

  const metaLines: string[] = []
  if (dump.start) {
    const formattedStart = formatLegacyCalendarTime(dump.start)
    if (formattedStart) metaLines.push(`- **Start:** ${formattedStart}`)
  }
  if (dump.end) {
    const formattedEnd = formatLegacyCalendarTime(dump.end)
    if (formattedEnd) metaLines.push(`- **End:** ${formattedEnd}`)
  }
  if (dump.location) {
    metaLines.push(`- **Location:** ${dump.location}`)
  }
  if (metaLines.length > 0) {
    blocks.push(metaLines.join('\n'))
  }

  const cleanedDescription = cleanCalendarNotes(dump.description)
  if (cleanedDescription) {
    blocks.push(cleanedDescription)
  }

  if (dump.attendees.length > 0) {
    const attendeeLines = dump.attendees.map(formatAttendeeLine).join('\n')
    blocks.push(`### Attendees\n\n${attendeeLines}`)
  }

  if (blocks.length === 0 && dump.title) {
    return dump.title
  }

  return blocks.join('\n\n')
}

function tryParseRawJsonCalendarEvent(text: string): LegacyCalendarDump | null {
  if (!text.startsWith('{') || !text.endsWith('}')) {
    return null
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(text) as unknown
  } catch {
    return null
  }
  if (!isRecord(parsed)) return null

  const start = parseLegacyTime(parsed['start'])
  const end = parseLegacyTime(parsed['end'])
  const title = readOptionalString(parsed, 'summary') ?? readOptionalString(parsed, 'title') ?? null
  const location = readOptionalString(parsed, 'location') ?? null
  const description = readOptionalString(parsed, 'description') ?? null
  const attendees = parseLegacyAttendees(parsed['attendees'])

  const hasCalendarShape =
    start !== null ||
    end !== null ||
    (title !== null &&
      (attendees.length > 0 ||
        isRecord(parsed['organizer']) ||
        typeof parsed['htmlLink'] === 'string' ||
        typeof parsed['iCalUID'] === 'string'))

  if (!hasCalendarShape) {
    return null
  }

  return { title, start, end, location, description, attendees }
}

function isLineBasedLegacyCalendarDump(text: string): boolean {
  if (LEGACY_JSON_START_RE.test(text) || LEGACY_JSON_ATTENDEES_RE.test(text)) {
    return true
  }
  if (LEGACY_CALENDAR_SOURCE_RE.test(text) && LEGACY_FIELD_HEADER_RE.test(text)) {
    return true
  }
  if (LEGACY_STRONG_HEADER_RE.test(text)) {
    const timeMatch = LEGACY_TIME_FIELD_RE.exec(text)
    if (timeMatch?.[1] && parseLegacyTime(timeMatch[1].trim()) !== null) {
      return true
    }
  }
  return false
}

function parseLineBasedLegacyCalendarDump(text: string): LegacyCalendarDump {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')

  let title: string | null = null
  let start: LegacyCalendarTime | null = null
  let end: LegacyCalendarTime | null = null
  let location: string | null = null
  const descriptionLines: string[] = []
  let attendeesRaw = ''
  let activeField: 'description' | 'attendees' | null = null

  for (const line of lines) {
    const match = LEGACY_HEADER_LINE_RE.exec(line)
    if (match) {
      const key = match[1]?.toLowerCase() ?? ''
      const value = match[2]?.trim() ?? ''

      // Inside Description:, only Attendees: starts the next section; preserve
      // any header-like text (e.g. "Location: ...") that belongs to the body.
      if (activeField === 'description' && key !== 'attendees') {
        descriptionLines.push(line)
        continue
      }

      activeField = null

      switch (key) {
        case 'source calendar':
        case 'calendar source':
        case 'event id':
        case 'calendar event id':
        case 'updated':
          break
        case 'start':
          start = parseLegacyTime(value)
          break
        case 'end':
          end = parseLegacyTime(value)
          break
        case 'location':
          location = value.length > 0 ? value : null
          break
        case 'description':
          activeField = 'description'
          if (value.length > 0) {
            descriptionLines.push(value)
          }
          break
        case 'attendees':
          activeField = 'attendees'
          attendeesRaw = value
          break
        default:
          break
      }
      continue
    }

    if (activeField === 'description') {
      descriptionLines.push(line)
    } else if (activeField === 'attendees') {
      attendeesRaw = `${attendeesRaw}\n${line}`
    } else if (title === null && line.trim().length > 0) {
      title = line.trim()
    }
  }

  const description = descriptionLines.join('\n').trim()
  return {
    title,
    start,
    end,
    location,
    description: description.length > 0 ? description : null,
    attendees: parseLegacyAttendees(attendeesRaw),
  }
}

/**
 * Strip YAML frontmatter and Reflect UUID pipe prefixes, and format legacy
 * calendar dump payloads into readable Markdown while leaving normal prose and
 * Markdown untouched.
 */
export function formatInteractionNotes(value: string | null | undefined): string {
  if (!value) return ''

  const cleaned = value
    .replace(MULTILINE_FRONTMATTER_RE, '')
    .replace(INLINE_FRONTMATTER_RE, '')
    .replace(LINE_UUID_PIPE_RE, '$1')
    .trim()

  if (!cleaned) return ''

  const rawJsonDump = tryParseRawJsonCalendarEvent(cleaned)
  if (rawJsonDump) {
    return renderLegacyCalendarDump(rawJsonDump)
  }

  if (isLineBasedLegacyCalendarDump(cleaned)) {
    return renderLegacyCalendarDump(parseLineBasedLegacyCalendarDump(cleaned))
  }

  return cleaned
}
