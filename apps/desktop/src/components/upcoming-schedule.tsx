import { useMemo, useState, type ReactNode } from 'react'
import { AlertTriangle, Calendar, MapPin } from 'lucide-react'
import { localDateString, type UpcomingEvent } from '@local-brain/core'
import { getProjectColor } from '../lib/project-colors'
import { useUpcomingEvents } from '../lib/queries'
import { sectionLabel } from '../lib/ui'
import { cn } from '../lib/utils'
import { addDaysToIsoDate } from '../surfaces/today-task-groups'
import { useInspector } from './inspector-sheet'
import { QueryError } from './query-error'

type ScheduleWindow = 7 | 14

const DEFAULT_EVENT_DURATION_MS = 30 * 60 * 1000

interface EventDayGroup {
  dayKey: string
  headerLabel: string
  dayBadge: 'Today' | 'Tomorrow' | null
  events: UpcomingEvent[]
}

function isAllDayEvent(event: UpcomingEvent): boolean {
  if (event.isAllDay) return true
  if (/^\d{4}-\d{2}-\d{2}$/.test(event.occurredAt.trim())) return true
  // Legacy calendar imports sometimes store all-day events at midnight UTC without isAllDay set.
  if (event.durationSeconds !== null && event.durationSeconds >= 23 * 3600) return true
  return false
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

const INITIAL_VISIBLE_DAYS = 3

/**
 * Compact executive schedule strip for Today. Supports switching between 7-day
 * and 14-day horizons, groups events by day, flags overlapping meetings with an
 * amber `Conflict` pill, and opens clicked events in the slide-over inspector.
 */
export function UpcomingSchedule(): ReactNode {
  const [days, setDays] = useState<ScheduleWindow>(7)
  const [showAllDays, setShowAllDays] = useState(false)
  const { openInspector } = useInspector()
  const query = useUpcomingEvents(days)
  const today = localDateString()

  const events = query.data ?? []
  const conflicts = useMemo(() => detectEventConflicts(events), [events])
  const groups = useMemo(() => groupUpcomingEventsByDay(events, today), [events, today])
  const visibleGroups = showAllDays ? groups : groups.slice(0, INITIAL_VISIBLE_DAYS)
  const hiddenDayCount = Math.max(0, groups.length - visibleGroups.length)
  const hiddenEventCount = useMemo(
    () => groups.slice(INITIAL_VISIBLE_DAYS).reduce((sum, g) => sum + g.events.length, 0),
    [groups],
  )

  return (
    <section aria-label="Upcoming schedule" className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Calendar aria-hidden className="size-3.5 text-muted-foreground" />
          <h2 className={sectionLabel}>Upcoming schedule</h2>
          {events.length > 0 ? (
            <span className="lb-tabular rounded-full bg-secondary px-1.5 py-0.5 font-mono text-[10px] leading-none text-muted-foreground">
              {events.length}
            </span>
          ) : null}
        </div>

        <div
          role="group"
          aria-label="Schedule horizon"
          className="inline-flex items-center rounded-md border border-border bg-secondary/50 p-0.5"
        >
          {([7, 14] as const).map((option) => (
            <button
              key={option}
              type="button"
              aria-pressed={days === option}
              onClick={() => setDays(option)}
              className={cn(
                'lb-tabular rounded px-2 py-0.5 font-mono text-[11px] font-medium transition-colors',
                days === option
                  ? 'bg-card text-foreground shadow-2xs'
                  : 'text-muted-foreground hover:text-foreground',
              )}
            >
              {option}d
            </button>
          ))}
        </div>
      </div>

      <div className="lb-card-elevated rounded-xl">
        {query.isError && !query.data ? (
          <div className="p-3">
            <QueryError
              title="Could not load upcoming schedule"
              error={query.error}
              onRetry={() => void query.refetch()}
            />
          </div>
        ) : query.isPending ? (
          <div className="px-4 py-3 text-xs text-muted-foreground">Loading schedule…</div>
        ) : groups.length === 0 ? (
          <p className="px-4 py-3 text-xs text-muted-foreground">
            No upcoming events in the next {days} days.
          </p>
        ) : (
          <>
            <div className="divide-y divide-border/70">
              {visibleGroups.map((group) => (
                <div key={group.dayKey} className="px-3.5 py-2.5">
                <div className="mb-1.5 flex items-center gap-2 px-1">
                  <span className="lb-tabular font-mono text-[10.5px] font-semibold tracking-wider text-muted-foreground">
                    {group.headerLabel}
                  </span>
                  {group.dayBadge ? (
                    <span
                      className={cn(
                        'rounded-full px-1.5 py-0.5 text-[10px] font-medium leading-none',
                        group.dayBadge === 'Today'
                          ? 'bg-primary/12 text-primary'
                          : 'bg-secondary text-muted-foreground',
                      )}
                    >
                      {group.dayBadge}
                    </span>
                  ) : null}
                </div>

                <ul className="flex flex-col gap-0.5">
                  {group.events.map((event) => {
                    const hasConflict = conflicts.has(event.id)
                    const location = event.venueName ?? event.location
                    const primaryProject = event.projects[0] ?? null
                    const projectColor = primaryProject
                      ? getProjectColor(primaryProject.name)
                      : null

                    return (
                      <li key={event.id}>
                        <button
                          type="button"
                          onClick={() => openInspector({ kind: 'interaction', id: event.id })}
                          className="group flex w-full items-start gap-3 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-secondary/60"
                        >
                          <span className="lb-tabular w-[68px] shrink-0 pt-0.5 font-mono text-[11px] font-medium text-muted-foreground">
                            {formatEventTime(event)}
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="truncate text-[13px] font-medium text-foreground">
                                {event.title ?? 'Untitled event'}
                              </span>
                              {hasConflict ? (
                                <span
                                  className="inline-flex shrink-0 items-center gap-1 rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium leading-none text-amber-700 dark:text-amber-300"
                                  title="Overlaps with another event on the same day"
                                >
                                  <AlertTriangle aria-hidden className="size-2.5" />
                                  Conflict
                                </span>
                              ) : null}
                            </div>

                            {location || primaryProject ? (
                              <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                                {location ? (
                                  <span className="inline-flex min-w-0 items-center gap-1 truncate">
                                    <MapPin aria-hidden className="size-3 shrink-0 opacity-70" />
                                    <span className="truncate">{location}</span>
                                  </span>
                                ) : null}
                                {primaryProject && projectColor ? (
                                  <span className="inline-flex shrink-0 items-center gap-1">
                                    <span
                                      aria-hidden
                                      className={cn('size-1.5 rounded-full', projectColor.dot)}
                                    />
                                    <span>{primaryProject.name}</span>
                                  </span>
                                ) : null}
                              </div>
                            ) : null}
                          </div>
                        </button>
                      </li>
                    )
                  })}
                </ul>
              </div>
            ))}
            </div>
            {hiddenDayCount > 0 || showAllDays ? (
              <div className="border-t border-border/70 px-3.5 py-1.5">
                <button
                  type="button"
                  onClick={() => setShowAllDays((prev) => !prev)}
                  className="text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground"
                >
                  {showAllDays
                    ? 'Show fewer days'
                    : `Show ${hiddenEventCount} more ${hiddenEventCount === 1 ? 'event' : 'events'} across ${hiddenDayCount} ${hiddenDayCount === 1 ? 'day' : 'days'}`}
                </button>
              </div>
            ) : null}
          </>
        )}
      </div>
    </section>
  )
}

function localCalendarDayKey(occurredAt: string): string {
  // Date-only values stay verbatim; ISO timestamps convert to local calendar date.
  if (/^\d{4}-\d{2}-\d{2}$/.test(occurredAt.trim())) return occurredAt.trim()
  const date = new Date(occurredAt)
  if (Number.isNaN(date.getTime())) return occurredAt.slice(0, 10)
  return date.toLocaleDateString('en-CA')
}

function formatDayEyebrow(dayKey: string): string {
  const [y, m, d] = dayKey.split('-').map(Number)
  if (!y || !m || !d) return dayKey.toUpperCase()
  const date = new Date(y, m - 1, d)
  const weekday = date.toLocaleDateString('en-US', { weekday: 'short' }).toUpperCase()
  const month = date.toLocaleDateString('en-US', { month: 'short' }).toUpperCase()
  return `${weekday} ${month} ${d}`
}

function formatEventTime(event: UpcomingEvent): string {
  if (isAllDayEvent(event)) return 'All day'
  const date = new Date(event.occurredAt)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleTimeString(undefined, {
    hour: 'numeric',
    minute: '2-digit',
  })
}
