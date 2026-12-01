import { localDateString, type UpcomingEvent } from '@local-brain/core'
import { addDaysToIsoDate } from './date-format'

const DEFAULT_EVENT_DURATION_MS = 30 * 60 * 1000

export interface EventDayGroup {
  dayKey: string
  headerLabel: string
  dayBadge: 'Today' | 'Tomorrow' | null
  events: UpcomingEvent[]
}

export function isAllDayEvent(event: UpcomingEvent): boolean {
  if (event.isAllDay) return true
  if (/^\d{4}-\d{2}-\d{2}$/.test(event.occurredAt.trim())) return true
  // Legacy calendar imports sometimes store all-day events at midnight UTC without isAllDay set.
  if (event.durationSeconds !== null && event.durationSeconds >= 23 * 3600) return true
  return false
}

export function localCalendarDayKey(occurredAt: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(occurredAt.trim())) return occurredAt.trim()
  const date = new Date(occurredAt)
  if (Number.isNaN(date.getTime())) return occurredAt.slice(0, 10)
  return localDateString(date)
}

/**
 * Detect overlapping timed events on the same local calendar day.
 * All-day events are excluded because they do not block specific time slots.
 */
export function detectEventConflicts(events: readonly UpcomingEvent[]): Set<string> {
  const conflicts = new Set<string>()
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

  for (const bucket of byDay.values()) {
    if (bucket.length < 2) continue
    bucket.sort((a, b) => a.startMs - b.startMs)
    for (let i = 0; i < bucket.length; i += 1) {
      const current = bucket[i]
      if (!current) continue
      for (let j = i + 1; j < bucket.length; j += 1) {
        const next = bucket[j]
        if (!next) continue
        if (next.startMs >= current.endMs) break
        conflicts.add(current.id)
        conflicts.add(next.id)
      }
    }
  }

  return conflicts
}

/** Group upcoming events by local calendar day in chronological order. */
export function groupUpcomingEventsByDay(
  events: readonly UpcomingEvent[],
  today: string,
): EventDayGroup[] {
  const tomorrow = addDaysToIsoDate(today, 1)
  const map = new Map<string, UpcomingEvent[]>()

  for (const event of events) {
    const key = localCalendarDayKey(event.occurredAt)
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
      events: [...dayEvents].sort((a, b) => {
        const aAllDay = isAllDayEvent(a)
        const bAllDay = isAllDayEvent(b)
        if (aAllDay !== bAllDay) return aAllDay ? -1 : 1
        const aMs = Date.parse(a.occurredAt)
        const bMs = Date.parse(b.occurredAt)
        if (!Number.isNaN(aMs) && !Number.isNaN(bMs) && aMs !== bMs) return aMs - bMs
        return (a.title ?? '').localeCompare(b.title ?? '')
      }),
    }))
}

export function formatDayEyebrow(dayKey: string): string {
  const [y, m, d] = dayKey.split('-').map(Number)
  if (!y || !m || !d) return dayKey.toUpperCase()
  const date = new Date(y, m - 1, d)
  const weekday = date.toLocaleDateString('en-US', { weekday: 'short' }).toUpperCase()
  const month = date.toLocaleDateString('en-US', { month: 'short' }).toUpperCase()
  return `${weekday} ${month} ${d}`
}

export function formatEventTime(event: UpcomingEvent): string {
  if (isAllDayEvent(event)) return 'All day'
  const date = new Date(event.occurredAt)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleTimeString(undefined, {
    hour: 'numeric',
    minute: '2-digit',
  })
}
