// Real-SQLite coverage for person/organization profile chunk creation and
// in-place chunk refreshes after corrections.

import { beforeEach, describe, expect, it } from 'vitest'
import {
  createOrganization,
  createPerson,
  db,
  execute,
  getPerson,
  listPersonEmails,
  listPersonPhones,
  searchRecordCandidates,
  updateOrganization,
  unlinkRecords,
  updatePerson,
} from '@local-brain/core'
import { freshDatabase, installSqliteBridge } from './sqlite-harness.mjs'

describe('entity content projection (real SQLite)', () => {
  beforeEach(() => {
    installSqliteBridge(freshDatabase())
  })

  it('creates canonical person and organization chunks immediately and refreshes them on update', async () => {
    const personId = await createPerson({
      fullName: 'Mutable Person',
      summary: 'The obsolete labradorite specialty is wrong.',
    })
    const organizationId = await createOrganization({
      name: 'Mutable Organization',
      summary: 'The obsolete moonstone market is wrong.',
    })

    const initialChunks = await db
      .selectFrom('contentChunks')
      .select(['id', 'recordType', 'recordId', 'text', 'contentHash'])
      .where('recordType', 'in', ['person', 'organization'])
      .orderBy('recordType')
      .execute()
    expect(initialChunks).toHaveLength(2)

    const initialPersonChunk = initialChunks.find((chunk) => chunk.recordType === 'person')
    const initialOrgChunk = initialChunks.find((chunk) => chunk.recordType === 'organization')
    expect(initialPersonChunk).toMatchObject({
      recordId: personId,
      text: expect.stringContaining('labradorite'),
    })
    expect(initialOrgChunk).toMatchObject({
      recordId: organizationId,
      text: expect.stringContaining('moonstone'),
    })
    await expectRef('labradorite', `person:${personId}`)
    await expectRef('moonstone', `organization:${organizationId}`)

    await updatePerson(personId, { summary: 'The current aventurine specialty is correct.' })
    await updateOrganization(organizationId, {
      summary: 'The current sunstone market is correct.',
    })

    const chunks = await db
      .selectFrom('contentChunks')
      .select(['id', 'recordType', 'text', 'contentHash'])
      .where('id', 'in', [initialPersonChunk.id, initialOrgChunk.id])
      .orderBy('recordType')
      .execute()
    expect(chunks).toHaveLength(2)
    expect(chunks.find((chunk) => chunk.recordType === 'person')).toMatchObject({
      id: initialPersonChunk.id,
      text: expect.stringContaining('aventurine'),
    })
    expect(chunks.find((chunk) => chunk.recordType === 'organization')).toMatchObject({
      id: initialOrgChunk.id,
      text: expect.stringContaining('sunstone'),
    })
    expect(chunks.map((chunk) => chunk.text).join(' ')).not.toMatch(/labradorite|moonstone/)
    expect(chunks.find((chunk) => chunk.recordType === 'person')?.contentHash).not.toBe(
      initialPersonChunk.contentHash,
    )
    expect(chunks.find((chunk) => chunk.recordType === 'organization')?.contentHash).not.toBe(
      initialOrgChunk.contentHash,
    )

    await expectRefAbsent('labradorite', `person:${personId}`)
    await expectRefAbsent('moonstone', `organization:${organizationId}`)
    await expectRef('aventurine', `person:${personId}`)
    await expectRef('sunstone', `organization:${organizationId}`)
  })

  it('drops the old title from the profile chunk when an employer is unlinked', async () => {
    const personId = await createPerson({ fullName: 'Ada Lovelace' })
    const organizationId = await createOrganization({ name: 'Acme' })
    await execute(
      db.insertInto('affiliations').values({
        id: 'aff-1',
        personId,
        organizationId,
        title: 'Spectrolite Officer',
        isCurrent: 1,
      }),
    )
    await updatePerson(personId, { headline: 'Mathematician' })
    await expectRef('spectrolite', `person:${personId}`)

    await unlinkRecords({ kind: 'person', id: personId }, { kind: 'organization', id: organizationId })

    expect((await getPerson(personId))?.currentTitle).toBeNull()
    await expectRefAbsent('spectrolite', `person:${personId}`)
    await expectRef('mathematician', `person:${personId}`)
  })
})

describe('primary contact handles (real SQLite)', () => {
  beforeEach(() => {
    installSqliteBridge(freshDatabase())
  })

  const emails = async (id) =>
    (await listPersonEmails(id)).map((row) => [row.normalizedEmail, row.isPrimary])
  const phones = async (id) =>
    (await listPersonPhones(id)).map((row) => [row.phone, row.normalizedPhone, row.isPrimary])

  it('writes handle rows for a new person, but not for an email someone else holds', async () => {
    const cyId = await createPerson({
      fullName: 'Cy',
      primaryEmail: 'Cy@X.com',
      primaryPhone: '+1 (555) 010-0000',
    })
    expect(await emails(cyId)).toEqual([['cy@x.com', 1]])
    expect(await phones(cyId)).toEqual([['+1 (555) 010-0000', '15550100000', 1]])

    const otherId = await createPerson({ fullName: 'Other', primaryEmail: 'cy@x.com' })
    expect(await emails(otherId)).toEqual([])
  })

  it('keeps a replaced address as secondary and removes a cleared one', async () => {
    const id = await createPerson({
      fullName: 'Cy',
      primaryEmail: 'old@x.com',
      primaryPhone: '555-0100',
    })

    await updatePerson(id, { primaryEmail: 'new@x.com', primaryPhone: '555-0199' })
    expect(await emails(id)).toEqual([['new@x.com', 1], ['old@x.com', 0]])
    expect(await phones(id)).toEqual([['555-0199', '5550199', 1], ['555-0100', '5550100', 0]])

    // Going back promotes the row that already exists.
    await updatePerson(id, { primaryEmail: 'old@x.com' })
    expect(await emails(id)).toEqual([['old@x.com', 1], ['new@x.com', 0]])

    await updatePerson(id, { primaryEmail: null, primaryPhone: null })
    expect((await getPerson(id))?.primaryEmail).toBeNull()
    expect(await emails(id)).toEqual([['new@x.com', 0]])
    expect(await phones(id)).toEqual([['555-0100', '5550100', 0]])
  })

  it('keeps an address that so far lived only in the primary column', async () => {
    await execute(
      db.insertInto('people').values({ id: 'legacy', fullName: 'Ann', primaryEmail: 'ann@home.com' }),
    )
    await updatePerson('legacy', { primaryEmail: 'ann@work.com' })
    expect(await emails('legacy')).toEqual([['ann@work.com', 1], ['ann@home.com', 0]])
  })

  it('clears a primary flag an earlier version left behind', async () => {
    const id = await createPerson({ fullName: 'Cy', primaryEmail: 'old@x.com' })
    await execute(db.updateTable('people').set({ primaryEmail: null }).where('id', '=', id))
    await updatePerson(id, { primaryEmail: null })
    expect(await emails(id)).toEqual([])
  })
})

async function expectRef(query, expectedRef) {
  const result = await searchRecordCandidates(query, { mode: 'lexical' })
  expect(result.candidates.map((candidate) => candidate.recordRef)).toContain(expectedRef)
}

async function expectRefAbsent(query, unexpectedRef) {
  const result = await searchRecordCandidates(query, { mode: 'lexical' })
  expect(result.candidates.map((candidate) => candidate.recordRef)).not.toContain(unexpectedRef)
}
