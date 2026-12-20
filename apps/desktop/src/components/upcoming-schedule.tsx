import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { ExternalLink } from 'lucide-react'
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
import { errorMessage } from '../lib/utils'
import { useRouter } from '../routing/router'
import { Button } from './button'
import { useInspector } from './inspector-sheet'
import { QueryError } from './query-error'
import { useCurrentTimeMs } from './schedule-time-indicator'
import {
  detectEventConflicts,
  detectLiveEventConflicts,
  formatClockTime,
  formatEventTime,
  formatLiveEventTime,
  getEventTimeRange,
  getLiveEventTimeRange,
  groupLiveEventsByDay,
  groupUpcomingEventsByDay,
  isAllDayEvent,
  liveEventDateSpan,
} from './upcoming-schedule-helpers'
import {
  ScheduleFrame,
  ScheduleListBody,
  type ScheduleRowItem,
  type ScheduleWindow,
} from './upcoming-schedule-view'

export {
  detectEventConflicts,
  detectLiveEventConflicts,
  findCurrentTimeIndicatorIndex,
  getScheduleItemTemporalState,
  groupLiveEventsByDay,
  groupUpcomingEventsByDay,
} from './upcoming-schedule-helpers'

function isAccessBlocked(status: CalendarAuthorizationStatus | undefined): boolean {
  return status === 'denied' || status === 'restricted' || status === 'writeOnly'
}

/**
 * Compact executive schedule strip for Today. Uses live macOS EventKit
 * calendars (auto-refreshing via `calendar:changed`) and falls back cleanly
 * to persisted SQLite upcoming events on unsupported platforms.
 */
export function UpcomingSchedule({ connectedOnly = false }: { connectedOnly?: boolean } = {}): ReactNode {
  const [days, setDays] = useState<ScheduleWindow>(1)
  const nowMs = useCurrentTimeMs()
  const today = localDateString(new Date(nowMs))
  const { navigate } = useRouter()
  const authQuery = useCalendarAuthorization()
  const settingsQuery = useCalendarSettings()
  const status = authQuery.data
  const openCalendarSettings = (): void => navigate({ kind: 'settings', section: 'calendar' })

  if (connectedOnly && (status !== 'fullAccess' || !settingsQuery.data?.enabled)) return null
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
      <ScheduleFrame
        days={days}
        onDaysChange={setDays}
        eventCount={0}
        onOpenSettings={openCalendarSettings}
      >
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
      <ScheduleFrame
        days={days}
        onDaysChange={setDays}
        eventCount={0}
        onOpenSettings={openCalendarSettings}
      >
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
      <ScheduleFrame
        days={days}
        onDaysChange={setDays}
        eventCount={0}
        onOpenSettings={openCalendarSettings}
      >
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
    isConnected &&
    !(needsDefaultCalendars && calendarsQuery.isPending) &&
    effectiveCalendarIds.length > 0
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
            endLabel: range && event.endsAt > event.startsAt ? formatClockTime(event.endsAt) : null,
            title: event.title,
            hasConflict: conflicts.has(event.occurrenceKey),
            dotColor: event.calendarColor,
            attendees: event.attendees
              .filter((person) => person.isPerson && !person.isCurrentUser)
              .map((person) => person.personName || person.name || person.email || '')
              .filter(Boolean),
            location: event.displayLocation,
            secondaryLabel: liveEventDateSpan(event) ?? (event.displayLocation ? null : event.calendarTitle || null),
            hasVideo: Boolean(event.meetingUrl),
            isAllDay: event.allDay,
            startMs: range?.startMs ?? null,
            endMs: range?.endMs ?? null,
            onSelect: () =>
              openInspector({ kind: 'calendar-event', id: event.occurrenceKey, event }),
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
        onDaysChange={props.onDaysChange}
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
            endLabel: range && (Date.parse(event.endedAt ?? '') > range.startMs || (event.durationSeconds ?? 0) > 0)
              ? formatClockTime(range.endMs)
              : null,
            title: event.title ?? 'Untitled event',
            hasConflict: conflicts.has(event.id),
            location: event.venueName ?? event.location,
            dotColor: projectColor?.hex ?? null,
            attendees: event.people.map((person) => person.name).filter(Boolean),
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
        onDaysChange={props.onDaysChange}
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
