// Real-SQLite integration tests for selective completed Apple Calendar archival:
// atomic persistence, participant resolution without auto-creating people,
// relationship recompute, exact idempotency, cross-source deduplication
// (Granola & legacy Google Calendar), identity protection, and health parity.

import { beforeEach, describe, expect, it } from 'vitest'
import {
  createInteraction,
  createPerson,
  db,
  getBrainHealth,
  getPerson,
  retrieve,
  setCalendarSettings,
} from '../index'
import {
  APPLE_CALENDAR_SOURCE_NAME,
  APPLE_CALENDAR_SOURCE_SLUG,
  archiveCompletedCalendarEvents,
} from '../domains/calendar/archive'
import { installCalendarSqliteBridge, makeAttendee, makeEvent } from './calendar-archive-harness.mjs'
import { freshDatabase } from './sqlite-harness.mjs'

const NOW = new Date('2026-11-30T12:00:00.000Z')

describe('archiveCompletedCalendarEvents (real SQLite)', () => {
  let sqlite
  let bridgeState

  beforeEach(async () => {
    sqlite = freshDatabase()
    bridgeState = {
      authStatus: 'fullAccess',
      calendars: [
        {
          id: 'cal-work',
          title: 'Work',
          source: 'Google',
          color: '#0b8043',
          isSubscribed: false,
          allowsContentModifications: true,
          calendarType: 'calDav',
        },
      ],
      events: [],
    }
    installCalendarSqliteBridge(sqlite, bridgeState)
    await setCalendarSettings({ enabled: true, selectedCalendarIds: ['cal-work'] })
  })

  it('archives meetings and events atomically with clean body, chunks, participants, provenance, and person recency', async () => {
    const alanaId = await createPerson({ fullName: 'Alana Podrx', primaryEmail: 'alana@picardo.health' })
    const selfId = await createPerson({ fullName: 'Alex MacCaw', primaryEmail: 'alex@picardo.health' })
    sqlite.prepare('UPDATE people SET is_self = 1 WHERE id = ?').run(selfId)

    bridgeState.events = [
      makeEvent({
        id: 'evt-in-person',
        title: '  Clinical Protocol Dinner  ',
        startsAt: Date.parse('2026-11-27T01:00:00.000Z'),
        endsAt: Date.parse('2026-11-27T03:00:00.000Z'),
        location: 'Uchi Austin, 801 S Lamar Blvd',
        notes: [
          '<p>Reviewed <b>Q1 biomarker panels</b> &amp; launch budget.</p>',
          '-::~:~::~:~:~:~::-',
          'Join with Google Meet: https://meet.google.com/abc-defg-hij',
          'Please do not edit this section.',
          '-::~:~::~:~:~:~::-',
        ].join('\n'),
        organizer: makeAttendee('Alana Podrx', 'ALANA@picardo.health'),
        attendees: [
          makeAttendee('Alana Podrx', 'alana@picardo.health'),
          makeAttendee('Alex MacCaw', 'alex@picardo.health', { isCurrentUser: true }),
          makeAttendee('New Investor Guest', 'guest@vc.example.com'),
          makeAttendee('Boardroom West', 'boardroom-west@resource.calendar.google.com', { isPerson: false }),
        ],
      }),
      makeEvent({
        id: 'evt-flight',
        title: 'Flight UA 412 AUS to JFK',
        startsAt: Date.parse('2026-11-25T14:00:00.000Z'),
        endsAt: Date.parse('2026-11-25T18:00:00.000Z'),
        location: 'Austin-Bergstrom International Airport',
      }),
      makeEvent({
        id: 'evt-solo-noise',
        title: 'Focus Time',
        startsAt: Date.parse('2026-11-26T15:00:00.000Z'),
        endsAt: Date.parse('2026-11-26T17:00:00.000Z'),
      }),
    ]

    const result = await archiveCompletedCalendarEvents({ now: NOW })
    expect(result).toMatchObject({
      status: 'archived',
      scanned: 3,
      archived: 2,
      skippedNoise: 1,
      skippedDuplicate: 0,
    })
    expect(result.archivedIds).toHaveLength(2)

    const sourceRow = sqlite.prepare('SELECT id, slug, name FROM sources WHERE slug = ?').get(APPLE_CALENDAR_SOURCE_SLUG)
    expect(sourceRow.slug).toBe(APPLE_CALENDAR_SOURCE_SLUG)
    expect(sourceRow.name).toBe(APPLE_CALENDAR_SOURCE_NAME)

    // Unknown attendee must NOT auto-create a new `people` row
    expect(sqlite.prepare('SELECT COUNT(*) AS cnt FROM people').get().cnt).toBe(2)

    const [flightRow, dinnerRow] = sqlite
      .prepare(
        'SELECT id, kind, title, body_text, duration_seconds, location, original_url, metadata_json FROM interactions ORDER BY occurred_at ASC',
      )
      .all()
    expect(flightRow.kind).toBe('event')
    expect(flightRow.title).toBe('Flight UA 412 AUS to JFK')
    expect(flightRow.location).toBe('Austin-Bergstrom International Airport')
    expect(flightRow.body_text).toBe('Location: Austin-Bergstrom International Airport')
    expect(flightRow.duration_seconds).toBe(14_400)

    expect(dinnerRow.kind).toBe('meeting')
    expect(dinnerRow.title).toBe('Clinical Protocol Dinner')
    expect(dinnerRow.original_url).toBe('https://meet.google.com/abc-defg-hij')
    expect(dinnerRow.body_text).toContain('Reviewed **Q1 biomarker panels** & launch budget.')
    expect(dinnerRow.body_text).toContain('Location: Uchi Austin, 801 S Lamar Blvd')
    expect(dinnerRow.body_text).toContain('Meeting link: https://meet.google.com/abc-defg-hij')
    expect(dinnerRow.body_text).not.toContain('<b>')
    expect(dinnerRow.body_text).not.toContain('Please do not edit this section.')
    expect(JSON.parse(dinnerRow.metadata_json)).toEqual({
      provider: 'apple_calendar',
      calendarId: 'cal-work',
      calendarTitle: 'alex@picardo.health',
      calendarSource: 'alex@picardo.health',
      allDay: false,
      recurring: false,
      location: 'Uchi Austin, 801 S Lamar Blvd',
      meetingUrl: 'https://meet.google.com/abc-defg-hij',
    })

    // Alana deduped to 1 organizer row, self resolved, unknown guest unresolved, room excluded
    const participants = sqlite
      .prepare(
        'SELECT person_id, role, handle, normalized_handle, display_name, source_id FROM interaction_participants WHERE interaction_id = ? ORDER BY role DESC, normalized_handle ASC',
      )
      .all(dinnerRow.id)
    expect(participants).toEqual([
      {
        person_id: alanaId,
        role: 'organizer',
        handle: 'ALANA@picardo.health',
        normalized_handle: 'alana@picardo.health',
        display_name: 'Alana Podrx',
        source_id: sourceRow.id,
      },
      {
        person_id: selfId,
        role: 'attendee',
        handle: 'alex@picardo.health',
        normalized_handle: 'alex@picardo.health',
        display_name: 'Alex MacCaw',
        source_id: sourceRow.id,
      },
      {
        person_id: null,
        role: 'attendee',
        handle: 'guest@vc.example.com',
        normalized_handle: 'guest@vc.example.com',
        display_name: 'New Investor Guest',
        source_id: sourceRow.id,
      },
    ])

    const extRows = sqlite
      .prepare('SELECT external_id FROM external_identities WHERE source_id = ? ORDER BY external_id ASC')
      .all(sourceRow.id)
    expect(extRows.map((r) => r.external_id)).toEqual([
      `evt-flight:${Date.parse('2026-11-25T14:00:00.000Z')}`,
      `evt-in-person:${Date.parse('2026-11-27T01:00:00.000Z')}`,
    ])

    const provRows = sqlite
      .prepare('SELECT provenance_kind, external_identity_id FROM record_provenance WHERE source_id = ?')
      .all(sourceRow.id)
    expect(provRows).toHaveLength(2)
    expect(provRows.every((r) => r.provenance_kind === 'imported' && r.external_identity_id)).toBe(true)

    // Relationship intelligence persisted last_interaction_at for Alana, leaving self's column null
    expect((await getPerson(alanaId))?.lastInteractionAt).toBe('2026-11-27T01:00:00.000Z')
    expect(sqlite.prepare('SELECT last_interaction_at FROM people WHERE id = ?').get(alanaId).last_interaction_at).toBe(
      '2026-11-27T01:00:00.000Z',
    )
    expect(sqlite.prepare('SELECT last_interaction_at FROM people WHERE id = ?').get(selfId).last_interaction_at).toBeNull()

    // Full-text retrieval finds archived meetings and title/location events via content_chunks
    expect((await retrieve('biomarker panels', { mode: 'lexical' })).chunks.some((c) => c.recordId === dinnerRow.id)).toBe(true)
    expect((await retrieve('UA 412', { mode: 'lexical' })).chunks.some((c) => c.recordId === flightRow.id)).toBe(true)

    // Brain health parity: stale (>2d) apple_calendar archive must NOT trigger staleSourceCount
    const health = await getBrainHealth(db, { now: NOW })
    expect(health.staleSourceCount).toBe(0)
    const appleSource = health.sources.find((s) => s.slug === 'apple_calendar')
    expect(appleSource).toMatchObject({ isRecurring: false, count: 2 })
  })

  it('is strictly idempotent on repeated runs and does not resurrect user-archived interactions', async () => {
    bridgeState.events = [
      makeEvent({ id: 'evt-repeat', title: 'Dinner at Lutie', location: '4100 Red River St, Austin TX' }),
    ]

    const first = await archiveCompletedCalendarEvents({ now: NOW })
    expect(first).toMatchObject({ archived: 1, skippedDuplicate: 0 })

    const second = await archiveCompletedCalendarEvents({ now: NOW })
    expect(second).toMatchObject({ archived: 0, skippedDuplicate: 1 })

    sqlite
      .prepare("UPDATE interactions SET archived_at = '2026-11-30T11:00:00.000Z' WHERE id = ?")
      .run(first.archivedIds[0])

    const third = await archiveCompletedCalendarEvents({ now: NOW })
    expect(third).toMatchObject({ archived: 0, skippedDuplicate: 1 })
    expect(sqlite.prepare('SELECT COUNT(*) AS cnt FROM interactions').get().cnt).toBe(1)
  })

  it('deduplicates cross-source against Granola (attendee overlap) and legacy Google Calendar (title & all-day)', async () => {
    const alanaId = await createPerson({ fullName: 'Alana Podrx', primaryEmail: 'alana@picardo.health' })
    const selfId = await createPerson({ fullName: 'Alex MacCaw', primaryEmail: 'alex@picardo.health' })
    sqlite.prepare('UPDATE people SET is_self = 1 WHERE id = ?').run(selfId)

    // 1. Granola meeting at 10:04 UTC with DIFFERENT title, linked via personId only
    await createInteraction(
      { kind: 'meeting', title: 'Granola: Weekly Ops Notes', occurredAt: '2026-11-28T10:04:00.000Z', bodyText: 'Granola notes.' },
      [{ personId: alanaId, role: 'attendee' }],
    )
    // 2. Legacy Google Calendar event at 14:00 UTC with `Calendar:` prefix
    await createInteraction({ kind: 'event', title: 'Calendar: Q4 Board Prep!', occurredAt: '2026-11-28T14:00:00.000Z' })
    // 3. All-day lodging event on 2026-11-24 stored as date-only
    await createInteraction({ kind: 'event', title: 'Stay at Louma Country Hut', occurredAt: '2026-11-24' })
    // 4. Meeting with ONLY self at 18:00 UTC (must NOT cause false overlap at 18:05)
    await createInteraction(
      { kind: 'meeting', title: 'Unrelated Call', occurredAt: '2026-11-28T18:00:00.000Z' },
      [{ personId: selfId, role: 'attendee' }],
    )

    bridgeState.events = [
      makeEvent({
        id: 'evt-granola-dup',
        title: '1:1 with Alana',
        startsAt: Date.parse('2026-11-28T10:00:00.000Z'),
        endsAt: Date.parse('2026-11-28T10:45:00.000Z'),
        attendees: [makeAttendee('Alana Podrx', 'alana@picardo.health')],
      }),
      makeEvent({
        id: 'evt-gcal-dup',
        title: 'q4 board prep',
        startsAt: Date.parse('2026-11-28T14:10:00.000Z'),
        endsAt: Date.parse('2026-11-28T15:00:00.000Z'),
        location: 'Austin HQ',
      }),
      makeEvent({
        id: 'evt-allday-dup',
        title: 'Calendar: Stay at Louma Country Hut',
        startsAt: Date.parse('2026-11-24T00:00:00.000Z'),
        endsAt: Date.parse('2026-11-25T00:00:00.000Z'),
        allDay: true,
      }),
      makeEvent({
        id: 'evt-distinct-later',
        title: 'Lab Partner Debrief',
        startsAt: Date.parse('2026-11-28T12:00:00.000Z'),
        endsAt: Date.parse('2026-11-28T12:30:00.000Z'),
        attendees: [makeAttendee('Alana Podrx', 'alana@picardo.health')],
      }),
      makeEvent({
        id: 'evt-distinct-self-safe',
        title: 'Intro with Maya',
        startsAt: Date.parse('2026-11-28T18:05:00.000Z'),
        endsAt: Date.parse('2026-11-28T18:35:00.000Z'),
        attendees: [
          makeAttendee('Alex MacCaw', 'alex@picardo.health', { isCurrentUser: true }),
          makeAttendee('Maya Chen', 'maya@example.com'),
        ],
      }),
    ]

    const result = await archiveCompletedCalendarEvents({ now: NOW })
    expect(result).toMatchObject({ status: 'archived', scanned: 5, skippedNoise: 0, skippedDuplicate: 3, archived: 2 })

    const archivedTitles = sqlite
      .prepare(
        `SELECT i.title FROM interactions i
         JOIN external_identities ei ON ei.entity_id = i.id
         JOIN sources s ON s.id = ei.source_id
         WHERE s.slug = 'apple_calendar'
         ORDER BY i.occurred_at ASC`,
      )
      .all()
      .map((row) => row.title)
    expect(archivedTitles).toEqual(['Lab Partner Debrief', 'Intro with Maya'])
  })

  it('does not drop a distinct all-day event when a same-day timed meeting shares an attendee', async () => {
    const alanaId = await createPerson({ fullName: 'Alana Podrx', primaryEmail: 'alana@picardo.health' })
    await createInteraction(
      { kind: 'meeting', title: '1:1 with Alana', occurredAt: '2026-11-28T16:00:00.000Z' },
      [{ personId: alanaId, role: 'attendee' }],
    )

    bridgeState.events = [
      makeEvent({
        id: 'evt-nyc-offsite',
        title: 'NYC Offsite',
        startsAt: new Date(2026, 10, 28, 0, 0, 0, 0).getTime(),
        endsAt: new Date(2026, 10, 28, 23, 59, 59, 999).getTime(),
        allDay: true,
        attendees: [makeAttendee('Alana Podrx', 'alana@picardo.health')],
      }),
    ]

    const result = await archiveCompletedCalendarEvents({ now: NOW })
    expect(result).toMatchObject({ status: 'archived', scanned: 1, archived: 1, skippedDuplicate: 0 })
  })

  it('archives a timed meeting that coincides with a date-only event\u2019s UTC midnight', async () => {
    const mayaId = await createPerson({ fullName: 'Maya Lin', primaryEmail: 'maya@example.com' })
    const offsiteId = await createInteraction({
      kind: 'event',
      title: 'Offsite with Maya',
      occurredAt: '2026-11-28',
    })
    await db
      .insertInto('interactionParticipants')
      .values({ id: 'ip-maya', interactionId: offsiteId, personId: mayaId, role: 'attendee' })
      .execute()
    bridgeState.events = [
      makeEvent({
        title: 'Budget review',
        startsAt: Date.parse('2026-11-28T00:00:00.000Z'),
        endsAt: Date.parse('2026-11-28T00:30:00.000Z'),
        attendees: [makeAttendee('Maya Lin', 'maya@example.com')],
      }),
    ]

    expect(await archiveCompletedCalendarEvents({ now: NOW })).toMatchObject({
      archived: 1,
      skippedDuplicate: 0,
    })
  })

  it('does not archive an in-progress all-day event whose EventKit endDate fell back to startsAt', async () => {
    const localMorning = new Date(2026, 10, 30, 8, 0, 0, 0)
    const todayMidnight = new Date(2026, 10, 30, 0, 0, 0, 0).getTime()
    bridgeState.events = [
      makeEvent({
        id: 'evt-allday-today',
        title: 'Austin Offsite',
        startsAt: todayMidnight,
        endsAt: todayMidnight,
        allDay: true,
        location: 'Austin TX',
      }),
    ]

    const result = await archiveCompletedCalendarEvents({ now: localMorning })
    expect(result).toMatchObject({ status: 'archived', scanned: 0, archived: 0 })
  })

  it('keeps disjoint back-to-back meetings with shared attendee and distinct EventKit occurrences with same title', async () => {
    const mayaId = await createPerson({ fullName: 'Maya Chen', primaryEmail: 'maya@example.com' })
    await createInteraction(
      {
        kind: 'meeting',
        title: 'Quick Check-in',
        occurredAt: '2026-11-28T10:00:00.000Z',
        endedAt: '2026-11-28T10:05:00.000Z',
      },
      [{ personId: mayaId, role: 'attendee' }],
    )

    bridgeState.events = [
      makeEvent({
        id: 'evt-back-to-back',
        title: 'Interview with Maya',
        startsAt: Date.parse('2026-11-28T10:10:00.000Z'),
        endsAt: Date.parse('2026-11-28T10:40:00.000Z'),
        attendees: [makeAttendee('Maya Chen', 'maya@example.com')],
      }),
      makeEvent({ id: 'evt-same-title-1', title: 'Customer Demo', startsAt: Date.parse('2026-11-28T14:00:00.000Z'), endsAt: Date.parse('2026-11-28T14:10:00.000Z'), location: 'Austin HQ' }),
      makeEvent({ id: 'evt-same-title-2', title: 'Customer Demo', startsAt: Date.parse('2026-11-28T14:10:00.000Z'), endsAt: Date.parse('2026-11-28T14:25:00.000Z'), location: 'Austin HQ' }),
      makeEvent({ id: 'evt-allday-nil-end', title: 'Flight to NYC', startsAt: new Date(2026, 10, 26, 0, 0, 0, 0).getTime(), endsAt: new Date(2026, 10, 26, 0, 0, 0, 0).getTime(), allDay: true, location: 'AUS -> JFK' }),
    ]

    const first = await archiveCompletedCalendarEvents({ now: NOW })
    expect(first).toMatchObject({ status: 'archived', scanned: 4, archived: 4, skippedDuplicate: 0 })

    const flightRow = sqlite.prepare("SELECT duration_seconds FROM interactions WHERE title = 'Flight to NYC'").get()
    expect(flightRow.duration_seconds).toBeGreaterThan(80_000)

    bridgeState.events.push(
      makeEvent({ id: 'evt-same-title-3', title: 'Customer Demo', startsAt: Date.parse('2026-11-28T14:20:00.000Z'), endsAt: Date.parse('2026-11-28T14:35:00.000Z'), location: 'Austin HQ' }),
    )
    const second = await archiveCompletedCalendarEvents({ now: NOW })
    expect(second).toMatchObject({ status: 'archived', scanned: 5, archived: 1, skippedDuplicate: 4 })
  })

  it('rejects stale brain writes when expectedIdentity no longer matches the active brain', async () => {
    bridgeState.events = [
      makeEvent({ id: 'evt-stale-brain', title: 'Dinner at Suerte', location: '1800 E 6th St, Austin TX' }),
    ]

    await expect(
      archiveCompletedCalendarEvents({
        now: NOW,
        expectedIdentity: { databasePath: '/test/other-brain.sqlite', generation: 99 },
      }),
    ).rejects.toMatchObject({ kind: 'stale' })

    expect(sqlite.prepare('SELECT COUNT(*) AS cnt FROM interactions').get().cnt).toBe(0)
  })

  describe('copies of one invite on several calendars', () => {
    const attendees = [makeAttendee('Maya Lin', 'maya@example.com')]
    const work = makeEvent({ id: 'evt-work', title: 'Board Meeting', attendees })
    const home = makeEvent({ ...work, id: 'evt-home', calendarId: 'cal-home' })
    const stored = () =>
      db.selectFrom('interactions').select(['id', 'title']).where('kind', '=', 'meeting').execute()

    it('does not archive the other calendar\u2019s copy after the selection changes', async () => {
      bridgeState.events = [work]
      expect((await archiveCompletedCalendarEvents({ now: NOW })).archived).toBe(1)

      await setCalendarSettings({ enabled: true, selectedCalendarIds: ['cal-home'] })
      bridgeState.events = [home]
      const second = await archiveCompletedCalendarEvents({ now: NOW })
      expect(second).toMatchObject({ archived: 0, skippedDuplicate: 1 })
      expect(await stored()).toHaveLength(1)
    })

    it('does not bring back a meeting the user archived', async () => {
      bridgeState.events = [work]
      const { archivedIds } = await archiveCompletedCalendarEvents({ now: NOW })
      sqlite
        .prepare("UPDATE interactions SET archived_at = '2026-11-29T00:00:00Z' WHERE id = ?")
        .run(archivedIds[0])

      bridgeState.events = [home]
      expect((await archiveCompletedCalendarEvents({ now: NOW })).archived).toBe(0)
    })

    it('still archives distinct meetings: same calendar, another title, or another time', async () => {
      bridgeState.events = [work]
      await archiveCompletedCalendarEvents({ now: NOW })

      const hour = 3_600_000
      bridgeState.events = [
        makeEvent({ ...work, id: 'evt-same-calendar' }),
        makeEvent({ ...home, id: 'evt-other-title', title: 'Budget Meeting' }),
        makeEvent({ ...home, id: 'evt-longer', endsAt: home.endsAt + hour }),
        makeEvent({ ...home, id: 'evt-later', startsAt: home.startsAt + hour, endsAt: home.endsAt + hour }),
      ]
      expect((await archiveCompletedCalendarEvents({ now: NOW })).archived).toBe(4)
    })
  })

  it('archives an event whose long notes split at an emoji', async () => {
    bridgeState.events = [makeEvent({ notes: `${'a'.repeat(985)}${'😀'.repeat(20)}`, location: 'HQ' })]
    await archiveCompletedCalendarEvents({ now: NOW })
    const chunks = await db.selectFrom('contentChunks').select('text').execute()
    expect(chunks.length).toBeGreaterThan(1)
    // The harness stores a lone surrogate as U+FFFD; the app's IPC rejects the write.
    expect(JSON.stringify(chunks)).not.toContain('\ufffd')
  })

  it('archives the remaining events when one fails, then reports the failure', async () => {
    const attendees = [makeAttendee('Maya Lin', 'maya@example.com')]
    const hour = 3_600_000
    const base = makeEvent({ attendees })
    bridgeState.events = ['First', 'Broken', 'Third'].map((title, index) =>
      makeEvent({
        ...base,
        id: `evt-${title}`,
        title,
        startsAt: base.startsAt + index * hour,
        endsAt: base.endsAt + index * hour,
      }),
    )
    sqlite.exec(`CREATE TRIGGER reject_broken BEFORE INSERT ON interactions
      WHEN new.title = 'Broken' BEGIN SELECT RAISE(ABORT, 'bad event'); END`)

    const archived = []
    await expect(
      archiveCompletedCalendarEvents({ now: NOW, onEventArchived: (id) => archived.push(id) }),
    ).rejects.toThrow('bad event')
    expect(archived).toHaveLength(2)
    const rows = await db.selectFrom('interactions').select('title').orderBy('occurredAt').execute()
    expect(rows.map((row) => row.title)).toEqual(['First', 'Third'])
  })
})
