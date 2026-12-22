import { describe, expect, it } from 'vitest'
import type { BrainHealthSource } from '@local-brain/core'
import { partitionSourceLanes } from './brain-health'

function source(slug: string, daysStale: number | null, isRecurring = true): BrainHealthSource {
  return { slug, name: slug, count: 1, latestAt: null, daysStale, isRecurring }
}

const sources = [
  source('notes', null, false),
  source('gmail', 0),
  source('apple_calendar', null, false),
  source('granola', 90),
]
const slugs = (lanes: readonly BrainHealthSource[]): string[] => lanes.map(({ slug }) => slug)

describe('partitionSourceLanes', () => {
  it('folds the archived Apple Calendar source into the live lane', () => {
    const lanes = partitionSourceLanes({ sources, liveCalendarEnabled: true })
    expect(lanes.showLiveCalendar).toBe(true)
    expect(lanes.archivedCalendar?.slug).toBe('apple_calendar')
    expect(slugs(lanes.visible)).toEqual(['granola', 'gmail', 'notes'])
    expect(slugs(lanes.stale)).toEqual(['granola'])
    expect(slugs(lanes.nonStale)).toEqual(['gmail', 'notes'])
  })

  it('lists Apple Calendar as an ordinary source when live access is off', () => {
    const lanes = partitionSourceLanes({ sources, liveCalendarEnabled: false })
    expect(lanes.showLiveCalendar).toBe(false)
    expect(lanes.archivedCalendar).toBeUndefined()
    expect(slugs(lanes.nonStale)).toEqual(['gmail', 'apple_calendar', 'notes'])
  })
})
