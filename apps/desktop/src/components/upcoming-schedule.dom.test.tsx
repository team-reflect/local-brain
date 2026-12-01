// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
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
import {
  UpcomingSchedule,
  detectLiveEventConflicts,
  groupLiveEventsByDay,
} from './upcoming-schedule'

function RouteProbe() {
  const { route } = useRouter()
  return <output data-testid="active-route">{JSON.stringify(route)}</output>
}

function makeNativeEvent(overrides: Partial<CalendarEvent> = {}): CalendarEvent {
  const start = new Date(Date.now() + 2 * 60 * 60 * 1000).getTime()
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
        case 'calendar_list_events':
          return events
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

    const groups = groupLiveEventsByDay(
      [
        makeLive({ occurrenceKey: 'timed', title: 'Standup', startsAt: day1Timed, allDay: false }),
        makeLive({ occurrenceKey: 'all-day', title: 'Offsite', startsAt: day1AllDay, allDay: true }),
      ],
      '2026-12-01',
    )

    expect(groups).toHaveLength(1)
    expect(groups[0]?.dayBadge).toBe('Today')
    expect(groups[0]?.events.map((e) => e.title)).toEqual(['Offsite', 'Standup'])
  })
})

describe('UpcomingSchedule (live EventKit)', () => {
  it('renders live events with conflicts, opens Calendar Event inspector, and refreshes on calendar:changed', async () => {
    const startA = new Date(Date.now() + 2 * 60 * 60 * 1000).getTime()
    const harness = setupLiveScheduleBridge({
      status: 'fullAccess',
      settings: { enabled: true, selectedCalendarIds: ['cal-work'] },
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
    const start = new Date(Date.now() + 2 * 60 * 60 * 1000).getTime()
    const harness = setupLiveScheduleBridge({
      status: 'notDetermined',
      grantOnRequest: true,
      events: [makeNativeEvent({ id: 'ev-live', title: 'Live Kickoff', startsAt: start })],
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
      settings: { enabled: true, selectedCalendarIds: [] },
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
      settings: { enabled: true, selectedCalendarIds: ['cal-work'] },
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
