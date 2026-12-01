import { describe, expect, it, vi } from 'vitest'
import { bridgeReturning, captureBridge } from '../test/bridge'
import { setBridge } from './bridge'
import {
  CALENDAR_CHANGED_EVENT,
  getCalendarAuthorizationStatus,
  listNativeCalendarEvents,
  listNativeCalendars,
  openCalendarSystemSettings,
  requestCalendarAccess,
  subscribeCalendarChanged,
  type CalendarEvent,
  type CalendarInfo,
} from './calendar'

const SAMPLE_CALENDAR: CalendarInfo = {
  id: 'cal-1',
  title: 'alex@maccaw.org',
  source: 'Google',
  color: '#0b8043',
  isSubscribed: false,
  allowsContentModifications: true,
  calendarType: 'calDav',
}

const SAMPLE_EVENT: CalendarEvent = {
  id: 'evt-1',
  calendarId: 'cal-1',
  calendarTitle: 'alex@maccaw.org',
  calendarSource: 'Google',
  calendarColor: '#0b8043',
  title: 'Weekly Sync',
  startsAt: 1796139000000,
  endsAt: 1796142600000,
  allDay: false,
  recurring: true,
  availability: 'busy',
  canceled: false,
  location: 'https://meet.google.com/abc-defg-hij',
  url: null,
  notes: 'Agenda notes',
  organizer: {
    name: 'Alana Podrx',
    email: 'alana@picardo.health',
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
  ],
}

describe('calendar IPC bindings', () => {
  it('getCalendarAuthorizationStatus invokes calendar_authorization_status and validates status', async () => {
    const calls = captureBridge('fullAccess')

    await expect(getCalendarAuthorizationStatus()).resolves.toBe('fullAccess')
    expect(calls).toEqual([{ command: 'calendar_authorization_status', args: {} }])
  })

  it('getCalendarAuthorizationStatus rejects unknown status strings with a parse error', async () => {
    setBridge(bridgeReturning('authorized'))

    await expect(getCalendarAuthorizationStatus()).rejects.toMatchObject({ kind: 'parse' })
  })

  it('requestCalendarAccess invokes calendar_request_access and validates boolean response', async () => {
    const calls = captureBridge(true)

    await expect(requestCalendarAccess()).resolves.toBe(true)
    expect(calls).toEqual([{ command: 'calendar_request_access', args: {} }])
  })

  it('listNativeCalendars invokes calendar_list_calendars and validates calendar entries', async () => {
    const calls = captureBridge([SAMPLE_CALENDAR])

    await expect(listNativeCalendars()).resolves.toEqual([SAMPLE_CALENDAR])
    expect(calls).toEqual([{ command: 'calendar_list_calendars', args: {} }])
  })

  it('listNativeCalendars rejects malformed calendar payloads with a parse error', async () => {
    setBridge(bridgeReturning([{ ...SAMPLE_CALENDAR, calendarType: 'invalid' }]))

    await expect(listNativeCalendars()).rejects.toMatchObject({ kind: 'parse' })
  })

  it('listNativeCalendarEvents forwards range and calendarIds copy and validates events', async () => {
    const calls = captureBridge([SAMPLE_EVENT])
    const calendarIds = ['cal-1', 'cal-2'] as const

    await expect(
      listNativeCalendarEvents({ start: 1000, end: 2000 }, calendarIds),
    ).resolves.toEqual([SAMPLE_EVENT])

    expect(calls).toEqual([
      {
        command: 'calendar_list_events',
        args: { start: 1000, end: 2000, calendarIds: ['cal-1', 'cal-2'] },
      },
    ])
  })

  it('listNativeCalendarEvents rejects invalid attendee status with a parse error', async () => {
    setBridge(
      bridgeReturning([
        {
          ...SAMPLE_EVENT,
          attendees: [{ ...SAMPLE_EVENT.attendees[0], status: 'needsAction' }],
        },
      ]),
    )

    await expect(listNativeCalendarEvents({ start: 0, end: 1000 }, ['cal-1'])).rejects.toMatchObject({
      kind: 'parse',
    })
  })

  it('openCalendarSystemSettings invokes calendar_open_system_settings', async () => {
    const calls = captureBridge(null)

    await openCalendarSystemSettings()
    expect(calls).toEqual([{ command: 'calendar_open_system_settings', args: {} }])
  })

  it('subscribeCalendarChanged listens to calendar:changed and returns the unlisten callback', async () => {
    const unlisten = vi.fn()
    let capturedEvent = ''
    let capturedHandler: ((payload: unknown) => void) | null = null

    setBridge({
      invoke: () => Promise.resolve(null),
      listen: (event, handler) => {
        capturedEvent = event
        capturedHandler = handler
        return Promise.resolve(unlisten)
      },
    })

    const listener = vi.fn()
    const stop = await subscribeCalendarChanged(listener)

    expect(capturedEvent).toBe(CALENDAR_CHANGED_EVENT)
    expect(capturedHandler).not.toBeNull()

    capturedHandler!(null)
    capturedHandler!({ changed: true })
    expect(listener).toHaveBeenCalledTimes(2)

    stop()
    expect(unlisten).toHaveBeenCalledTimes(1)
  })

  it('subscribeCalendarChanged returns a no-op unsubscriber when the bridge lacks listen', async () => {
    setBridge(bridgeReturning(null))

    const stop = await subscribeCalendarChanged(() => undefined)
    expect(() => stop()).not.toThrow()
  })

  it('subscribeCalendarChanged coerces listen rejections into AppError', async () => {
    setBridge({
      invoke: () => Promise.resolve(null),
      listen: () => Promise.reject(new Error('listener failed')),
    })

    await expect(subscribeCalendarChanged(() => undefined)).rejects.toEqual({
      kind: 'unknown',
      message: 'listener failed',
    })
  })
})
