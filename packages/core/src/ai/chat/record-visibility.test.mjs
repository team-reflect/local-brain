import { beforeEach, describe, expect, it } from 'vitest'
import { db } from '@local-brain/core'
import { freshDatabase, installSqliteBridge } from '../../db/sqlite-harness.mjs'
import { isExtractedFactVisible, isRecordRefVisible } from './record-visibility.ts'

const NOW = '2026-06-19T12:00:00.000Z'

/** Seed one record of every typed kind; children hang off the organization/interaction. */
async function seed(archivedAt) {
  const insert = (table, values) => db.insertInto(table).values(values).execute()
  await insert('people', { id: 'person', fullName: 'Maya', archivedAt })
  await insert('organizations', { id: 'organization', name: 'Northwind', archivedAt })
  await insert('organizationProfiles', { id: 'organization_profile', organizationId: 'organization' })
  await insert('projects', { id: 'project', name: 'Atlas', archivedAt })
  await insert('tasks', { id: 'task', title: 'Send budget', archivedAt })
  await insert('documents', { id: 'document', title: 'Memo', archivedAt })
  await insert('interactions', { id: 'interaction', kind: 'meeting', title: 'Sync', archivedAt })
  await insert('interactionTranscripts', {
    id: 'interaction_transcript',
    interactionId: 'interaction',
    rawText: 'Hello',
  })
  await insert('memories', { id: 'memory', claim: 'Prefers email', archivedAt })
  await insert('assets', {
    id: 'asset',
    byteSize: 1,
    contentHash: 'hash',
    storagePath: 'assets/asset',
    archivedAt,
  })
}

const TYPED_KINDS = [
  'person',
  'organization',
  'organization_profile',
  'project',
  'task',
  'document',
  'interaction',
  'interaction_transcript',
  'memory',
  'asset',
]

describe('isRecordRefVisible', () => {
  beforeEach(() => {
    installSqliteBridge(freshDatabase())
  })

  it.each(TYPED_KINDS)('shows a live %s and hides a missing one', async (kind) => {
    await seed(null)
    expect(await isRecordRefVisible(kind, kind)).toBe(true)
    expect(await isRecordRefVisible(kind, 'missing')).toBe(false)
  })

  it.each(TYPED_KINDS)('hides a %s that is archived, or whose parent is', async (kind) => {
    await seed(NOW)
    expect(await isRecordRefVisible(kind, kind)).toBe(false)
  })

  it.each(['daily_brief', 'ai_note', 'extracted_fact'])(
    'keeps %s references visible because they have no archive check',
    async (kind) => {
      expect(await isRecordRefVisible(kind, 'missing')).toBe(true)
    },
  )
})

describe('isExtractedFactVisible', () => {
  beforeEach(async () => {
    installSqliteBridge(freshDatabase())
    await seed(null)
  })

  const fact = {
    archivedAt: null,
    subjectType: 'person',
    subjectId: 'person',
    sourceRecordType: null,
    sourceRecordId: null,
  }

  it('needs a live subject and, when set, a live source', async () => {
    expect(await isExtractedFactVisible(fact)).toBe(true)
    expect(await isExtractedFactVisible({ ...fact, archivedAt: NOW })).toBe(false)
    expect(await isExtractedFactVisible({ ...fact, subjectId: 'missing' })).toBe(false)
    const sourced = { ...fact, sourceRecordType: 'document', sourceRecordId: 'document' }
    expect(await isExtractedFactVisible(sourced)).toBe(true)
    expect(await isExtractedFactVisible({ ...sourced, sourceRecordId: 'missing' })).toBe(false)
  })
})
