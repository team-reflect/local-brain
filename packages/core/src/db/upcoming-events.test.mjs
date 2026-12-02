// Real-SQLite integration tests for listUpcomingEvents:
// horizon filtering, kind selection, timezone-aware ordering, all-day handling,
// includeEarlierToday behavior, and deduplication across overlapping calendar rows.

import { beforeEach, describe, expect, it } from 'vitest'
import {
  archiveInteraction,
  createInteraction,
  createPerson,
  createProject,
  db,
  execute,
  listUpcomingEvents,
  localDateString,
  newId,
} from '@local-brain/core'
import { freshDatabase, installSqliteBridge } from './sqlite-harness.mjs'

const AS_OF = '2026-11-30T12:00:00.000Z'

describe('listUpcomingEvents (real SQLite)', () => {
  beforeEach(() => {
    installSqliteBridge(freshDatabase())
  })

  it('returns upcoming non-archived events within the horizon with projects and participants', async () => {
    const projectId = await createProject({ name: 'House Remodel' })
    const personId = await createPerson({ fullName: 'Elena Vance' })

    await createInteraction({
      kind: 'event',
      title: 'Past event',
      occurredAt: '2026-11-29T10:00:00.000Z',
    })
    await createInteraction({
      kind: 'email',
      title: 'Future non-event email',
      occurredAt: '2026-12-02T10:00:00.000Z',
    })
    const archivedId = await createInteraction({
      kind: 'event',
      title: 'Cancelled archived event',
      occurredAt: '2026-12-02T11:00:00.000Z',
    })
    await archiveInteraction(archivedId)

    const eventDay2 = await createInteraction(
      {
        kind: 'event',
        title: 'Cabinet Walkthrough',
        summary: 'Review walnut samples.',
        occurredAt: '2026-12-02T15:00:00.000Z',
        location: 'Austin Studio',
        metadataJson: JSON.stringify({ channel: 'Google Calendar' }),
      },
      [{ personId }, { displayName: 'Contractor Sam' }],
    )
    const eventDay1 = await createInteraction({
      kind: 'event',
      title: 'Dentist Checkup',
      occurredAt: '2026-12-01T09:30:00.000Z',
    })
    const eventDay12 = await createInteraction({
      kind: 'event',
      title: 'Flight to NYC',
      occurredAt: '2026-12-12T08:00:00.000Z',
    })

    await db
      .insertInto('projectInteractions')
      .values({ id: newId(), projectId, interactionId: eventDay2 })
      .execute()
    await db
      .insertInto('interactionEventDetails')
      .values({
        interactionId: eventDay1,
        subtype: 'appointment',
        isAllDay: 0,
        providerName: 'Apple Calendar',
        venueName: 'Downtown Dental',
      })
      .execute()

    const week = await listUpcomingEvents({ days: 7, asOf: AS_OF })
    expect(week.map((event) => event.id)).toEqual([eventDay1, eventDay2])
    expect(week[0]).toMatchObject({
      title: 'Dentist Checkup',
      channel: 'Apple Calendar',
      subtype: 'appointment',
      venueName: 'Downtown Dental',
      isAllDay: false,
    })
    expect(week[1]).toMatchObject({
      title: 'Cabinet Walkthrough',
      channel: 'Google Calendar',
      projects: [{ id: projectId, name: 'House Remodel' }],
      people: [
        { id: personId, name: 'Elena Vance' },
        { id: null, name: 'Contractor Sam' },
      ],
    })

    const twoWeeks = await listUpcomingEvents({ days: 14, asOf: AS_OF })
    expect(twoWeeks.map((event) => event.id)).toEqual([eventDay1, eventDay2, eventDay12])
  })

  it('includes upcoming meetings alongside events while excluding other kinds and archived rows', async () => {
    const eventId = await createInteraction({
      kind: 'event',
      title: 'Dentist Visit',
      occurredAt: '2026-12-01T14:00:00.000Z',
    })
    const meetingId = await createInteraction({
      kind: 'meeting',
      title: 'Picardo Weekly Sync',
      occurredAt: '2026-12-01T16:00:00.000Z',
      location: 'Google Meet',
    })
    const archivedMeetingId = await createInteraction({
      kind: 'meeting',
      title: 'Cancelled Sync',
      occurredAt: '2026-12-01T17:00:00.000Z',
    })
    await archiveInteraction(archivedMeetingId)

    await createInteraction({
      kind: 'email',
      title: 'Scheduled email',
      occurredAt: '2026-12-01T15:00:00.000Z',
    })
    await createInteraction({
      kind: 'call',
      title: 'Scheduled call',
      occurredAt: '2026-12-01T15:30:00.000Z',
    })
    await createInteraction({
      kind: 'note',
      title: 'Future note',
      occurredAt: '2026-12-01T15:45:00.000Z',
    })

    const upcoming = await listUpcomingEvents({ days: 7, asOf: AS_OF })
    expect(upcoming.map((item) => ({ id: item.id, kind: item.kind }))).toEqual([
      { id: eventId, kind: 'event' },
      { id: meetingId, kind: 'meeting' },
    ])
  })

  it('includes local negative-offset timestamps in the next few hours of a UTC asOf', async () => {
    const asOfUtc = '2026-11-30T18:38:00.000Z'
    // 12:00-06:00 == 18:00Z (already past)
    await createInteraction({
      kind: 'meeting',
      title: 'Already started lunch',
      occurredAt: '2026-11-30T12:00:00-06:00',
    })
    // 14:30-06:00 == 20:30Z (upcoming, even though "14:30" < "18:38" lexicographically)
    const afternoonMeeting = await createInteraction({
      kind: 'meeting',
      title: 'Picardo Architecture Review',
      occurredAt: '2026-11-30T14:30:00-06:00',
    })
    // 17:00-06:00 == 23:00Z (upcoming)
    const eveningEvent = await createInteraction({
      kind: 'event',
      title: 'Dinner Reservation',
      occurredAt: '2026-11-30T17:00:00-06:00',
    })

    const upcoming = await listUpcomingEvents({ days: 7, asOf: asOfUtc })
    expect(upcoming.map((item) => item.id)).toEqual([afternoonMeeting, eveningEvent])
  })

  it('sorts mixed timezone offsets chronologically and applies limit after sorting', async () => {
    const asOfUtc = '2026-11-30T12:00:00.000Z'
    // True instants:
    // 1) 2026-12-01T15:00:00+01:00 == 14:00Z (earliest, despite "15:00" > "14:30" and "09:30")
    // 2) 2026-12-01T14:30:00.000Z  == 14:30Z (second)
    // 3) 2026-12-01T09:30:00-06:00 == 15:30Z (third, despite "09:30" < "14:30" lexicographically)
    const earliestPlusOne = await createInteraction({
      kind: 'meeting',
      title: 'Paris Partner Call',
      occurredAt: '2026-12-01T15:00:00+01:00',
    })
    const middleUtc = await createInteraction({
      kind: 'event',
      title: 'UTC Release Window',
      occurredAt: '2026-12-01T14:30:00.000Z',
    })
    const latestMinusSix = await createInteraction({
      kind: 'meeting',
      title: 'Austin Standup',
      occurredAt: '2026-12-01T09:30:00-06:00',
    })

    const all = await listUpcomingEvents({ days: 7, asOf: asOfUtc })
    expect(all.map((item) => item.id)).toEqual([earliestPlusOne, middleUtc, latestMinusSix])

    const limited = await listUpcomingEvents({ days: 7, asOf: asOfUtc, limit: 2 })
    expect(limited.map((item) => item.id)).toEqual([earliestPlusOne, middleUtc])
  })

  it('includes date-only all-day events for today and within horizon while excluding yesterday', async () => {
    const asOfMs = Date.parse(AS_OF)
    const todayDate = localDateString(new Date(asOfMs))
    const yesterdayDate = localDateString(new Date(asOfMs - 86_400_000))
    const beyondHorizonDate = localDateString(new Date(asOfMs + 8 * 86_400_000))

    await createInteraction({
      kind: 'event',
      title: 'Yesterday Holiday',
      occurredAt: yesterdayDate,
    })
    const todayAllDay = await createInteraction({
      kind: 'event',
      title: 'Today Offsite',
      occurredAt: todayDate,
    })
    const todayTimed = await createInteraction({
      kind: 'meeting',
      title: 'Afternoon Sync',
      occurredAt: '2026-11-30T15:00:00.000Z',
    })
    await createInteraction({
      kind: 'event',
      title: 'Next Week Offsite',
      occurredAt: beyondHorizonDate,
    })

    const upcoming = await listUpcomingEvents({ days: 7, asOf: AS_OF })
    expect(upcoming.map((item) => item.id)).toEqual([todayAllDay, todayTimed])
    expect(upcoming[0]).toMatchObject({
      id: todayAllDay,
      occurredAt: todayDate,
      isAllDay: true,
    })
  })

  it('deduplicates overlapping calendar rows across prefixes and offsets, keeping the richer row', async () => {
    const asOfUtc = '2026-11-30T18:00:00.000Z'
    const bareDuplicate = await createInteraction({
      kind: 'event',
      title: 'Calendar:   AUS-LHR, British Airways BA190',
      occurredAt: '2026-12-02T12:55:00-06:00', // 18:55Z
    })
    const richWinner = await createInteraction({
      kind: 'meeting',
      title: 'AUS-LHR, British Airways BA190',
      occurredAt: '2026-12-02T18:55:30Z', // same UTC minute 18:55Z
      location: 'AUS Terminal 1',
      summary: 'Direct flight to London Heathrow',
    })
    const distinctSameDay = await createInteraction({
      kind: 'event',
      title: 'Dinner at Dishoom',
      occurredAt: '2026-12-02T20:00:00Z',
    })

    await execute(
      db
        .updateTable('interactions')
        .set({ updatedAt: '2026-11-01T10:00:00.000Z' })
        .where('id', '=', bareDuplicate),
    )
    await execute(
      db
        .updateTable('interactions')
        .set({ updatedAt: '2026-11-28T10:00:00.000Z' })
        .where('id', '=', richWinner),
    )
    await db
      .insertInto('interactionEventDetails')
      .values({
        interactionId: richWinner,
        subtype: 'flight',
        isAllDay: 0,
        providerName: 'Google Calendar',
      })
      .execute()

    // Also verify equal-richness tie-break prefers the cleaner non-prefixed title.
    const prefixedTie = await createInteraction({
      kind: 'meeting',
      title: 'Calendar: Product Review',
      occurredAt: '2026-12-03T16:00:00.000Z',
    })
    const cleanTie = await createInteraction({
      kind: 'meeting',
      title: 'Product Review',
      occurredAt: '2026-12-03T10:00:00-06:00',
    })
    await execute(
      db
        .updateTable('interactions')
        .set({ updatedAt: '2026-11-29T10:00:00.000Z' })
        .where('id', '=', prefixedTie),
    )
    await execute(
      db
        .updateTable('interactions')
        .set({ updatedAt: '2026-11-20T10:00:00.000Z' })
        .where('id', '=', cleanTie),
    )

    const upcoming = await listUpcomingEvents({ days: 7, asOf: asOfUtc })
    expect(upcoming.map((item) => item.id)).toEqual([richWinner, distinctSameDay, cleanTie])
    expect(upcoming[0]).toMatchObject({
      id: richWinner,
      title: 'AUS-LHR, British Airways BA190',
      location: 'AUS Terminal 1',
      summary: 'Direct flight to London Heathrow',
      subtype: 'flight',
    })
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

  it('bounds days: 1 with includeEarlierToday: true strictly to the current local calendar day', async () => {
    // Construct local-time anchors so the test is deterministic in every timezone.
    const refDate = new Date(2026, 11, 1, 13, 30, 0, 0) // Dec 1, 1:30 PM local
    const yesterdayEnd = new Date(2026, 10, 30, 23, 59, 59, 999) // Nov 30, 11:59:59.999 PM local
    const todayMorning = new Date(2026, 11, 1, 9, 0, 0, 0) // Dec 1, 9:00 AM local
    const todayOngoing = new Date(2026, 11, 1, 13, 0, 0, 0) // Dec 1, 1:00 PM local
    const todayOngoingEnd = new Date(2026, 11, 1, 14, 0, 0, 0) // Dec 1, 2:00 PM local
    const todayAfternoon = new Date(2026, 11, 1, 16, 0, 0, 0) // Dec 1, 4:00 PM local
    const todayEnd = new Date(2026, 11, 1, 23, 59, 59, 999) // Dec 1, 11:59:59.999 PM local
    const tomorrowMidnight = new Date(2026, 11, 2, 0, 0, 0, 0) // Dec 2, 12:00:00.000 AM local
    const tomorrowMorning = new Date(2026, 11, 2, 10, 0, 0, 0) // Dec 2, 10:00 AM local

    await createInteraction({
      kind: 'event',
      title: 'Yesterday all-day',
      occurredAt: '2026-11-30',
    })
    await createInteraction({
      kind: 'event',
      title: 'Yesterday last millisecond',
      occurredAt: yesterdayEnd.toISOString(),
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
      kind: 'meeting',
      title: 'Design review',
      occurredAt: todayOngoing.toISOString(),
      endedAt: todayOngoingEnd.toISOString(),
    })
    const afternoonId = await createInteraction({
      kind: 'event',
      title: 'Dentist',
      occurredAt: todayAfternoon.toISOString(),
    })
    const todayEndId = await createInteraction({
      kind: 'event',
      title: 'Late deadline',
      occurredAt: todayEnd.toISOString(),
    })
    const tomorrowDateOnlyId = await createInteraction({
      kind: 'event',
      title: 'Tomorrow all-day',
      occurredAt: '2026-12-02',
    })
    const tomorrowMidnightId = await createInteraction({
      kind: 'event',
      title: 'Tomorrow midnight release',
      occurredAt: tomorrowMidnight.toISOString(),
    })
    const tomorrowMorningId = await createInteraction({
      kind: 'event',
      title: 'Tomorrow flight',
      occurredAt: tomorrowMorning.toISOString(),
    })

    const todayOnly = await listUpcomingEvents({
      days: 1,
      asOf: refDate.toISOString(),
      includeEarlierToday: true,
    })
    expect(todayOnly.map((e) => e.id)).toEqual([
      todayAllDay,
      morningId,
      ongoingId,
      afternoonId,
      todayEndId,
    ])

    // Without includeEarlierToday, days: 1 preserves the rolling [asOf, asOf + 24h] window.
    const rolling24h = await listUpcomingEvents({
      days: 1,
      asOf: refDate.toISOString(),
    })
    expect(rolling24h.map((e) => e.id)).toEqual([
      todayAllDay,
      afternoonId,
      todayEndId,
      tomorrowDateOnlyId,
      tomorrowMidnightId,
      tomorrowMorningId,
    ])
  })
})
