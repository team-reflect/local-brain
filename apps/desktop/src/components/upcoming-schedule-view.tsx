import { Fragment, useMemo, useState, type ReactNode } from 'react'
import { AlertTriangle, Calendar, MapPin, Settings, Video } from 'lucide-react'
import { sectionLabel } from '../lib/ui'
import { cn } from '../lib/utils'
import { QueryError } from './query-error'
import { CurrentTimeIndicator } from './schedule-time-indicator'
import {
  findCurrentTimeIndicatorIndex,
  getScheduleItemTemporalState,
  type EventDayGroup,
  type ScheduleTimedItem,
} from './upcoming-schedule-helpers'

export type ScheduleWindow = 1 | 7 | 14

const SCHEDULE_WINDOWS: readonly { value: ScheduleWindow; label: string }[] = [
  { value: 1, label: 'Today' },
  { value: 7, label: '7d' },
  { value: 14, label: '14d' },
]

const INITIAL_VISIBLE_DAYS = 3

export interface ScheduleRowItem extends ScheduleTimedItem {
  key: string
  timeLabel: string
  title: string
  hasConflict: boolean
  dotColor?: string | null
  location: string | null
  secondaryLabel: string | null
  secondaryDotClassName?: string | null
  hasVideo: boolean
  onSelect: () => void
}

