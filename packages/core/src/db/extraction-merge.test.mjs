// Real-SQLite tests for how an extraction merges into records that already exist:
// job changes, repeated task titles, and secondary email addresses.

import { beforeEach, describe, expect, it } from 'vitest'
import {
  applyExtraction,
  createPerson,
  db,
  ingestDocument,
  ingestInteraction,
  listPeople,
  parseExtractionResult,
  setTaskStatus,
} from '@local-brain/core'
import { freshDatabase, installSqliteBridge } from './sqlite-harness.mjs'

describe('extraction merging (real SQLite)', () => {
  beforeEach(() => {
    installSqliteBridge(freshDatabase())
  })

  describe('affiliations', () => {
    const jobs = (personId) =>
      db
        .selectFrom('affiliations')
        .innerJoin('organizations', 'organizations.id', 'affiliations.organizationId')
        .select(['organizations.name', 'affiliations.title', 'affiliations.isCurrent'])
        .where('personId', '=', personId)
        .orderBy('organizations.name')
        .execute()

    /** Apply one note stating where Dana works; each entry is `[organization, fields]`. */
    async function applyJobs(...entries) {
      const note = await ingestDocument({
        title: 'Note',
        bodyText: `Dana note ${JSON.stringify(entries)}`,
      })
      return applyExtraction(
        { recordType: 'document', recordId: note.id },
        parseExtractionResult({
          people: [{ ref: 'p', fullName: 'Dana Scully' }],
          organizations: entries.map(([name], index) => ({ ref: `o${index}`, name })),
          affiliations: entries.map(([, fields], index) => ({
            personRef: 'p',
            organizationRef: `o${index}`,
            ...fields,
          })),
          tasks: [{ ref: 't', title: 'Congratulate Dana', personRefs: ['p'] }],
        }),
      )
    }

    it('moves a person to a new current job instead of rolling back the whole extraction', async () => {
      const danaId = await createPerson({ fullName: 'Dana Scully' })
      await applyJobs(['Acme', { title: 'Engineer', isCurrent: true }])
      const summary = await applyJobs(['Globex', { title: 'CTO', isCurrent: true }])

      expect(summary.links.created).toBeGreaterThan(0)
      expect(await jobs(danaId)).toEqual([
        { name: 'Acme', title: 'Engineer', isCurrent: 0 },
        { name: 'Globex', title: 'CTO', isCurrent: 1 },
      ])
      const dana = (await listPeople()).find((person) => person.id === danaId)
      expect(dana.currentTitle).toBe('CTO')
    })

    it('keeps the last of two current jobs stated in one result', async () => {
      const danaId = await createPerson({ fullName: 'Dana Scully' })
      await applyJobs(['Acme', { isCurrent: true }], ['Globex', { isCurrent: true }])
      expect((await jobs(danaId)).map((job) => job.isCurrent)).toEqual([0, 1])
    })

    it('reads an omitted isCurrent as current only when nothing contradicts it', async () => {
      const danaId = await createPerson({ fullName: 'Dana Scully' })
      await applyJobs(['Ended', { endedOn: '2020-01-01' }], ['Former', { isCurrent: false }])
      expect((await jobs(danaId)).map((job) => job.isCurrent)).toEqual([0, 0])

      await applyJobs(['Acme', { title: 'CTO' }])
      await applyJobs(['Globex', { title: 'Advisor' }])
      expect(await jobs(danaId)).toEqual([
        { name: 'Acme', title: 'CTO', isCurrent: 1 },
        { name: 'Ended', title: null, isCurrent: 0 },
        { name: 'Former', title: null, isCurrent: 0 },
        { name: 'Globex', title: 'Advisor', isCurrent: 0 },
      ])
    })

    it('promotes a stored job when it is later stated to be current', async () => {
      const danaId = await createPerson({ fullName: 'Dana Scully' })
      await applyJobs(['Acme', { title: 'Engineer', isCurrent: true }])
      await applyJobs(['Globex', { title: 'CTO', isCurrent: false }])
      const summary = await applyJobs(['Globex', { title: 'CTO', isCurrent: true }])

      expect(summary.affiliations.created).toBe(0)
      expect((await jobs(danaId)).map((job) => job.isCurrent)).toEqual([0, 1])
    })

    it('does not reopen a job with a recorded end date', async () => {
      const danaId = await createPerson({ fullName: 'Dana Scully' })
      await applyJobs(['Acme', { title: 'CTO', endedOn: '2024-01-01' }])
      await applyJobs(['Acme', { title: 'CTO', isCurrent: true }])
      expect((await jobs(danaId)).map((job) => job.isCurrent)).toEqual([0])
    })
  })

  describe('repeated task titles', () => {
    const extraction = (fields = {}) =>
      parseExtractionResult({ tasks: [{ ref: 't', title: 'Send weekly report', ...fields }] })
    const meeting = async (title) => ({
      recordType: 'interaction',
      recordId: (await ingestInteraction({ kind: 'meeting', title, bodyText: title })).id,
    })
    const allTasks = () => db.selectFrom('tasks').select(['id', 'status', 'dueAt']).execute()

    it('records a new commitment when only a finished task has the title', async () => {
      const first = await meeting('Week one')
      await applyExtraction(first, extraction())
      const [done] = await allTasks()
      await setTaskStatus(done.id, 'done')

      const second = await meeting('Week two')
      const summary = await applyExtraction(second, extraction({ dueAt: '2026-07-03' }))
      expect(summary.tasks).toEqual({ created: 1, matched: 0 })
      const tasks = await allTasks()
      expect(tasks).toHaveLength(2)
      expect(tasks.find((task) => task.id !== done.id)).toMatchObject({
        status: 'open',
        dueAt: '2026-07-03',
      })
    })

    it('does not recreate a finished task when its own source is applied again', async () => {
      const first = await meeting('Week one')
      await applyExtraction(first, extraction())
      const [task] = await allTasks()
      for (const status of ['done', 'cancelled']) {
        await setTaskStatus(task.id, status)
        const summary = await applyExtraction(first, extraction())
        expect(summary.tasks).toEqual({ created: 0, matched: 1 })
      }
      expect(await allTasks()).toHaveLength(1)
    })

    it('still reuses an open task, and a finished one when the source reports it finished', async () => {
      await applyExtraction(await meeting('Week one'), extraction())
      await applyExtraction(await meeting('Week two'), extraction())
      const [task] = await allTasks()
      await setTaskStatus(task.id, 'done')
      await applyExtraction(await meeting('Week three'), extraction({ status: 'done' }))
      expect(await allTasks()).toHaveLength(1)
    })
  })

  it('matches an existing person by a secondary email address', async () => {
    const robertId = await createPerson({ fullName: 'Robert Smith', primaryEmail: 'bob@work.com' })
    await db
      .insertInto('personEmails')
      .values({
        id: 'email-home',
        personId: robertId,
        email: 'Bob@home.com',
        normalizedEmail: 'bob@home.com',
      })
      .execute()
    const note = await ingestDocument({ title: 'Note', bodyText: 'Bob Smith <bob@home.com>' })
    const summary = await applyExtraction(
      { recordType: 'document', recordId: note.id },
      parseExtractionResult({
        people: [{ ref: 'p', fullName: 'Bob Smith', primaryEmail: 'bob@home.com' }],
      }),
    )
    expect(summary.people).toEqual({ created: 0, matched: 1 })
    expect(await listPeople()).toHaveLength(1)
  })
})
