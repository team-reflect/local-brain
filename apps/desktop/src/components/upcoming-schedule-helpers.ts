import { localDateString, type LiveCalendarEvent, type UpcomingEvent } from '@local-brain/core'
import { addDaysToIsoDate } from '../lib/date-format'

const DEFAULT_EVENT_DURATION_MS = 30 * 60 * 1000

/** Relationship of a schedule event to the current moment. */
export type EventTemporalState = 'all-day' | 'past' | 'ongoing' | 'upcoming'

/** Minimal timing metadata shared by live EventKit and SQLite schedule rows. */
export interface ScheduleTimedItem {
  isAllDay: boolean
  startMs: number | null
  endMs: number | null
}

export interface EventDayGroup<T> {
  dayKey: string
  headerLabel: string
  dayBadge: 'Today' | 'Tomorrow' | null
  events: T[]
}

export function isAllDayEvent(event: UpcomingEvent): boolean {
  if (event.isAllDay || /^\d{4}-\d{2}-\d{2}$/.test(event.occurredAt.trim())) return true
  return event.durationSeconds !== null && event.durationSeconds >= 23 * 3600
}

/** Resolve `[startMs, endMs]` for a timed SQLite event, or `null` for all-day/unparseable rows. */
export function getEventTimeRange(event: UpcomingEvent): { startMs: number; endMs: number } | null {
  if (isAllDayEvent(event)) return null
  const startMs = Date.parse(event.occurredAt)
  if (Number.isNaN(startMs)) return null
  let endMs = event.endedAt ? Date.parse(event.endedAt) : Number.NaN
  if (Number.isNaN(endMs) || endMs <= startMs) {
    const durationMs =
      event.durationSeconds !== null && event.durationSeconds > 0
        ? event.durationSeconds * 1000
        : DEFAULT_EVENT_DURATION_MS
    endMs = startMs + durationMs
  }
  return { startMs, endMs }
}

/** Resolve `[startMs, endMs]` for a timed live EventKit event, or `null` for all-day/invalid rows. */
export function getLiveEventTimeRange(
  event: LiveCalendarEvent,
): { startMs: number; endMs: number } | null {
  if (event.allDay || !Number.isFinite(event.startsAt)) return null
  const endMs =
    Number.isFinite(event.endsAt) && event.endsAt > event.startsAt
      ? event.endsAt
      : event.startsAt + DEFAULT_EVENT_DURATION_MS
  return { startMs: event.startsAt, endMs }
}

/** Classify whether a schedule row is all-day, finished, currently in progress, or upcoming. */
export function getScheduleItemTemporalState(
  item: ScheduleTimedItem,
  nowMs: number,
): EventTemporalState {
  if (item.isAllDay) return 'all-day'
  if (item.startMs === null || item.endMs === null) return 'upcoming'
  if (item.endMs <= nowMs) return 'past'
  if (item.startMs <= nowMs) return 'ongoing'
  return 'upcoming'
}

/**
 * Find the insertion index for the current-time indicator line within a single
 * day's chronologically sorted items (all-day items first, then timed items).
 * Places the indicator after all-day items and timed items that have already
 * started (`startMs <= nowMs`), right before the next upcoming item.
 */
export function findCurrentTimeIndicatorIndex(
  items: readonly ScheduleTimedItem[],
  nowMs: number,
): number {
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]
    if (!item || item.isAllDay) continue
    if (item.startMs !== null && item.startMs > nowMs) {
      return i
    }
  }
  return items.length
}

/** Detect overlapping timed SQLite events on the same local calendar day. */
export function detectEventConflicts(events: readonly UpcomingEvent[]): Set<string> {
  const byDay = new Map<string, Array<{ id: string; startMs: number; endMs: number }>>()
  for (const event of events) {
    const range = getEventTimeRange(event)
    if (!range) continue
    const dayKey = localCalendarDayKey(event.occurredAt)
    const bucket = byDay.get(dayKey) ?? []
    bucket.push({ id: event.id, startMs: range.startMs, endMs: range.endMs })
    byDay.set(dayKey, bucket)
  }
  return collectOverlapIds(byDay)
}

/** Detect overlapping timed live EventKit events, including intervals that cross midnight. */
export function detectLiveEventConflicts(events: readonly LiveCalendarEvent[]): Set<string> {
  const intervals: Array<{ id: string; startMs: number; endMs: number }> = []
  for (const event of events) {
    if (event.canceled) continue
    const range = getLiveEventTimeRange(event)
    if (!range) continue
    intervals.push({ id: event.occurrenceKey, startMs: range.startMs, endMs: range.endMs })
  }
  return collectIntervalOverlaps(intervals)
}

function collectIntervalOverlaps(
  intervals: Array<{ id: string; startMs: number; endMs: number }>,
): Set<string> {
  const conflicts = new Set<string>()
  if (intervals.length < 2) return conflicts
  intervals.sort((a, b) => a.startMs - b.startMs)
  for (let i = 0; i < intervals.length; i += 1) {
    const current = intervals[i]
    if (!current) continue
    for (let j = i + 1; j < intervals.length; j += 1) {
      const next = intervals[j]
      if (!next || next.startMs >= current.endMs) break
      conflicts.add(current.id)
      conflicts.add(next.id)
    }
  }
  return conflicts
}

