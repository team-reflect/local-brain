import { beforeEach, describe, expect, it } from 'vitest'
import { db } from '@local-brain/core'
import { freshDatabase, installSqliteBridge } from '../db/sqlite-harness.mjs'
import { recentInteractions } from './interactions.ts'

const NOW = '2026-06-19T12:00:00.000Z'

async function excerptsFor(summary, bodyText) {
  await db
    .insertInto('interactions')
    .values({ id: 'i-1', kind: 'note', title: 'Note', summary, bodyText, occurredAt: NOW })
    .execute()
  const [interaction] = await recentInteractions(1, NOW)
  return { summary: interaction?.summary, excerpt: interaction?.excerpt }
}

describe('recentInteractions excerpts', () => {
  beforeEach(() => {
    installSqliteBridge(freshDatabase())
  })

  it('collapses whitespace and keeps text at the 900-character limit whole', async () => {
    const atLimit = 'a'.repeat(900)
    expect(await excerptsFor('  One\n\n two\t three ', atLimit)).toEqual({
      summary: 'One two three',
      excerpt: atLimit,
    })
  })

  it('clips longer text to 900 characters with no space before the ellipsis', async () => {
    const body = `${'a'.repeat(898)} tail that is dropped`
    expect(await excerptsFor('b'.repeat(901), body)).toEqual({
      summary: `${'b'.repeat(899)}…`,
      excerpt: `${'a'.repeat(898)}…`,
    })
  })

  it('returns null for blank text', async () => {
    expect(await excerptsFor(' \n ', null)).toEqual({ summary: null, excerpt: null })
  })
})
