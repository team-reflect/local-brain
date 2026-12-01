import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { AlertTriangle, Calendar, ExternalLink, MapPin, Settings, Video } from 'lucide-react'
import {
  defaultSelectedCalendarIds,
  localDateString,
  type CalendarAuthorizationStatus,
} from '@local-brain/core'
import { getProjectColor } from '../lib/project-colors'
import {
  CALENDAR_AUTH_KEY,
  useCalendarAuthorization,
  useCalendarChangeSubscription,
  useCalendars,
  useCalendarSettings,
  useConnectCalendar,
  useLiveUpcomingEvents,
  useOpenCalendarSystemSettings,
  useUpcomingEvents,
} from '../lib/queries'
import { sectionLabel } from '../lib/ui'
import { cn, errorMessage } from '../lib/utils'
import { useRouter } from '../routing/router'
import { Button } from './button'
import { useInspector } from './inspector-sheet'
import { QueryError } from './query-error'
import { CurrentTimeIndicator, useCurrentTimeMs } from './schedule-time-indicator'
import {
  detectEventConflicts,
  detectLiveEventConflicts,
  findCurrentTimeIndicatorIndex,
  formatEventTime,
  formatLiveEventTime,
  getEventTimeRange,
  getLiveEventTimeRange,
  getScheduleItemTemporalState,
  groupLiveEventsByDay,
  groupUpcomingEventsByDay,
  isAllDayEvent,
  type EventDayGroup,
  type ScheduleTimedItem,
} from './upcoming-schedule-helpers'

export {
  detectEventConflicts,
  detectLiveEventConflicts,
  findCurrentTimeIndicatorIndex,
  getScheduleItemTemporalState,
  groupLiveEventsByDay,
  groupUpcomingEventsByDay,
} from './upcoming-schedule-helpers'

type ScheduleWindow = 7 | 14
const INITIAL_VISIBLE_DAYS = 3

