import { localDateString, type LiveCalendarEvent, type UpcomingEvent } from '@local-brain/core'
import { addDaysToIsoDate } from '../surfaces/today-task-groups'

const DEFAULT_EVENT_DURATION_MS = 30 * 60 * 1000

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

/** Detect overlapping timed SQLite events on the same local calendar day. */
export function detectEventConflicts(events: readonly UpcomingEvent[]): Set<string> {
  const byDay = new Map<string, Array<{ id: string; startMs: number; endMs: number }>>()
  for (const event of events) {
    if (isAllDayEvent(event)) continue
    const startMs = Date.parse(event.occurredAt)
    if (Number.isNaN(startMs)) continue
    let endMs = event.endedAt ? Date.parse(event.endedAt) : Number.NaN
    if (Number.isNaN(endMs) || endMs <= startMs) {
      const durationMs =
        event.durationSeconds !== null && event.durationSeconds > 0
          ? event.durationSeconds * 1000
          : DEFAULT_EVENT_DURATION_MS
      endMs = startMs + durationMs
    }
    const dayKey = localCalendarDayKey(event.occurredAt)
    const bucket = byDay.get(dayKey) ?? []
    bucket.push({ id: event.id, startMs, endMs })
    byDay.set(dayKey, bucket)
  }
  return collectOverlapIds(byDay)
}

/** Detect overlapping timed live EventKit events, including intervals that cross midnight. */
export function detectLiveEventConflicts(events: readonly LiveCalendarEvent[]): Set<string> {
  const intervals: Array<{ id: string; startMs: number; endMs: number }> = []
  for (const event of events) {
    if (event.allDay || event.canceled || !Number.isFinite(event.startsAt)) continue
    const endMs =
      Number.isFinite(event.endsAt) && event.endsAt > event.startsAt
        ? event.endsAt
        : event.startsAt + DEFAULT_EVENT_DURATION_MS
    intervals.push({ id: event.occurrenceKey, startMs: event.startsAt, endMs })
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
    dayKeyOf: (e) => localDayKeyFromTimestamp(e.startsAt),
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
  return Number.isNaN(date.getTime()) ? localDateString() : date.toLocaleDateString('en-CA')
}

export function formatDayEyebrow(dayKey: string): string {
  const [y, m, d] = dayKey.split('-').map(Number)
  if (!y || !m || !d) return dayKey.toUpperCase()
  const date = new Date(y, m - 1, d)
  return `${date.toLocaleDateString('en-US', { weekday: 'short' }).toUpperCase()} ${date.toLocaleDateString('en-US', { month: 'short' }).toUpperCase()} ${d}`
}

export function formatEventTime(event: UpcomingEvent): string {
  if (isAllDayEvent(event)) return 'All day'
  const date = new Date(event.occurredAt)
  return Number.isNaN(date.getTime())
    ? '—'
    : date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
}

export function formatLiveEventTime(event: LiveCalendarEvent): string {
  if (event.allDay) return 'All day'
  const date = new Date(event.startsAt)
  return Number.isNaN(date.getTime())
    ? '—'
    : date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
}
