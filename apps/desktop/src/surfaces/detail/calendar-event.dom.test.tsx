// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { fireEvent, screen } from '@testing-library/react'
import type { LiveCalendarEvent } from '@local-brain/core'
import { InspectorSheetProvider, useInspector } from '../../components/inspector-sheet'
import { installFakeBridge, renderWithProviders } from '../../test/utils'
import {
  CalendarEventDetail,
  buildParticipantList,
  formatLiveEventSchedule,
  formatMeetingHost,
} from './calendar-event'

function makeLiveEvent(overrides: Partial<LiveCalendarEvent> = {}): LiveCalendarEvent {
  const start = new Date(2026, 11, 1, 10, 30, 0).getTime()
  const end = new Date(2026, 11, 1, 11, 30, 0).getTime()
  return {
    id: 'evt-42',
    occurrenceKey: `evt-42:${start}`,
    calendarId: 'cal-work',
    calendarTitle: 'Picardo',
    calendarSource: 'alex@picardo.health',
    calendarColor: '#4f46e5',
    title: 'Weekly Founders Sync',
    startsAt: start,
    endsAt: end,
    allDay: false,
    recurring: true,
    availability: 'busy',
    canceled: false,
    location: 'Room B',
    displayLocation: 'Room B',
    url: 'https://meet.google.com/abc-defg-hij',
    meetingUrl: 'https://meet.google.com/abc-defg-hij',
    notes: '## Agenda\n- Review **roadmap**\n- Confirm hiring plan',
    cleanNotes: '## Agenda\n- Review **roadmap**\n- Confirm hiring plan',
    organizer: {
      name: 'Alana Podrx',
      email: 'alana@picardo.health',
      isCurrentUser: false,
      isPerson: true,
      status: 'accepted',
      personId: 'person-alana',
      personName: 'Alana Podrx',
    },
    attendees: [
      {
        name: 'Alana Podrx',
        email: 'alana@picardo.health',
        isCurrentUser: false,
        isPerson: true,
        status: 'accepted',
        personId: 'person-alana',
        personName: 'Alana Podrx',
      },
      {
        name: 'Alex MacCaw',
        email: 'alex@picardo.health',
        isCurrentUser: true,
        isPerson: true,
        status: 'accepted',
        personId: null,
        personName: null,
      },
      {
        name: 'External Guest',
        email: 'guest@example.com',
        isCurrentUser: false,
        isPerson: true,
        status: 'tentative',
        personId: null,
        personName: null,
      },
    ],
    ...overrides,
  }
}

describe('calendar event detail helpers', () => {
  it('identifies common video meeting providers', () => {
    expect(formatMeetingHost('https://meet.google.com/abc-defg-hij')).toBe('Google Meet')
    expect(formatMeetingHost('https://us02web.zoom.us/j/123456')).toBe('Zoom')
    expect(formatMeetingHost('https://teams.microsoft.com/l/meetup-join/1')).toBe('Teams')
  })

  it('formats timed and all-day schedules cleanly', () => {
    const start = new Date(2026, 11, 1, 10, 30, 0).getTime()
    const end = new Date(2026, 11, 1, 11, 30, 0).getTime()
    expect(formatLiveEventSchedule({ startsAt: start, endsAt: end, allDay: false })).toMatch(
      /Tue, Dec 1 · 10:30\sAM – 11:30\sAM/,
    )

    const allDayStart = new Date(2026, 11, 4, 0, 0, 0).getTime()
    const allDayEnd = new Date(2026, 11, 5, 0, 0, 0).getTime()
    expect(
      formatLiveEventSchedule({ startsAt: allDayStart, endsAt: allDayEnd, allDay: true }),
    ).toBe('All day · Fri, Dec 4')
  })

  it('deduplicates organizer when also listed in attendees', () => {
    const event = makeLiveEvent()
    const list = buildParticipantList(event.organizer, event.attendees)
    expect(list).toHaveLength(3)
    expect(list[0]?.isOrganizer).toBe(true)
    expect(list[0]?.displayName).toBe('Alana Podrx')
  })
})

