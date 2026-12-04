import { beforeEach, describe, expect, it, vi } from 'vitest'
import { setBridge } from '../../ipc/bridge'
import type { CalendarEvent, CalendarInfo } from '../../ipc/calendar'
import { readChatCalendarEvents } from './calendar-reader'

function localMs(year: number, month: number, day: number, hour = 0, minute = 0): number {
  return new Date(year, month - 1, day, hour, minute, 0, 0).getTime()
}

function makeNativeEvent(overrides: Partial<CalendarEvent> = {}): CalendarEvent {
  return {
    id: 'evt-1',
    calendarId: 'cal-work',
    calendarTitle: 'Work',
    calendarSource: 'alex@picardo.health',
    calendarColor: '#0b8043',
    title: 'Product Sync',
    startsAt: localMs(2026, 12, 4, 10, 0),
    endsAt: localMs(2026, 12, 4, 10, 45),
    allDay: false,
    recurring: false,
    availability: 'busy',
    canceled: false,
    location: 'https://meet.google.com/abc-defg-hij',
    url: null,
    notes: `<p>Agenda: <b>Q1 launch</b></p>${' detail'.repeat(80)}`,
    organizer: {
      name: 'Alana Podrx',
      email: 'alana@picardo.health',
      isCurrentUser: false,
      isPerson: true,
      status: 'accepted',
    },
    attendees: [
      {
        name: 'Conference Room A',
        email: 'room-a@resource.calendar.google.com',
        isCurrentUser: false,
        isPerson: false,
        status: 'accepted',
      },
      {
        name: 'Alex MacCaw',
        email: 'alex@picardo.health',
        isCurrentUser: true,
        isPerson: true,
        status: 'accepted',
      },
    ],
    ...overrides,
  }
}

const nativeCalendars: CalendarInfo[] = [
  {
    id: 'cal-work',
    title: 'Work',
    source: 'alex@picardo.health',
    color: '#0b8043',
    isSubscribed: false,
    allowsContentModifications: true,
    calendarType: 'calDav',
  },
  {
    id: 'cal-birthdays',
    title: 'Birthdays',
    source: 'Other',
    color: null,
    isSubscribed: true,
    allowsContentModifications: false,
    calendarType: 'birthday',
  },
]

