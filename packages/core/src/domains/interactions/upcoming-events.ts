export const DAY_MS = 86_400_000
const MINUTE_MS = 60_000
const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/

export interface UpcomingEventCandidateRow {
  id: string
  kind: string
  title: string | null
  occurredAt: string | null
  endedAt: string | null
  durationSeconds: number | null
  location: string | null
  summary: string | null
  metadataJson: string | null
  originalUrl: string | null
  updatedAt: string
  eventDetailsId: string | null
  bookingId: string | null
  lodgingStayId: string | null
  providerName: string | null
  isAllDay: number | null
  subtype: string | null
  venueName: string | null
}

export interface ParsedUpcomingCandidate {
  row: UpcomingEventCandidateRow & { occurredAt: string }
  isDateOnly: boolean
  sortMs: number
  timeBucket: string
}

/** Extract a display channel/calendar label from an interaction's metadata JSON. */
export function parseChannelFromMetadata(metadataJson: string | null): string | null {
  if (!metadataJson) return null
  try {
    const parsed: unknown = JSON.parse(metadataJson)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
    const record = parsed as Record<string, unknown>
    for (const key of ['channel', 'calendarName', 'calendar', 'provider', 'source']) {
      const value = record[key]
      if (typeof value === 'string' && value.trim().length > 0) {
        return value.trim()
      }
    }
    return null
  } catch {
    return null
  }
}

function hasNonEmptyText(value: string | null | undefined): boolean {
  return typeof value === 'string' && value.trim().length > 0
}

function parseDateOnlyLocalMidnightMs(dateStr: string): number {
  const [year, month, day] = dateStr.split('-').map(Number)
  if (!year || !month || !day) return Number.NaN
  return new Date(year, month - 1, day).getTime()
}

function normalizeCalendarTitle(title: string | null): string | null {
  if (!title) return null
  const lower = title.trim().toLowerCase()
  const stripped = lower.startsWith('calendar:')
    ? lower.slice('calendar:'.length).trim()
    : lower
  const collapsed = stripped.split(/\s+/).filter(Boolean).join(' ')
  return collapsed.length > 0 ? collapsed : null
}

function hasCalendarTitlePrefix(title: string | null): boolean {
  return title !== null && title.trim().toLowerCase().startsWith('calendar:')
}

function calendarCandidateRichness(row: UpcomingEventCandidateRow): number {
  let score = 0
  if (
    hasNonEmptyText(row.eventDetailsId) ||
    hasNonEmptyText(row.subtype) ||
    hasNonEmptyText(row.venueName) ||
    hasNonEmptyText(row.providerName)
  ) {
    score += 10
  }
  if (hasNonEmptyText(row.bookingId)) score += 10
  if (hasNonEmptyText(row.lodgingStayId)) score += 10
  if (hasNonEmptyText(row.venueName) || hasNonEmptyText(row.location)) score += 3
  if (hasNonEmptyText(row.endedAt) || (row.durationSeconds !== null && row.durationSeconds > 0)) {
    score += 2
  }
  if (hasNonEmptyText(row.summary)) score += 2
  if (hasNonEmptyText(row.originalUrl)) score += 1
  if (parseChannelFromMetadata(row.metadataJson) !== null) score += 1
  return score
}

function isPreferredUpcomingCandidate(
  candidate: ParsedUpcomingCandidate,
  existing: ParsedUpcomingCandidate,
): boolean {
  const candidateRichness = calendarCandidateRichness(candidate.row)
  const existingRichness = calendarCandidateRichness(existing.row)
  if (candidateRichness !== existingRichness) {
    return candidateRichness > existingRichness
  }

  const candidateCleanTitle = !hasCalendarTitlePrefix(candidate.row.title)
  const existingCleanTitle = !hasCalendarTitlePrefix(existing.row.title)
  if (candidateCleanTitle !== existingCleanTitle) {
    return candidateCleanTitle
  }

  const candidateUpdatedAt = candidate.row.updatedAt ?? ''
  const existingUpdatedAt = existing.row.updatedAt ?? ''
  return candidateUpdatedAt > existingUpdatedAt
}

/**
 * Filter candidate rows accurately against `[startMs, endMs]` (and
 * `[startLocalDate, endLocalDate]` for date-only `YYYY-MM-DD` events),
 * deduplicate overlapping calendar imports, and sort by true start timestamp.
 */
export function selectUpcomingCandidates(
  rows: readonly UpcomingEventCandidateRow[],
  window: {
    startMs: number
    endMs: number
    startLocalDate: string
    endLocalDate: string
    limit?: number
  },
): ParsedUpcomingCandidate[] {
  const inWindow: ParsedUpcomingCandidate[] = []

  for (const row of rows) {
    if (row.occurredAt === null) continue
    const occurredAt = row.occurredAt.trim()
    if (occurredAt.length === 0) continue

    if (DATE_ONLY_PATTERN.test(occurredAt)) {
      if (occurredAt < window.startLocalDate || occurredAt > window.endLocalDate) continue
      const sortMs = parseDateOnlyLocalMidnightMs(occurredAt)
      if (Number.isNaN(sortMs)) continue
      inWindow.push({
        row: { ...row, occurredAt: row.occurredAt },
        isDateOnly: true,
        sortMs,
        timeBucket: `date:${occurredAt}`,
      })
      continue
    }

    const ms = Date.parse(occurredAt)
    if (Number.isNaN(ms) || ms < window.startMs || ms > window.endMs) continue
    inWindow.push({
      row: { ...row, occurredAt: row.occurredAt },
      isDateOnly: false,
      sortMs: ms,
      timeBucket: `min:${Math.floor(ms / MINUTE_MS)}`,
    })
  }

  if (inWindow.length === 0) return []

  const winners: ParsedUpcomingCandidate[] = []
  const slotByKey = new Map<string, number>()

  for (const candidate of inWindow) {
    const normalizedTitle = normalizeCalendarTitle(candidate.row.title)
    if (normalizedTitle === null) {
      winners.push(candidate)
      continue
    }
    const dedupeKey = `${candidate.timeBucket}\0${normalizedTitle}`
    const existingSlot = slotByKey.get(dedupeKey)
    if (existingSlot === undefined) {
      slotByKey.set(dedupeKey, winners.length)
      winners.push(candidate)
      continue
    }
    const existing = winners[existingSlot]
    if (existing && isPreferredUpcomingCandidate(candidate, existing)) {
      winners[existingSlot] = candidate
    }
  }

  winners.sort((a, b) => {
    if (a.sortMs !== b.sortMs) return a.sortMs - b.sortMs
    const titleCompare = (a.row.title ?? '').localeCompare(b.row.title ?? '')
    if (titleCompare !== 0) return titleCompare
    return a.row.id.localeCompare(b.row.id)
  })

  if (window.limit !== undefined) {
    return winners.slice(0, Math.max(0, window.limit))
  }
  return winners
}
