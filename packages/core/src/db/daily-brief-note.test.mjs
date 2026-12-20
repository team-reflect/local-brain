import { beforeEach, describe, expect, it } from 'vitest'
import { briefSourceTitles, createDocument, createProject, db, execute, latestDailyBriefNote, saveDailyBriefNote } from '../index'
import { freshDatabase, installSqliteBridge } from './sqlite-harness.mjs'

describe('daily brief AI notes', () => {
  beforeEach(() => installSqliteBridge(freshDatabase()))

  it('resolves titles only for existing, unarchived records of the cited kind', async () => {
    const project = await createProject({ name: 'Shipping', status: 'active' })
    const doc = await createDocument({ title: 'Packing list', kind: 'note', bodyText: 'One case.' })
    const refs = [
      { kind: 'project', id: project },
      { kind: 'document', id: doc },
      { kind: 'interaction', id: doc },
      { kind: 'organization', id: 'missing' },
      { kind: 'person', id: 'missing' },
    ]
    expect(await briefSourceTitles(refs)).toEqual({
      [`project:${project}`]: 'Shipping',
      [`document:${doc}`]: 'Packing list',
    })
    await execute(
      db.updateTable('documents').set({ archivedAt: '2026-06-21T08:00:00.000Z' }).where('id', '=', doc),
    )
    expect(await briefSourceTitles(refs)).toEqual({ [`project:${project}`]: 'Shipping' })
  })

  it('replaces the generated daily brief for a date and indexes only fresh chunks', async () => {
    await saveDailyBriefNote({
      date: '2026-06-21',
      title: 'Daily brief - 2026-06-21',
      content: 'First brief.',
      model: 'openai/gpt-5.5',
      generatedAt: '2026-06-21T08:00:00.000Z',
    })
    await saveDailyBriefNote({
      date: '2026-06-21',
      title: 'Daily brief - 2026-06-21',
      content: 'Second brief.\n\n- Follow up on launch.',
      model: 'openai/gpt-5.5',
      generatedAt: '2026-06-21T09:00:00.000Z',
    })

    const latest = await latestDailyBriefNote('2026-06-21')
    expect(latest?.content).toBe('Second brief.\n\n- Follow up on launch.')
    expect(latest?.kind).toBe('daily_brief')
    expect(latest?.subjectType).toBe('daily_brief')
    expect(latest?.subjectId).toBe('2026-06-21')

    const notes = await db.selectFrom('aiNotes').select(['id', 'content']).execute()
    expect(notes).toEqual([{ id: latest?.id, content: 'Second brief.\n\n- Follow up on launch.' }])

    const chunks = await db.selectFrom('contentChunks').select(['recordType', 'recordId', 'text']).execute()
    expect(chunks).toEqual([
      {
        recordType: 'ai_note',
        recordId: latest?.id,
        text: 'Second brief.\n\n- Follow up on launch.',
      },
    ])
  })
})
