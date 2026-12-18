// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, screen } from '@testing-library/react'
import type { CalendarEvent } from '@local-brain/core'
import { installFakeBridge, renderWithProviders } from '../test/utils'
import { InspectorSheetProvider } from './inspector-sheet'
import {
  UpcomingSchedule,
  findCurrentTimeIndicatorIndex,
  getScheduleItemTemporalState,
} from './upcoming-schedule'
import type { ScheduleTimedItem } from './upcoming-schedule-helpers'

function makeNativeEvent(overrides: Partial<CalendarEvent> = {}): CalendarEvent {
  const start = new Date(2026, 11, 1, 10, 0, 0, 0).getTime()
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
    location: null,
    url: null,
    notes: null,
    organizer: null,
    attendees: [],
    ...overrides,
  }
}

describe('schedule current-time helpers', () => {
  it('classifies all-day, past, ongoing, and upcoming items accurately', () => {
    const now = new Date(2026, 11, 1, 11, 30, 0, 0).getTime()
    expect(
      getScheduleItemTemporalState({ isAllDay: true, startMs: null, endMs: null }, now),
    ).toBe('all-day')
    expect(
      getScheduleItemTemporalState(
        {
          isAllDay: false,
          startMs: new Date(2026, 11, 1, 9, 0).getTime(),
          endMs: new Date(2026, 11, 1, 10, 0).getTime(),
        },
        now,
      ),
    ).toBe('past')
    expect(
      getScheduleItemTemporalState(
        {
          isAllDay: false,
          startMs: new Date(2026, 11, 1, 11, 0).getTime(),
          endMs: new Date(2026, 11, 1, 12, 0).getTime(),
        },
        now,
      ),
    ).toBe('ongoing')
    expect(
      getScheduleItemTemporalState(
        {
          isAllDay: false,
          startMs: new Date(2026, 11, 1, 14, 0).getTime(),
          endMs: new Date(2026, 11, 1, 15, 0).getTime(),
        },
        now,
      ),
    ).toBe('upcoming')
  })

  it('finds the chronological insertion slot after all-day and already-started events', () => {
    const items: ScheduleTimedItem[] = [
      { isAllDay: true, startMs: null, endMs: null },
      {
        isAllDay: false,
        startMs: new Date(2026, 11, 1, 9, 0).getTime(),
        endMs: new Date(2026, 11, 1, 9, 30).getTime(),
      },
      {
        isAllDay: false,
        startMs: new Date(2026, 11, 1, 11, 0).getTime(),
        endMs: new Date(2026, 11, 1, 12, 0).getTime(),
      },
      {
        isAllDay: false,
        startMs: new Date(2026, 11, 1, 14, 0).getTime(),
        endMs: new Date(2026, 11, 1, 15, 0).getTime(),
      },
    ]

    expect(findCurrentTimeIndicatorIndex(items, new Date(2026, 11, 1, 8, 0).getTime())).toBe(1)
    expect(findCurrentTimeIndicatorIndex(items, new Date(2026, 11, 1, 10, 0).getTime())).toBe(2)
    expect(findCurrentTimeIndicatorIndex(items, new Date(2026, 11, 1, 11, 40).getTime())).toBe(3)
    expect(findCurrentTimeIndicatorIndex(items, new Date(2026, 11, 1, 18, 0).getTime())).toBe(4)
  })
})

