import { sql } from 'kysely'
import type { Tasks } from '@local-brain/db'
import { db } from '../../db/client'
import { execute } from '../../db/commands'
import {
  archiveRecord,
  insertRecord,
  updateRecord,
  type NewRecord,
  type RecordPatch,
} from '../../db/records'
import { nowIso } from '../../db/time'
import { trimToNull } from '../../text/normalize'
import { ValidationError } from '../../validation'
import { isTaskStatus, TASK_STATUSES, type TaskStatus } from './lifecycle'
import { validateNewTask, validateTaskPatch } from './validators'
import type { DatabaseIdentity } from '../../db/identity'

export type NewTask = NewRecord<Tasks>
export type TaskPatch = RecordPatch<Tasks>

/** Create a task, optionally rejecting the write after a brain switch. */
export function createTask(input: NewTask, expectedIdentity?: DatabaseIdentity): Promise<string> {
  return insertRecord('tasks', validateNewTask(input), expectedIdentity)
}

/** Update a task, optionally pinned to a captured brain identity. */
export function updateTask(
  id: string,
  patch: TaskPatch,
  expectedIdentity?: DatabaseIdentity,
): Promise<number> {
  return updateRecord('tasks', id, validateTaskPatch(patch), expectedIdentity)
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
 * Cancel a batch of tasks (for example stale undated tasks) in a single write
 * through the shared IPC boundary. When `reason` is supplied, appends a compact
 * `[Cancelled: …]` triage note to each affected task's description.
 */
export async function bulkArchiveStaleTasks(
  taskIds: readonly string[],
  reason?: string,
  expectedIdentity?: DatabaseIdentity,
): Promise<number> {
  const uniqueIds = [...new Set(taskIds.map((id) => id.trim()).filter((id) => id.length > 0))]
  if (uniqueIds.length === 0) return 0

  const timestamp = nowIso()
  const cleanReason = trimToNull(reason)
  const note = cleanReason ? `[Cancelled: ${cleanReason}]` : null

  const query =
    note !== null
      ? db
          .updateTable('tasks')
          .set({
            status: 'cancelled',
            completedAt: null,
            updatedAt: timestamp,
            description: sql<string>`case when description is null or trim(description) = '' then ${note} else description || char(10) || char(10) || ${note} end`,
          })
          .where('id', 'in', uniqueIds)
          .where('archivedAt', 'is', null)
      : db
          .updateTable('tasks')
          .set({
            status: 'cancelled',
            completedAt: null,
            updatedAt: timestamp,
          })
          .where('id', 'in', uniqueIds)
          .where('archivedAt', 'is', null)

  return execute(query, expectedIdentity)
}

/** Alias for {@link bulkArchiveStaleTasks} for callers thinking in cancellation terms. */
export function cancelTasks(
  taskIds: readonly string[],
  reason?: string,
  expectedIdentity?: DatabaseIdentity,
): Promise<number> {
  return bulkArchiveStaleTasks(taskIds, reason, expectedIdentity)
}

export function archiveTask(id: string): Promise<number> {
  return archiveRecord('tasks', id)
}
