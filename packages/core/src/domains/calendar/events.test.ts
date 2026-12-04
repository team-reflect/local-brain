import { describe, expect, it } from 'vitest'
import { setBridge } from '../../ipc/bridge'
import type { CalendarEvent } from '../../ipc/calendar'
import {
  cleanCalendarNotes,
  extractMeetingUrl,
  filterDisplayableCalendarEvents,
  isDeclinedByCurrentUser,
  listLiveCalendarEventsInRange,
  listLiveUpcomingEvents,
  resolveCalendarDateRange,
  resolveCalendarPeopleByEmail,
} from './events'

function localMs(year: number, month: number, day: number, hour = 0, minute = 0): number {
  return new Date(year, month - 1, day, hour, minute, 0, 0).getTime()
}

function makeEvent(overrides: Partial<CalendarEvent> = {}): CalendarEvent {
  return {
    id: 'evt-1',
    calendarId: 'cal-work',
    calendarTitle: 'alex@picardo.health',
    calendarSource: 'alex@picardo.health',
    calendarColor: '#0b8043',
    title: 'Product Sync',
    startsAt: localMs(2026, 12, 1, 10, 0),
    endsAt: localMs(2026, 12, 1, 11, 0),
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

describe('isDeclinedByCurrentUser', () => {
  it('returns true only when the current user declined', () => {
    expect(
      isDeclinedByCurrentUser(
        makeEvent({
          attendees: [
            {
              name: 'Alex',
              email: 'alex@picardo.health',
              isCurrentUser: true,
              isPerson: true,
              status: 'declined',
            },
          ],
        }),
      ),
    ).toBe(true)

    expect(
      isDeclinedByCurrentUser(
        makeEvent({
          attendees: [
            {
              name: 'Alana',
              email: 'alana@picardo.health',
              isCurrentUser: false,
              isPerson: true,
              status: 'declined',
            },
            {
              name: 'Alex',
              email: 'alex@picardo.health',
              isCurrentUser: true,
              isPerson: true,
              status: 'accepted',
            },
          ],
        }),
      ),
    ).toBe(false)
  })
})

describe('filterDisplayableCalendarEvents', () => {
  it('drops canceled, declined, untitled, and block/busy placeholders while keeping all-day events', () => {
    const events: CalendarEvent[] = [
      makeEvent({ id: 'keep-timed', title: '1:1 with Alana' }),
      makeEvent({
        id: 'keep-allday',
        title: 'NYC Trip',
        allDay: true,
        startsAt: localMs(2026, 12, 1, 0, 0),
        endsAt: localMs(2026, 12, 2, 0, 0),
      }),
      makeEvent({ id: 'drop-canceled', title: 'Canceled Sync', canceled: true }),
      makeEvent({
        id: 'drop-declined',
        title: 'Declined Sync',
        attendees: [
          {
            name: 'Alex',
            email: 'alex@picardo.health',
            isCurrentUser: true,
            isPerson: true,
            status: 'declined',
          },
        ],
      }),
      makeEvent({ id: 'drop-empty', title: '   ' }),
      makeEvent({ id: 'drop-block', title: ' Block ' }),
      makeEvent({ id: 'drop-busy', title: 'BUSY' }),
    ]

    const result = filterDisplayableCalendarEvents(events)
    expect(result.map((e) => e.id)).toEqual(['keep-allday', 'keep-timed'])
  })

  it('deduplicates by occurrence key and by cross-calendar title+start+end preferring organizer/accepted', () => {
    const pendingCopy = makeEvent({
      id: 'evt-personal',
      calendarId: 'cal-personal',
      calendarTitle: 'alex@maccaw.org',
      title: 'Board Prep',
      attendees: [
        {
          name: 'Alex',
          email: 'alex@maccaw.org',
          isCurrentUser: true,
          isPerson: true,
          status: 'pending',
        },
      ],
    })
    const acceptedCopy = makeEvent({
      id: 'evt-work',
      calendarId: 'cal-work',
      calendarTitle: 'alex@picardo.health',
      title: '  board prep ',
      attendees: [
        {
          name: 'Alex',
          email: 'alex@picardo.health',
          isCurrentUser: true,
          isPerson: true,
          status: 'accepted',
        },
      ],
    })
    const exactDuplicate = makeEvent({
      id: 'evt-work',
      calendarId: 'cal-work',
      title: 'Board Prep',
    })

    const result = filterDisplayableCalendarEvents([pendingCopy, acceptedCopy, exactDuplicate])
    expect(result).toHaveLength(1)
    expect(result[0]?.id).toBe('evt-work')
    expect(result[0]?.calendarId).toBe('cal-work')
  })

  it('sorts chronologically with all-day events first on each local day, then by title', () => {
    const events: CalendarEvent[] = [
      makeEvent({ id: 'day2', title: 'Tomorrow Morning', startsAt: localMs(2026, 12, 2, 9, 0) }),
      makeEvent({ id: 'day1-b', title: 'Zebra Sync', startsAt: localMs(2026, 12, 1, 9, 0) }),
      makeEvent({ id: 'day1-a', title: 'Alpha Sync', startsAt: localMs(2026, 12, 1, 9, 0) }),
      makeEvent({
        id: 'day1-midnight-timed',
        title: 'Midnight Deploy',
        startsAt: localMs(2026, 12, 1, 0, 0),
        allDay: false,
      }),
      makeEvent({
        id: 'day1-allday',
        title: 'Conference Day 1',
        startsAt: localMs(2026, 12, 1, 0, 0),
        endsAt: localMs(2026, 12, 2, 0, 0),
        allDay: true,
      }),
    ]

    expect(filterDisplayableCalendarEvents(events).map((e) => e.id)).toEqual([
      'day1-allday',
      'day1-midnight-timed',
      'day1-a',
      'day1-b',
      'day2',
    ])
  })
})

describe('extractMeetingUrl', () => {
  it('extracts video links across Zoom, Google Meet, Teams, Whereby, Cal.com, Webex, and FaceTime', () => {
    expect(
      extractMeetingUrl({
        url: 'https://meet.google.com/abc-defg-hij',
        location: null,
        notes: null,
      }),
    ).toBe('https://meet.google.com/abc-defg-hij')

    expect(
      extractMeetingUrl({
        url: null,
        location: 'https://us02web.zoom.us/j/123456789?pwd=abc',
        notes: null,
      }),
    ).toBe('https://us02web.zoom.us/j/123456789?pwd=abc')

    expect(
      extractMeetingUrl({
        url: null,
        location: 'Austin HQ',
        notes:
          'Find your local number: https://us02web.zoom.us/u/kc123\nJoin: https://us06web.zoom.us/j/99887766.',
      }),
    ).toBe('https://us06web.zoom.us/j/99887766')

    expect(
      extractMeetingUrl({
        url: null,
        location: null,
        notes: '<a href="https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc?a=1&amp;b=2">Join</a>',
      }),
    ).toBe('https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc?a=1&b=2')

    expect(
      extractMeetingUrl({
        url: null,
        location: 'https://whereby.com/picardo-room',
        notes: null,
      }),
    ).toBe('https://whereby.com/picardo-room')

    expect(
      extractMeetingUrl({
        url: null,
        location: null,
        notes: 'Video call: (https://app.cal.com/video/abc-123)',
      }),
    ).toBe('https://app.cal.com/video/abc-123')

    expect(
      extractMeetingUrl({
        url: null,
        location: null,
        notes: 'Join Webex: https://acme.webex.com/meet/jdoe',
      }),
    ).toBe('https://acme.webex.com/meet/jdoe')

    expect(
      extractMeetingUrl({
        url: 'https://facetime.apple.com/join#v=1&p=abc',
        location: null,
        notes: null,
      }),
    ).toBe('https://facetime.apple.com/join#v=1&p=abc')
  })

  it('returns null when only non-meeting URLs or plain addresses exist', () => {
    expect(
      extractMeetingUrl({
        url: 'https://example.com/agenda',
        location: '401 Congress Ave, Austin TX',
        notes: 'Docs: https://docs.google.com/document/d/123',
      }),
    ).toBeNull()
  })
})

describe('cleanCalendarNotes', () => {
  it('strips Google Meet boilerplate dividers while preserving user notes', () => {
    const raw = [
      'Discuss Q1 lab partnerships & launch timeline.',
      '',
      '-::~:~::~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~::~:~::-',
      'Join with Google Meet: https://meet.google.com/abc-defg-hij',
      'Learn more about Meet at: https://support.google.com/a/users/answer/9282720',
      'Please do not edit this section.',
      '-::~:~::~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~::~:~::-',
    ].join('\n')

    expect(cleanCalendarNotes(raw)).toBe('Discuss Q1 lab partnerships & launch timeline.')
  })

  it('converts common HTML markup and entities into readable markdown', () => {
    const raw =
      '<p><b>Agenda</b></p><ul><li>Review <a href="https://example.com/deck">Q4 Deck</a></li><li>Confirm &amp; sign &quot;final&quot; terms &#39;today&#39;</li></ul><p>Alice &lt;&gt; Picardo</p>'

    expect(cleanCalendarNotes(raw)).toBe(
      '**Agenda**\n\n- Review [Q4 Deck](https://example.com/deck)\n- Confirm & sign "final" terms \'today\'\n\nAlice <> Picardo',
    )
  })

  it('returns null when notes are empty or contain only Google Meet boilerplate', () => {
    expect(cleanCalendarNotes(null)).toBeNull()
    expect(cleanCalendarNotes('   \n  ')).toBeNull()
    expect(
      cleanCalendarNotes(
        '<p>-::~:~::~:~:~::~:~::-<br>Join with Google Meet<br>-::~:~::~:~:~::~:~::-</p>',
      ),
    ).toBeNull()
  })
})

describe('resolveCalendarPeopleByEmail & listLiveUpcomingEvents', () => {
  it('returns an empty map without querying SQLite when no valid emails are provided', async () => {
    let queryCount = 0
    setBridge({
      invoke: () => {
        queryCount += 1
        return Promise.resolve([])
      },
    })

    const map = await resolveCalendarPeopleByEmail(['', '   '])
    expect(map.size).toBe(0)
    expect(queryCount).toBe(0)
  })

  it('short-circuits listLiveUpcomingEvents when calendarIds is empty', async () => {
    let called = false
    setBridge({
      invoke: () => {
        called = true
        return Promise.resolve([])
      },
    })

    await expect(listLiveUpcomingEvents({ days: 7, calendarIds: [] })).resolves.toEqual([])
    expect(called).toBe(false)
  })

  it('queries local day range, filters events, enriches attendees/organizer, and derives display fields', async () => {
    const capturedInvokes: Array<{ command: string; args: Record<string, unknown> }> = []
    const now = new Date(2026, 11, 1, 14, 30, 0, 0)
    const expectedStart = localMs(2026, 12, 1, 0, 0)
    const expectedEnd = localMs(2026, 12, 8, 0, 0) - 1

    const nativeEvents: CalendarEvent[] = [
      makeEvent({
        id: 'evt-meet',
        title: 'Investor Call',
        startsAt: localMs(2026, 12, 2, 15, 0),
        endsAt: localMs(2026, 12, 2, 15, 45),
        location: 'https://meet.google.com/xyz-abcd-efg',
        notes: '<p>Bring updated <b>metrics</b>.</p>',
        organizer: {
          name: 'Alana Podrx',
          email: 'ALANA@picardo.health',
          isCurrentUser: false,
          isPerson: true,
          status: 'accepted',
        },
        attendees: [
          {
            name: 'Alex MacCaw',
            email: 'alex@picardo.health',
            isCurrentUser: true,
            isPerson: true,
            status: 'accepted',
          },
          {
            name: 'External Guest',
            email: 'guest@vc.com',
            isCurrentUser: false,
            isPerson: true,
            status: 'pending',
          },
        ],
      }),
      makeEvent({
        id: 'evt-room',
        title: 'Office Lunch',
        startsAt: localMs(2026, 12, 1, 12, 0),
        endsAt: localMs(2026, 12, 1, 13, 0),
        location: '600 Congress Ave',
      }),
      makeEvent({
        id: 'evt-canceled',
        title: 'Dropped Call',
        canceled: true,
      }),
    ]

    setBridge({
      invoke: (command, args) => {
        capturedInvokes.push({ command, args })
        if (command === 'calendar_list_events') {
          return Promise.resolve(nativeEvents)
        }
        if (command === 'db_query') {
          const sqlText = String(args['sql'] ?? '')
          if (sqlText.includes('person_emails')) {
            return Promise.resolve([
              { normalizedEmail: 'alana@picardo.health', id: 'person-alana', fullName: 'Alana Podrx' },
            ])
          }
          return Promise.resolve([
            { primaryEmail: 'alex@picardo.health', id: 'person-alex', fullName: 'Alex MacCaw' },
          ])
        }
        return Promise.resolve(null)
      },
    })

    const result = await listLiveUpcomingEvents({
      days: 7,
      calendarIds: ['cal-work'],
      now,
    })

    expect(capturedInvokes[0]).toEqual({
      command: 'calendar_list_events',
      args: {
        start: expectedStart,
        end: expectedEnd,
        calendarIds: ['cal-work'],
      },
    })

    const dbQueries = capturedInvokes.filter((entry) => entry.command === 'db_query')
    expect(dbQueries).toHaveLength(2)
    expect(String(dbQueries[0]?.args['sql'])).toContain('person_emails')
    expect(String(dbQueries[0]?.args['sql'])).toContain('archived_at')
    expect(String(dbQueries[1]?.args['sql'])).toContain('primary_email')

    expect(result).toHaveLength(2)
    expect(result[0]?.id).toBe('evt-room')
    expect(result[0]?.displayLocation).toBe('600 Congress Ave')
    expect(result[0]?.meetingUrl).toBeNull()

    expect(result[1]).toMatchObject({
      id: 'evt-meet',
      occurrenceKey: `evt-meet:${localMs(2026, 12, 2, 15, 0)}`,
      meetingUrl: 'https://meet.google.com/xyz-abcd-efg',
      displayLocation: null,
      cleanNotes: 'Bring updated **metrics**.',
      organizer: {
        email: 'ALANA@picardo.health',
        personId: 'person-alana',
        personName: 'Alana Podrx',
      },
      attendees: [
        {
          email: 'alex@picardo.health',
          personId: 'person-alex',
          personName: 'Alex MacCaw',
        },
        {
          email: 'guest@vc.com',
          personId: null,
          personName: null,
        },
      ],
    })
  })

  it('preserves distinct same-calendar conflicts with identical title and time, prefers higher-scored meeting URLs across fields, and preserves Markdown autolinks', () => {
    const start = localMs(2026, 12, 2, 10, 0)
    const end = localMs(2026, 12, 2, 11, 0)
    const filtered = filterDisplayableCalendarEvents([
      makeEvent({ id: 'evt-a', calendarId: 'cal-work', title: 'Interview', startsAt: start, endsAt: end }),
      makeEvent({ id: 'evt-b', calendarId: 'cal-work', title: 'Interview', startsAt: start, endsAt: end }),
    ])
    expect(filtered.map((event) => event.id)).toEqual(['evt-a', 'evt-b'])

    expect(
      extractMeetingUrl({
        url: 'https://cal.com/alice/30min',
        location: 'https://meet.google.com/abc-defg-hij',
        notes: null,
      }),
    ).toBe('https://meet.google.com/abc-defg-hij')

    expect(
      cleanCalendarNotes('See <https://example.com/agenda> and email <alice@example.com> <b>soon</b>.'),
    ).toBe('See <https://example.com/agenda> and email <alice@example.com> **soon**.')
  })
})

describe('resolveCalendarDateRange & listLiveCalendarEventsInRange', () => {
  it('defaults to local today through +14 days when bounds are omitted', () => {
    const now = new Date(2026, 11, 1, 14, 30, 0, 0)
    const range = resolveCalendarDateRange({ now })

    expect(range).toEqual({
      after: '2026-12-01',
      before: '2026-12-15',
      startMs: localMs(2026, 12, 1, 0, 0),
      endMs: localMs(2026, 12, 16, 0, 0) - 1,
    })
  })

  it('supports YYYY-MM-DD local bounds, ISO timestamps, single-ended ranges, and span clamping', () => {
    const now = new Date(2026, 11, 10, 9, 0, 0, 0)

    const pastOnly = resolveCalendarDateRange({ before: '2026-11-20', now })
    expect(pastOnly.after).toBe('2026-11-06')
    expect(pastOnly.before).toBe('2026-11-20')

    const afterOnly = resolveCalendarDateRange({ after: '2026-10-01', now })
    expect(afterOnly.after).toBe('2026-10-01')
    expect(afterOnly.before).toBe('2026-10-15')

    const isoRange = resolveCalendarDateRange({
      after: '2026-12-01T08:00:00Z',
      before: '2026-12-02T18:30:00Z',
      now,
    })
    expect(isoRange.startMs).toBe(Date.parse('2026-12-01T08:00:00Z'))
    expect(isoRange.endMs).toBe(Date.parse('2026-12-02T18:30:00Z'))

    const clamped = resolveCalendarDateRange({
      after: '2026-01-01',
      before: '2029-01-01',
      now,
    })
    expect(clamped.after).toBe('2026-01-01')
    expect(clamped.before).toBe('2027-01-01')
  })

  it('rejects malformed dates, impossible calendar dates, and inverted bounds', () => {
    expect(() => resolveCalendarDateRange({ after: 'next monday' })).toThrow(/Invalid calendar after/)
    expect(() => resolveCalendarDateRange({ before: '2026-02-30' })).toThrow(/Invalid calendar before/)
    expect(() =>
      resolveCalendarDateRange({ after: '2026-12-10', before: '2026-12-05' }),
    ).toThrow(/must be on or after/)
  })

  it('short-circuits with zero bridge calls when calendarIds is empty', async () => {
    let called = false
    setBridge({
      invoke: () => {
        called = true
        return Promise.resolve([])
      },
    })

    await expect(
      listLiveCalendarEventsInRange({
        after: '2026-12-01',
        before: '2026-12-07',
        calendarIds: [],
      }),
    ).resolves.toEqual([])
    expect(called).toBe(false)
  })

  it('queries arbitrary past/future ranges, matches query against CRM-enriched names, and applies limit after filtering', async () => {
    const capturedInvokes: Array<{ command: string; args: Record<string, unknown> }> = []
    const nativeEvents: CalendarEvent[] = [
      makeEvent({
        id: 'evt-1',
        title: 'Design Critique',
        startsAt: localMs(2026, 11, 24, 9, 0),
        endsAt: localMs(2026, 11, 24, 9, 45),
        attendees: [
          {
            name: 'S. Jones',
            email: 'sarah@acme.com',
            isCurrentUser: false,
            isPerson: true,
            status: 'accepted',
          },
        ],
      }),
      makeEvent({
        id: 'evt-2',
        title: 'Dentist Appointment',
        startsAt: localMs(2026, 11, 24, 14, 0),
        endsAt: localMs(2026, 11, 24, 15, 0),
      }),
      makeEvent({
        id: 'evt-3',
        title: 'Follow-up with Sarah',
        startsAt: localMs(2026, 11, 25, 11, 0),
        endsAt: localMs(2026, 11, 25, 11, 30),
        notes: '<p>Review Q4 milestones</p>',
      }),
    ]

    setBridge({
      invoke: (command, args) => {
        capturedInvokes.push({ command, args })
        if (command === 'calendar_list_events') {
          return Promise.resolve(nativeEvents)
        }
        if (command === 'db_query') {
          const sqlText = String(args['sql'] ?? '')
          if (sqlText.includes('person_emails')) {
            return Promise.resolve([
              { normalizedEmail: 'sarah@acme.com', id: 'person-sarah', fullName: 'Sarah Jones' },
            ])
          }
          return Promise.resolve([])
        }
        return Promise.resolve(null)
      },
    })

    const matched = await listLiveCalendarEventsInRange({
      after: '2026-11-24',
      before: '2026-11-26',
      calendarIds: ['cal-work'],
      query: 'sarah',
      limit: 1,
    })

    expect(capturedInvokes[0]).toEqual({
      command: 'calendar_list_events',
      args: {
        start: localMs(2026, 11, 24, 0, 0),
        end: localMs(2026, 11, 27, 0, 0) - 1,
        calendarIds: ['cal-work'],
      },
    })
    expect(matched).toHaveLength(1)
    expect(matched[0]?.id).toBe('evt-1')
    expect(matched[0]?.attendees[0]).toMatchObject({
      personId: 'person-sarah',
      personName: 'Sarah Jones',
    })
  })
})
