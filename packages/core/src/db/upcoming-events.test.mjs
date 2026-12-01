// Real-SQLite tests for listUpcomingEvents includeEarlierToday behavior.

import { beforeEach, describe, expect, it } from 'vitest'
import { createInteraction, listUpcomingEvents } from '@local-brain/core'
import { freshDatabase, installSqliteBridge } from './sqlite-harness.mjs'

describe('listUpcomingEvents includeEarlierToday (real SQLite)', () => {
  beforeEach(() => {
    installSqliteBridge(freshDatabase())
  })

  it('includes earlier-today events and today date-only all-day rows while excluding yesterday', async () => {
    // Construct local-time anchors so the test is deterministic in every timezone.
    const refDate = new Date(2026, 11, 1, 13, 30, 0, 0) // Dec 1, 1:30 PM local
    const yesterdayLate = new Date(2026, 10, 30, 23, 30, 0, 0) // Nov 30, 11:30 PM local
    const todayMorning = new Date(2026, 11, 1, 9, 0, 0, 0) // Dec 1, 9:00 AM local
    const todayOngoing = new Date(2026, 11, 1, 13, 0, 0, 0) // Dec 1, 1:00 PM local
    const todayOngoingEnd = new Date(2026, 11, 1, 14, 0, 0, 0) // Dec 1, 2:00 PM local
    const todayAfternoon = new Date(2026, 11, 1, 16, 0, 0, 0) // Dec 1, 4:00 PM local
    const tomorrowMorning = new Date(2026, 11, 2, 10, 0, 0, 0) // Dec 2, 10:00 AM local

    await createInteraction({
      kind: 'event',
      title: 'Yesterday all-day',
      occurredAt: '2026-11-30',
    })
    await createInteraction({
      kind: 'event',
      title: 'Yesterday late dinner',
      occurredAt: yesterdayLate.toISOString(),
    })
    const todayAllDay = await createInteraction({
      kind: 'event',
      title: 'Board offsite',
      occurredAt: '2026-12-01',
    })
    const morningId = await createInteraction({
      kind: 'event',
      title: 'Morning standup',
      occurredAt: todayMorning.toISOString(),
    })
    const ongoingId = await createInteraction({
      kind: 'event',
      title: 'Design review',
      occurredAt: todayOngoing.toISOString(),
      endedAt: todayOngoingEnd.toISOString(),
    })
    const afternoonId = await createInteraction({
      kind: 'event',
      title: 'Dentist',
      occurredAt: todayAfternoon.toISOString(),
    })
    const tomorrowId = await createInteraction({
      kind: 'event',
      title: 'Flight',
      occurredAt: tomorrowMorning.toISOString(),
    })

    const defaultUpcoming = await listUpcomingEvents({
      days: 7,
      asOf: refDate.toISOString(),
    })
    expect(defaultUpcoming.map((e) => e.id)).toEqual([todayAllDay, afternoonId, tomorrowId])

    const fullDayUpcoming = await listUpcomingEvents({
      days: 7,
      asOf: refDate.toISOString(),
      includeEarlierToday: true,
    })
    expect(fullDayUpcoming.map((e) => e.id)).toEqual([
      todayAllDay,
      morningId,
      ongoingId,
      afternoonId,
      tomorrowId,
    ])
  })
})
