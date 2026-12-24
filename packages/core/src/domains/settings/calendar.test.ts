import { describe, expect, it } from 'vitest'
import { setBridge } from '../../ipc/bridge'
import type { CalendarInfo } from '../../ipc/calendar'
import { captureDbBridge } from '../../test/bridge'
import {
  CALENDAR_SETTINGS_KEY,
  DEFAULT_CALENDAR_SETTINGS,
  calendarSettingsSchema,
  defaultSelectedCalendarIds,
  getCalendarSettings,
  setCalendarSettings,
} from './calendar'

function installSettingsBridge(store: Record<string, string>): void {
  setBridge({
    invoke: (command, args) => {
      if (command === 'db_query') {
        const params = (args['params'] as unknown[]) ?? []
        const key = typeof params[0] === 'string' ? params[0] : ''
        const valueJson = store[key]
        return Promise.resolve(valueJson === undefined ? [] : [{ valueJson }])
      }
      if (command === 'db_execute') {
        const params = (args['params'] as unknown[]) ?? []
        const key = typeof params[0] === 'string' ? params[0] : ''
        const valueJson = typeof params[1] === 'string' ? params[1] : ''
        if (key) {
          store[key] = valueJson
        }
        return Promise.resolve(1)
      }
      return Promise.resolve(null)
    },
  })
}

function makeCalendar(overrides: Partial<CalendarInfo>): CalendarInfo {
  return {
    id: 'cal-1',
    title: 'Primary',
    source: 'Google',
    color: '#0b8043',
    isSubscribed: false,
    allowsContentModifications: true,
    calendarType: 'calDav',
    ...overrides,
  }
}

describe('calendarSettingsSchema', () => {
  it('exposes expected defaults including archivePastEvents: true', () => {
    expect(DEFAULT_CALENDAR_SETTINGS).toEqual({
      enabled: false,
      selectedCalendarIds: null,
      archivePastEvents: true,
    })
  })

  it('parses valid settings and deduplicates/trims calendar IDs', () => {
    expect(
      calendarSettingsSchema.parse({
        enabled: true,
        selectedCalendarIds: [' cal-1 ', 'cal-2', 'cal-1', '   '],
        archivePastEvents: false,
      }),
    ).toEqual({
      enabled: true,
      selectedCalendarIds: ['cal-1', 'cal-2'],
      archivePastEvents: false,
    })

    expect(
      calendarSettingsSchema.parse({
        enabled: true,
        selectedCalendarIds: [],
      }),
    ).toEqual({
      enabled: true,
      selectedCalendarIds: [],
      archivePastEvents: true,
    })

    expect(calendarSettingsSchema.parse({ enabled: true })).toEqual({
      enabled: true,
      selectedCalendarIds: null,
      archivePastEvents: true,
    })
  })

  it('degrades corrupt values to safe defaults', () => {
    expect(calendarSettingsSchema.parse(undefined)).toEqual({
      enabled: false,
      selectedCalendarIds: null,
      archivePastEvents: true,
    })
    expect(calendarSettingsSchema.parse(null)).toEqual({
      enabled: false,
      selectedCalendarIds: null,
      archivePastEvents: true,
    })
    expect(calendarSettingsSchema.parse('bad')).toEqual({
      enabled: false,
      selectedCalendarIds: null,
      archivePastEvents: true,
    })
    expect(
      calendarSettingsSchema.parse({
        enabled: 'yes',
        selectedCalendarIds: [123],
        archivePastEvents: 'nope',
      }),
    ).toEqual({
      enabled: false,
      selectedCalendarIds: null,
      archivePastEvents: true,
    })
  })
})

