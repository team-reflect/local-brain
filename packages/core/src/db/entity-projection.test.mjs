// Real-SQLite coverage for person/organization profile chunk creation and
// in-place chunk refreshes after corrections.

import { beforeEach, describe, expect, it } from 'vitest'
import {
  createOrganization,
  createPerson,
  db,
  searchRecordCandidates,
  updateOrganization,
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
})

async function expectRef(query, expectedRef) {
  const result = await searchRecordCandidates(query, { mode: 'lexical' })
  expect(result.candidates.map((candidate) => candidate.recordRef)).toContain(expectedRef)
}

async function expectRefAbsent(query, unexpectedRef) {
  const result = await searchRecordCandidates(query, { mode: 'lexical' })
  expect(result.candidates.map((candidate) => candidate.recordRef)).not.toContain(unexpectedRef)
}
