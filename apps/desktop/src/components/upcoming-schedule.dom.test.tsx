// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import type {
  CalendarAuthorizationStatus,
  CalendarEvent,
  CalendarInfo,
  CalendarSettings,
  LiveCalendarEvent,
} from '@local-brain/core'
import { useRouter } from '../routing/router'
import { installFakeBridge, renderWithProviders } from '../test/utils'
import { InspectorSheetProvider } from './inspector-sheet'
import { UpcomingSchedule } from './upcoming-schedule'
import {
  detectLiveEventConflicts,
  formatClockTime,
  groupLiveEventsByDay,
  liveEventDateSpan,
} from './upcoming-schedule-helpers'

function RouteProbe() {
  const { route } = useRouter()
  return <output data-testid="active-route">{JSON.stringify(route)}</output>
}

function localDayTime(dayOffset: number, hour: number, minute = 0): number {
  const now = new Date()
  return new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() + dayOffset,
    hour,
    minute,
    0,
    0,
  ).getTime()
}

function makeNativeEvent(overrides: Partial<CalendarEvent> = {}): CalendarEvent {
  const start = localDayTime(0, 10, 0)
  return {
    id: 'evt-1',
    calendarId: 'cal-work',
    calendarTitle: 'Picardo',
    calendarSource: 'alex@picardo.health',
    calendarColor: '#4f46e5',
    title: 'Product Sync',
    startsAt: start,
    endsAt: start + 45 * 60 * 1000,
    allDay: false,
    recurring: false,
    availability: 'busy',
    canceled: false,
    location: 'HQ Boardroom',
    url: 'https://meet.google.com/abc-defg-hij',
    notes: 'Review Q4 milestones.',
    organizer: null,
    attendees: [],
    ...overrides,
  }
}

const SAMPLE_CALENDARS: CalendarInfo[] = [
  {
    id: 'cal-work',
    title: 'Picardo',
    source: 'alex@picardo.health',
    color: '#4f46e5',
    isSubscribed: false,
    allowsContentModifications: true,
    calendarType: 'calDav',
  },
  {
    id: 'cal-shared',
    title: 'Shared Read-only',
    source: 'alex@maccaw.org',
    color: '#db2777',
    isSubscribed: false,
    allowsContentModifications: false,
    calendarType: 'calDav',
  },
]

function setupLiveScheduleBridge(options: {
  status: CalendarAuthorizationStatus
  settings?: CalendarSettings
  calendars?: CalendarInfo[]
  events?: CalendarEvent[]
  grantOnRequest?: boolean
}) {
  let status = options.status
  let events = options.events ?? []
  const stored = new Map<string, string>()
  if (options.settings) {
    stored.set('calendar.v1', JSON.stringify(options.settings))
  }
  const commands: string[] = []
  const eventQueries: Array<{ start: number; end: number; calendarIds: string[] }> = []
  const listeners = new Set<() => void>()

  installFakeBridge({
    respond: (command, args) => {
      commands.push(command)
      switch (command) {
        case 'calendar_authorization_status':
          return status
        case 'calendar_request_access': {
          const granted = options.grantOnRequest ?? true
          status = granted ? 'fullAccess' : 'denied'
          return granted
        }
        case 'calendar_list_calendars':
          return options.calendars ?? SAMPLE_CALENDARS
        case 'calendar_list_events': {
          const start = Number(args['start'])
          const end = Number(args['end'])
          const calendarIds = (args['calendarIds'] as string[]) ?? []
          eventQueries.push({ start, end, calendarIds })
          return events.filter((event) => event.endsAt >= start && event.startsAt <= end)
        }
        case 'calendar_open_system_settings':
          return null
        case 'db_execute': {
          const sql = String(args['sql'] ?? '')
          const params = (args['params'] as unknown[]) ?? []
          if (sql.includes('"settings"') && typeof params[0] === 'string' && typeof params[1] === 'string') {
            stored.set(params[0], params[1])
          }
          return 1
        }
        case 'db_batch': {
          const statements = (args['statements'] as Array<{ params: unknown[] }>) ?? []
          for (const statement of statements) {
            const [key, valueJson] = statement.params
            if (typeof key === 'string' && typeof valueJson === 'string') {
              stored.set(key, valueJson)
            }
          }
          return statements.map(() => 1)
        }
        default:
          return undefined
      }
    },
    query: (sql, params) => {
      if (sql.includes('"settings"')) {
        const key = params[0]
        if (typeof key === 'string' && stored.has(key)) {
          return [{ valueJson: stored.get(key) }]
        }
      }
      return []
    },
    listen: (event, handler) => {
      if (event === 'calendar:changed') {
        const wrapped = () => handler(null)
        listeners.add(wrapped)
        return () => {
          listeners.delete(wrapped)
        }
      }
      return () => {}
    },
  })

  return {
    commands,
    eventQueries,
    setEvents: (next: CalendarEvent[]) => {
      events = next
    },
    emitChanged: () => {
      for (const listener of listeners) listener()
    },
  }
}

