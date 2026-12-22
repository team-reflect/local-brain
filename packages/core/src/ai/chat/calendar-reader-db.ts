import { sql, type RawBuilder } from 'kysely'
import { z } from 'zod'
import { db, dbForDatabase } from '../../db/client'
import type { DatabaseIdentity } from '../../db/identity'
import { localDateString } from '../../db/time'
import { cleanCalendarNotes, extractMeetingUrl } from '../../domains/calendar/events'
import { resolveDisplayLocation } from '../../domains/calendar/notes'
import { toLikePattern } from '../../retrieval/match-query'
import { foldAccents, foldedNameContains } from '../../text/accent-fold'
import { trimToNull } from '../../text/normalize'
import { safeSlice } from '../../text/safe-slice'
import type { ChatCalendarAttendee, ChatCalendarEvent } from './calendar-reader'

const MAX_CHAT_CALENDAR_NOTES_CHARS = 320
const MAX_CHAT_CALENDAR_ATTENDEES = 20
const MAX_CHAT_CALENDAR_LIMIT = 50
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/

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

const interactionCalendarMetadataSchema = z
  .object({
    calendarTitle: z.string().nullable().optional(),
    allDay: z.boolean().optional(),
  })
  .passthrough()

export function truncateChatCalendarNotes(notes: string | null): string | null {
  if (!notes) return null
  const trimmed = notes.trim()
  if (!trimmed) return null
  if (trimmed.length <= MAX_CHAT_CALENDAR_NOTES_CHARS) return trimmed
  return `${safeSlice(trimmed, MAX_CHAT_CALENDAR_NOTES_CHARS - 1).trimEnd()}…`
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

const OFFSET_FREE_ISO_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/

function parseUtcTimestampMinute(raw: string): string {
  const trimmed = raw.trim()
  if (DATE_ONLY_RE.test(trimmed)) return trimmed
  const normalized = OFFSET_FREE_ISO_RE.test(trimmed)
    ? `${trimmed.replace(' ', 'T')}Z`
    : trimmed
  const parsedMs = Date.parse(normalized)
  return Number.isNaN(parsedMs)
    ? trimmed.slice(0, 16)
    : new Date(parsedMs).toISOString().slice(0, 16)
}

function normalizedDatabaseDedupeKey(occurredAt: string, title: string | null): string | null {
  const timeKey = parseUtcTimestampMinute(occurredAt)
  const rawTitle = (title ?? '').trim().toLowerCase()
  const stripped = rawTitle.startsWith('calendar:')
    ? rawTitle.slice('calendar:'.length).trim()
    : rawTitle
  const collapsed = stripped.replace(/\s+/g, ' ')
  if (!timeKey || !collapsed) return null
  return `${timeKey}|${collapsed}`
}

function collectParticipantTokens(event: ChatCalendarEvent): Set<string> {
  const tokens = new Set<string>()
  const add = (participant: ChatCalendarAttendee | null): void => {
    if (!participant || participant.isCurrentUser) return
    if (participant.personId) {
      tokens.add(`id:${participant.personId}`)
      return
    }
    const email = trimToNull(participant.email)?.toLowerCase()
    if (email) {
      tokens.add(`email:${email}`)
      return
    }
    const name = trimToNull(participant.name)?.toLowerCase()
    if (name) {
      tokens.add(`name:${name}`)
    }
  }
  add(event.organizer)
  for (const attendee of event.attendees) {
    add(attendee)
  }
  return tokens
}

function normalizedEndMinute(endsAt: string | null): string | null {
  const trimmed = trimToNull(endsAt)
  if (!trimmed) return null
  return parseUtcTimestampMinute(trimmed)
}

function areDatabaseEventsDuplicate(
  existing: ChatCalendarEvent,
  incoming: ChatCalendarEvent,
): boolean {
  const existingEnd = normalizedEndMinute(existing.endsAt)
  const incomingEnd = normalizedEndMinute(incoming.endsAt)
  if (existingEnd !== null && incomingEnd !== null && existingEnd !== incomingEnd) {
    return false
  }

  const existingParticipants = collectParticipantTokens(existing)
  const incomingParticipants = collectParticipantTokens(incoming)
  if (existingParticipants.size > 0 && incomingParticipants.size > 0) {
    for (const token of incomingParticipants) {
      if (existingParticipants.has(token)) return true
    }
    return false
  }
  return true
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

/**
 * Case-insensitive substring match cheap enough for whole event bodies. SQLite
 * lowercases ASCII only, so the query is also tried in the capitalizations an
 * accented word usually has.
 */
function bodyContains(column: RawBuilder<unknown>, query: string): RawBuilder<unknown> {
  const lower = query.toLowerCase()
  const capitalized = lower.replace(/(^|[^\p{L}\p{N}])(\p{L})/gu, (_, before: string, letter: string) =>
    `${before}${letter.toUpperCase()}`,
  )
  // LIKE already ignores ASCII case, so an ASCII query collapses to one pattern.
  const spellings = new Map<string, string>()
  for (const spelling of [lower, query, capitalized, query.toUpperCase(), foldAccents(query)]) {
    spellings.set(spelling.replace(/[A-Z]/g, (letter) => letter.toLowerCase()), spelling)
  }
  const patterns = [...spellings.values()].flatMap((spelling) => toLikePattern(spelling) ?? [])
  return sql`(${sql.join(
    patterns.map((pattern) => sql`${column} LIKE ${pattern} ESCAPE '\\'`),
    sql` OR `,
  )})`
}

export async function readDatabaseCalendarEvents(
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
      (
        length(interactions.occurred_at) = 10
        AND interactions.occurred_at <= ${beforeDate}
        AND COALESCE(
          CASE WHEN length(interactions.ended_at) = 10 THEN interactions.ended_at END,
          interactions.occurred_at
        ) >= ${afterDate}
      )
      OR (
        length(interactions.occurred_at) > 10
        AND julianday(interactions.occurred_at) <= julianday(${endIso})
        AND (
          julianday(interactions.occurred_at) >= julianday(${startIso})
          OR (
            length(interactions.ended_at) > 10
            AND julianday(interactions.ended_at) > julianday(${startIso})
          )
        )
      )
    )`,
  ]

  if (query) {
    const nameMatches = (column: string): RawBuilder<unknown> =>
      sql`(${bodyContains(sql.raw(column), query)} OR ${foldedNameContains(sql.raw(column), query)})`
    clauses.push(sql`(
      ${nameMatches('interactions.title')}
      OR ${nameMatches('interactions.location')}
      OR ${bodyContains(sql`interactions.summary`, query)}
      OR ${bodyContains(sql`interactions.body_text`, query)}
      OR ${nameMatches('ied.venue_name')}
      OR ${nameMatches('ied.address')}
      OR (
        json_valid(interactions.metadata_json)
        AND ${nameMatches("json_extract(interactions.metadata_json, '$.calendarTitle')")}
      )
      OR EXISTS (
        SELECT 1
        FROM interaction_participants ip
        LEFT JOIN people p ON p.id = ip.person_id AND p.archived_at IS NULL
        WHERE ip.interaction_id = interactions.id
          AND (
            ${nameMatches('p.full_name')}
            OR ${nameMatches('ip.display_name')}
            OR ${nameMatches('ip.handle')}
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
      ORDER BY
        CASE
          WHEN length(interactions.occurred_at) = 10 THEN julianday(interactions.occurred_at || 'T00:00:00', 'utc')
          ELSE julianday(interactions.occurred_at)
        END ASC,
        interactions.id ASC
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
  const byDedupeKey = new Map<string, number[]>()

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
    const cleanNotes = truncateChatCalendarNotes(
      cleanCalendarNotes(trimToNull(row.summary) ?? row.bodyText),
    )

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

    const candidateIndices = byDedupeKey.get(dedupeKey)
    const matchingIndex = candidateIndices?.find((idx) => {
      const existing = winners[idx]
      return existing !== undefined && areDatabaseEventsDuplicate(existing.event, event)
    })

    if (matchingIndex === undefined) {
      const nextIndex = winners.length
      winners.push({ event, richness, updatedAt: row.updatedAt })
      if (candidateIndices) {
        candidateIndices.push(nextIndex)
      } else {
        byDedupeKey.set(dedupeKey, [nextIndex])
      }
      continue
    }

    const existing = winners[matchingIndex]
    if (
      existing &&
      (richness > existing.richness ||
        (richness === existing.richness && row.updatedAt > existing.updatedAt))
    ) {
      winners[matchingIndex] = { event, richness, updatedAt: row.updatedAt }
    }
  }

  return winners.slice(0, limit).map((entry) => entry.event)
}
