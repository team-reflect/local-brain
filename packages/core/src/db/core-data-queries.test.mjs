// Real-SQLite integration tests for UI/UX overhaul core data layer queries:
// - future-event filtering in listInteractions / listRecentInteractions / getDailyBrief
// - accurate past person lastSeenAt / lastInteractionAt + listPeople sorting
// - listUpcomingEvents horizon, ordering, and linked projects/people
// - listProjectSummaries counts, momentum, nextDueTask, and topPeople
// - listTasks projectName join
// - search snippet sanitization and getRecordPreview

import { beforeEach, describe, expect, it } from 'vitest'
import {
  archiveInteraction,
  archiveProject,
  archiveTask,
  createDocument,
  createInteraction,
  createPerson,
  createProject,
  createTask,
  db,
  execute,
  getDailyBrief,
  getPerson,
  getRecordPreview,
  globalSearch,
  ingestDocument,
  listInteractions,
  listPeople,
  listProjectSummaries,
  listRecentInteractions,
  listTasks,
  listUpcomingEvents,
  localDateString,
  newId,
  recomputeRelationshipIntelligence,
  retrieve,
} from '@local-brain/core'
import { freshDatabase, installSqliteBridge } from './sqlite-harness.mjs'

const AS_OF = '2026-11-30T12:00:00.000Z'