describe('readChatCalendarEvents', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('reads live Apple Calendar when enabled and fullAccess, using defaultSelectedCalendarIds when selectedCalendarIds is null', async () => {
    const calls: Array<{ command: string; args: Record<string, unknown> }> = []
    setBridge({
      invoke: (command, args) => {
        calls.push({ command, args })
        if (command === 'db_query') {
          const sqlText = String(args['sql'] ?? '')
          if (sqlText.includes('settings')) {
            return Promise.resolve([
              { value_json: JSON.stringify({ enabled: true, selectedCalendarIds: null }) },
            ])
          }
          if (sqlText.includes('person_emails')) {
            return Promise.resolve([
              { normalizedEmail: 'alana@picardo.health', id: 'person-alana', fullName: 'Alana Podrx' },
            ])
          }
          return Promise.resolve([])
        }
        if (command === 'calendar_authorization_status') return Promise.resolve('fullAccess')
        if (command === 'calendar_list_calendars') return Promise.resolve(nativeCalendars)
        if (command === 'calendar_list_events') return Promise.resolve([makeNativeEvent()])
        return Promise.resolve(null)
      },
    })

    const result = await readChatCalendarEvents({
      after: '2026-12-04',
      before: '2026-12-06',
      now: new Date(2026, 11, 4, 8, 0, 0, 0),
    })

    expect(result.calendarSource).toBe('eventkit')
    expect(result.after).toBe('2026-12-04')
    expect(result.before).toBe('2026-12-06')
    expect(result.count).toBe(1)
    expect(calls.find((c) => c.command === 'calendar_list_events')?.args['calendarIds']).toEqual([
      'cal-work',
    ])

    const event = result.events[0]!
    expect(event.recordType).toBeUndefined()
    expect(event.recordId).toBeUndefined()
    expect(event.title).toBe('Product Sync')
    expect(event.startsAt).toMatch(/^2026-12-04T10:00:00[+-]\d{2}:\d{2}$/)
    expect(event.endsAt).toMatch(/^2026-12-04T10:45:00[+-]\d{2}:\d{2}$/)
    expect(event.displayLocation).toBeNull()
    expect(event.meetingUrl).toBe('https://meet.google.com/abc-defg-hij')
    expect(event.organizer).toMatchObject({
      email: 'alana@picardo.health',
      personId: 'person-alana',
      personName: 'Alana Podrx',
    })
    // Non-person conference rooms are excluded from Chat attendee lists.
    expect(event.attendees).toHaveLength(1)
    expect(event.attendees[0]?.email).toBe('alex@picardo.health')
    // HTML is cleaned and long notes are bounded.
    expect(event.cleanNotes).not.toContain('<p>')
    expect(event.cleanNotes).toContain('**Q1 launch**')
    expect(event.cleanNotes!.length).toBeLessThanOrEqual(320)
    expect(event.cleanNotes!.endsWith('…')).toBe(true)
  })

  it('returns an empty eventkit result without falling back when selectedCalendarIds is explicitly []', async () => {
    const calls: string[] = []
    setBridge({
      invoke: (command, args) => {
        calls.push(command)
        if (command === 'db_query' && String(args['sql'] ?? '').includes('settings')) {
          return Promise.resolve([
            { value_json: JSON.stringify({ enabled: true, selectedCalendarIds: [] }) },
          ])
        }
        if (command === 'calendar_authorization_status') return Promise.resolve('fullAccess')
        return Promise.resolve([])
      },
    })

    const result = await readChatCalendarEvents({
      after: '2026-12-04',
      before: '2026-12-04',
    })

    expect(result).toEqual({
      calendarSource: 'eventkit',
      after: '2026-12-04',
      before: '2026-12-04',
      count: 0,
      events: [],
    })
    expect(calls).not.toContain('calendar_list_calendars')
    expect(calls).not.toContain('calendar_list_events')
  })

  it('falls back to SQLite interactions when Apple Calendar is disabled or unauthorized', async () => {
    setBridge({
      invoke: (command, args) => {
        if (command === 'db_query') {
          const sqlText = String(args['sql'] ?? '')
          if (sqlText.includes('settings')) {
            return Promise.resolve([
              { value_json: JSON.stringify({ enabled: false, selectedCalendarIds: null }) },
            ])
          }
          if (sqlText.includes('FROM interactions')) {
            return Promise.resolve([
              {
                id: 'int-1',
                title: 'Calendar: Board Prep',
                occurredAt: '2026-12-04T15:00:00.000Z',
                endedAt: null,
                location: null,
                originalUrl: null,
                summary: null,
                bodyText: null,
                metadataJson: null,
                updatedAt: '2026-12-01T00:00:00.000Z',
                isAllDay: 0,
                venueName: null,
                address: null,
              },
              {
                id: 'int-2',
                title: 'Board Prep',
                occurredAt: '2026-12-04T15:00:00.000Z',
                endedAt: '2026-12-04T16:00:00.000Z',
                location: 'Austin HQ',
                originalUrl: 'https://us02web.zoom.us/j/123456789',
                summary: 'Finalize Q4 deck with Alana.',
                bodyText: null,
                metadataJson: JSON.stringify({ calendarTitle: 'Work', allDay: false }),
                updatedAt: '2026-12-02T00:00:00.000Z',
                isAllDay: 0,
                venueName: null,
                address: null,
              },
            ])
          }
          if (sqlText.includes('FROM interaction_participants')) {
            return Promise.resolve([
              {
                interactionId: 'int-2',
                role: 'organizer',
                handle: 'alana@picardo.health',
                displayName: 'Alana Podrx',
                personId: 'person-alana',
                personName: 'Alana Podrx',
                isSelf: 0,
              },
              {
                interactionId: 'int-2',
                role: 'attendee',
                handle: 'alex@picardo.health',
                displayName: 'Alex MacCaw',
                personId: 'person-alex',
                personName: 'Alex MacCaw',
                isSelf: 1,
              },
            ])
          }
        }
        return Promise.resolve([])
      },
    })

    const result = await readChatCalendarEvents({
      after: '2026-12-04',
      before: '2026-12-10',
      query: 'board',
    })

    expect(result.calendarSource).toBe('database')
    expect(result.query).toBe('board')
    expect(result.count).toBe(1)
    expect(result.events[0]).toEqual({
      recordType: 'interaction',
      recordId: 'int-2',
      recordRef: 'interaction:int-2',
      title: 'Board Prep',
      startsAt: '2026-12-04T15:00:00.000Z',
      endsAt: '2026-12-04T16:00:00.000Z',
      allDay: false,
      calendarTitle: 'Work',
      displayLocation: 'Austin HQ',
      meetingUrl: 'https://us02web.zoom.us/j/123456789',
      organizer: {
        name: 'Alana Podrx',
        email: 'alana@picardo.health',
        status: null,
        isCurrentUser: false,
        personId: 'person-alana',
        personName: 'Alana Podrx',
      },
      attendees: [
        {
          name: 'Alex MacCaw',
          email: 'alex@picardo.health',
          status: null,
          isCurrentUser: true,
          personId: 'person-alex',
          personName: 'Alex MacCaw',
        },
      ],
      cleanNotes: 'Finalize Q4 deck with Alana.',
    })
  })

  it('falls back to SQLite when EventKit IPC fails or is unsupported', async () => {
    setBridge({
      invoke: (command, args) => {
        if (command === 'db_query') {
          const sqlText = String(args['sql'] ?? '')
          if (sqlText.includes('settings')) {
            return Promise.resolve([
              { value_json: JSON.stringify({ enabled: true, selectedCalendarIds: ['cal-work'] }) },
            ])
          }
          if (sqlText.includes('FROM interactions')) {
            return Promise.resolve([
              {
                id: 'int-fallback',
                title: 'Fallback Dinner',
                occurredAt: '2026-12-05T19:00:00.000Z',
                endedAt: null,
                location: null,
                originalUrl: null,
                summary: null,
                bodyText: null,
                metadataJson: null,
                updatedAt: '2026-12-01T00:00:00.000Z',
                isAllDay: 0,
                venueName: 'Uchi',
                address: 'Austin TX',
              },
            ])
          }
          return Promise.resolve([])
        }
        if (command === 'calendar_authorization_status') {
          return Promise.reject(new Error('EventKit unavailable'))
        }
        return Promise.resolve([])
      },
    })

    const result = await readChatCalendarEvents({
      after: '2026-12-05',
      before: '2026-12-05',
    })

    expect(result.calendarSource).toBe('database')
    expect(result.count).toBe(1)
    expect(result.events[0]).toMatchObject({
      recordRef: 'interaction:int-fallback',
      title: 'Fallback Dinner',
      displayLocation: 'Uchi, Austin TX',
    })
  })

  it('uses resolved local-day UTC ISO bounds for SQLite fallback and guards non-finite limit', async () => {
    const sqlQueries: Array<{ sql: string; params: unknown[] }> = []
    setBridge({
      invoke: (command, args) => {
        if (command === 'db_query') {
          const sqlText = String(args['sql'] ?? '')
          sqlQueries.push({ sql: sqlText, params: (args['params'] as unknown[]) ?? [] })
          if (sqlText.includes('settings')) {
            return Promise.resolve([
              { value_json: JSON.stringify({ enabled: false, selectedCalendarIds: null }) },
            ])
          }
          return Promise.resolve([])
        }
        return Promise.resolve([])
      },
    })

    const result = await readChatCalendarEvents({
      after: '2026-04-20',
      before: '2026-04-20',
      limit: Number.NaN,
      databaseIdentity: { databasePath: '/brain/test/brain.sqlite', generation: 3 },
    })

    expect(result.calendarSource).toBe('database')
    const interactionsQuery = sqlQueries.find((q) => q.sql.includes('FROM interactions'))
    expect(interactionsQuery?.sql).toContain('julianday(interactions.occurred_at)')
    expect(interactionsQuery?.params).toContain(new Date(2026, 3, 20, 0, 0, 0, 0).toISOString())
    expect(interactionsQuery?.params).toContain(
      new Date(2026, 3, 20, 23, 59, 59, 999).toISOString(),
    )
    expect(interactionsQuery?.params).toContain(90) // DEFAULT_CHAT_CALENDAR_LIMIT (30) * 3
  })

  it('keeps distinct stored meetings sharing a start minute and title when participants or end times differ, and includes calendarTitle in query filter + instant ordering', async () => {
    const sqlQueries: string[] = []
    setBridge({
      invoke: (command, args) => {
        if (command === 'db_query') {
          const sqlText = String(args['sql'] ?? '')
          sqlQueries.push(sqlText)
          if (sqlText.includes('settings')) {
            return Promise.resolve([
              { value_json: JSON.stringify({ enabled: false, selectedCalendarIds: null }) },
            ])
          }
          if (sqlText.includes('FROM interactions')) {
            return Promise.resolve([
              {
                id: 'int-standup-a',
                title: 'Standup',
                occurredAt: '2026-12-04T15:00:00.000Z',
                endedAt: '2026-12-04T15:15:00.000Z',
                location: null,
                originalUrl: null,
                summary: null,
                bodyText: null,
                metadataJson: JSON.stringify({ calendarTitle: 'Work' }),
                updatedAt: '2026-12-04T00:00:00.000Z',
                isAllDay: 0,
                venueName: null,
                address: null,
              },
              {
                id: 'int-standup-b',
                title: 'Standup',
                occurredAt: '2026-12-04T15:00:00.000Z',
                endedAt: '2026-12-04T15:30:00.000Z',
                location: null,
                originalUrl: null,
                summary: null,
                bodyText: null,
                metadataJson: JSON.stringify({ calendarTitle: 'Work' }),
                updatedAt: '2026-12-04T00:00:00.000Z',
                isAllDay: 0,
                venueName: null,
                address: null,
              },
            ])
          }
          if (sqlText.includes('FROM interaction_participants')) {
            return Promise.resolve([
              {
                interactionId: 'int-standup-a',
                role: 'attendee',
                handle: 'alice@example.com',
                displayName: 'Alice',
                personId: 'p-alice',
                personName: 'Alice',
                isSelf: 0,
              },
              {
                interactionId: 'int-standup-b',
                role: 'attendee',
                handle: 'bob@example.com',
                displayName: 'Bob',
                personId: 'p-bob',
                personName: 'Bob',
                isSelf: 0,
              },
            ])
          }
        }
        return Promise.resolve([])
      },
    })

    const result = await readChatCalendarEvents({
      after: '2026-12-04',
      before: '2026-12-04',
      query: 'Work',
    })

    expect(result.count).toBe(2)
    expect(result.events.map((e) => e.recordId)).toEqual(['int-standup-a', 'int-standup-b'])
    const interactionsSql = sqlQueries.find((q) => q.includes('FROM interactions')) ?? ''
    expect(interactionsSql).toContain("json_extract(interactions.metadata_json, '$.calendarTitle')")
    expect(interactionsSql).toContain('ORDER BY')
    expect(interactionsSql).toContain('julianday(interactions.occurred_at)')
  })
})