describe('UpcomingSchedule current-time indicator', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('renders a live current-time line in Today for EventKit events and updates as time advances', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    vi.setSystemTime(new Date(2026, 11, 1, 11, 40, 0, 0))

    const events: CalendarEvent[] = [
      makeNativeEvent({
        id: 'ev-all-day',
        title: 'Company Offsite',
        allDay: true,
        startsAt: new Date(2026, 11, 1, 0, 0, 0, 0).getTime(),
        endsAt: new Date(2026, 11, 1, 23, 59, 59, 0).getTime(),
      }),
      makeNativeEvent({
        id: 'ev-past',
        title: 'Morning Standup',
        startsAt: new Date(2026, 11, 1, 9, 0, 0, 0).getTime(),
        endsAt: new Date(2026, 11, 1, 9, 30, 0, 0).getTime(),
      }),
      makeNativeEvent({
        id: 'ev-ongoing',
        title: 'Design Sync',
        startsAt: new Date(2026, 11, 1, 11, 0, 0, 0).getTime(),
        endsAt: new Date(2026, 11, 1, 12, 0, 0, 0).getTime(),
      }),
      makeNativeEvent({
        id: 'ev-later',
        title: 'Dentist Visit',
        startsAt: new Date(2026, 11, 1, 14, 0, 0, 0).getTime(),
        endsAt: new Date(2026, 11, 1, 15, 0, 0, 0).getTime(),
      }),
      makeNativeEvent({
        id: 'ev-tomorrow',
        title: 'Flight to NYC',
        startsAt: new Date(2026, 11, 2, 10, 0, 0, 0).getTime(),
        endsAt: new Date(2026, 11, 2, 13, 0, 0, 0).getTime(),
      }),
    ]

    installFakeBridge({
      respond: (command, args) => {
        switch (command) {
          case 'calendar_authorization_status':
            return 'fullAccess'
          case 'calendar_list_events': {
            const start = Number(args['start'])
            const end = Number(args['end'])
            return events.filter((event) => event.endsAt >= start && event.startsAt <= end)
          }
          default:
            return undefined
        }
      },
      query: (sql, params) => {
        if (sql.includes('"settings"') && params[0] === 'calendar.v1') {
          return [{ valueJson: JSON.stringify({ enabled: true, selectedCalendarIds: ['cal-work'] }) }]
        }
        return []
      },
    })

    renderWithProviders(
      <InspectorSheetProvider>
        <UpcomingSchedule />
      </InspectorSheetProvider>,
    )

    expect(await screen.findByText('Dentist Visit')).toBeDefined()
    expect(screen.queryByText('Flight to NYC')).toBeNull()

    // On the default Today view, exactly one indicator appears inside Today.
    const indicators = screen.getAllByTestId('current-time-indicator')
    expect(indicators).toHaveLength(1)
    const indicator = indicators[0]!
    expect(indicator.getAttribute('role')).toBe('separator')
    expect(indicator.getAttribute('aria-label')).toMatch(/^Current time, /)

    const todayList = indicator.closest('ul')!
    const orderedLabels = Array.from(todayList.children).map((li) =>
      li.getAttribute('data-testid') === 'current-time-indicator'
        ? 'NOW'
        : (li.querySelector('button')?.textContent ?? ''),
    )
    expect(orderedLabels).toHaveLength(5)
    expect(orderedLabels[0]).toContain('Company Offsite')
    expect(orderedLabels[1]).toContain('Morning Standup')
    expect(orderedLabels[2]).toContain('Design Sync')
    expect(orderedLabels[3]).toBe('NOW')
    expect(orderedLabels[4]).toContain('Dentist Visit')

    expect(
      screen.getByText('Morning Standup').closest('button')?.getAttribute('data-temporal-state'),
    ).toBe('past')
    expect(
      screen.getByText('Design Sync').closest('button')?.getAttribute('data-temporal-state'),
    ).toBe('ongoing')
    expect(screen.getByText('Now')).toBeDefined()
    expect(
      screen.getByText('Dentist Visit').closest('button')?.getAttribute('data-temporal-state'),
    ).toBe('upcoming')

    // Advance 3 hours (to 2:40 PM): Dentist Visit becomes ongoing and indicator moves to bottom.
    await act(async () => {
      vi.advanceTimersByTime(3 * 60 * 60 * 1000)
    })

    const updatedIndicator = screen.getByTestId('current-time-indicator')
    const updatedOrder = Array.from(updatedIndicator.closest('ul')!.children).map((li) =>
      li.getAttribute('data-testid') === 'current-time-indicator'
        ? 'NOW'
        : (li.querySelector('button')?.textContent ?? ''),
    )
    expect(updatedOrder[4]).toBe('NOW')
    expect(
      screen.getByText('Design Sync').closest('button')?.getAttribute('data-temporal-state'),
    ).toBe('past')
    expect(
      screen.getByText('Dentist Visit').closest('button')?.getAttribute('data-temporal-state'),
    ).toBe('ongoing')

    // Expanding to 7 days brings in Tomorrow, which never receives a current-time indicator or temporal state.
    fireEvent.click(screen.getByRole('button', { name: '7 days' }))
    expect(await screen.findByText('Flight to NYC')).toBeDefined()
    expect(screen.getAllByTestId('current-time-indicator')).toHaveLength(1)
    expect(
      screen.getByText('Flight to NYC').closest('button')?.getAttribute('data-temporal-state'),
    ).toBeNull()
  })

  it('omits the current-time indicator when only future days have events', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    vi.setSystemTime(new Date(2026, 11, 1, 11, 40, 0, 0))

    const futureEvents = [
      makeNativeEvent({
        id: 'ev-tomorrow',
        title: 'Tomorrow Kickoff',
        startsAt: new Date(2026, 11, 2, 10, 0, 0, 0).getTime(),
        endsAt: new Date(2026, 11, 2, 11, 0, 0, 0).getTime(),
      }),
    ]

    installFakeBridge({
      respond: (command, args) => {
        if (command === 'calendar_authorization_status') return 'fullAccess'
        if (command === 'calendar_list_events') {
          const start = Number(args['start'])
          const end = Number(args['end'])
          return futureEvents.filter((event) => event.endsAt >= start && event.startsAt <= end)
        }
        return undefined
      },
      query: (sql, params) => {
        if (sql.includes('"settings"') && params[0] === 'calendar.v1') {
          return [{ valueJson: JSON.stringify({ enabled: true, selectedCalendarIds: ['cal-work'] }) }]
        }
        return []
      },
    })

    renderWithProviders(
      <InspectorSheetProvider>
        <UpcomingSchedule />
      </InspectorSheetProvider>,
    )

    expect(await screen.findByText('No events scheduled for today.')).toBeDefined()
    expect(screen.queryByTestId('current-time-indicator')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '7 days' }))
    expect(await screen.findByText('Tomorrow Kickoff')).toBeDefined()
    expect(screen.queryByTestId('current-time-indicator')).toBeNull()
  })

  it('renders the current-time line on the SQLite fallback schedule too', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    vi.setSystemTime(new Date(2026, 11, 1, 11, 40, 0, 0))

    installFakeBridge({
      respond: (command) => {
        if (command === 'calendar_authorization_status') return 'unsupported'
        return undefined
      },
      query: (sql) => {
        if (sql.includes('left join "interaction_event_details"')) {
          return [
            {
              id: 'sql-past',
              kind: 'event',
              title: 'Morning Sync',
              occurred_at: new Date(2026, 11, 1, 9, 0, 0, 0).toISOString(),
              ended_at: new Date(2026, 11, 1, 9, 30, 0, 0).toISOString(),
              duration_seconds: 1800,
              location: null,
              summary: null,
              metadata_json: null,
              original_url: null,
              updated_at: new Date(2026, 11, 1, 8, 0, 0, 0).toISOString(),
              event_details_id: null,
              booking_id: null,
              lodging_stay_id: null,
              provider_name: 'Google Calendar',
              is_all_day: 0,
              subtype: null,
              venue_name: null,
            },
            {
              id: 'sql-later',
              kind: 'event',
              title: 'Afternoon Review',
              occurred_at: new Date(2026, 11, 1, 15, 0, 0, 0).toISOString(),
              ended_at: new Date(2026, 11, 1, 16, 0, 0, 0).toISOString(),
              duration_seconds: 3600,
              location: null,
              summary: null,
              metadata_json: null,
              original_url: null,
              updated_at: new Date(2026, 11, 1, 8, 0, 0, 0).toISOString(),
              event_details_id: null,
              booking_id: null,
              lodging_stay_id: null,
              provider_name: 'Google Calendar',
              is_all_day: 0,
              subtype: null,
              venue_name: null,
            },
          ]
        }
        return []
      },
    })

    renderWithProviders(
      <InspectorSheetProvider>
        <UpcomingSchedule />
      </InspectorSheetProvider>,
    )

    expect(await screen.findByText('Afternoon Review')).toBeDefined()
    const indicator = screen.getByTestId('current-time-indicator')
    const orderedLabels = Array.from(indicator.closest('ul')!.children).map((li) =>
      li.getAttribute('data-testid') === 'current-time-indicator'
        ? 'NOW'
        : (li.querySelector('button')?.textContent ?? ''),
    )
    expect(orderedLabels).toHaveLength(3)
    expect(orderedLabels[0]).toContain('Morning Sync')
    expect(orderedLabels[1]).toBe('NOW')
    expect(orderedLabels[2]).toContain('Afternoon Review')
  })
})