describe('core data layer queries (real SQLite)', () => {
  beforeEach(() => {
    installSqliteBridge(freshDatabase())
  })

  describe('interactions timeframe & future-event isolation', () => {
    it('excludes future recurring events from past/recent interactions and daily brief', async () => {
      const pastOlder = await createInteraction({
        kind: 'email',
        title: 'Past email',
        occurredAt: '2026-11-20T10:00:00.000Z',
      })
      const pastRecent = await createInteraction({
        kind: 'meeting',
        title: 'Yesterday sync',
        occurredAt: '2026-11-29T15:00:00.000Z',
      })
      const futureEvent = await createInteraction({
        kind: 'event',
        title: '2027 Annual Board Meeting',
        occurredAt: '2027-06-15T14:00:00.000Z',
      })
      const soonEvent = await createInteraction({
        kind: 'event',
        title: 'Tomorrow dentist',
        occurredAt: '2026-12-01T09:00:00.000Z',
      })

      const recent = await listRecentInteractions({ asOf: AS_OF })
      expect(recent.map((item) => item.id)).toEqual([pastRecent, pastOlder])
      expect(recent.map((item) => item.id)).not.toContain(futureEvent)
      expect(recent.map((item) => item.id)).not.toContain(soonEvent)

      const upcoming = await listInteractions({ timeframe: 'upcoming', asOf: AS_OF })
      expect(upcoming.map((item) => item.id)).toEqual([soonEvent, futureEvent])

      const all = await listInteractions()
      expect(all.map((item) => item.id)).toEqual([futureEvent, soonEvent, pastRecent, pastOlder])

      const bounded = await listInteractions({
        after: '2026-11-25T00:00:00.000Z',
        before: '2026-12-05T00:00:00.000Z',
      })
      expect(bounded.map((item) => item.id)).toEqual([soonEvent, pastRecent])

      const brief = await getDailyBrief({ now: new Date(AS_OF) })
      expect(brief.recentInteractions.map((item) => item.id)).toEqual([pastRecent, pastOlder])
    })
  })

  describe('person lastSeenAt & listPeople sorting', () => {
    it('ignores future events in person lastSeenAt / lastInteractionAt and recompute', async () => {
      const bothId = await createPerson({ fullName: 'Ada Lovelace' })
      const futureOnlyId = await createPerson({ fullName: 'Grace Hopper' })
      const storedFutureId = await createPerson({ fullName: 'Stored Future' })
      const storedPastId = await createPerson({ fullName: 'Stored Past' })

      await createInteraction(
        { kind: 'meeting', title: 'Past catchup', occurredAt: '2026-11-10T10:00:00.000Z' },
        [{ personId: bothId }],
      )
      await createInteraction(
        { kind: 'event', title: '2027 Summit', occurredAt: '2027-08-01T10:00:00.000Z' },
        [{ personId: bothId }, { personId: futureOnlyId }],
      )

      // Simulate legacy stored future vs past timestamps on rows with no interactions.
      await execute(
        db
          .updateTable('people')
          .set({ lastInteractionAt: '2027-09-01T00:00:00.000Z' })
          .where('id', '=', storedFutureId),
      )
      await execute(
        db
          .updateTable('people')
          .set({ lastInteractionAt: '2026-10-05T00:00:00.000Z' })
          .where('id', '=', storedPastId),
      )

      await recomputeRelationshipIntelligence(bothId, { asOf: AS_OF })
      await recomputeRelationshipIntelligence(futureOnlyId, { asOf: AS_OF })

      const both = await getPerson(bothId, { asOf: AS_OF })
      expect(both?.lastInteractionAt).toBe('2026-11-10T10:00:00.000Z')
      expect(both?.lastSeenAt).toBe('2026-11-10T10:00:00.000Z')

      const futureOnly = await getPerson(futureOnlyId, { asOf: AS_OF })
      expect(futureOnly?.lastInteractionAt).toBeNull()
      expect(futureOnly?.lastSeenAt).toBeNull()

      const storedFuture = await getPerson(storedFutureId, { asOf: AS_OF })
      expect(storedFuture?.lastInteractionAt).toBeNull()
      expect(storedFuture?.lastSeenAt).toBeNull()

      const storedPast = await getPerson(storedPastId, { asOf: AS_OF })
      expect(storedPast?.lastInteractionAt).toBe('2026-10-05T00:00:00.000Z')
      expect(storedPast?.lastSeenAt).toBe('2026-10-05T00:00:00.000Z')

      const listed = await listPeople({ asOf: AS_OF })
      const byId = new Map(listed.map((person) => [person.id, person]))
      expect(byId.get(bothId)?.lastSeenAt).toBe('2026-11-10T10:00:00.000Z')
      expect(byId.get(futureOnlyId)?.lastSeenAt).toBeNull()
      expect(byId.get(storedFutureId)?.lastSeenAt).toBeNull()
      expect(byId.get(storedPastId)?.lastSeenAt).toBe('2026-10-05T00:00:00.000Z')
    })

    it('sorts people by strength, recent, and name with nulls last', async () => {
      const strongId = await createPerson({ fullName: 'Zara Strong' })
      const recentId = await createPerson({ fullName: 'Maya Recent' })
      const quietId = await createPerson({ fullName: 'Aaron Quiet' })

      // Give Zara 5 past interactions -> high strength, last seen Nov 20.
      for (const day of ['10', '12', '14', '16', '20']) {
        await createInteraction(
          { kind: 'meeting', title: `Sync ${day}`, occurredAt: `2026-11-${day}T10:00:00.000Z` },
          [{ personId: strongId }],
        )
      }
      // Give Maya 1 very recent interaction -> lower strength than Zara, newer lastSeenAt (Nov 29).
      await createInteraction(
        { kind: 'call', title: 'Quick call', occurredAt: '2026-11-29T10:00:00.000Z' },
        [{ personId: recentId }],
      )

      const byStrength = await listPeople({ sort: 'strength', asOf: AS_OF })
      expect(byStrength.map((p) => p.id)).toEqual([strongId, recentId, quietId])

      const byRecent = await listPeople({ sort: 'recent', asOf: AS_OF })
      expect(byRecent.map((p) => p.id)).toEqual([recentId, strongId, quietId])

      const byName = await listPeople({ sort: 'name', asOf: AS_OF })
      expect(byName.map((p) => p.id)).toEqual([quietId, recentId, strongId])
    })
  })

  describe('listUpcomingEvents', () => {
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
  })

  describe('listProjectSummaries', () => {
    it('computes task counts, recent past interactions, lastActivityAt, nextDueTask, and topPeople', async () => {
      const alphaId = await createProject({ name: 'Alpha Launch', status: 'active' })
      const betaId = await createProject({ name: 'Beta Research', status: 'active' })

      const tOpenSoon = await createTask({
        title: 'Finalize deck',
        projectId: alphaId,
        status: 'open',
        dueAt: '2026-12-03',
      })
      await createTask({
        title: 'Build prototype',
        projectId: alphaId,
        status: 'in_progress',
        dueAt: '2026-12-10',
      })
      await createTask({
        title: 'Wait on legal',
        projectId: alphaId,
        status: 'waiting',
      })
      await createTask({
        title: 'Shipped kickoff',
        projectId: alphaId,
        status: 'done',
        dueAt: '2026-11-01',
      })
      const archivedTaskId = await createTask({
        title: 'Archived noise',
        projectId: alphaId,
        status: 'open',
        dueAt: '2026-12-01',
      })
      await archiveTask(archivedTaskId)

      // Beta has only undated active tasks -> newest active task becomes nextDueTask.
      const olderUndated = await createTask({ title: 'Older undated', projectId: betaId, status: 'open' })
      const newestUndated = await createTask({ title: 'Newest undated', projectId: betaId, status: 'open' })
      await execute(
        db
          .updateTable('tasks')
          .set({ createdAt: '2026-11-20T10:00:00.000Z', updatedAt: '2026-11-20T10:00:00.000Z' })
          .where('id', '=', olderUndated),
      )
      await execute(
        db
          .updateTable('tasks')
          .set({ createdAt: '2026-11-28T10:00:00.000Z', updatedAt: '2026-11-28T10:00:00.000Z' })
          .where('id', '=', newestUndated),
      )

      // Link interactions to Alpha: 1 within 14d, 1 older than 14d, 1 in the future (2027).
      const recentInt = await createInteraction({
        kind: 'meeting',
        title: 'Recent Alpha sync',
        occurredAt: '2026-11-25T16:00:00.000Z',
      })
      const oldInt = await createInteraction({
        kind: 'meeting',
        title: 'Old Alpha sync',
        occurredAt: '2026-10-01T16:00:00.000Z',
      })
      const futureInt = await createInteraction({
        kind: 'event',
        title: 'Future Alpha gala',
        occurredAt: '2027-03-01T16:00:00.000Z',
      })
      for (const interactionId of [recentInt, oldInt, futureInt]) {
        await db
          .insertInto('projectInteractions')
          .values({ id: newId(), projectId: alphaId, interactionId })
          .execute()
      }

      // Link 5 people to Alpha -> topPeople capped at 4.
      for (const name of ['Person A', 'Person B', 'Person C', 'Person D', 'Person E']) {
        const pid = await createPerson({ fullName: name })
        await db
          .insertInto('projectPeople')
          .values({ id: newId(), projectId: alphaId, personId: pid })
          .execute()
      }

      const summaries = await listProjectSummaries({ asOf: AS_OF })
      const alpha = summaries.find((item) => item.id === alphaId)
      const beta = summaries.find((item) => item.id === betaId)

      expect(alpha).toMatchObject({
        openTaskCount: 2,
        waitingTaskCount: 1,
        doneTaskCount: 1,
        recentInteractionCount: 1,
        lastActivityAt: '2026-11-25T16:00:00.000Z',
        nextDueTask: {
          id: tOpenSoon,
          title: 'Finalize deck',
          dueAt: '2026-12-03',
          status: 'open',
        },
      })
      expect(alpha?.topPeople).toHaveLength(4)

      expect(beta).toMatchObject({
        openTaskCount: 2,
        waitingTaskCount: 0,
        doneTaskCount: 0,
        recentInteractionCount: 0,
        lastActivityAt: beta?.updatedAt,
        nextDueTask: {
          id: newestUndated,
          title: 'Newest undated',
          dueAt: null,
          status: 'open',
        },
      })
    })
  })

  describe('listTasks projectName join', () => {
    it('populates projectName for active projects and null for unlinked or archived projects', async () => {
      const activeProjectId = await createProject({ name: 'Picardo' })
      const archivedProjectId = await createProject({ name: 'Old Initiative' })
      await archiveProject(archivedProjectId)

      const linkedId = await createTask({ title: 'Ship API', projectId: activeProjectId })
      const orphanId = await createTask({ title: 'Buy groceries' })
      const archivedLinkId = await createTask({ title: 'Cleanup', projectId: archivedProjectId })

      const tasks = await listTasks()
      const byId = new Map(tasks.map((task) => [task.id, task]))
      expect(byId.get(linkedId)?.projectName).toBe('Picardo')
      expect(byId.get(orphanId)?.projectName).toBeNull()
      expect(byId.get(archivedLinkId)?.projectName).toBeNull()
    })
  })

  describe('search snippet sanitization & getRecordPreview', () => {
    it('sanitizes search and retrieval snippets while preserving highlights', async () => {
      await ingestDocument({
        title: 'Sofa Specs',
        bodyText: `---
title: Sofa Specs
updated: 2026-10-07T18:17:57.621Z
---
deadbeef1234| ### Living Room
Dimensions for the velvet sofa confirmed at 2026-10-07T18:17:57.621Z.`,
      })

      const hits = await globalSearch('velvet sofa')
      const docHit = hits.find((hit) => hit.kind === 'document')
      expect(docHit?.snippet).toBeTruthy()
      expect(docHit?.snippet).not.toContain('deadbeef1234|')
      expect(docHit?.snippet).not.toContain('2026-10-07T18:17:57.621Z')
      expect(docHit?.snippet).not.toContain('### ')
      expect(docHit?.snippet).toContain('[velvet]')

      const retrieved = await retrieve('velvet sofa', { mode: 'lexical' })
      expect(retrieved.chunks[0]?.snippet).not.toContain('deadbeef1234|')
      expect(retrieved.chunks[0]?.snippet).not.toContain('2026-10-07T18:17:57.621Z')
    })

    it('loads unified record previews with sanitized summaries and links', async () => {
      const projectId = await createProject({ name: 'Finance', status: 'active' })
      const taskId = await createTask({
        title: 'Review Q4 estimates',
        projectId,
        dueAt: '2026-12-15',
        description: '### Notes\nCheck 2026-10-07T18:17:57.621Z ledger draft.',
      })
      const docId = await createDocument({
        title: 'Tax Memo',
        kind: 'note',
        bodyText: 'f47ac10b-58cc| ### Summary\nQuarterly payment schedule.',
      })

      const taskPreview = await getRecordPreview('task', taskId)
      expect(taskPreview).toMatchObject({
        kind: 'task',
        id: taskId,
        title: 'Review Q4 estimates',
        subtitle: 'Finance',
        summary: 'Notes Check ledger draft.',
      })
      expect(taskPreview?.kind === 'task' && taskPreview.links.projects[0]?.title).toBe('Finance')

      const docPreview = await getRecordPreview('document', docId)
      expect(docPreview).toMatchObject({
        kind: 'document',
        id: docId,
        title: 'Tax Memo',
        summary: 'Summary Quarterly payment schedule.',
      })

      expect(await getRecordPreview('person', 'missing-id')).toBeNull()
    })
  })
})
