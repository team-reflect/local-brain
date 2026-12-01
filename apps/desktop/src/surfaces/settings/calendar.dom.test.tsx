// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import type { CalendarAuthorizationStatus, CalendarInfo, CalendarSettings } from '@local-brain/core'
import { installFakeBridge, renderWithProviders } from '../../test/utils'
import { CalendarSettings as CalendarSettingsSection, groupCalendarsBySource } from './calendar'

const SAMPLE_CALENDARS: CalendarInfo[] = [
  {
    id: 'cal-personal',
    title: 'alex@maccaw.org',
    source: 'alex@maccaw.org',
    color: '#4f46e5',
    isSubscribed: false,
    allowsContentModifications: true,
    calendarType: 'calDav',
  },
  {
    id: 'cal-work',
    title: 'Picardo',
    source: 'alex@picardo.health',
    color: '#059669',
    isSubscribed: false,
    allowsContentModifications: true,
    calendarType: 'calDav',
  },
  {
    id: 'cal-alice',
    title: 'Alice',
    source: 'alex@maccaw.org',
    color: '#db2777',
    isSubscribed: false,
    allowsContentModifications: false,
    calendarType: 'calDav',
  },
  {
    id: 'cal-holidays',
    title: 'US Holidays',
    source: 'Subscribed Calendars',
    color: '#d97706',
    isSubscribed: true,
    allowsContentModifications: false,
    calendarType: 'subscription',
  },
]

interface CalendarBridgeHarness {
  commands: Array<{ command: string; args: Record<string, unknown> }>
  getSettings: () => CalendarSettings | null
  setStatus: (status: CalendarAuthorizationStatus) => void
  emitCalendarChanged: () => void
}

function installCalendarBridge(options: {
  status: CalendarAuthorizationStatus
  settings?: CalendarSettings | null
  calendars?: CalendarInfo[]
  grantOnRequest?: boolean
}): CalendarBridgeHarness {
  let status: CalendarAuthorizationStatus = options.status
  const stored = new Map<string, string>()
  if (options.settings) {
    stored.set('calendar.v1', JSON.stringify(options.settings))
  }
  const commands: Array<{ command: string; args: Record<string, unknown> }> = []
  const changeListeners = new Set<() => void>()

  installFakeBridge({
    respond: (command, args) => {
      commands.push({ command, args })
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
          const statements = (args['statements'] as Array<{ sql?: string; params: unknown[] }>) ?? []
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
        changeListeners.add(wrapped)
        return () => {
          changeListeners.delete(wrapped)
        }
      }
      return () => {}
    },
  })

  return {
    commands,
    getSettings: () => {
      const raw = stored.get('calendar.v1')
      return raw ? (JSON.parse(raw) as CalendarSettings) : null
    },
    setStatus: (next) => {
      status = next
    },
    emitCalendarChanged: () => {
      for (const listener of changeListeners) listener()
    },
  }
}

describe('groupCalendarsBySource', () => {
  it('groups by source alphabetically with Other last and writable calendars first', () => {
    const grouped = groupCalendarsBySource([
      ...SAMPLE_CALENDARS,
      {
        id: 'cal-other',
        title: 'Local',
        source: '  ',
        color: null,
        isSubscribed: false,
        allowsContentModifications: true,
        calendarType: 'local',
      },
    ])

    expect(grouped.map((g) => g.source)).toEqual([
      'alex@maccaw.org',
      'alex@picardo.health',
      'Subscribed Calendars',
      'Other',
    ])
    expect(grouped[0]?.calendars.map((c) => c.id)).toEqual(['cal-personal', 'cal-alice'])
  })
})