describe('CalendarEventDetail', () => {
  it('renders calendar identity, join link, metadata, markdown notes, and opens matched attendees in inspector', async () => {
    installFakeBridge()
    const event = makeLiveEvent()

    renderWithProviders(
      <InspectorSheetProvider
        renderers={{
          person: (id) => <div data-testid="opened-person">Person {id}</div>,
        }}
      >
        <CalendarEventDetail event={event} />
      </InspectorSheetProvider>,
    )

    expect(screen.getByText('Picardo · alex@picardo.health')).toBeDefined()
    expect(screen.getByRole('heading', { name: 'Weekly Founders Sync' })).toBeDefined()

    const joinLink = screen.getByRole('link', { name: /Join meeting/i })
    expect(joinLink.getAttribute('href')).toBe('https://meet.google.com/abc-defg-hij')
    expect(joinLink.getAttribute('target')).toBe('_blank')
    expect(joinLink.textContent).toContain('Google Meet')

    expect(screen.getByText('Room B')).toBeDefined()
    expect(screen.getByText('Recurring')).toBeDefined()

    // Organizer and attendee badges rendered cleanly.
    expect(screen.getByText('Organizer')).toBeDefined()
    expect(screen.getByText('(You)')).toBeDefined()
    expect(screen.getByText('Tentative')).toBeDefined()

    // Markdown notes render semantic elements instead of raw markdown syntax.
    expect(screen.getByRole('heading', { name: 'Agenda' })).toBeDefined()
    expect(screen.getByText('roadmap').tagName).toBe('STRONG')

    // Clicking a CRM-matched attendee opens their Person dossier in the inspector.
    fireEvent.click(screen.getByRole('button', { name: /Alana Podrx/ }))
    expect(await screen.findByTestId('opened-person')).toBeDefined()
    expect(screen.getByTestId('opened-person').textContent).toBe('Person person-alana')
  })

  it('hides Expand button and renders Calendar event header inside InspectorSheetProvider', async () => {
    installFakeBridge()
    const event = makeLiveEvent({ meetingUrl: null, recurring: false })

    function Opener() {
      const { openInspector } = useInspector()
      return (
        <button
          type="button"
          onClick={() => openInspector({ kind: 'calendar-event', id: event.occurrenceKey, event })}
        >
          Open live event
        </button>
      )
    }

    renderWithProviders(
      <InspectorSheetProvider>
        <Opener />
      </InspectorSheetProvider>,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Open live event' }))

    expect(await screen.findByText('Calendar event')).toBeDefined()
    expect(await screen.findByRole('heading', { name: 'Weekly Founders Sync' })).toBeDefined()
    expect(screen.queryByRole('button', { name: 'Expand to full page' })).toBeNull()
    expect(screen.queryByRole('link', { name: /Join meeting/i })).toBeNull()
  })

  it('excludes non-person conference rooms and resources from participants', () => {
    const participants = buildParticipantList(
      {
        name: 'Alana',
        email: 'alana@picardo.health',
        isCurrentUser: false,
        isPerson: true,
        status: 'accepted',
        personId: 'person-alana',
        personName: 'Alana Podrx',
      },
      [
        {
          name: 'Austin Conf Room 2B',
          email: 'room-2b@resource.calendar.google.com',
          isCurrentUser: false,
          isPerson: false,
          status: 'accepted',
          personId: null,
          personName: null,
        },
        {
          name: 'Alex',
          email: 'alex@picardo.health',
          isCurrentUser: true,
          isPerson: true,
          status: 'accepted',
          personId: 'person-alex',
          personName: 'Alex MacCaw',
        },
      ],
    )

    expect(participants.map((row) => row.displayName)).toEqual(['Alana Podrx', 'Alex MacCaw'])
  })
})
