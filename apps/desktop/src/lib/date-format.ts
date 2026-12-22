import { localDateString } from '@local-brain/core'

export { localDateString }

export const MS_PER_DAY = 86_400_000

const SHORT_MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const

/** Extract a leading `YYYY-MM-DD` date string if present. */
export function isoDatePrefix(value: string | null | undefined): string | null {
  if (!value) return null
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(value.trim())
  return match?.[1] ?? null
}

/**
 * The calendar day a stored value falls on for the user. Date-only values already
 * are calendar days and never shift; timestamps resolve to the local day.
 */
export function localCalendarDay(value: string | null | undefined): string | null {
  const prefix = isoDatePrefix(value)
  if (!value || prefix === null || !value.includes('T')) return prefix
  const ms = Date.parse(value)
  return Number.isNaN(ms) ? prefix : localDateString(new Date(ms))
}

/**
 * Format a stored date or timestamp as `YYYY-MM-DD HH:MM`. Values with an explicit
 * offset show local time; date-only and zoneless values are shown as written.
 */
export function formatLocalDateTime(value: string): string {
  const date = new Date(value)
  if (!/T.*(?:Z|[+-]\d{2}:?\d{2})$/i.test(value.trim()) || Number.isNaN(date.getTime())) {
    return value.slice(0, 16).replace('T', ' ')
  }
  const hours = String(date.getHours()).padStart(2, '0')
  const minutes = String(date.getMinutes()).padStart(2, '0')
  return `${localDateString(date)} ${hours}:${minutes}`
}

/** Trim an ISO timestamp to its leading `YYYY-MM-DD` portion. */
export function trimIsoDate(value: string | null | undefined): string | null {
  return value ? (value.includes('T') ? value.slice(0, 10) : value) : null
}

/** Parse a `YYYY-MM-DD` date prefix into UTC midnight milliseconds, or null if invalid. */
export function parseIsoDateUtc(value: string | null | undefined): number | null {
  const prefix = isoDatePrefix(value)
  if (!prefix) return null
  const [yearRaw, monthRaw, dayRaw] = prefix.split('-')
  const year = Number(yearRaw)
  const month = Number(monthRaw)
  const day = Number(dayRaw)
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null
  return Date.UTC(year, month - 1, day)
}

/** Add `days` calendar days to a `YYYY-MM-DD` string using UTC calendar math. */
export function addDaysToIsoDate(dateStr: string, days: number): string {
  const baseMs = parseIsoDateUtc(dateStr)
  if (baseMs === null) return dateStr
  const shifted = new Date(baseMs + days * MS_PER_DAY)
  const y = shifted.getUTCFullYear()
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0')
  const d = String(shifted.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/**
 * Format a `YYYY-MM-DD` date, or the local day of a timestamp, as a crisp short
 * label like `Aug 25` (or `Aug 25, 2025` if its year differs from `referenceYear`).
 */
export function formatShortDate(
  value: string | null | undefined,
  referenceYear: number = new Date().getFullYear(),
): string {
  if (!value) return ''
  const prefix = localCalendarDay(value)
  if (!prefix) return value.slice(0, 10)
  const [yearRaw, monthRaw, dayRaw] = prefix.split('-')
  const year = Number(yearRaw)
  const month = SHORT_MONTHS[Number(monthRaw) - 1]
  const day = Number(dayRaw)
  if (!month || Number.isNaN(day) || Number.isNaN(year)) return prefix
  return year === referenceYear ? `${month} ${day}` : `${month} ${day}, ${year}`
}

/** Format a `YYYY-MM-DD` date relative to a `YYYY-MM-DD` reference date's year. */
export function formatShortCalendarDate(dateStr: string, referenceDate: string): string {
  const dateMs = parseIsoDateUtc(dateStr)
  const refMs = parseIsoDateUtc(referenceDate)
  if (dateMs === null) return dateStr
  const date = new Date(dateMs)
  const month = SHORT_MONTHS[date.getUTCMonth()] ?? ''
  const day = date.getUTCDate()
  const year = date.getUTCFullYear()
  const refYear = refMs !== null ? new Date(refMs).getUTCFullYear() : year
  return year === refYear ? `${month} ${day}` : `${month} ${day}, ${year}`
}

/**
 * Format a past ISO timestamp into a calm relative label (`Just now`, `5m ago`,
 * `2h ago`, `3d ago`, or `Nov 28` / `Nov 28, 2025`). Date-only values have no time
 * of day, so they count calendar days instead (`Today`, `Yesterday`, `3d ago`).
 * Returns `emptyFallback` for null/empty inputs.
 */
export function formatRelativeTimestamp(
  iso: string | null | undefined,
  nowMs: number = Date.now(),
  emptyFallback = '',
): string {
  if (!iso) return emptyFallback
  const parsed = Date.parse(iso)
  if (Number.isNaN(parsed)) return iso.slice(0, 10)
  const now = new Date(nowMs)
  if (!iso.includes('T') && isoDatePrefix(iso)) {
    return formatLastSeen(iso, now) ?? formatShortDate(iso, now.getFullYear())
  }
  const diffMs = nowMs - parsed
  if (diffMs < 0) return formatShortDate(iso, now.getFullYear())
  const diffMins = Math.floor(diffMs / 60_000)
  if (diffMins < 1) return 'Just now'
  if (diffMins < 60) return `${diffMins}m ago`
  const diffHours = Math.floor(diffMins / 60)
  if (diffHours < 24) return `${diffHours}h ago`
  const diffDays = Math.floor(diffHours / 24)
  if (diffDays < 7) return `${diffDays}d ago`
  return formatShortDate(iso, now.getFullYear())
}

/**
 * Format a past interaction date or timestamp (`<= now`) by local calendar day
 * (`Today`, `Yesterday`, `3d ago`, `Jun 12`, or `Jun 12, 2025`). Returns `null`
 * for empty, invalid, or future timestamps.
 */
export function formatLastSeen(
  iso: string | null | undefined,
  now: Date = new Date(),
): string | null {
  if (!iso) return null
  const parsedMs = Date.parse(iso)
  const day = localCalendarDay(iso)
  const today = localDateString(now)
  if (Number.isNaN(parsedMs) || day === null || day > today) return null
  if (iso.includes('T') && parsedMs > now.getTime()) return null

  const dayMs = parseIsoDateUtc(day)
  const todayMs = parseIsoDateUtc(today)
  if (dayMs === null || todayMs === null) return null
  const diffDays = Math.round((todayMs - dayMs) / MS_PER_DAY)
  if (diffDays === 0) return 'Today'
  if (diffDays === 1) return 'Yesterday'
  if (diffDays < 7) return `${diffDays}d ago`
  return formatShortDate(day, now.getFullYear())
}

/** Return a warm time-of-day greeting for Today's header. */
export function timeOfDayGreeting(now: Date = new Date()): string {
  const hour = now.getHours()
  if (hour < 12) return 'Good morning'
  if (hour < 17) return 'Good afternoon'
  return 'Good evening'
}