describe('CalendarSettings', () => {
  it('connects from notDetermined, requests access, and seeds writable default calendars', async () => {
    const harness = installCalendarBridge({
      status: 'notDetermined',
      grantOnRequest: true,
    })

    renderWithProviders(<CalendarSettingsSection />)

    expect(await screen.findByText('Not connected')).toBeDefined()
    const connectButton = screen.getByRole('button', { name: 'Connect Apple Calendar' })
    fireEvent.click(connectButton)

    expect(await screen.findByText('Connected')).toBeDefined()
    expect(await screen.findByText('2 of 4 calendars')).toBeDefined()

    expect(harness.commands.some((c) => c.command === 'calendar_request_access')).toBe(true)
    expect(harness.getSettings()).toEqual({
      enabled: true,
      selectedCalendarIds: ['cal-personal', 'cal-work'],
    })

    // Read-only and Subscribed pills highlight shared/subscribed calendars.
    expect(screen.getByText('Read-only')).toBeDefined()
    expect(screen.getByText('Subscribed')).toBeDefined()

    // Grouped by source with native color dot rendered.
    const personalGroup = screen.getByRole('list', { name: 'alex@maccaw.org' })
    expect(within(personalGroup).getByText('alex@maccaw.org')).toBeDefined()
    expect(within(personalGroup).getByText('Alice')).toBeDefined()
  })

  it('toggles individual calendars and persists updated selection', async () => {
    const harness = installCalendarBridge({
      status: 'fullAccess',
      settings: { enabled: true, selectedCalendarIds: ['cal-personal', 'cal-work'] },
    })

    renderWithProviders(<CalendarSettingsSection />)

    expect(await screen.findByText('2 of 4 calendars')).toBeDefined()

    const aliceCheckbox = screen.getByRole('checkbox', { name: 'Alice' })
    expect(aliceCheckbox.getAttribute('aria-checked')).toBe('false')

    fireEvent.click(aliceCheckbox)

    await waitFor(() => expect(screen.getByText('3 of 4 calendars')).toBeDefined())
    expect(harness.getSettings()).toEqual({
      enabled: true,
      selectedCalendarIds: ['cal-personal', 'cal-work', 'cal-alice'],
    })

    const personalCheckbox = screen.getByRole('checkbox', { name: 'alex@maccaw.org' })
    fireEvent.click(personalCheckbox)

    await waitFor(() => expect(screen.getByText('2 of 4 calendars')).toBeDefined())
    expect(harness.getSettings()).toEqual({
      enabled: true,
      selectedCalendarIds: ['cal-work', 'cal-alice'],
    })
  })

  it('disables Apple Calendar via switch while preserving selected calendar IDs', async () => {
    const harness = installCalendarBridge({
      status: 'fullAccess',
      settings: { enabled: true, selectedCalendarIds: ['cal-personal'] },
    })

    renderWithProviders(<CalendarSettingsSection />)

    const toggle = await screen.findByRole('switch', { name: 'Enable Apple Calendar' })
    expect(toggle.getAttribute('aria-checked')).toBe('true')

    fireEvent.click(toggle)

    await waitFor(() => expect(screen.getByText('Not connected')).toBeDefined())
    expect(harness.getSettings()).toEqual({
      enabled: false,
      selectedCalendarIds: ['cal-personal'],
    })
  })

  it('shows Access denied notice and opens macOS System Settings when permission is denied', async () => {
    const harness = installCalendarBridge({
      status: 'denied',
    })

    renderWithProviders(<CalendarSettingsSection />)

    expect(await screen.findByText('Access denied')).toBeDefined()
    expect(screen.getByText(/System Settings → Privacy & Security → Calendars/)).toBeDefined()

    fireEvent.click(screen.getByRole('button', { name: 'Open System Settings' }))
    await waitFor(() =>
      expect(harness.commands.some((c) => c.command === 'calendar_open_system_settings')).toBe(true),
    )
  })

  it('shows Unavailable badge on unsupported platforms', async () => {
    installCalendarBridge({ status: 'unsupported' })

    renderWithProviders(<CalendarSettingsSection />)

    expect(await screen.findByText('Unavailable')).toBeDefined()
    expect(screen.getByText('Apple Calendar is only available on macOS.')).toBeDefined()
    expect(screen.queryByRole('switch')).toBeNull()
  })

  it('shows Internet Accounts guidance when 0 calendars are returned', async () => {
    installCalendarBridge({
      status: 'fullAccess',
      settings: { enabled: true, selectedCalendarIds: [] },
      calendars: [],
    })

    renderWithProviders(<CalendarSettingsSection />)

    expect(
      await screen.findByText(/Add your Google, iCloud, or Exchange accounts in System Settings/),
    ).toBeDefined()
  })
})
