import { describe, expect, it } from 'vitest'
import { isCalendarAccessBlocked, isCalendarConnected } from './calendar-access'

describe('calendar access', () => {
  it('treats only refused or write-only permission as blocked', () => {
    expect(isCalendarAccessBlocked('denied')).toBe(true)
    expect(isCalendarAccessBlocked('restricted')).toBe(true)
    expect(isCalendarAccessBlocked('writeOnly')).toBe(true)
    expect(isCalendarAccessBlocked('notDetermined')).toBe(false)
    expect(isCalendarAccessBlocked('unsupported')).toBe(false)
    expect(isCalendarAccessBlocked('fullAccess')).toBe(false)
    expect(isCalendarAccessBlocked(undefined)).toBe(false)
  })

  it('needs both full access and the brain setting to be connected', () => {
    expect(isCalendarConnected('fullAccess', { enabled: true })).toBe(true)
    expect(isCalendarConnected('fullAccess', { enabled: false })).toBe(false)
    expect(isCalendarConnected('fullAccess', undefined)).toBe(false)
    expect(isCalendarConnected('denied', { enabled: true })).toBe(false)
  })
})
