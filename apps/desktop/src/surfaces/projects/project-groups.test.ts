import { describe, expect, it } from 'vitest'
import { groupProjectsByActivity } from './project-groups'

function project(name: string, localTimestamp: string) {
  return { name, lastActivityAt: new Date(localTimestamp).toISOString() }
}

describe('project activity groups', () => {
  it('uses local dates even when midnight is also a Monday and a new year', () => {
    const now = new Date('2024-01-01T00:30:00')
    const today = project('Current', '2024-01-01T00:01:00')
    const yesterday = project('Sunday', '2023-12-31T23:59:59')
    const lastWeek = project('Monday', '2023-12-25T05:00:00')
    const older = project('Older', '2023-12-24T23:59:59')
    expect([...groupProjectsByActivity([older, today, lastWeek, yesterday], now)]).toEqual([
      ['Updated today', [today]],
      ['Updated yesterday', [yesterday]],
      ['Updated last week', [lastWeek]],
      ['Updated in December 2023', [older]],
    ])
  })

  it('orders activity by instant, then name, and does not reorder the source', () => {
    const now = new Date('2026-12-19T10:00:00')
    const a = project('A', '2026-12-14T11:20:00')
    const b = project('B', '2026-12-14T11:20:00')
    const c = project('C', '2026-12-16T11:20:00')
    const older = project('October', '2026-10-11T05:00:00')
    const source = [older, b, a, c]
    expect([...groupProjectsByActivity(source, now)]).toEqual([
      ['Updated this week', [c, a, b]],
      ['Updated in October', [older]],
    ])
    expect(source).toEqual([older, b, a, c])
  })
})