export function ScheduleFrame({
  days,
  onDaysChange,
  eventCount,
  onOpenSettings,
  children,
}: {
  days: ScheduleWindow
  onDaysChange: (days: ScheduleWindow) => void
  eventCount: number
  onOpenSettings: () => void
  children: ReactNode
}): ReactNode {
  return (
    <section aria-label="Upcoming schedule" className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Calendar aria-hidden className="size-3.5 text-muted-foreground" />
          <h2 className={sectionLabel}>Upcoming schedule</h2>
          {eventCount > 0 ? (
            <span className="lb-tabular rounded-full bg-secondary px-1.5 py-0.5 font-mono text-[10px] leading-none text-muted-foreground">
              {eventCount}
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            aria-label="Calendar settings"
            title="Calendar settings"
            onClick={onOpenSettings}
            className="inline-flex size-6 cursor-default select-none items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            <Settings aria-hidden className="size-3.5" />
          </button>
          <div
            role="group"
            aria-label="Schedule horizon"
            className="inline-flex items-center rounded-md border border-border bg-secondary/50 p-0.5"
          >
            {SCHEDULE_WINDOWS.map((option) => (
              <button
                key={option.value}
                type="button"
                aria-pressed={days === option.value}
                onClick={() => onDaysChange(option.value)}
                className={cn(
                  'lb-tabular rounded px-2 py-0.5 font-mono text-[11px] font-medium transition-colors',
                  days === option.value
                    ? 'bg-card text-foreground shadow-2xs'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                {option.label}
              </button>
            ))}
          </div>
        </div>
      </div>
      <div className="lb-card-elevated rounded-xl">{children}</div>
    </section>
  )
}

export interface ScheduleListBodyProps {
  days: ScheduleWindow
  onDaysChange: (days: ScheduleWindow) => void
  today: string
  nowMs: number
  groups: readonly EventDayGroup<ScheduleRowItem>[]
  isPending: boolean
  isError: boolean
  error: unknown
  onRetry: () => void
}

export function ScheduleListBody(props: ScheduleListBodyProps): ReactNode {
  return <ScheduleListBodyContent key={props.days} {...props} />
}

function ScheduleListBodyContent({
  days,
  onDaysChange,
  today,
  nowMs,
  groups,
  isPending,
  isError,
  error,
  onRetry,
}: ScheduleListBodyProps): ReactNode {
  const [showAllDays, setShowAllDays] = useState(false)
  const hasOverflowDays = days > 1 && groups.length > INITIAL_VISIBLE_DAYS
  const isExpanded = hasOverflowDays && showAllDays
  const visibleGroups =
    days === 1 || isExpanded ? groups : groups.slice(0, INITIAL_VISIBLE_DAYS)
  const hiddenDayCount = Math.max(0, groups.length - visibleGroups.length)
  const hiddenEventCount = useMemo(
    () => groups.slice(INITIAL_VISIBLE_DAYS).reduce((sum, g) => sum + g.events.length, 0),
    [groups],
  )

  if (isError) {
    return (
      <div className="p-3">
        <QueryError title="Could not load upcoming schedule" error={error} onRetry={onRetry} />
      </div>
    )
  }
  if (isPending) {
    return <div className="px-4 py-3 text-xs text-muted-foreground">Loading schedule…</div>
  }
  if (groups.length === 0) {
    if (days === 1) {
      return (
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
          <p className="text-xs text-muted-foreground">No events scheduled for today.</p>
          <button
            type="button"
            onClick={() => onDaysChange(7)}
            className="rounded text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            Show next 7 days
          </button>
        </div>
      )
    }
    return (
      <p className="px-4 py-3 text-xs text-muted-foreground">
        No upcoming events in the next {days} days.
      </p>
    )
  }

  return (
    <>
      <div className="divide-y divide-border/70">
        {visibleGroups.map((group) => {
          const isTodayGroup = group.dayKey === today
          const indicatorIndex = isTodayGroup
            ? findCurrentTimeIndicatorIndex(group.events, nowMs)
            : -1

          return (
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
                {group.events.map((item, index) => {
                  const temporalState = isTodayGroup
                    ? getScheduleItemTemporalState(item, nowMs)
                    : 'upcoming'
                  const isPast = temporalState === 'past'
                  const isOngoing = temporalState === 'ongoing'

                  return (
                    <Fragment key={item.key}>
                      {isTodayGroup && indicatorIndex === index ? (
                        <CurrentTimeIndicator nowMs={nowMs} />
                      ) : null}
                      <li>
                        <button
                          type="button"
                          onClick={item.onSelect}
                          data-temporal-state={isTodayGroup ? temporalState : undefined}
                          className={cn(
                            'group flex w-full cursor-default select-none items-start gap-3 rounded-lg px-2 py-1.5 text-left transition-colors',
                            isOngoing
                              ? 'bg-primary/[0.06] hover:bg-primary/10'
                              : 'hover:bg-secondary/60',
                            isPast ? 'opacity-55 hover:opacity-90' : null,
                          )}
                        >
                          <span
                            className={cn(
                              'lb-tabular w-[68px] shrink-0 pt-0.5 font-mono text-[11px] font-medium',
                              isOngoing ? 'text-primary' : 'text-muted-foreground',
                            )}
                          >
                            {item.timeLabel}
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              {item.dotColor !== undefined ? (
                                <span
                                  aria-hidden
                                  className="size-2 shrink-0 rounded-full bg-muted-foreground/50 ring-1 ring-black/10 dark:ring-white/15"
                                  style={
                                    item.dotColor ? { backgroundColor: item.dotColor } : undefined
                                  }
                                />
                              ) : null}
                              <span className="truncate text-[13px] font-medium text-foreground">
                                {item.title}
                              </span>
                              {isOngoing ? (
                                <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-primary/12 px-1.5 py-0.5 text-[10px] font-medium leading-none text-primary">
                                  <span aria-hidden className="size-1.5 rounded-full bg-primary" />
                                  Now
                                </span>
                              ) : null}
                              {item.hasVideo ? (
                                <span
                                  title="Video meeting"
                                  aria-label="Video meeting"
                                  className="inline-flex shrink-0 items-center text-primary/80"
                                >
                                  <Video aria-hidden className="size-3" />
                                </span>
                              ) : null}
                              {item.hasConflict ? (
                                <span
                                  className="inline-flex shrink-0 items-center gap-1 rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium leading-none text-amber-700 dark:text-amber-300"
                                  title="Overlaps with another event on the same day"
                                >
                                  <AlertTriangle aria-hidden className="size-2.5" />
                                  Conflict
                                </span>
                              ) : null}
                            </div>
                            {item.location || item.secondaryLabel ? (
                              <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                                {item.location ? (
                                  <span className="inline-flex min-w-0 items-center gap-1 truncate">
                                    <MapPin aria-hidden className="size-3 shrink-0 opacity-70" />
                                    <span className="truncate">{item.location}</span>
                                  </span>
                                ) : null}
                                {item.secondaryLabel ? (
                                  <span className="inline-flex shrink-0 items-center gap-1 truncate opacity-85">
                                    {item.secondaryDotClassName ? (
                                      <span
                                        aria-hidden
                                        className={cn(
                                          'size-1.5 rounded-full',
                                          item.secondaryDotClassName,
                                        )}
                                      />
                                    ) : null}
                                    <span className="truncate">{item.secondaryLabel}</span>
                                  </span>
                                ) : null}
                              </div>
                            ) : null}
                          </div>
                        </button>
                      </li>
                    </Fragment>
                  )
                })}
                {isTodayGroup && indicatorIndex === group.events.length ? (
                  <CurrentTimeIndicator nowMs={nowMs} />
                ) : null}
              </ul>
            </div>
          )
        })}
      </div>
      {days === 1 ? (
        <div className="border-t border-border/70 px-3.5 py-1.5">
          <button
            type="button"
            onClick={() => onDaysChange(7)}
            className="rounded text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            Show next 7 days
          </button>
        </div>
      ) : hasOverflowDays ? (
        <div className="border-t border-border/70 px-3.5 py-1.5">
          <button
            type="button"
            onClick={() => setShowAllDays((prev) => !prev)}
            className="rounded text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            {isExpanded
              ? 'Show fewer days'
              : `Show ${hiddenEventCount} more ${hiddenEventCount === 1 ? 'event' : 'events'} across ${hiddenDayCount} ${hiddenDayCount === 1 ? 'day' : 'days'}`}
          </button>
        </div>
      ) : null}
    </>
  )
}