interface ScheduleRowItem extends ScheduleTimedItem {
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

function isAccessBlocked(status: CalendarAuthorizationStatus | undefined): boolean {
  return status === 'denied' || status === 'restricted' || status === 'writeOnly'
}

/**
 * Compact executive schedule strip for Today. Uses live macOS EventKit
 * calendars (auto-refreshing via `calendar:changed`) and falls back cleanly
 * to persisted SQLite upcoming events on unsupported platforms.
 */
export function UpcomingSchedule(): ReactNode {
  const [days, setDays] = useState<ScheduleWindow>(7)
  const nowMs = useCurrentTimeMs()
  const today = localDateString(new Date(nowMs))
  const { navigate } = useRouter()
  const authQuery = useCalendarAuthorization()
  const settingsQuery = useCalendarSettings()
  const status = authQuery.data
  const openCalendarSettings = (): void => navigate({ kind: 'settings', section: 'calendar' })

  if (status === 'unsupported') {
    return (
      <LegacyUpcomingSchedule
        days={days}
        nowMs={nowMs}
        today={today}
        onDaysChange={setDays}
        onOpenSettings={openCalendarSettings}
      />
    )
  }

  if (authQuery.isError && status === undefined) {
    return (
      <ScheduleFrame days={days} onDaysChange={setDays} eventCount={0} onOpenSettings={openCalendarSettings}>
        <div className="p-3">
          <QueryError
            title="Could not check Apple Calendar access"
            error={authQuery.error}
            onRetry={() => void authQuery.refetch()}
          />
        </div>
      </ScheduleFrame>
    )
  }

  if (status === 'fullAccess' && settingsQuery.isError && !settingsQuery.data) {
    return (
      <ScheduleFrame days={days} onDaysChange={setDays} eventCount={0} onOpenSettings={openCalendarSettings}>
        <div className="p-3">
          <QueryError
            title="Could not load calendar settings"
            error={settingsQuery.error}
            onRetry={() => void settingsQuery.refetch()}
          />
        </div>
      </ScheduleFrame>
    )
  }

  if (authQuery.isPending || (status === 'fullAccess' && settingsQuery.isPending)) {
    return (
      <ScheduleFrame days={days} onDaysChange={setDays} eventCount={0} onOpenSettings={openCalendarSettings}>
        <div className="px-4 py-3 text-xs text-muted-foreground">Loading schedule…</div>
      </ScheduleFrame>
    )
  }

  return (
    <LiveUpcomingSchedule
      days={days}
      nowMs={nowMs}
      today={today}
      onDaysChange={setDays}
      status={status ?? 'notDetermined'}
      enabled={settingsQuery.data?.enabled ?? false}
      selectedCalendarIds={settingsQuery.data?.selectedCalendarIds ?? null}
      onOpenSettings={openCalendarSettings}
    />
  )
}

function LiveUpcomingSchedule(props: {
  days: ScheduleWindow
  nowMs: number
  today: string
  onDaysChange: (days: ScheduleWindow) => void
  status: CalendarAuthorizationStatus
  enabled: boolean
  selectedCalendarIds: string[] | null
  onOpenSettings: () => void
}): ReactNode {
  const queryClient = useQueryClient()
  const { openInspector } = useInspector()
  const connectCalendar = useConnectCalendar()
  const openSystemSettings = useOpenCalendarSystemSettings()
  const { today, nowMs } = props

  const blocked = isAccessBlocked(props.status)
  const isConnected = props.status === 'fullAccess' && props.enabled
  const needsDefaultCalendars = isConnected && props.selectedCalendarIds === null
  const calendarsQuery = useCalendars(needsDefaultCalendars)
  useCalendarChangeSubscription(isConnected)

  useEffect(() => {
    if (!blocked || typeof window === 'undefined') return
    const onFocus = (): void => void queryClient.invalidateQueries({ queryKey: CALENDAR_AUTH_KEY })
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [blocked, queryClient])

  const effectiveCalendarIds = useMemo(() => {
    if (props.selectedCalendarIds !== null) return props.selectedCalendarIds
    return calendarsQuery.data ? defaultSelectedCalendarIds(calendarsQuery.data) : []
  }, [calendarsQuery.data, props.selectedCalendarIds])

  const liveEnabled =
    isConnected && !(needsDefaultCalendars && calendarsQuery.isPending) && effectiveCalendarIds.length > 0
  const liveQuery = useLiveUpcomingEvents(props.days, effectiveCalendarIds, liveEnabled)
  const { refetch: refetchLive } = liveQuery
  const prevTodayRef = useRef(today)
  useEffect(() => {
    if (prevTodayRef.current !== today) {
      prevTodayRef.current = today
      if (liveEnabled) void refetchLive()
    }
  }, [liveEnabled, refetchLive, today])

  const events = useMemo(
    () => (isConnected && effectiveCalendarIds.length > 0 ? (liveQuery.data ?? []) : []),
    [effectiveCalendarIds.length, isConnected, liveQuery.data],
  )
  const conflicts = useMemo(() => detectLiveEventConflicts(events), [events])
  const rowGroups = useMemo(
    () =>
      groupLiveEventsByDay(events, today).map((group) => ({
        ...group,
        events: group.events.map<ScheduleRowItem>((event) => {
          const range = getLiveEventTimeRange(event)
          return {
            key: event.occurrenceKey,
            timeLabel: formatLiveEventTime(event),
            title: event.title,
            hasConflict: conflicts.has(event.occurrenceKey),
            dotColor: event.calendarColor,
            location: event.displayLocation,
            secondaryLabel: event.calendarTitle || null,
            hasVideo: Boolean(event.meetingUrl),
            isAllDay: event.allDay,
            startMs: range?.startMs ?? null,
            endMs: range?.endMs ?? null,
            onSelect: () => openInspector({ kind: 'calendar-event', id: event.occurrenceKey, event }),
          }
        }),
      })),
    [conflicts, events, openInspector, today],
  )

  let body: ReactNode
  if (blocked) {
    body = (
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
        <p className="text-xs text-muted-foreground">
          {props.status === 'writeOnly'
            ? 'Local Brain needs Full Calendar Access in System Settings to read upcoming events.'
            : 'Calendar access is disabled in macOS Privacy & Security.'}
        </p>
        <Button
          variant="outline"
          size="sm"
          disabled={openSystemSettings.isPending}
          onClick={() => openSystemSettings.mutate()}
        >
          <ExternalLink aria-hidden className="size-3.5" />
          <span>Open System Settings</span>
        </Button>
      </div>
    )
  } else if (props.status === 'notDetermined' || !props.enabled) {
    body = (
      <div className="flex flex-col gap-2 px-4 py-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-xs text-muted-foreground">
            Connect Apple Calendar to view live upcoming events across your accounts.
          </p>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              variant="primary"
              size="sm"
              disabled={connectCalendar.isPending}
              onClick={() => connectCalendar.mutate()}
            >
              {connectCalendar.isPending ? 'Connecting…' : 'Connect Apple Calendar'}
            </Button>
            <Button variant="ghost" size="sm" onClick={props.onOpenSettings}>
              Choose calendars
            </Button>
          </div>
        </div>
        {connectCalendar.isError ? (
          <p role="alert" className="text-xs text-destructive">
            {errorMessage(connectCalendar.error)}
          </p>
        ) : null}
      </div>
    )
  } else if (needsDefaultCalendars && calendarsQuery.isError && !calendarsQuery.data) {
    body = (
      <div className="p-3">
        <QueryError
          title="Could not load calendars"
          error={calendarsQuery.error}
          onRetry={() => void calendarsQuery.refetch()}
        />
      </div>
    )
  } else if (needsDefaultCalendars && calendarsQuery.isPending) {
    body = <div className="px-4 py-3 text-xs text-muted-foreground">Loading schedule…</div>
  } else if (effectiveCalendarIds.length === 0) {
    body = (
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
        <p className="text-xs text-muted-foreground">No calendars selected.</p>
        <Button variant="outline" size="sm" onClick={props.onOpenSettings}>
          Choose calendars in Settings
        </Button>
      </div>
    )
  } else {
    body = (
      <ScheduleListBody
        days={props.days}
        today={today}
        nowMs={nowMs}
        groups={rowGroups}
        isPending={liveQuery.isPending}
        isError={liveQuery.isError && !liveQuery.data}
        error={liveQuery.error}
        onRetry={() => void liveQuery.refetch()}
      />
    )
  }

  return (
    <ScheduleFrame
      days={props.days}
      onDaysChange={props.onDaysChange}
      eventCount={isConnected ? events.length : 0}
      onOpenSettings={props.onOpenSettings}
    >
      {body}
    </ScheduleFrame>
  )
}

function LegacyUpcomingSchedule(props: {
  days: ScheduleWindow
  nowMs: number
  today: string
  onDaysChange: (days: ScheduleWindow) => void
  onOpenSettings: () => void
}): ReactNode {
  const { openInspector } = useInspector()
  const { today, nowMs } = props
  const query = useUpcomingEvents(props.days, { includeEarlierToday: true })
  const { refetch } = query
  const prevTodayRef = useRef(today)
  useEffect(() => {
    if (prevTodayRef.current !== today) {
      prevTodayRef.current = today
      void refetch()
    }
  }, [refetch, today])

  const events = useMemo(() => query.data ?? [], [query.data])
  const conflicts = useMemo(() => detectEventConflicts(events), [events])

  const rowGroups = useMemo(
    () =>
      groupUpcomingEventsByDay(events, today).map((group) => ({
        ...group,
        events: group.events.map<ScheduleRowItem>((event) => {
          const primaryProject = event.projects[0] ?? null
          const projectColor = primaryProject ? getProjectColor(primaryProject.name) : null
          const range = getEventTimeRange(event)
          return {
            key: event.id,
            timeLabel: formatEventTime(event),
            title: event.title ?? 'Untitled event',
            hasConflict: conflicts.has(event.id),
            location: event.venueName ?? event.location,
            secondaryLabel: primaryProject?.name ?? null,
            secondaryDotClassName: projectColor?.dot ?? null,
            hasVideo: false,
            isAllDay: isAllDayEvent(event),
            startMs: range?.startMs ?? null,
            endMs: range?.endMs ?? null,
            onSelect: () => openInspector({ kind: 'interaction', id: event.id }),
          }
        }),
      })),
    [conflicts, events, openInspector, today],
  )

  return (
    <ScheduleFrame
      days={props.days}
      onDaysChange={props.onDaysChange}
      eventCount={events.length}
      onOpenSettings={props.onOpenSettings}
    >
      <ScheduleListBody
        days={props.days}
        today={today}
        nowMs={nowMs}
        groups={rowGroups}
        isPending={query.isPending}
        isError={query.isError && !query.data}
        error={query.error}
        onRetry={() => void query.refetch()}
      />
    </ScheduleFrame>
  )
}

function ScheduleFrame({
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
            {([7, 14] as const).map((option) => (
              <button
                key={option}
                type="button"
                aria-pressed={days === option}
                onClick={() => onDaysChange(option)}
                className={cn(
                  'lb-tabular rounded px-2 py-0.5 font-mono text-[11px] font-medium transition-colors',
                  days === option ? 'bg-card text-foreground shadow-2xs' : 'text-muted-foreground hover:text-foreground',
                )}
              >
                {option}d
              </button>
            ))}
          </div>
        </div>
      </div>
      <div className="lb-card-elevated rounded-xl">{children}</div>
    </section>
  )
}

function ScheduleListBody({
  days,
  today,
  nowMs,
  groups,
  isPending,
  isError,
  error,
  onRetry,
}: {
  days: ScheduleWindow
  today: string
  nowMs: number
  groups: readonly EventDayGroup<ScheduleRowItem>[]
  isPending: boolean
  isError: boolean
  error: unknown
  onRetry: () => void
}): ReactNode {
  const [showAllDays, setShowAllDays] = useState(false)
  const visibleGroups = showAllDays ? groups : groups.slice(0, INITIAL_VISIBLE_DAYS)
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
  if (isPending) return <div className="px-4 py-3 text-xs text-muted-foreground">Loading schedule…</div>
  if (groups.length === 0) {
    return <p className="px-4 py-3 text-xs text-muted-foreground">No upcoming events in the next {days} days.</p>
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
                      group.dayBadge === 'Today' ? 'bg-primary/12 text-primary' : 'bg-secondary text-muted-foreground',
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
                                  style={item.dotColor ? { backgroundColor: item.dotColor } : undefined}
                                />
                              ) : null}
                              <span className="truncate text-[13px] font-medium text-foreground">{item.title}</span>
                              {isOngoing ? (
                                <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-primary/12 px-1.5 py-0.5 text-[10px] font-medium leading-none text-primary">
                                  <span aria-hidden className="size-1.5 rounded-full bg-primary" />
                                  Now
                                </span>
                              ) : null}
                              {item.hasVideo ? (
                                <span title="Video meeting" aria-label="Video meeting" className="inline-flex shrink-0 items-center text-primary/80">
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
                                      <span aria-hidden className={cn('size-1.5 rounded-full', item.secondaryDotClassName)} />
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
  )
}