describe('live schedule helpers', () => {
  it('detects overlapping timed live events and ignores all-day events', () => {
    const base = new Date(2026, 11, 1, 10, 0, 0).getTime()
    const makeLive = (overrides: Partial<LiveCalendarEvent>): LiveCalendarEvent => ({
      ...makeNativeEvent(),
      occurrenceKey: 'k',
      meetingUrl: null,
      displayLocation: null,
      cleanNotes: null,
      organizer: null,
      attendees: [],
      ...overrides,
    })

    const conflicts = detectLiveEventConflicts([
      makeLive({ occurrenceKey: 'all-day', allDay: true, startsAt: base, endsAt: base + 86_400_000 }),
      makeLive({ occurrenceKey: 'a', startsAt: base, endsAt: base + 60 * 60_000 }),
      makeLive({ occurrenceKey: 'b', startsAt: base + 30 * 60_000, endsAt: base + 90 * 60_000 }),
      makeLive({ occurrenceKey: 'c', startsAt: base + 90 * 60_000, endsAt: base + 120 * 60_000 }),
    ])

    expect(conflicts.has('a')).toBe(true)
    expect(conflicts.has('b')).toBe(true)
    expect(conflicts.has('c')).toBe(false)
    expect(conflicts.has('all-day')).toBe(false)
  })

  it('groups live events by local day with all-day events sorted first', () => {
    const day1Timed = new Date(2026, 11, 1, 9, 0, 0).getTime()
    const day1AllDay = new Date(2026, 11, 1, 0, 0, 0).getTime()
    const makeLive = (overrides: Partial<LiveCalendarEvent>): LiveCalendarEvent => ({
      ...makeNativeEvent(),
      occurrenceKey: 'k',
      meetingUrl: null,
      displayLocation: null,
      cleanNotes: null,
      organizer: null,
      attendees: [],
      ...overrides,
    })

    const trip = makeLive({
      title: 'Trip', allDay: true,
      startsAt: new Date(2026, 10, 28).getTime(),
      endsAt: new Date(2026, 11, 3).getTime(),
    })
    const overnight = makeLive({
      title: 'Overnight train', allDay: false,
      startsAt: new Date(2026, 10, 30, 23).getTime(),
      endsAt: new Date(2026, 11, 1, 6).getTime(),
    })
    const groups = groupLiveEventsByDay(
      [
        trip,
        overnight,
        makeLive({ occurrenceKey: 'timed', title: 'Standup', startsAt: day1Timed, allDay: false }),
        makeLive({ occurrenceKey: 'all-day', title: 'Offsite', startsAt: day1AllDay, allDay: true }),
      ],
      '2026-12-01',
    )

    expect(groups).toHaveLength(1)
    expect(groups[0]?.dayBadge).toBe('Today')
    expect(groups[0]?.events.map((e) => e.title)).toEqual(['Trip', 'Offsite', 'Overnight train', 'Standup'])
    expect(liveEventDateSpan(overnight)).toEqual(
      new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' })
        .formatRange(new Date(2026, 10, 30), new Date(2026, 11, 1)),
    )
    expect(liveEventDateSpan(trip)).toEqual(
      new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' })
        .formatRange(new Date(2026, 10, 28), new Date(2026, 11, 2)),
    )
  })
})

