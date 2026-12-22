import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  formatLastSeen,
  formatLocalDateTime,
  formatRelativeTimestamp,
  formatShortDate,
  localCalendarDay,
} from './date-format'

afterEach(() => vi.unstubAllEnvs())

describe.each(['America/Los_Angeles', 'UTC', 'Pacific/Auckland'])('stored dates in %s', (zone) => {
  /** A local wall-clock time on the zone under test. */
  function local(month: number, day: number, hour: number): Date {
    vi.stubEnv('TZ', zone)
    return new Date(2026, month - 1, day, hour)
  }

  it('never shifts date-only values', () => {
    for (const hour of [1, 12, 23]) {
      const now = local(12, 22, hour)
      expect(localCalendarDay('2026-12-22')).toBe('2026-12-22')
      expect(formatShortDate('2026-12-22', 2026)).toBe('Dec 22')
      expect(formatLastSeen('2026-12-22', now)).toBe('Today')
      expect(formatLastSeen('2026-12-21', now)).toBe('Yesterday')
      expect(formatLastSeen('2026-12-23', now)).toBeNull()
      expect(formatRelativeTimestamp('2026-12-22', now.getTime())).toBe('Today')
      expect(formatLocalDateTime('2026-12-22')).toBe('2026-12-22')
    }
  })

  it('places timestamps on the local calendar day', () => {
    const now = local(12, 22, 10)
    expect(formatLastSeen(local(12, 22, 1).toISOString(), now)).toBe('Today')
    expect(formatLastSeen(local(12, 21, 18).toISOString(), now)).toBe('Yesterday')
    expect(formatLastSeen(local(12, 20, 23).toISOString(), now)).toBe('2d ago')
    expect(formatLastSeen(local(12, 10, 23).toISOString(), now)).toBe('Dec 10')
    expect(formatLastSeen(local(12, 10, 1).toISOString(), now)).toBe('Dec 10')
    expect(formatLastSeen(local(12, 22, 11).toISOString(), now)).toBeNull()
    expect(formatShortDate(local(12, 10, 23).toISOString(), 2026)).toBe('Dec 10')
    expect(formatRelativeTimestamp(local(12, 10, 23).toISOString(), now.getTime())).toBe('Dec 10')
  })

  it('shows timestamps with an offset in local time and zoneless ones as written', () => {
    expect(formatLocalDateTime(local(12, 22, 19).toISOString())).toBe('2026-12-22 19:00')
    expect(formatLocalDateTime('2026-07-09T09:00:00')).toBe('2026-07-09 09:00')
  })
})

describe('stored date formatting', () => {
  it('adds the year only when it differs', () => {
    const now = new Date(2026, 11, 22, 10)
    expect(formatLastSeen('2025-06-12', now)).toBe('Jun 12, 2025')
    expect(formatLastSeen('not a date', now)).toBeNull()
  })
})
