import { sql } from 'kysely'
import { db, dbForDatabase } from '../../db/client'
import { batch, execute } from '../../db/commands'
import { newId } from '../../db/id'
import { activeDatabaseIdentity, type DatabaseIdentity } from '../../db/identity'
import { archiveRecord, updateRecord } from '../../db/records'
import { nowIso } from '../../db/time'
import { contentChunkProjection, taskChunkText } from '../../ingest/content-projection'
import { trimToNull } from '../../text/normalize'
import { ValidationError } from '../../validation'
import {
  isTaskStatus,
  OPEN_TASK_STATUSES,
  staleTaskCutoff,
  TASK_STATUSES,
  type TaskStatus,
} from './lifecycle'
import {
  validateNewTask,
  validateTaskPatch,
  type NewTask,
  type TaskPatch,
} from './validators'

export type { NewTask, TaskPatch } from './validators'

/**
 * Create a task and its search chunk atomically, optionally rejecting the write
 * after a brain switch. A task created as `done` is stamped `completedAt` unless
 * the caller supplies one.
 */
export async function createTask(
  input: NewTask,
  expectedIdentity?: DatabaseIdentity,
): Promise<string> {
  const clean = validateNewTask(input)
  if (clean.status === 'done') clean.completedAt ??= nowIso()
  const identity = expectedIdentity ?? (await activeDatabaseIdentity())
  const id = newId()
  const projection = await contentChunkProjection(
    'task',
    id,
    taskChunkText(clean.title, clean.description),
    { databaseIdentity: identity, readExisting: false },
  )
  await batch([db.insertInto('tasks').values({ ...clean, id }), ...projection.statements], identity)
  return id
}

/**
 * Update a task, optionally pinned to a captured brain identity. Title and
 * description edits refresh its search chunks in the same transaction.
 * Transitions to/from `done` stamp or clear `completedAt` unless the caller
 * explicitly supplies `completedAt`.
 */
export async function updateTask(
  id: string,
  patch: TaskPatch,
  expectedIdentity?: DatabaseIdentity,
): Promise<number> {
  const clean = validateTaskPatch(patch)
  if (clean.status !== undefined && clean.completedAt === undefined) {
    clean.completedAt = clean.status === 'done' ? nowIso() : null
  }
  if (clean.title === undefined && clean.description === undefined) {
    return updateRecord('tasks', id, clean, expectedIdentity)
  }

  const identity = expectedIdentity ?? (await activeDatabaseIdentity())
  const existing = await dbForDatabase(identity)
    .selectFrom('tasks')
    .select(['title', 'description'])
    .where('id', '=', id)
    .executeTakeFirst()
  if (!existing) return 0

  const projection = await contentChunkProjection(
    'task',
    id,
    taskChunkText(
      clean.title ?? existing.title,
      clean.description === undefined ? existing.description : clean.description,
    ),
    { databaseIdentity: identity },
  )
  const [affected] = await batch(
    [
      db
        .updateTable('tasks')
        .set({ ...clean, updatedAt: nowIso() })
        .where('id', '=', id),
      ...projection.statements,
    ],
    identity,
  )
  return affected ?? 0
}

/** Mark a task done, optionally pinned to a captured brain identity. */
export function completeTask(
  id: string,
  completedAt = nowIso(),
  expectedIdentity?: DatabaseIdentity,
): Promise<number> {
  return setTaskCompleted(id, true, completedAt, expectedIdentity)
}

/**
 * Set or clear task completion, optionally pinned to a captured brain identity.
 * Clearing completion deterministically reopens the task and removes its completion timestamp.
 */
export function setTaskCompleted(
  id: string,
  completed: boolean,
  completedAt = nowIso(),
  expectedIdentity?: DatabaseIdentity,
): Promise<number> {
  return execute(
    db
      .updateTable('tasks')
      .set({
        status: completed ? 'done' : 'open',
        completedAt: completed ? completedAt : null,
        updatedAt: nowIso(),
      })
      .where('id', '=', id),
    expectedIdentity,
  )
}

/**
 * Transition a single task to a canonical lifecycle status. Marking a task
 * `done` stamps `completed_at`; any other status clears `completed_at`.
 */
export function setTaskStatus(
  id: string,
  status: TaskStatus,
  expectedIdentity?: DatabaseIdentity,
): Promise<number> {
  if (!isTaskStatus(status)) {
    throw new ValidationError(`status must be one of: ${TASK_STATUSES.join(', ')}`)
  }
  const timestamp = nowIso()
  return execute(
    db
      .updateTable('tasks')
      .set({
        status,
        completedAt: status === 'done' ? timestamp : null,
        updatedAt: timestamp,
      })
      .where('id', '=', id),
    expectedIdentity,
  )
}

/**
 * Cancel a batch of stale tasks in a single write through the shared IPC
 * boundary. Staleness is rechecked at write time: a task that was completed,
 * dated, archived, or touched since the caller listed it is left alone, and the
 * result counts only the tasks cancelled. When `reason` is supplied, appends a
 * compact `[Cancelled: …]` triage note to each affected task's description.
 */
export async function bulkArchiveStaleTasks(
  taskIds: readonly string[],
  reason?: string,
  expectedIdentity?: DatabaseIdentity,
): Promise<number> {
  const uniqueIds = [...new Set(taskIds.map((id) => id.trim()).filter((id) => id.length > 0))]
  if (uniqueIds.length === 0) return 0

  const timestamp = nowIso()
  const { updatedBefore, scheduledBefore } = staleTaskCutoff(new Date(timestamp))
  const stillStale = sql<boolean>`due_at is null and (scheduled_for is null or substr(scheduled_for, 1, 10) < ${scheduledBefore}) and julianday(updated_at) < julianday(${updatedBefore})`
  const cancel = db
    .updateTable('tasks')
    .set({ status: 'cancelled', completedAt: null, updatedAt: timestamp })
    .where('id', 'in', uniqueIds)
    .where('archivedAt', 'is', null)
    .where('status', 'in', OPEN_TASK_STATUSES)
    .where(stillStale)

  const cleanReason = trimToNull(reason)
  if (cleanReason === null) return execute(cancel, expectedIdentity)

  const identity = expectedIdentity ?? (await activeDatabaseIdentity())
  const note = `[Cancelled: ${cleanReason}]`
  const tasks = await dbForDatabase(identity)
    .selectFrom('tasks')
    .select(['id', 'title', 'description'])
    .where('id', 'in', uniqueIds)
    .where('archivedAt', 'is', null)
    .where('status', 'in', OPEN_TASK_STATUSES)
    .where(stillStale)
    .execute()
  if (tasks.length === 0) return 0

  // The note is part of the searchable text, so each task's chunks follow it.
  const projections = await Promise.all(
    tasks.map((task) =>
      contentChunkProjection(
        'task',
        task.id,
        taskChunkText(task.title, trimToNull(task.description) ? `${task.description}\n\n${note}` : note),
        { databaseIdentity: identity },
      ),
    ),
  )
  const [affected] = await batch(
    [
      cancel.set({
        description: sql<string>`case when description is null or trim(description) = '' then ${note} else description || char(10) || char(10) || ${note} end`,
      }),
      ...projections.flatMap((projection) => projection.statements),
    ],
    identity,
  )
  return affected ?? 0
}

export function archiveTask(
  id: string,
  expectedIdentity?: DatabaseIdentity,
): Promise<number> {
  return archiveRecord('tasks', id, expectedIdentity)
}
