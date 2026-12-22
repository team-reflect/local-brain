// Real-SQLite integration tests for UI/UX overhaul core data layer queries:
// - future-event filtering in listInteractions / listRecentInteractions / getDailyBrief
// - accurate past person lastSeenAt / lastInteractionAt + listPeople sorting
// - listUpcomingEvents horizon, ordering, and linked projects/people
// - listProjectSummaries counts, momentum, nextDueTask, and topPeople
// - listTasks projectName join
// - search snippet sanitization and getRecordPreview

import { beforeEach, describe, expect, it } from 'vitest'
import {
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
  newId,
  recomputeAllRelationships,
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

  describe('timestamps with UTC offsets', () => {
    // At AS_OF (12:00Z) text order gets both of these wrong.
    const EARLIER_TODAY = '2026-11-30T20:00:00+09:00' // 11:00Z
    const LATER_TODAY = '2026-11-30T09:00:00-08:00' // 17:00Z

    it('orders past and upcoming interactions by instant', async () => {
      const add = (occurredAt) => createInteraction({ kind: 'meeting', title: occurredAt, occurredAt })
      const morning = await add('2026-11-30T10:30:00.000Z')
      const earlier = await add(EARLIER_TODAY)
      const later = await add(LATER_TODAY)
      const evening = await add('2026-11-30T16:00:00.000Z')

      const ids = async (options) => (await listInteractions(options)).map((row) => row.id)
      expect(await ids({ timeframe: 'past', asOf: AS_OF })).toEqual([earlier, morning])
      expect(await ids({ timeframe: 'upcoming', asOf: AS_OF })).toEqual([evening, later])
      expect(await ids({})).toEqual([later, evening, earlier, morning])
      expect(await ids({ after: '2026-11-30T10:45:00Z', before: AS_OF })).toEqual([earlier])
    })

    it('derives last seen and project activity by instant', async () => {
      const personId = await createPerson({ fullName: 'Offset Person' })
      const otherId = await createPerson({ fullName: 'Morning Person' })
      const projectId = await createProject({ name: 'Offsets' })
      for (const occurredAt of [EARLIER_TODAY, '2026-11-30T10:30:00.000Z', LATER_TODAY]) {
        const interactionId = await createInteraction(
          { kind: 'meeting', title: occurredAt, occurredAt },
          occurredAt === EARLIER_TODAY || occurredAt === LATER_TODAY
            ? [{ personId }]
            : [{ personId }, { personId: otherId }],
        )
        await execute(db.insertInto('projectInteractions').values({ id: newId(), projectId, interactionId }))
      }

      const stored = async () =>
        (await db.selectFrom('people').select('lastInteractionAt').where('id', '=', personId).execute())[0]
          ?.lastInteractionAt
      await recomputeRelationshipIntelligence(personId, { asOf: AS_OF })
      expect(await stored()).toBe(EARLIER_TODAY)
      await recomputeAllRelationships({ asOf: AS_OF })
      expect(await stored()).toBe(EARLIER_TODAY)

      expect((await getPerson(personId, { asOf: AS_OF }))?.lastSeenAt).toBe(EARLIER_TODAY)
      expect((await listPeople({ sort: 'recent', asOf: AS_OF })).map((row) => row.id)).toEqual([
        personId,
        otherId,
      ])

      const [project] = await listProjectSummaries({ asOf: AS_OF })
      expect(project).toMatchObject({ recentInteractionCount: 2, lastActivityAt: EARLIER_TODAY })
    })

    it('applies the cutoff by instant to a stored last interaction', async () => {
      const id = await createPerson({ fullName: 'Stored Only' })
      const store = (lastInteractionAt) =>
        execute(db.updateTable('people').set({ lastInteractionAt }).where('id', '=', id))
      await store(LATER_TODAY)
      expect((await getPerson(id, { asOf: AS_OF }))?.lastSeenAt).toBeNull()
      await store(EARLIER_TODAY)
      expect((await getPerson(id, { asOf: AS_OF }))?.lastSeenAt).toBe(EARLIER_TODAY)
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
