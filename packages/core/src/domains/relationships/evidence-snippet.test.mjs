import { beforeEach, describe, expect, it } from 'vitest'
import { db } from '@local-brain/core'
import { freshDatabase, installSqliteBridge } from '../../db/sqlite-harness.mjs'
import { listPersonRelationships } from './getters.ts'

async function snippetFor(text) {
  const insert = (table, values) => db.insertInto(table).values(values).execute()
  await insert('people', { id: 'a', fullName: 'Maya' })
  await insert('people', { id: 'b', fullName: 'Sarah' })
  await insert('documents', { id: 'doc', title: 'Note' })
  await insert('contentChunks', {
    id: 'chunk',
    recordType: 'document',
    recordId: 'doc',
    chunkIndex: 0,
    text,
  })
  await insert('evidenceRefs', { id: 'ref', subjectType: 'person', subjectId: 'a', chunkId: 'chunk' })
  await insert('personRelationships', {
    id: 'rel',
    fromPersonId: 'a',
    toPersonId: 'b',
    kind: 'friend',
    evidenceRefId: 'ref',
  })
  const [relationship] = await listPersonRelationships('a')
  return relationship?.evidence?.snippet
}

describe('relationship evidence snippets', () => {
  beforeEach(() => {
    installSqliteBridge(freshDatabase())
  })

  it('keeps text of exactly 120 characters whole', async () => {
    expect(await snippetFor('a'.repeat(120))).toBe('a'.repeat(120))
  })

  it('clips longer text to 120 characters with no space before the ellipsis', async () => {
    expect(await snippetFor(`${'a'.repeat(118)} tail`)).toBe(`${'a'.repeat(118)}…`)
  })
})
