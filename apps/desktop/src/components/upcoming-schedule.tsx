import { useMemo, useState, type ReactNode } from 'react'
import { AlertTriangle, Calendar, MapPin } from 'lucide-react'
import { localDateString } from '@local-brain/core'
import { getProjectColor } from '../lib/project-colors'
import { useUpcomingEvents } from '../lib/queries'
import {
  detectEventConflicts,
  formatEventTime,
  groupUpcomingEventsByDay,
} from '../lib/schedule-utils'
import { sectionLabel } from '../lib/ui'
import { cn } from '../lib/utils'
import { useInspector } from './inspector-sheet'
import { QueryError } from './query-error'

export { detectEventConflicts, groupUpcomingEventsByDay } from '../lib/schedule-utils'

type ScheduleWindow = 7 | 14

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
            <span className="tabular-nums rounded-full bg-secondary px-1.5 py-0.5 font-mono text-[10px] leading-none text-muted-foreground">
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
                'tabular-nums rounded px-2 py-0.5 font-mono text-[11px] font-medium transition-colors',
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
                    <span className="tabular-nums font-mono text-[10.5px] font-semibold tracking-wider text-muted-foreground">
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
                            <span className="tabular-nums w-[68px] shrink-0 pt-0.5 font-mono text-[11px] font-medium text-muted-foreground">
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
