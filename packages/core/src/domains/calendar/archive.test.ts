import { describe, expect, it } from 'vitest'
import { setBridge } from '../../ipc/bridge'
import type { CalendarAuthorizationStatus, CalendarEvent, CalendarInfo } from '../../ipc/calendar'
import {
  APPLE_CALENDAR_SOURCE_NAME,
  APPLE_CALENDAR_SOURCE_SLUG,
  archiveCompletedCalendarEvents,
  shouldArchiveCompletedCalendarEvent,
} from './archive'

function utcMs(iso: string): number {
  return Date.parse(iso)
}

function makeEvent(overrides: Partial<CalendarEvent> = {}): CalendarEvent {
  return {
    id: 'evt-1',
    calendarId: 'cal-work',
    calendarTitle: 'alex@picardo.health',
    calendarSource: 'alex@picardo.health',
    calendarColor: '#0b8043',
    title: 'Product Sync',
    startsAt: utcMs('2026-11-29T16:00:00.000Z'),
    endsAt: utcMs('2026-11-29T17:00:00.000Z'),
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

function makeCalendar(overrides: Partial<CalendarInfo> = {}): CalendarInfo {
  return {
    id: 'cal-work',
    title: 'Work',
    source: 'Google',
    color: '#0b8043',
    isSubscribed: false,
    allowsContentModifications: true,
    calendarType: 'calDav',
    ...overrides,
  }
}

interface MockBridgeConfig {
  settingsJson?: string | null
  authStatus?: CalendarAuthorizationStatus
  calendars?: CalendarInfo[]
  events?: CalendarEvent[]
}

function installMockBridge(config: MockBridgeConfig = {}): Array<{
  command: string
  args: Record<string, unknown>
}> {
  const calls: Array<{ command: string; args: Record<string, unknown> }> = []
  setBridge({
    invoke: (command, args) => {
      calls.push({ command, args })
      if (command === 'active_database_identity') {
        return Promise.resolve({ databasePath: '/tmp/brain.sqlite', generation: 3 })
      }
      if (command === 'db_query') {
        const sql = String(args['sql'] ?? '')
        if (sql.includes('from "settings"')) {
          return Promise.resolve(
            config.settingsJson != null ? [{ valueJson: config.settingsJson }] : [],
          )
        }
        return Promise.resolve([])
      }
      if (command === 'calendar_authorization_status') {
        return Promise.resolve(config.authStatus ?? 'fullAccess')
      }
      if (command === 'calendar_list_calendars') {
        return Promise.resolve(config.calendars ?? [])
      }
      if (command === 'calendar_list_events') {
        return Promise.resolve(config.events ?? [])
      }
      if (command === 'db_execute') {
        return Promise.resolve(1)
      }
      if (command === 'db_batch') {
        const statements = (args['statements'] as unknown[]) ?? []
        return Promise.resolve(statements.map(() => 1))
      }
      return Promise.resolve(null)
    },
  })
  return calls
}

describe('constants', () => {
  it('exports stable Apple Calendar source identifiers', () => {
    expect(APPLE_CALENDAR_SOURCE_SLUG).toBe('apple_calendar')
    expect(APPLE_CALENDAR_SOURCE_NAME).toBe('Apple Calendar')
  })
})

describe('shouldArchiveCompletedCalendarEvent', () => {
  it('skips canceled, declined, blank-title, and routine/placeholder solo events', () => {
    expect(shouldArchiveCompletedCalendarEvent(makeEvent({ canceled: true }))).toBe(false)
    expect(
      shouldArchiveCompletedCalendarEvent(
        makeEvent({
          attendees: [
            {
              name: 'Alex',
              email: 'alex@picardo.health',
              isCurrentUser: true,
              isPerson: true,
              status: 'declined',
            },
            {
              name: 'Alana',
              email: 'alana@picardo.health',
              isCurrentUser: false,
              isPerson: true,
              status: 'accepted',
            },
          ],
        }),
      ),
    ).toBe(false)
    expect(shouldArchiveCompletedCalendarEvent(makeEvent({ title: '   ' }))).toBe(false)

    for (const title of [
      'Block',
      'BUSY',
      'Hold',
      'Focus',
      'Focus Time',
      'Lunch',
      'OOO',
      'Out of Office',
      'DND',
      'Do Not Disturb',
      'Reminder',
      'Commute',
    ]) {
      expect(
        shouldArchiveCompletedCalendarEvent(
          makeEvent({
            title,
            location: title === 'Commute' ? 'Home to Office' : null,
            notes:
              title === 'Focus Time'
                ? 'Heads down working on quarterly roadmap without interruptions.'
                : null,
          }),
        ),
        `expected routine title "${title}" to be skipped`,
      ).toBe(false)
    }
  })

  it('skips pure solo time-blocks and resource-only events without location, link, notes, or travel signals', () => {
    expect(shouldArchiveCompletedCalendarEvent(makeEvent({ title: 'Deep Work' }))).toBe(false)
    expect(shouldArchiveCompletedCalendarEvent(makeEvent({ title: 'Gym' }))).toBe(false)
    expect(
      shouldArchiveCompletedCalendarEvent(
        makeEvent({
          title: 'Admin Catch-up',
          attendees: [
            {
              name: 'Alex',
              email: 'alex@picardo.health',
              isCurrentUser: true,
              isPerson: true,
              status: 'accepted',
            },
            {
              name: 'Conference Room B',
              email: 'room-b@resource.calendar.google.com',
              isCurrentUser: false,
              isPerson: false,
              status: 'accepted',
            },
          ],
          notes: 'Quick note',
        }),
      ),
    ).toBe(false)
    expect(
      shouldArchiveCompletedCalendarEvent(
        makeEvent({
          title: 'Solo Prep',
          notes:
            '-::~:~::~:~:~:~::- \nJoin with Google Meet\nPlease do not edit this section.\n-::~:~::~:~:~:~::-',
        }),
      ),
    ).toBe(false)
  })

  it('keeps completed events with another non-resource human participant (attendee or organizer)', () => {
    expect(
      shouldArchiveCompletedCalendarEvent(
        makeEvent({
          title: 'Lunch',
          attendees: [
            {
              name: 'Alana Podrx',
              email: 'alana@picardo.health',
              isCurrentUser: false,
              isPerson: true,
              status: 'accepted',
            },
          ],
        }),
      ),
    ).toBe(true)

    expect(
      shouldArchiveCompletedCalendarEvent(
        makeEvent({
          title: 'Quick Catch-up',
          organizer: {
            name: 'Sam Patel',
            email: 'sam@example.com',
            isCurrentUser: false,
            isPerson: true,
            status: 'accepted',
          },
          attendees: [],
        }),
      ),
    ).toBe(true)
  })

  it('keeps completed events with a physical display location, meeting URL, or meaningful clean notes', () => {
    expect(
      shouldArchiveCompletedCalendarEvent(
        makeEvent({
          title: 'Site Walkthrough',
          location: '701 W Elizabeth St, Austin TX',
        }),
      ),
    ).toBe(true)

    expect(
      shouldArchiveCompletedCalendarEvent(
        makeEvent({
          title: 'Architecture Review',
          location: 'https://meet.google.com/abc-defg-hij',
        }),
      ),
    ).toBe(true)

    expect(
      shouldArchiveCompletedCalendarEvent(
        makeEvent({
          title: 'Solo Tax Prep',
          notes: '<p>Gathered all <b>K-1 forms</b> and confirmed Q4 estimated payment amounts.</p>',
        }),
      ),
    ).toBe(true)
  })

  it('keeps completed events with clear travel, booking, dining, or appointment title signals (all-day or timed)', () => {
    for (const title of [
      'Flight UA 412 AUS -> JFK',
      'Hotel ZaZa Austin',
      'Stay at Louma Country Hut',
      'Check-in at Aman',
      'Dinner at Uchi',
      'Reservation at Carbone',
      'Lunch with Sarah',
      'Dentist appointment',
      'Doctor checkup',
    ]) {
      expect(
        shouldArchiveCompletedCalendarEvent(makeEvent({ title, allDay: true })),
        `expected signal title "${title}" to be kept`,
      ).toBe(true)
    }
  })
})

describe('archiveCompletedCalendarEvents gating & windowing', () => {
  it('returns skipped_disabled when calendar integration or archivePastEvents is turned off', async () => {
    const callsDisabled = installMockBridge({
      settingsJson: JSON.stringify({ enabled: false, selectedCalendarIds: ['cal-1'] }),
    })
    await expect(archiveCompletedCalendarEvents()).resolves.toEqual({
      status: 'skipped_disabled',
      scanned: 0,
      archived: 0,
      skippedNoise: 0,
      skippedDuplicate: 0,
      archivedIds: [],
    })
    expect(callsDisabled.some((c) => c.command === 'calendar_authorization_status')).toBe(false)

    const callsArchiveOff = installMockBridge({
      settingsJson: JSON.stringify({
        enabled: true,
        selectedCalendarIds: ['cal-1'],
        archivePastEvents: false,
      }),
    })
    await expect(archiveCompletedCalendarEvents()).resolves.toEqual({
      status: 'skipped_disabled',
      scanned: 0,
      archived: 0,
      skippedNoise: 0,
      skippedDuplicate: 0,
      archivedIds: [],
    })
    expect(callsArchiveOff.some((c) => c.command === 'calendar_authorization_status')).toBe(false)
  })

  it('returns skipped_unauthorized when EventKit authorization is not fullAccess', async () => {
    const calls = installMockBridge({
      settingsJson: JSON.stringify({ enabled: true, selectedCalendarIds: ['cal-1'] }),
      authStatus: 'denied',
    })

    await expect(archiveCompletedCalendarEvents()).resolves.toEqual({
      status: 'skipped_unauthorized',
      scanned: 0,
      archived: 0,
      skippedNoise: 0,
      skippedDuplicate: 0,
      archivedIds: [],
    })
    expect(calls.some((c) => c.command === 'calendar_list_events')).toBe(false)
  })

  it('returns skipped_no_calendars when explicit selection is empty or defaults find no writable calendars', async () => {
    installMockBridge({
      settingsJson: JSON.stringify({ enabled: true, selectedCalendarIds: [] }),
      authStatus: 'fullAccess',
    })
    await expect(archiveCompletedCalendarEvents()).resolves.toEqual({
      status: 'skipped_no_calendars',
      scanned: 0,
      archived: 0,
      skippedNoise: 0,
      skippedDuplicate: 0,
      archivedIds: [],
    })

    installMockBridge({
      settingsJson: JSON.stringify({ enabled: true, selectedCalendarIds: null }),
      authStatus: 'fullAccess',
      calendars: [makeCalendar({ id: 'holidays', isSubscribed: true, calendarType: 'subscription' })],
    })
    await expect(archiveCompletedCalendarEvents()).resolves.toEqual({
      status: 'skipped_no_calendars',
      scanned: 0,
      archived: 0,
      skippedNoise: 0,
      skippedDuplicate: 0,
      archivedIds: [],
    })
  })

  it('clamps lookbackDays to 1..90, honors settleMinutes, resolves default calendars, and skips in-progress events', async () => {
    const now = new Date('2026-11-30T12:00:00.000Z')
    const calls = installMockBridge({
      settingsJson: JSON.stringify({ enabled: true, selectedCalendarIds: null }),
      authStatus: 'fullAccess',
      calendars: [
        makeCalendar({ id: 'cal-personal' }),
        makeCalendar({ id: 'cal-holidays', isSubscribed: true, calendarType: 'subscription' }),
      ],
      events: [
        // Ended 10 minutes before `now` -> inside 15-minute settle window -> must NOT be scanned/archived
        makeEvent({
          id: 'evt-just-ended',
          calendarId: 'cal-personal',
          title: 'Dinner with Bob',
          startsAt: utcMs('2026-11-30T11:00:00.000Z'),
          endsAt: utcMs('2026-11-30T11:50:00.000Z'),
        }),
        // Completed 2 hours ago, solo noise -> counted in scanned & skippedNoise
        makeEvent({
          id: 'evt-noise',
          calendarId: 'cal-personal',
          title: 'Focus Time',
          startsAt: utcMs('2026-11-30T09:00:00.000Z'),
          endsAt: utcMs('2026-11-30T10:00:00.000Z'),
        }),
      ],
    })

    const result = await archiveCompletedCalendarEvents({
      lookbackDays: 365,
      settleMinutes: 15,
      now,
    })

    expect(result).toEqual({
      status: 'archived',
      scanned: 1,
      archived: 0,
      skippedNoise: 1,
      skippedDuplicate: 0,
      archivedIds: [],
    })

    const listCall = calls.find((c) => c.command === 'calendar_list_events')
    expect(listCall?.args).toEqual({
      start: now.getTime() - 90 * 86_400_000,
      end: now.getTime() - 15 * 60_000,
      calendarIds: ['cal-personal'],
    })
  })

  it('pins person resolution reads to expectedIdentity and skips per-event external_identities UNIQUE conflicts', async () => {
    const now = new Date('2026-11-30T12:00:00.000Z')
    const expectedIdentity = { databasePath: '/brain/a/brain.sqlite', generation: 7 }
    const calls: Array<{ command: string; args: Record<string, unknown> }> = []
    let batchCount = 0

    setBridge({
      invoke: (command, args) => {
        calls.push({ command, args })
        if (command === 'db_query') {
          const sql = String(args['sql'] ?? '')
          if (sql.includes('from "settings"')) {
            return Promise.resolve([
              { value_json: JSON.stringify({ enabled: true, selectedCalendarIds: ['cal-personal'] }) },
            ])
          }
          if (sql.includes('from "sources"')) {
            return Promise.resolve([{ id: 'src-apple' }])
          }
          return Promise.resolve([])
        }
        if (command === 'calendar_authorization_status') return Promise.resolve('fullAccess')
        if (command === 'calendar_list_events') {
          return Promise.resolve([
            makeEvent({
              id: 'evt-race-1',
              calendarId: 'cal-personal',
              title: 'Coffee with Sarah',
              startsAt: utcMs('2026-11-29T10:00:00.000Z'),
              endsAt: utcMs('2026-11-29T10:30:00.000Z'),
              attendees: [
                {
                  name: 'Sarah',
                  email: 'sarah@example.com',
                  isCurrentUser: false,
                  isPerson: true,
                  status: 'accepted',
                },
              ],
            }),
            makeEvent({
              id: 'evt-ok-2',
              calendarId: 'cal-personal',
              title: 'Dinner at Uchi',
              startsAt: utcMs('2026-11-29T19:00:00.000Z'),
              endsAt: utcMs('2026-11-29T20:30:00.000Z'),
              location: '801 S Lamar Blvd, Austin',
            }),
          ])
        }
        if (command === 'db_batch') {
          batchCount += 1
          if (batchCount === 1) {
            return Promise.reject(
              new Error(
                'UNIQUE constraint failed: external_identities.source_id, external_identities.kind, external_identities.external_id',
              ),
            )
          }
          return Promise.resolve([1])
        }
        return Promise.resolve(1)
      },
    })

    const result = await archiveCompletedCalendarEvents({ now, expectedIdentity })
    expect(result).toMatchObject({
      status: 'archived',
      scanned: 2,
      archived: 1,
      skippedDuplicate: 1,
    })

    const personQuery = calls.find(
      (c) => c.command === 'db_query' && String(c.args['sql'] ?? '').includes('person_emails'),
    )
    expect(personQuery?.args['expectedDatabasePath']).toBe(expectedIdentity.databasePath)
    expect(personQuery?.args['expectedGeneration']).toBe(expectedIdentity.generation)
  })
})