function collectOverlapIds(
  byDay: Map<string, Array<{ id: string; startMs: number; endMs: number }>>,
): Set<string> {
  const conflicts = new Set<string>()
  for (const bucket of byDay.values()) {
    for (const id of collectIntervalOverlaps(bucket)) {
      conflicts.add(id)
    }
  }
  return conflicts
}

/** Group upcoming SQLite events by local calendar day in chronological order. */
export function groupUpcomingEventsByDay(
  events: readonly UpcomingEvent[],
  today: string,
): EventDayGroup<UpcomingEvent>[] {
  return groupByLocalDay(events, today, {
    dayKeyOf: (e) => localCalendarDayKey(e.occurredAt),
    compare: (a, b) => {
      const aAllDay = isAllDayEvent(a)
      const bAllDay = isAllDayEvent(b)
      if (aAllDay !== bAllDay) return aAllDay ? -1 : 1
      const aMs = Date.parse(a.occurredAt)
      const bMs = Date.parse(b.occurredAt)
      if (!Number.isNaN(aMs) && !Number.isNaN(bMs) && aMs !== bMs) return aMs - bMs
      return (a.title ?? '').localeCompare(b.title ?? '')
    },
  })
}

/** Group live EventKit events by local calendar day with all-day events first. */
export function groupLiveEventsByDay(
  events: readonly LiveCalendarEvent[],
  today: string,
): EventDayGroup<LiveCalendarEvent>[] {
  return groupByLocalDay(events, today, {
    dayKeyOf: (e) => {
      const start = localDayKeyFromTimestamp(e.startsAt)
      // EventKit includes trips that started before the selected window.
      return start < today && localDayKeyFromTimestamp(e.endsAt - 1) >= today ? today : start
    },
    compare: (a, b) => {
      if (a.allDay !== b.allDay) return a.allDay ? -1 : 1
      return a.startsAt !== b.startsAt ? a.startsAt - b.startsAt : a.title.localeCompare(b.title)
    },
  })
}

function groupByLocalDay<T>(
  events: readonly T[],
  today: string,
  options: { dayKeyOf: (event: T) => string; compare: (a: T, b: T) => number },
): EventDayGroup<T>[] {
  const tomorrow = addDaysToIsoDate(today, 1)
  const map = new Map<string, T[]>()
  for (const event of events) {
    const key = options.dayKeyOf(event)
    const list = map.get(key) ?? []
    list.push(event)
    map.set(key, list)
  }
  return [...map.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([dayKey, dayEvents]) => ({
      dayKey,
      headerLabel: formatDayEyebrow(dayKey),
      dayBadge: dayKey === today ? 'Today' : dayKey === tomorrow ? 'Tomorrow' : null,
      events: [...dayEvents].sort(options.compare),
    }))
}

export function localCalendarDayKey(occurredAt: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(occurredAt.trim())) return occurredAt.trim()
  const date = new Date(occurredAt)
  return Number.isNaN(date.getTime()) ? occurredAt.slice(0, 10) : date.toLocaleDateString('en-CA')
}

export function localDayKeyFromTimestamp(timestampMs: number): string {
  const date = new Date(timestampMs)
  return Number.isNaN(date.getTime()) ? localDateString() : localDateString(date)
}

export function formatDayEyebrow(dayKey: string): string {
  const [y, m, d] = dayKey.split('-').map(Number)
  if (!y || !m || !d) return dayKey.toUpperCase()
  const date = new Date(y, m - 1, d)
  return `${date.toLocaleDateString('en-US', { weekday: 'short' }).toUpperCase()} ${date.toLocaleDateString('en-US', { month: 'short' }).toUpperCase()} ${d}`
}

/** Format a millisecond timestamp as a short local clock label (e.g. `11:40 AM`). */
export function formatClockTime(timestampMs: number): string {
  return new Date(timestampMs).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
}

export function formatEventTime(event: UpcomingEvent): string {
  if (isAllDayEvent(event)) return 'All day'
  const date = new Date(event.occurredAt)
  return Number.isNaN(date.getTime()) ? '—' : formatClockTime(date.getTime())
}

export function formatLiveEventTime(event: LiveCalendarEvent): string {
  if (event.allDay) return 'All day'
  const date = new Date(event.startsAt)
  return Number.isNaN(date.getTime()) ? '—' : formatClockTime(date.getTime())
}

/** Local dates for multi-day events. All-day end dates are exclusive in EventKit. */
export function liveEventDateSpan(event: LiveCalendarEvent): string | null {
  if (!Number.isFinite(event.startsAt) || !Number.isFinite(event.endsAt)) return null
  if (event.endsAt <= event.startsAt) return null
  const end = event.allDay ? event.endsAt - 1 : event.endsAt
  if (localDayKeyFromTimestamp(event.startsAt) === localDayKeyFromTimestamp(end)) return null
  const startDate = new Date(event.startsAt)
  const endDate = new Date(end)
  return new Intl.DateTimeFormat(undefined, {
    day: 'numeric',
    month: 'short',
    ...(startDate.getFullYear() !== endDate.getFullYear() ? { year: 'numeric' } : {}),
  }).formatRange(startDate, endDate)
}

/** Countdown to the next timed event, rounded up to the next whole minute. */
export function scheduleCountdown(startMs: number, nowMs: number): string {
  const minutes = Math.ceil((startMs - nowMs) / 60_000)
  const hours = Math.floor(minutes / 60)
  const remainder = minutes % 60
  return ['In', hours && `${hours} hr`, remainder && `${remainder} min`].filter(Boolean).join(' ')
}