describe('UpcomingSchedule (live EventKit)', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('shows ongoing trips once on Dec 20 without old day groups or trips that ended at midnight', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    vi.setSystemTime(new Date(2026, 11, 20, 15, 7))

    const trip = (title: string, start: number, end: number) => makeNativeEvent({
      id: title,
      title,
      allDay: true,
      startsAt: new Date(2026, 11, start).getTime(),
      endsAt: new Date(2026, 11, end).getTime(),
      location: null,
      url: null,
    })
    setupLiveScheduleBridge({
      status: 'fullAccess',
      settings: { enabled: true, selectedCalendarIds: ['cal-work'], archivePastEvents: true },
      events: [
        trip('Winter trip', 14, 29),
        trip('Family visit', 15, 24),
        trip('Previous stay', 18, 20),
        trip('Next trip', 21, 26),
        makeNativeEvent({
          id: 'today',
          title: 'Sunday lunch',
          startsAt: localDayTime(0, 12),
          endsAt: localDayTime(0, 13),
        }),
      ],
    })

    renderWithProviders(<UpcomingSchedule />)
    expect(await screen.findByText('Sunday lunch')).toBeDefined()
    const dates = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' })
    expect(screen.getByRole('button', { name: /Winter trip/ }).textContent).toContain(
      dates.formatRange(new Date(2026, 11, 14), new Date(2026, 11, 28)),
    )
    expect(screen.getByRole('button', { name: /Family visit/ }).textContent).toContain(
      dates.formatRange(new Date(2026, 11, 15), new Date(2026, 11, 23)),
    )
    expect(screen.queryByText(/MON DEC 14|TUE DEC 15/)).toBeNull()
    expect(screen.queryByText('Next trip')).toBeNull()
    expect(screen.queryByText('Previous stay')).toBeNull()
    expect(screen.getAllByRole('list')).toHaveLength(1)
  })

  it('defaults to Today with a 1-day EventKit query and switches to 7d and 14d', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    vi.setSystemTime(new Date(2026, 11, 1, 10, 0, 0, 0))

    const harness = setupLiveScheduleBridge({
      status: 'fullAccess',
      settings: { enabled: true, selectedCalendarIds: ['cal-work'], archivePastEvents: true },
      events: [
        makeNativeEvent({
          id: 'ev-today',
          title: 'Today Standup',
          attendees: [
            { name: 'Alex Test', email: null, isPerson: true, isCurrentUser: true, status: 'accepted' },
            { name: 'Maya Chen', email: null, isPerson: true, isCurrentUser: false, status: 'accepted' },
          ],
          startsAt: new Date(2026, 11, 1, 11, 0, 0, 0).getTime(),
          endsAt: new Date(2026, 11, 1, 11, 30, 0, 0).getTime(),
        }),
        makeNativeEvent({
          id: 'ev-tomorrow',
          title: 'Tomorrow Sync',
          startsAt: new Date(2026, 11, 2, 10, 0, 0, 0).getTime(),
          endsAt: new Date(2026, 11, 2, 11, 0, 0, 0).getTime(),
        }),
        makeNativeEvent({
          id: 'ev-day-10',
          title: 'Next Week Planning',
          startsAt: new Date(2026, 11, 11, 10, 0, 0, 0).getTime(),
          endsAt: new Date(2026, 11, 11, 11, 0, 0, 0).getTime(),
        }),
      ],
    })

    renderWithProviders(
      <InspectorSheetProvider>
        <UpcomingSchedule />
      </InspectorSheetProvider>,
    )

    expect(await screen.findByText('Today Standup')).toBeDefined()
    expect(screen.getByTitle('Maya Chen')).toBeDefined()
    expect(screen.queryByText('Tomorrow Sync')).toBeNull()
    expect(screen.queryByText('Next Week Planning')).toBeNull()

    const horizonGroup = screen.getByRole('group', { name: 'Schedule horizon' })
    const todayBtn = within(horizonGroup).getByRole('button', { name: 'Today' })
    const weekBtn = within(horizonGroup).getByRole('button', { name: '7 days' })
    const twoWeekBtn = within(horizonGroup).getByRole('button', { name: '14 days' })

    expect(todayBtn.getAttribute('aria-pressed')).toBe('true')
    expect(weekBtn.getAttribute('aria-pressed')).toBe('false')
    expect(twoWeekBtn.getAttribute('aria-pressed')).toBe('false')

    expect(harness.eventQueries[0]).toEqual({
      start: new Date(2026, 11, 1, 0, 0, 0, 0).getTime(),
      end: new Date(2026, 11, 2, 0, 0, 0, 0).getTime() - 1,
      calendarIds: ['cal-work'],
    })

    expect(screen.queryByRole('button', { name: 'Show next 7 days' })).toBeNull()
    expect(screen.getByText('In 1 hr')).toBeDefined()
    expect(screen.getByText(formatClockTime(new Date(2026, 11, 1, 11, 30).getTime()))).toBeDefined()
    fireEvent.click(weekBtn)

    expect(await screen.findByText('Tomorrow Sync')).toBeDefined()
    expect(screen.queryByText('Next Week Planning')).toBeNull()
    expect(todayBtn.getAttribute('aria-pressed')).toBe('false')
    expect(weekBtn.getAttribute('aria-pressed')).toBe('true')
    expect(harness.eventQueries.at(-1)).toEqual({
      start: new Date(2026, 11, 1, 0, 0, 0, 0).getTime(),
      end: new Date(2026, 11, 8, 0, 0, 0, 0).getTime() - 1,
      calendarIds: ['cal-work'],
    })

    fireEvent.click(twoWeekBtn)
    expect(await screen.findByText('Next Week Planning')).toBeDefined()
    expect(twoWeekBtn.getAttribute('aria-pressed')).toBe('true')
    expect(harness.eventQueries.at(-1)).toEqual({
      start: new Date(2026, 11, 1, 0, 0, 0, 0).getTime(),
      end: new Date(2026, 11, 15, 0, 0, 0, 0).getTime() - 1,
      calendarIds: ['cal-work'],
    })
  })

  it('shows today empty state with Show next 7 days action and re-queries EventKit', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    vi.setSystemTime(new Date(2026, 11, 1, 10, 0, 0, 0))

    const harness = setupLiveScheduleBridge({
      status: 'fullAccess',
      settings: { enabled: true, selectedCalendarIds: ['cal-work'], archivePastEvents: true },
      events: [
        makeNativeEvent({
          id: 'ev-tomorrow',
          title: 'Tomorrow Planning',
          startsAt: new Date(2026, 11, 2, 10, 0, 0, 0).getTime(),
          endsAt: new Date(2026, 11, 2, 11, 0, 0, 0).getTime(),
        }),
      ],
    })

    renderWithProviders(
      <InspectorSheetProvider>
        <UpcomingSchedule />
      </InspectorSheetProvider>,
    )

    expect(await screen.findByText('No events scheduled for today.')).toBeDefined()
    const showNext7Btn = screen.getByRole('button', { name: 'Show next 7 days' })
    fireEvent.click(showNext7Btn)

    expect(await screen.findByText('Tomorrow Planning')).toBeDefined()
    expect(harness.eventQueries.at(-1)).toEqual({
      start: new Date(2026, 11, 1, 0, 0, 0, 0).getTime(),
      end: new Date(2026, 11, 8, 0, 0, 0, 0).getTime() - 1,
      calendarIds: ['cal-work'],
    })
  })

  it('shows multi-day empty copy when 7d has no events', async () => {
    setupLiveScheduleBridge({
      status: 'fullAccess',
      settings: { enabled: true, selectedCalendarIds: ['cal-work'], archivePastEvents: true },
      events: [],
    })

    renderWithProviders(<UpcomingSchedule />)

    expect(await screen.findByText('No events scheduled for today.')).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: 'Show next 7 days' }))

    expect(await screen.findByText('No upcoming events in the next 7 days.')).toBeDefined()
    expect(screen.queryByRole('button', { name: 'Show next 7 days' })).toBeNull()
  })

  it('switches back to Today cleanly without leaving a stale Show fewer days button', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    vi.setSystemTime(new Date(2026, 11, 1, 10, 0, 0, 0))

    setupLiveScheduleBridge({
      status: 'fullAccess',
      settings: { enabled: true, selectedCalendarIds: ['cal-work'], archivePastEvents: true },
      events: [1, 2, 3, 4, 5].map((day) =>
        makeNativeEvent({
          id: `ev-day-${day}`,
          title: `Day ${day} Event`,
          startsAt: new Date(2026, 11, day, 11, 0, 0, 0).getTime(),
          endsAt: new Date(2026, 11, day, 12, 0, 0, 0).getTime(),
        }),
      ),
    })

    renderWithProviders(
      <InspectorSheetProvider>
        <UpcomingSchedule />
      </InspectorSheetProvider>,
    )

    expect(await screen.findByText('Day 1 Event')).toBeDefined()
    expect(screen.queryByText('Day 2 Event')).toBeNull()

    const horizonGroup = screen.getByRole('group', { name: 'Schedule horizon' })
    const todayBtn = within(horizonGroup).getByRole('button', { name: 'Today' })
    const weekBtn = within(horizonGroup).getByRole('button', { name: '7 days' })

    fireEvent.click(weekBtn)
    expect(await screen.findByText('Day 3 Event')).toBeDefined()
    expect(screen.queryByText('Day 4 Event')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Show 2 more events across 2 days' }))
    expect(screen.getByText('Day 4 Event')).toBeDefined()
    expect(screen.getByText('Day 5 Event')).toBeDefined()
    expect(screen.getByRole('button', { name: 'Show fewer days' })).toBeDefined()

    // Switching back to Today restores the 1-day view and clears expanded multi-day state.
    fireEvent.click(todayBtn)
    await waitFor(() => expect(screen.queryByText('Day 2 Event')).toBeNull())
    expect(screen.getByText('Day 1 Event')).toBeDefined()
    expect(screen.queryByRole('button', { name: 'Show fewer days' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Show next 7 days' })).toBeNull()

    // Returning to 7d starts collapsed again rather than carrying over Show fewer days.
    fireEvent.click(weekBtn)
    expect(await screen.findByText('Day 3 Event')).toBeDefined()
    expect(screen.queryByText('Day 4 Event')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Show fewer days' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Show 2 more events across 2 days' })).toBeDefined()
  })

  it('renders live events with conflicts, opens Calendar Event inspector, and refreshes on calendar:changed', async () => {
    const startA = localDayTime(0, 10, 0)
    const harness = setupLiveScheduleBridge({
      status: 'fullAccess',
      settings: { enabled: true, selectedCalendarIds: ['cal-work'], archivePastEvents: true },
      events: [
        makeNativeEvent({
          id: 'ev-a',
          title: 'Design Review',
          startsAt: startA,
          endsAt: startA + 60 * 60_000,
        }),
        makeNativeEvent({
          id: 'ev-b',
          title: 'Investor Call',
          startsAt: startA + 30 * 60_000,
          endsAt: startA + 90 * 60_000,
          url: null,
          location: 'Austin Office',
        }),
      ],
    })

    renderWithProviders(
      <InspectorSheetProvider>
        <RouteProbe />
        <UpcomingSchedule />
      </InspectorSheetProvider>,
    )

    expect(await screen.findByText('Design Review')).toBeDefined()
    expect(screen.getByText('Investor Call')).toBeDefined()
    expect(screen.getAllByText('Conflict')).toHaveLength(2)
    expect(screen.getByText('Austin Office')).toBeDefined()

    // Clicking a live event opens the live Calendar event inspector without Expand ↗.
    fireEvent.click(screen.getByText('Design Review'))
    expect(await screen.findByText('Calendar event')).toBeDefined()
    expect(screen.queryByRole('button', { name: 'Expand to full page' })).toBeNull()
    expect(await screen.findByRole('link', { name: /Join meeting/i })).toBeDefined()

    // Closing inspector and simulating a native EventKit change refreshes Today immediately.
    fireEvent.click(screen.getByRole('button', { name: 'Close inspector' }))
    harness.setEvents([
      makeNativeEvent({
        id: 'ev-c',
        title: 'Updated Strategy Sync',
        startsAt: startA,
        endsAt: startA + 60 * 60_000,
      }),
    ])
    act(() => {
      harness.emitChanged()
    })

    expect(await screen.findByText('Updated Strategy Sync')).toBeDefined()
  })

  it('shows Connect Apple Calendar prompt when notDetermined and connects directly from Today', async () => {
    const start = localDayTime(0, 14, 0)
    const harness = setupLiveScheduleBridge({
      status: 'notDetermined',
      grantOnRequest: true,
      events: [
        makeNativeEvent({
          id: 'ev-live',
          title: 'Live Kickoff',
          startsAt: start,
          endsAt: start + 45 * 60 * 1000,
        }),
      ],
    })

    renderWithProviders(
      <>
        <RouteProbe />
        <UpcomingSchedule />
      </>,
    )

    const connectBtn = await screen.findByRole('button', { name: 'Connect Apple Calendar' })
    expect(screen.getByRole('button', { name: 'Choose calendars' })).toBeDefined()

    fireEvent.click(connectBtn)

    expect(await screen.findByText('Live Kickoff')).toBeDefined()
    expect(harness.commands).toContain('calendar_request_access')
  })

  it('shows Open System Settings button when access is denied', async () => {
    const harness = setupLiveScheduleBridge({
      status: 'denied',
    })

    renderWithProviders(<UpcomingSchedule />)

    const openBtn = await screen.findByRole('button', { name: 'Open System Settings' })
    fireEvent.click(openBtn)

    await waitFor(() => expect(harness.commands).toContain('calendar_open_system_settings'))
  })

  it('shows No calendars selected message and navigates to Settings → Calendar', async () => {
    setupLiveScheduleBridge({
      status: 'fullAccess',
      settings: { enabled: true, selectedCalendarIds: [], archivePastEvents: true },
    })

    renderWithProviders(
      <>
        <RouteProbe />
        <UpcomingSchedule />
      </>,
    )

    expect(await screen.findByText('No calendars selected.')).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: 'Choose calendars in Settings' }))

    expect(screen.getByTestId('active-route').textContent).toBe(
      JSON.stringify({ kind: 'settings', section: 'calendar' }),
    )
  })

  it('navigates to Settings → Calendar when clicking the header settings icon', async () => {
    setupLiveScheduleBridge({
      status: 'fullAccess',
      settings: { enabled: true, selectedCalendarIds: ['cal-work'], archivePastEvents: true },
      events: [],
    })

    renderWithProviders(
      <>
        <RouteProbe />
        <UpcomingSchedule />
      </>,
    )

    const settingsBtn = await screen.findByRole('button', { name: 'Calendar settings' })
    fireEvent.click(settingsBtn)

    expect(screen.getByTestId('active-route').textContent).toBe(
      JSON.stringify({ kind: 'settings', section: 'calendar' }),
    )
  })
})
