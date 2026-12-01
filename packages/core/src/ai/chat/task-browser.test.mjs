import { beforeEach, describe, expect, it } from 'vitest'
import { db } from '@local-brain/core'
import { freshDatabase, installSqliteBridge } from '../../db/sqlite-harness.mjs'
import { listChatTasks } from './task-browser.ts'

describe('listChatTasks', () => {
  beforeEach(() => installSqliteBridge(freshDatabase()))

  it('browses active tasks by due date and relationship', async () => {
    await db.insertInto('people').values({ id: 'person-1', fullName: 'Maya' }).execute()
    await db
      .insertInto('tasks')
      .values([
        { id: 'task-later', title: 'Later', status: 'open', dueAt: '2026-07-20T10:00:00.000Z' },
        { id: 'task-sooner', title: 'Sooner', status: 'waiting', dueAt: '2026-07-15T10:00:00.000Z' },
        { id: 'task-done', title: 'Done', status: 'done', dueAt: '2026-07-14T10:00:00.000Z' },
      ])
      .execute()
    await db
      .insertInto('taskPeople')
      .values({ id: 'task-person-1', taskId: 'task-sooner', personId: 'person-1' })
      .execute()

    const tasks = await listChatTasks({
      personId: 'person-1',
      dueAfter: '2026-07-01',
      dueBefore: '2026-07-31',
      limit: 20,
    })

    expect(tasks).toEqual([
      expect.objectContaining({
        recordId: 'task-sooner',
        recordRef: 'task:task-sooner',
        status: 'waiting',
      }),
    ])
  })

  it('includes terminal statuses only when explicitly requested', async () => {
    await db
      .insertInto('tasks')
      .values([
        { id: 'task-open', title: 'Open', status: 'open' },
        { id: 'task-done', title: 'Done', status: 'done' },
      ])
      .execute()

    await expect(listChatTasks({ limit: 20 })).resolves.toHaveLength(1)
    await expect(listChatTasks({ statuses: ['done'], limit: 20 })).resolves.toEqual([
      expect.objectContaining({ recordId: 'task-done', status: 'done' }),
    ])
  })

  it('orders equal-due tasks by ascending priority (P1 before P4 before null)', async () => {
    await db
      .insertInto('tasks')
      .values([
        { id: 'task-none', title: 'No priority', status: 'open', dueAt: '2026-07-20', priority: null },
        { id: 'task-p4', title: 'Low', status: 'open', dueAt: '2026-07-20', priority: 4 },
        { id: 'task-p1', title: 'Urgent', status: 'open', dueAt: '2026-07-20', priority: 1 },
        { id: 'task-p2', title: 'High', status: 'open', dueAt: '2026-07-20', priority: 2 },
      ])
      .execute()

    const tasks = await listChatTasks({ limit: 20 })
    expect(tasks.map((task) => task.recordId)).toEqual([
      'task-p1',
      'task-p2',
      'task-p4',
      'task-none',
    ])
  })
})
