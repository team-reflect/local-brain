import { localDateString } from '../../db/time'
import { trimToNull } from '../../text/normalize'
import { ValidationError } from '../../validation'

/**
 * Date/timestamp bound parsing and safe span clamping for live and stored
 * calendar range queries.
 */

export interface CalendarDateRangeInput {
  /** Inclusive start bound (`YYYY-MM-DD` local date or ISO-8601 timestamp). Defaults to local today. */
  after?: string
  /** Inclusive end bound (`YYYY-MM-DD` local date or ISO-8601 timestamp). Defaults to `after` + 14 days. */
  before?: string
  /** Reference timestamp for computing defaults (defaults to `new Date()`). */
  now?: Date
}

export interface ResolvedCalendarDateRange {
  /** Normalized inclusive start label (`YYYY-MM-DD` or ISO-8601 string). */
  after: string
  /** Normalized inclusive end label (`YYYY-MM-DD` or ISO-8601 string). */
  before: string
  /** Inclusive range start in Unix epoch milliseconds. */
  startMs: number
  /** Inclusive range end in Unix epoch milliseconds. */
  endMs: number
}

const DEFAULT_RANGE_DAYS = 14
const MAX_RANGE_DAYS = 365
const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const ISO_DATETIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$/i

/** Local midnight (`00:00:00.000`) for the calendar day of `date`. */
export function startOfLocalDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 0, 0, 0, 0)
}

/** Local midnight `days` calendar days from `date` (DST-safe). */
export function addLocalDays(date: Date, days: number): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days, 0, 0, 0, 0)
}

function endOfLocalDayMs(date: Date): number {
  return addLocalDays(startOfLocalDay(date), 1).getTime() - 1
}

function isValidCalendarDateParts(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false
  const check = new Date(year, month - 1, day, 0, 0, 0, 0)
  return check.getFullYear() === year && check.getMonth() === month - 1 && check.getDate() === day
}

function parseCalendarBound(raw: string, bound: 'after' | 'before'): { ms: number; label: string } {
  const trimmed = raw.trim()
  const dateOnlyMatch = DATE_ONLY_RE.exec(trimmed)
  if (dateOnlyMatch) {
    const year = Number.parseInt(dateOnlyMatch[1] ?? '', 10)
    const month = Number.parseInt(dateOnlyMatch[2] ?? '', 10)
    const day = Number.parseInt(dateOnlyMatch[3] ?? '', 10)
    if (!isValidCalendarDateParts(year, month, day)) {
      throw new ValidationError(
        `Invalid calendar ${bound} date "${trimmed}". Use a valid YYYY-MM-DD date or ISO-8601 timestamp.`,
      )
    }
    const localDay = new Date(year, month - 1, day, 0, 0, 0, 0)
    return {
      ms: bound === 'before' ? endOfLocalDayMs(localDay) : localDay.getTime(),
      label: trimmed,
    }
  }

  const isoMatch = ISO_DATETIME_RE.exec(trimmed)
  if (isoMatch) {
    const year = Number.parseInt(isoMatch[1] ?? '', 10)
    const month = Number.parseInt(isoMatch[2] ?? '', 10)
    const day = Number.parseInt(isoMatch[3] ?? '', 10)
    const hour = Number.parseInt(isoMatch[4] ?? '', 10)
    const minute = Number.parseInt(isoMatch[5] ?? '', 10)
    const second = isoMatch[6] !== undefined ? Number.parseInt(isoMatch[6], 10) : 0
    if (
      !isValidCalendarDateParts(year, month, day) ||
      hour > 23 ||
      minute > 59 ||
      second > 59
    ) {
      throw new ValidationError(
        `Invalid calendar ${bound} timestamp "${trimmed}". Use YYYY-MM-DD or an ISO-8601 timestamp.`,
      )
    }
    const parsed = new Date(trimmed)
    if (!Number.isNaN(parsed.getTime())) {
      return { ms: parsed.getTime(), label: trimmed }
    }
  }

  throw new ValidationError(
    `Invalid calendar ${bound} value "${trimmed}". Use YYYY-MM-DD or an ISO-8601 timestamp.`,
  )
}

/**
 * Resolve optional `after`/`before` calendar bounds (`YYYY-MM-DD` local dates or
 * ISO-8601 timestamps) into normalized labels and epoch-millisecond boundaries.
 *
 * Defaults to local today through +14 days when omitted, validates ordering, and
 * clamps spans exceeding 365 days so queries stay bounded.
 */
export function resolveCalendarDateRange(
  input: CalendarDateRangeInput = {},
): ResolvedCalendarDateRange {
  const now = input.now ?? new Date()
  const todayStart = startOfLocalDay(now)
  const rawAfter = trimToNull(input.after)
  const rawBefore = trimToNull(input.before)

  let startMs: number
  let endMs: number
  let after: string
  let before: string

  if (rawAfter && rawBefore) {
    const parsedAfter = parseCalendarBound(rawAfter, 'after')
    const parsedBefore = parseCalendarBound(rawBefore, 'before')
    if (parsedBefore.ms < parsedAfter.ms) {
      throw new ValidationError('Calendar "before" date must be on or after "after".')
    }
    startMs = parsedAfter.ms
    after = parsedAfter.label
    endMs = parsedBefore.ms
    before = parsedBefore.label
  } else if (rawAfter) {
    const parsedAfter = parseCalendarBound(rawAfter, 'after')
    startMs = parsedAfter.ms
    after = parsedAfter.label
    const endDay = addLocalDays(startOfLocalDay(new Date(startMs)), DEFAULT_RANGE_DAYS)
    endMs = endOfLocalDayMs(endDay)
    before = localDateString(endDay)
  } else if (rawBefore) {
    const parsedBefore = parseCalendarBound(rawBefore, 'before')
    endMs = parsedBefore.ms
    before = parsedBefore.label
    if (endMs >= todayStart.getTime()) {
      startMs = todayStart.getTime()
      after = localDateString(todayStart)
    } else {
      const startDay = addLocalDays(startOfLocalDay(new Date(endMs)), -DEFAULT_RANGE_DAYS)
      startMs = startDay.getTime()
      after = localDateString(startDay)
    }
  } else {
    startMs = todayStart.getTime()
    after = localDateString(todayStart)
    const endDay = addLocalDays(todayStart, DEFAULT_RANGE_DAYS)
    endMs = endOfLocalDayMs(endDay)
    before = localDateString(endDay)
  }

  const maxEndDay = addLocalDays(startOfLocalDay(new Date(startMs)), MAX_RANGE_DAYS)
  const maxEndMs = endOfLocalDayMs(maxEndDay)
  if (endMs > maxEndMs) {
    endMs = maxEndMs
    before = localDateString(maxEndDay)
  }

  return { after, before, startMs, endMs }
}
