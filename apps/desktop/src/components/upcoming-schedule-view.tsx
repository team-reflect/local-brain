import { Fragment, useMemo, useState, type ReactNode } from 'react'
import { AlertTriangle, MapPin, Settings, Video } from 'lucide-react'
import { SegmentedTrack } from './segmented-track'
import { cn } from '../lib/utils'
import { InitialsAvatar } from './detail-fields'
import { QueryError } from './query-error'
import { CurrentTimeIndicator } from './schedule-time-indicator'
import {
  findCurrentTimeIndicatorIndex,
  getScheduleItemTemporalState,
  scheduleCountdown,
  type EventDayGroup,
  type ScheduleTimedItem,
} from './upcoming-schedule-helpers'

export type ScheduleWindow = 1 | 7 | 14

const SCHEDULE_WINDOWS: readonly { value: ScheduleWindow; label: string }[] = [
  { value: 1, label: 'Today' },
  { value: 7, label: '7 days' },
  { value: 14, label: '14 days' },
]

const INITIAL_VISIBLE_DAYS = 3

export interface ScheduleRowItem extends ScheduleTimedItem {
  key: string
  timeLabel: string
  endLabel: string | null
  title: string
  hasConflict: boolean
  dotColor?: string | null
  attendees?: readonly string[]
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
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <h2>Schedule</h2>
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
          <SegmentedTrack label="Schedule horizon">
            {SCHEDULE_WINDOWS.map((option) => (
              <button
                key={option.value}
                type="button"
                aria-pressed={days === option.value}
                onClick={() => onDaysChange(option.value)}
                className={cn(
                  'lb-segmented-item lb-tabular px-3 py-1 text-xs font-medium',
                  days === option.value
                    ? 'lb-segmented-item-active'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                {option.label}
              </button>
            ))}
          </SegmentedTrack>
        </div>
      </div>
      <div>{children}</div>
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
            <div key={group.dayKey} className={days > 1 ? 'py-1.5' : undefined}>
              <div className={days === 1 ? 'sr-only' : 'mb-1.5 flex items-center gap-2 px-1'}>
                <span className="lb-tabular font-mono text-[10.5px] font-semibold tracking-wider text-muted-foreground">
                  {group.headerLabel}
                </span>
                {group.dayBadge ? (
                  <span
                    className={cn(
                      'rounded-full px-1.5 py-0.5 text-[10px] font-medium leading-none',
                      group.dayBadge === 'Today'
                        ? 'bg-primary/12 text-accent-foreground'
                        : 'bg-secondary text-muted-foreground',
                    )}
                  >
                    {group.dayBadge}
                  </span>
                ) : null}
              </div>
              <ul className="flex flex-col">
                {group.events.map((item, index) => {
                  const temporalState = isTodayGroup
                    ? getScheduleItemTemporalState(item, nowMs)
                    : 'upcoming'
                  const isPast = temporalState === 'past'
                  const isOngoing = temporalState === 'ongoing'
                  const countdown = index === indicatorIndex && item.startMs !== null
                    ? scheduleCountdown(item.startMs, nowMs)
                    : null

                  return (
                    <Fragment key={item.key}>
                      {isTodayGroup && indicatorIndex === index ? (
                        <CurrentTimeIndicator nowMs={nowMs} />
                      ) : null}
                      <li className={index > 0 && index !== indicatorIndex
                        ? 'border-t-[length:var(--hairline)] border-border/75'
                        : undefined}
                      >
                        <button
                          type="button"
                          onClick={item.onSelect}
                          data-temporal-state={isTodayGroup ? temporalState : undefined}
                          className={cn(
                            'group flex min-h-12 w-full cursor-default select-none items-center gap-2.5 rounded-lg py-3 text-left transition-colors',
                            isOngoing
                              ? 'bg-primary/[0.06] hover:bg-primary/10'
                              : 'hover:bg-secondary/60',
                          )}
                        >
                          <span
                            className={cn(
                              'lb-tabular w-[64px] shrink-0 text-right text-xs whitespace-nowrap',
                              isOngoing ? 'text-primary' : isPast ? 'text-muted-foreground' : 'text-foreground',
                            )}
                          >
                            {item.timeLabel}
                            {item.endLabel ? (
                              <span className="block text-[11px] text-muted-foreground">
                                <span className="sr-only"> to </span>{item.endLabel}
                              </span>
                            ) : null}
                          </span>
                          <span
                            aria-hidden
                            className={cn('h-9 w-[3px] shrink-0 rounded-full bg-primary/60', isPast && 'opacity-60')}
                            style={item.dotColor ? { backgroundColor: item.dotColor } : undefined}
                          />
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span
                                className={cn(
                                  'text-base font-medium leading-snug [overflow-wrap:anywhere]',
                                  isPast ? 'text-muted-foreground' : 'text-foreground',
                                )}
                              >
                                {item.title}
                              </span>
                              {isOngoing ? (
                                <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-primary/12 px-1.5 py-0.5 text-[10px] font-medium leading-none text-accent-foreground">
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
                              <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                                {item.location ? (
                                  <span className="inline-flex min-w-0 items-center gap-1 truncate">
                                    <MapPin aria-hidden className="size-3 shrink-0 opacity-70" />
                                    <span className="truncate">{item.location}</span>
                                  </span>
                                ) : null}
                                {item.secondaryLabel ? (
                                  <span className="inline-flex min-w-0 items-center gap-1 truncate opacity-85">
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
                          {countdown ? (
                            <span className="shrink-0 rounded-full bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-accent-foreground">
                              {countdown}
                            </span>
                          ) : null}
                          {item.attendees?.length ? (
                            <span className="lb-attendees -space-x-1.5" title={item.attendees.join(', ')}>
                              {item.attendees.slice(0, 3).map((name, i) => (
                                <InitialsAvatar
                                  key={i}
                                  name={name}
                                  filled
                                  className="size-[26px] text-[11px] ring-2 ring-background"
                                />
                              ))}
                            </span>
                          ) : null}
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
      {hasOverflowDays ? (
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