describe('calendar settings persistence', () => {
  it('returns safe defaults when no setting row exists', async () => {
    installSettingsBridge({})
    await expect(getCalendarSettings()).resolves.toEqual({
      enabled: false,
      selectedCalendarIds: null,
      archivePastEvents: true,
    })
  })

  it('defaults archivePastEvents to true for legacy calendar.v1 JSON without the field', async () => {
    installSettingsBridge({
      [CALENDAR_SETTINGS_KEY]: JSON.stringify({
        enabled: true,
        selectedCalendarIds: ['cal-legacy'],
      }),
    })

    await expect(getCalendarSettings()).resolves.toEqual({
      enabled: true,
      selectedCalendarIds: ['cal-legacy'],
      archivePastEvents: true,
    })
  })

  it('merges partial patches and persists under calendar.v1', async () => {
    const store: Record<string, string> = {}
    installSettingsBridge(store)

    const enabled = await setCalendarSettings({ enabled: true })
    expect(enabled).toEqual({
      enabled: true,
      selectedCalendarIds: null,
      archivePastEvents: true,
    })

    const picked = await setCalendarSettings({ selectedCalendarIds: ['cal-a', 'cal-b'] })
    expect(picked).toEqual({
      enabled: true,
      selectedCalendarIds: ['cal-a', 'cal-b'],
      archivePastEvents: true,
    })

    expect(store[CALENDAR_SETTINGS_KEY]).toBe(
      JSON.stringify({
        enabled: true,
        selectedCalendarIds: ['cal-a', 'cal-b'],
        archivePastEvents: true,
      }),
    )

    const archiveDisabled = await setCalendarSettings({ archivePastEvents: false })
    expect(archiveDisabled).toEqual({
      enabled: true,
      selectedCalendarIds: ['cal-a', 'cal-b'],
      archivePastEvents: false,
    })

    const disabled = await setCalendarSettings({ enabled: false })
    expect(disabled).toEqual({
      enabled: false,
      selectedCalendarIds: ['cal-a', 'cal-b'],
      archivePastEvents: false,
    })

    const cleared = await setCalendarSettings({ selectedCalendarIds: [] })
    expect(cleared).toEqual({
      enabled: false,
      selectedCalendarIds: [],
      archivePastEvents: false,
    })

    const archiveReenabled = await setCalendarSettings({ archivePastEvents: true })
    expect(archiveReenabled).toEqual({
      enabled: false,
      selectedCalendarIds: [],
      archivePastEvents: true,
    })
  })

  it('serializes overlapping patches, continuing after a failed one, so no update is lost', async () => {
    const store: Record<string, string> = {}
    installSettingsBridge(store)

    const failing = setCalendarSettings({
      get enabled(): boolean {
        throw new Error('patch failed')
      },
    })
    const [failed, , , last] = await Promise.allSettled([
      failing,
      setCalendarSettings({ enabled: true }),
      setCalendarSettings({ selectedCalendarIds: ['cal-a'] }),
      setCalendarSettings({ archivePastEvents: false }),
    ])

    const expected = { enabled: true, selectedCalendarIds: ['cal-a'], archivePastEvents: false }
    expect(failed).toMatchObject({ status: 'rejected', reason: { message: 'patch failed' } })
    expect(last).toEqual({ status: 'fulfilled', value: expected })
    expect(JSON.parse(store[CALENDAR_SETTINGS_KEY] ?? 'null')).toEqual(expected)
  })

  it('degrades corrupt stored JSON to safe defaults', async () => {
    installSettingsBridge({
      [CALENDAR_SETTINGS_KEY]: '{not valid json',
    })

    await expect(getCalendarSettings()).resolves.toEqual({
      enabled: false,
      selectedCalendarIds: null,
      archivePastEvents: true,
    })
  })

  it('forwards DatabaseIdentity to db_execute writes', async () => {
    const calls = captureDbBridge()
    const identity = { databasePath: '/data/brain.sqlite', generation: 4 }

    await setCalendarSettings({ enabled: true, selectedCalendarIds: ['cal-1'] }, identity)

    const writeCall = calls.find((entry) => entry.command === 'db_execute')
    expect(writeCall).toBeDefined()
    expect(writeCall?.args['expectedDatabasePath']).toBe('/data/brain.sqlite')
    expect(writeCall?.args['expectedGeneration']).toBe(4)
  })
})

describe('defaultSelectedCalendarIds', () => {
  it('selects writable non-subscribed user calendars and skips shared, holiday, and birthday calendars', () => {
    const calendars: CalendarInfo[] = [
      makeCalendar({ id: 'personal', title: 'alex@maccaw.org', source: 'alex@maccaw.org' }),
      makeCalendar({ id: 'work', title: 'alex@picardo.health', source: 'alex@picardo.health' }),
      makeCalendar({
        id: 'shared-alice',
        title: 'alicewyatt1@gmail.com',
        source: 'alex@maccaw.org',
        allowsContentModifications: false,
      }),
      makeCalendar({
        id: 'holidays',
        title: 'US Holidays',
        source: 'Subscribed Calendars',
        isSubscribed: true,
        allowsContentModifications: false,
        calendarType: 'subscription',
      }),
      makeCalendar({
        id: 'birthdays',
        title: 'Birthdays',
        source: 'Other',
        isSubscribed: false,
        allowsContentModifications: true,
        calendarType: 'birthday',
      }),
      makeCalendar({
        id: 'sub-writable',
        title: 'Team Feed',
        source: 'Other',
        isSubscribed: false,
        allowsContentModifications: true,
        calendarType: 'subscription',
      }),
      makeCalendar({
        id: 'subscribed-flag',
        title: 'Sports',
        source: 'Other',
        isSubscribed: true,
        allowsContentModifications: true,
        calendarType: 'calDav',
      }),
    ]

    expect(defaultSelectedCalendarIds(calendars)).toEqual(['personal', 'work'])
  })

  it('returns an empty array when every calendar is read-only or subscribed', () => {
    const calendars: CalendarInfo[] = [
      makeCalendar({ id: 'ro-1', allowsContentModifications: false }),
      makeCalendar({ id: 'sub-1', isSubscribed: true, calendarType: 'subscription' }),
    ]

    expect(defaultSelectedCalendarIds(calendars)).toEqual([])
  })
})
